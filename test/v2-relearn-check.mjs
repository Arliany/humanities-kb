/**
 * v2.0 P2-5 controlled re-review checks.
 *
 * What this proves:
 *  1. a re-learn plan needs at least one real filter (no accidental full-library re-run);
 *  2. the plan reports chapter/job/model-call estimates before anything runs;
 *  3. applying a plan requires the exact confirmation token;
 *  4. forcing a re-read bypasses the fingerprint duplicate gate, writes an additional
 *     card, and keeps the old one (no overwrite, no deletion);
 *  5. nothing is triggered implicitly: a pending-only run does not re-read analyzed
 *     chapters.
 *
 *   node --experimental-sqlite test/v2-relearn-check.mjs
 */

import fs from 'node:fs/promises'
import path from 'node:path'

import { openIndex } from '../lib/search/index.js'
import { rebuildIndex } from '../lib/ingest/rebuild.js'
import { ensureKb, normalizeConfig } from '../lib/core/config.js'
import { layout } from '../lib/core/paths.js'
import { ensureDir, appendJsonl, writeJson } from '../lib/core/fsx.js'
import { prepareChapter, commitPrepared } from '../lib/learn/worker.js'
import { buildRelearnPlan, saveRelearnPlan, applyRelearnPlan } from '../lib/learn/relearn.js'
import * as store from '../lib/learn/job-store.js'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

const root = path.join(import.meta.dirname, '..', 'tmp', `v2-relearn-${Date.now().toString(36)}`)
const BOOK = 'bk_rl'
const CHAPTER = 'bk_rl_ch1'

const CHAPTER_TEXT = [
  '本章讨论意义如何在语境中生成。作者先给出一个定义，再指出定义依赖未被定义的背景，因此单靠定义不能说明理解。',
  '因此，如果定义依赖背景，那么把理解等同于定义就会循环。作者进一步指出，这种循环不是缺陷，而是理解的条件。',
  '不过，这个论证依赖一个未加论证的前提：背景本身必须可被理解。作者没有回应这个反驳，只留下一个注释。',
].join('\n').repeat(3)

const NOTE = {
  '核心问题': '本章追问意义能否被定义穷尽，并给出否定回答。',
  '本章功能': '承接定义讨论，转入解释学循环的条件分析。',
  '关键论点': '整体理解是「定义不足以承载理解」；局部证据显示论证依赖未论证前提，故修正为条件性结论。',
  '概念与用法': '「解释学循环」在本章是理解的条件而非缺陷，边界是无法解释不可理解的背景。',
  '与前后的关系': '上承定义的限度，下启背景条件的追问。',
  '待复核': '「背景可理解」这一前提仍未论证，需要回查其他章节。',
}

function nlcfReply() {
  return JSON.stringify({
    contract_version: 'nlcf-output/1.0',
    nlcf_version: 'nlcf/2.0.0',
    tlcm_version: 'tlcm/1.0.0',
    status: 'complete',
    layers: {
      surface: { status: 'success', summary: '有定义与条件句。', observations: [] },
      deep: { status: 'success', summary: '有未论证前提。', alternative_analyses: [] },
      pragmatic: { status: 'success', summary: '提出反驳。', function_hypotheses: [] },
    },
    ambiguities: [],
    uncertainties: [],
    evidence_refs: [
      { pdf_page: 1, anchor_snippet: '任何定义都预设了一个未被定义的背景', layer: 'surface' },
      { pdf_page: 1, anchor_snippet: '这种循环不是缺陷', layer: 'deep' },
    ],
    warnings: [],
  })
}

function readingReply() {
  return JSON.stringify({
    text_form: { forms: ['argumentative'], basis: '有反驳', uncertain: '' },
    chapter_note: NOTE,
    concepts: [],
    argument: null,
    close_readings: [],
    evidence: [
      { pdf_page: 1, anchor_snippet: '任何定义都预设了一个未被定义的背景' },
      { pdf_page: 1, anchor_snippet: '这种循环不是缺陷' },
    ],
    confidence: 'low',
    confidence_reason: '复核测试',
  })
}

function chat() {
  return async prompt => (String(prompt).includes('NLCF（自然语言理解基础层）') ? nlcfReply() : readingReply())
}

async function seed() {
  await ensureKb(root)
  await writeJson(layout(root).metadata(BOOK), { book_id: BOOK, title: '复核测试书', primary_discipline: 'philosophy', file: { source_path: 'C:/nope.pdf' } })
  await writeJson(layout(root).chapterMap(BOOK), {
    book_id: BOOK,
    chapters: [{ chapter_id: CHAPTER, ordinal: 1, title: '第一章 理解', level: 1, parent_id: null, pdf_pages: [1, 4], printed_pages: [null, null], status: 'pending' }],
  })
  await ensureDir(path.join(layout(root).sourceDir(BOOK), 'text'))
  await fs.writeFile(path.join(layout(root).sourceDir(BOOK), 'text', `${CHAPTER}.txt`), CHAPTER_TEXT, 'utf8')
  const config = normalizeConfig({})
  config.embedding = { ...config.embedding, model: '' }
  const index = await openIndex(root)
  await rebuildIndex({ root, index, config }, { embed: false })
  return { index, config }
}

async function waitForJob(jobId, timeoutMs = 20000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const job = await store.readJob(root, jobId).catch(() => undefined)
    if (job !== undefined && ['completed', 'failed', 'cancelled'].includes(job.status)) return job
    await new Promise(resolve => setTimeout(resolve, 200))
  }
  return await store.readJob(root, jobId).catch(() => undefined)
}

async function main() {
  await fs.rm(root, { recursive: true, force: true })
  const { index, config } = await seed()
  const target = { book: index.getBook(BOOK), chapter: index.listChapters(BOOK)[0] }

  // First learning pass: one card, chapter analyzed.
  const first = await prepareChapter({ root, index, config, chat: chat(), modelLabel: 'test:relearn:1' }, target, { timeoutMs: 8000 })
  const firstCommit = await commitPrepared({ root, index, config }, first)
  check('the first learning pass writes a card', firstCommit.log?.status === 'ok' && index.listItems({}).filter(item => item.type === 'chapter_note').length === 1)
  await appendJsonl(path.join(layout(root).root, 'learning-state', 'auto-learn.jsonl'), {
    book_id: BOOK,
    chapter_id: CHAPTER,
    title: '第一章 理解',
    at: new Date().toISOString(),
    model: 'test:relearn:1',
    status: 'ok',
    nlcf: { status: 'complete' },
    mlf_versions: { methods: { version: 'v2.0.0-baseline' } },
    text_coverage: { status: 'complete' },
  })

  // ── plan requires a filter and reports real estimates ─────────────────────
  const noFilter = await buildRelearnPlan({ root, index }, {})
  check('a plan without filters is refused (no accidental full-library re-run)', noFilter.ok === false && noFilter.code === 'FILTER_REQUIRED')
  const byBook = await buildRelearnPlan({ root, index }, { book_id: BOOK })
  check('a filtered plan lists the real chapter', byBook.ok === true && byBook.plan.counts.chapters === 1 && byBook.plan.chapters[0].chapter_id === CHAPTER, JSON.stringify(byBook.plan?.counts))
  check('the plan reports jobs and estimated model calls before running', byBook.plan.counts.jobs === 1 && byBook.plan.counts.estimated_calls >= 2, JSON.stringify(byBook.plan.counts))
  check('the plan carries an explicit confirmation token', byBook.plan.confirmation === `relearn:${byBook.plan.plan_id}`)
  const byMissing = await buildRelearnPlan({ root, index }, { book_id: BOOK, nlcf_status: 'unavailable' })
  check('a filter that matches nothing yields an empty plan, not an error', byMissing.ok === true && byMissing.plan.counts.chapters === 0)
  await saveRelearnPlan(root, byBook.plan)

  // ── apply requires the exact confirmation ─────────────────────────────────
  const wrong = await applyRelearnPlan({ root, config, index, chat: chat(), modelLabel: 'test:relearn:2' }, { planId: byBook.plan.plan_id, confirmation: 'relearn:wrong' })
  check('applying without the exact confirmation is refused', wrong.ok === false && wrong.code === 'CONFIRMATION_REQUIRED')
  const applied = await applyRelearnPlan({ root, config, index, chat: chat(), modelLabel: 'test:relearn:2' }, { planId: byBook.plan.plan_id, confirmation: byBook.plan.confirmation })
  check('applying with the confirmation starts one controlled job', applied.ok === true && typeof applied.job_id === 'string', JSON.stringify(applied.message ?? applied))
  const job = await waitForJob(applied.job_id)
  check('the controlled re-review job completes', job?.status === 'completed', JSON.stringify({ status: job?.status, error: job?.last_error }))

  // Refresh the index copy after the background job wrote cards.
  index.close?.()
  const reopened = await openIndex(root)
  const notes = reopened.listItems({}).filter(item => item.type === 'chapter_note')
  check('the re-review writes an additional card instead of overwriting the old one', notes.length === 2, JSON.stringify(notes.map(item => item.title)))
  const newCard = notes.find(item => (item.tags ?? []).includes('relearn:forced'))
  check('the new card is tagged with the plan', newCard !== undefined && (newCard.tags ?? []).includes(`relearn-plan:${byBook.plan.plan_id}`), JSON.stringify(newCard?.tags))
  check('the old card is still present', notes.some(item => !(item.tags ?? []).includes('relearn:forced')))
  const appliedPlan = await import('../lib/learn/relearn.js').then(module => module.readRelearnPlan(root, byBook.plan.plan_id))
  check('the plan records that it was applied', typeof appliedPlan?.applied_at === 'string' && appliedPlan?.job_id === applied.job_id)

  // ── nothing implicit: a pending-only run does not re-read analyzed chapters ─
  const { submitAutoLearn } = await import('../lib/learn/job-runner.js')
  const pending = await submitAutoLearn({ root, config, chat: chat(), modelLabel: 'test:relearn:3' }, { count: 1 })
  check('a normal run finds nothing pending after the chapter was analyzed', pending.accepted === true && pending.planned.length === 0, JSON.stringify(pending.planned))

  reopened.close?.()
  const failed = results.filter(result => !result.ok)
  console.log('')
  console.log(failed.length === 0 ? `ALL PASS (${results.length} checks)` : `FAILED ${failed.length}/${results.length}`)
  if (failed.length > 0) process.exitCode = 1
}

main().catch(error => {
  console.error('FATAL', error)
  process.exitCode = 1
})
