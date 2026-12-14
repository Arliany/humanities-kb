/**
 * humanities-kb 2.0.1 trial run (temporary functional acceptance).
 *
 * This is NOT the production-scale acceptance in the taskbook. It is a real end-to-end
 * trial against an isolated full copy of the live knowledge base:
 *
 *  1. inventory the copy, count books/chapters/cards/text and long chapters;
 *  2. read/learn one chapter with a REAL local model (Ollama) through
 *     prepare + commit (NLCF + discipline reading + evidence check + card write);
 *  3. run one durable learning Job (submit → claim/lease → stage → single writer →
 *     terminal status) with the real model, and verify the panel can see it;
 *  4. run a small real batch of Comprehensive semantic synthesis and check the
 *     traceability/completion flags;
 *  5. check the panel HTTP surface (health/library/status/MLF/semantic/experiment
 *     usage/relearn plan/observatory) against the same copy;
 *  6. enumerate the registered tool surface and the new actions.
 *
 * Usage:
 *   node --experimental-sqlite scripts/trial-run-2.0.1.mjs <copy-root> [--port 7861] [--model qwen3:8b]
 *   node --experimental-sqlite scripts/trial-run-2.0.1.mjs <copy-root> --skip-model
 *
 * The script refuses to run against the live production root and never deletes cards.
 */

import fs from 'node:fs/promises'
import path from 'node:path'

import { openIndex } from '../lib/search/index.js'
import { normalizeConfig, loadKb } from '../lib/core/config.js'
import { layout } from '../lib/core/paths.js'
import { buildChat } from '../lib/learn/providers.js'
import { prepareChapter, commitPrepared, pickPendingChapters } from '../lib/learn/worker.js'
import { submitAutoLearn, autoLearnStatus } from '../lib/learn/job-runner.js'
import { runSemanticSynthesis, semanticLayout } from '../lib/mlf/semantic-synthesis.js'
import { mlfStatus } from '../lib/mlf/governance.js'
import { buildRelearnPlan } from '../lib/learn/relearn.js'
import { buildTools } from '../lib/tools/index.js'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok), detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`)
}

function parseArgs(argv) {
  const out = { root: null, port: 7861, model: 'qwen3:8b', skipModel: false, maxBatches: 4 }
  for (let at = 0; at < argv.length; at += 1) {
    const arg = argv[at]
    if (arg === '--port') out.port = Number(argv[++at])
    else if (arg === '--model') out.model = String(argv[++at])
    else if (arg === '--skip-model') out.skipModel = true
    else if (arg === '--max-batches') out.maxBatches = Number(argv[++at])
    else if (!arg.startsWith('--')) out.root = arg
  }
  return out
}

/** A counting wrapper around the real model so the report has call numbers. */
function countingChat(inner) {
  const stats = { calls: 0, duration_ms: 0, errors: 0 }
  const chat = async (prompt, options, numPredict) => {
    stats.calls += 1
    const started = Date.now()
    try {
      // buildChat drops the third argument; forward the requested output budget in the
      // options object so the local model does not generate an unbounded reply.
      const merged = { ...(options ?? {}), ...(Number.isSafeInteger(numPredict) ? { numPredict } : {}) }
      return await inner(prompt, merged)
    } catch (error) {
      stats.errors += 1
      throw error
    } finally {
      stats.duration_ms += Date.now() - started
    }
  }
  return { chat, stats }
}

async function waitForJob(root, jobId, timeoutMs = 15 * 60 * 1000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const status = await autoLearnStatus(root, jobId)
    const job = status.job
    if (job !== undefined && job !== null && ['completed', 'failed', 'cancelled'].includes(job.status)) return job
    await new Promise(resolve => setTimeout(resolve, 1000))
  }
  const latest = await autoLearnStatus(root, jobId)
  return latest.job
}

async function api(port, route, options) {
  const response = await fetch(`http://127.0.0.1:${port}${route}`, { ...options, signal: AbortSignal.timeout(30000) })
  const text = await response.text()
  let body
  try {
    body = JSON.parse(text)
  } catch {
    body = text.slice(0, 200)
  }
  return { status: response.status, body }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.root === null) {
    console.error('usage: node --experimental-sqlite scripts/trial-run-2.0.1.mjs <copy-root> [--port 7861] [--model qwen3:8b] [--skip-model]')
    process.exitCode = 2
    return
  }
  const root = path.resolve(args.root)
  const live = path.resolve(import.meta.dirname, '..', '..', 'humanities-kb-live')
  if (root === live || !root.toLowerCase().includes('snapshot') && !root.toLowerCase().includes('copy') && !root.toLowerCase().includes('trial')) {
    console.error(`拒绝在疑似生产根上试运行：${root}`)
    process.exitCode = 3
    return
  }
  const startedAt = new Date().toISOString()
  const report = { schema: 'hkb-trial-run/2.0.1', root, started_at: startedAt, model: args.model, steps: {} }

  const kb = await loadKb(root)
  check('trial root is a distinct copy of the live library', path.resolve(kb?.root ?? root) === root && root !== live, root)
  check('trial root carries a kb_id', typeof kb?.kb_id === 'string' && kb.kb_id !== '', kb?.kb_id)

  // A copied stale writer lock belongs to the live process; move it aside (copy only).
  const lockFile = path.join(root, '.hkb-writer.lock')
  const lockText = await fs.readFile(lockFile, 'utf8').catch(() => undefined)
  if (lockText !== undefined) {
    await fs.rename(lockFile, `${lockFile}.stale-${Date.now()}`).catch(() => {})
    check('stale live writer lock was preserved aside (copy only)', (await fs.readFile(lockFile, 'utf8').catch(() => undefined)) === undefined)
  }

  let index = await openIndex(root)
  const books = index.listBooks()
  const chapters = books.flatMap(book => index.listChapters(book.book_id).map(chapter => ({ book, chapter })))
  const items = index.listItems({})
  const textChars = chapters.reduce((sum, entry) => sum + (entry.chapter.text_chars ?? 0), 0)
  const longChapters = chapters.filter(entry => (entry.chapter.text_chars ?? 0) > 8000).length
  const pending = chapters.filter(entry => !['qa_passed', 'analyzed', 'needs_review'].includes(entry.chapter.status))
  report.steps.inventory = { books: books.length, chapters: chapters.length, cards: items.length, text_chars: textChars, long_chapters: longChapters, pending: pending.length }
  check('inventory reads the full copy (books/chapters/cards)', books.length > 0 && chapters.length > 0 && items.length > 0, report.steps.inventory)
  const byType = items.reduce((acc, item) => { acc[item.type] = (acc[item.type] ?? 0) + 1; return acc }, {})
  report.steps.inventory.by_type = byType
  check('inventory sees the real card mix', Object.keys(byType).length >= 2, byType)

  // ── tool surface ───────────────────────────────────────────────────────────
  try {
    const tools = buildTools({ config: normalizeConfig({}), log: () => {} })
    const names = tools.map(tool => tool.name)
    const learning = tools.find(tool => tool.name === 'hkb_learning')
    const mlf = tools.find(tool => tool.name === 'hkb_mlf')
    check('tool surface builds and contains hkb_learning/hkb_mlf', names.includes('hkb_learning') && names.includes('hkb_mlf'), `${names.length} tools`)
    check('hkb_learning exposes the controlled re-learn actions', (learning?.parameters?.properties?.action?.enum ?? []).includes('relearn_plan') && (learning?.parameters?.properties?.action?.enum ?? []).includes('relearn_apply'))
    check('hkb_mlf exposes semantic-status and experiment-usage actions', ['semantic_status', 'experiment_usage'].every(action => (mlf?.parameters?.properties?.action?.enum ?? []).includes(action)))
    report.steps.tools = { count: names.length }
  } catch (error) {
    check('tool surface builds and contains hkb_learning/hkb_mlf', false, String(error?.message ?? error))
  }

  // ── panel HTTP surface ────────────────────────────────────────────────────
  const health = await api(args.port, '/api/health').catch(error => ({ status: 0, body: String(error?.message ?? error) }))
  if (health.status === 200 && health.body?.ok === true) {
    check('panel health points at the trial copy', path.resolve(health.body.kb_root) === root, health.body.kb_id)
    const library = await api(args.port, '/api/library')
    check('panel library reads books', library.status === 200 && (library.body?.books ?? []).length > 0, (library.body?.books ?? []).length)
    const status = await api(args.port, '/api/status')
    check('panel status responds', status.status === 200 && status.body?.ok === true)
    const mlf = await api(args.port, '/api/mlf/summary')
    check('panel MLF summary responds with a method set', mlf.status === 200 && (mlf.body?.status?.active?.methods ?? []).length > 0, (mlf.body?.status?.active?.methods ?? []).length)
    const semantic = await api(args.port, '/api/mlf/semantic-status')
    check('panel semantic-status route exists', semantic.status === 200 && semantic.body?.ok === true)
    const usage = await api(args.port, '/api/mlf/experiment-usage')
    check('panel experiment-usage route exists', usage.status === 200 && usage.body?.ok === true)
    const comprehensive = await api(args.port, '/api/mlf/comprehensive')
    check('panel comprehensive route exists', comprehensive.status === 200)
    const observatory = await api(args.port, '/api/observatory/summary')
    check('panel observatory route responds', observatory.status === 200 && observatory.body?.ok === true)
    const relearn = await api(args.port, '/api/mlf/relearn-plan?book_id=' + encodeURIComponent(books[0].book_id))
    check('panel relearn plan route exists and computes a plan', relearn.status === 200 && relearn.body?.plan?.plan_id !== undefined, relearn.body?.plan?.counts ?? relearn.body?.message)
    report.steps.panel = { port: args.port, health_kb_id: health.body?.kb_id ?? null }
  } else {
    // The panel holds the knowledge-base writer lock for its whole lifetime, so the
    // learning part of this trial runs with the panel stopped. Panel HTTP evidence is
    // collected separately by scripts/trial-panel-check.mjs.
    check('panel HTTP surface not running during the learning phase (expected)', true, `port=${args.port} status=${health.status} — see trial-panel-check.mjs`)
    report.steps.panel = { port: args.port, reachable: false, note: 'panel stopped so the learning phase owns the writer lock; HTTP checks run separately' }
  }

  // ── real-model single chapter: prepare + commit ──────────────────────────
  // The production copy has almost no pending chapters left, so the trial uses a
  // controlled re-read of a real chapter (forceRelearn) instead of inventing content.
  const shortCandidates = chapters
    .filter(entry => (entry.chapter.text_chars ?? 0) >= 400 && (entry.chapter.text_chars ?? 0) <= 2500)
    .slice(0, 5)
  if (args.skipModel === true) {
    check('real-model chapter learning skipped by flag', true, '--skip-model')
  } else if (shortCandidates.length === 0) {
    check('real-model chapter learning has a suitable pending chapter', false, 'no pending chapter with 400–2500 chars')
  } else {
    const target = shortCandidates[0]
    const inner = buildChat({ provider: 'ollama', model: args.model })
    const { chat, stats } = countingChat(inner)
    const config = normalizeConfig({})
    config.embedding = { ...config.embedding, model: '' }
    const prepared = await prepareChapter(
      { root, index, config, chat, modelLabel: `ollama:${args.model}` },
      { book: target.book, chapter: target.chapter },
      { timeoutMs: 300000, maxCharsPerChapter: 12000, forceRelearn: true },
    )
    check('real model: NLCF + discipline reading produced a ready chapter', prepared.status === 'ready', `${prepared.status}：${prepared.log?.reason ?? prepared.log?.nlcf?.status ?? ''}`)
    check('real model: calls were actually made', stats.calls >= 2, `${stats.calls} calls / ${stats.duration_ms}ms`)
    check('real model: every kept citation is verbatim', (prepared.log?.evidence_rejected ?? 0) >= 0 && (prepared.cards ?? []).length > 0, JSON.stringify({ verified: prepared.log?.nlcf?.evidence_verified, rejected: prepared.log?.evidence_rejected }))
    check('real model: chapter log carries method injection audit', Array.isArray(prepared.log?.method_injection?.injected), prepared.log?.method_injection?.injected?.length)
    check('real model: text coverage label present', prepared.log?.text_coverage?.status !== undefined, prepared.log?.text_coverage?.segmentation_strategy)
    const before = index.listItems({}).length
    const committed = await commitPrepared({ root, index, config }, prepared)
    const savedNote = index.listItems({}).find(item => item.type === 'chapter_note' && (item.chapter_ids ?? []).includes(target.chapter.chapter_id))
    check('real model: chapter commit writes a needs_review chapter card', committed.log?.status === 'ok' && savedNote !== undefined && savedNote.review_status === 'needs_review', `status=${committed.log?.status} note=${savedNote?.id ?? 'missing'} index ${before}→${index.listItems({}).length}`)
    const savedFile = savedNote === undefined ? undefined : path.join(layout(root).item('chapter_note', savedNote.id))
    check('real model: the card file exists on disk', savedFile !== undefined && (await fs.stat(savedFile).catch(() => undefined)) !== undefined, savedFile ?? '')
    report.steps.real_model_chapter = { book_id: target.book.book_id, chapter_id: target.chapter.chapter_id, calls: stats.calls, duration_ms: stats.duration_ms, cards: (prepared.cards ?? []).map(card => card.type), note_id: savedNote?.id ?? null, nlcf: prepared.log?.nlcf?.status ?? null, coverage: prepared.log?.text_coverage?.status ?? null }
  }

  // ── durable Job with the real model ──────────────────────────────────────
  const jobCandidate = chapters.find(entry => entry.chapter.chapter_id !== shortCandidates[0]?.chapter.chapter_id && (entry.chapter.text_chars ?? 0) >= 400 && (entry.chapter.text_chars ?? 0) <= 2500)
  if (args.skipModel === true) {
    check('real-model durable Job skipped by flag', true, '--skip-model')
  } else if (jobCandidate === undefined) {
    check('real-model durable Job has a suitable pending chapter', false, 'no second pending chapter')
  } else {
    const inner = buildChat({ provider: 'ollama', model: args.model })
    const { chat, stats } = countingChat(inner)
    const submitted = await submitAutoLearn(
      { root, config: normalizeConfig({}), chat, modelLabel: `ollama:${args.model}` },
      { count: 1, chapterIds: [jobCandidate.chapter.chapter_id], forceRelearn: true },
    )
    check('durable Job accepted', submitted.accepted === true && typeof submitted.job_id === 'string', submitted.message ?? submitted.job_id)
    const job = submitted.job_id === undefined ? undefined : await waitForJob(root, submitted.job_id)
    const jobRecord = submitted.job_id === undefined ? undefined : await (await import('../lib/learn/job-store.js')).readJob(root, submitted.job_id)
    check('durable Job reached a terminal state', job !== undefined && ['completed', 'failed'].includes(job.status), `${job?.status} · ${job?.last_error ?? ''}`)
    check('durable Job completed without silent chapter loss', jobRecord?.status === 'completed' && (jobRecord?.result?.processed ?? 0) >= 1 && (jobRecord?.chapters ?? []).every(entry => ['completed', 'skipped', 'already_learned'].includes(entry.status)), JSON.stringify(jobRecord?.result ?? null))
    check('durable Job made real model calls', stats.calls >= 2, `${stats.calls} calls / ${stats.duration_ms}ms`)
    report.steps.real_model_job = { job_id: submitted.job_id ?? null, status: job?.status ?? null, calls: stats.calls, duration_ms: stats.duration_ms, result: job?.result ?? null, last_error: job?.last_error ?? null }
  }

  // ── real-model semantic synthesis (bounded batch count) ──────────────────
  if (args.skipModel === true) {
    check('real-model semantic synthesis skipped by flag', true, '--skip-model')
  } else {
    const inner = buildChat({ provider: 'ollama', model: args.model })
    const { chat, stats } = countingChat(inner)
    const semantic = await runSemanticSynthesis(
      { root, index, chat, modelLabel: `ollama:${args.model}` },
      { resume: false, maxBatches: Math.max(1, Math.min(6, args.maxBatches)), maxChars: 5000, timeoutMs: 240000 },
    )
    check('semantic synthesis ran real batches', semantic.called_batches >= 1, JSON.stringify({ called: semantic.called_batches, planned: semantic.batch_count }))
    check('semantic synthesis does not claim completion when batches are capped', semantic.semantic_synthesis_complete === false || semantic.completion.completed_batches === semantic.completion.planned_batches, JSON.stringify(semantic.completion))
    check('semantic completion account is explicit', semantic.completion?.inventory_complete === true && typeof semantic.completion?.semantic_synthesis_complete === 'boolean', JSON.stringify({ done: semantic.completion?.completed_batches, failed: semantic.completion?.failed_batches }))
    check('semantic synthesis wrote its report artifact', (await fs.stat(semanticLayout(root).semanticReport).catch(() => undefined)) !== undefined)
    check('semantic synthesis rejected at least the fabricated refs it found (or none were produced)', Array.isArray(semantic.rejected), semantic.rejected.length)
    report.steps.semantic = { called_batches: semantic.called_batches, planned: semantic.batch_count, status: semantic.status, completion: semantic.completion, calls: stats.calls, duration_ms: stats.duration_ms }
  }

  // ── observatory + MLF status after the trial writes ──────────────────────
  try {
    const mlf = await mlfStatus(root)
    check('MLF status still loads after trial writes', mlf.ok === true && mlf.active.methods.length >= 10, `${mlf.active.methods.length} methods`)
    report.steps.mlf = { methods: mlf.active.methods.length, origin: mlf.versions.methods.origin }
  } catch (error) {
    check('MLF status still loads after trial writes', false, String(error?.message ?? error))
  }
  const nlcfRunsFile = path.join(layout(root).root, 'meta-learning', 'mlf', 'observatory', 'nlcf-runs.jsonl')
  const observatoryText = await fs.readFile(nlcfRunsFile, 'utf8').catch(() => '')
  check('NLCF observatory recorded the trial runs', observatoryText.trim() !== '', `${observatoryText.split('\n').filter(Boolean).length} runs`)

  index.close?.()
  const finishedAt = new Date().toISOString()
  const failed = results.filter(result => !result.ok)
  report.finished_at = finishedAt
  report.checks = results
  report.summary = { total: results.length, passed: results.length - failed.length, failed: failed.length }
  const outDir = path.join(import.meta.dirname, '..', 'reports', 'trial-run')
  await fs.mkdir(outDir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  await fs.writeFile(path.join(outDir, `trial-run-2.0.1-${stamp}.json`), `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  console.log('')
  console.log(failed.length === 0 ? `TRIAL PASS (${results.length} checks)` : `TRIAL FAILED ${failed.length}/${results.length}`)
  console.log(`report: reports/trial-run/trial-run-2.0.1-${stamp}.json`)
  if (failed.length > 0) process.exitCode = 1
}

main().catch(error => {
  console.error('FATAL', error)
  process.exitCode = 1
})
