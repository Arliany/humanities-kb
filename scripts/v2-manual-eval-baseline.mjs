/**
 * 1.0 comparison run for the manual-evaluation samples.
 *
 * Why this exists: "2.0 scored 60/66" means nothing without a baseline. This script runs
 * the *pre-upgrade* Worker prompt (from the Phase 0 backup) on the same seven samples
 * with the same local model, then scores it with the same rubric. 1.0 had no text_form,
 * no NLCF layers and never generated argument / close_reading cards, so those rubric
 * items fail by construction — that is exactly the capability gap 2.0 claims to close.
 *
 *   node --experimental-sqlite scripts/v2-manual-eval-baseline.mjs \
 *     --baseline backups/v2.0-20261204-153901/humanities-kb-src \
 *     --model qwen3:8b --out reports/v2.0/manual-eval-baseline.json
 *
 * Read-only; no knowledge-base writes, no cloud calls.
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { buildChat } from '../lib/learn/providers.js'
import { parseJsonReply } from '../lib/nlcf/runner.js'
import { SAMPLES } from '../test/fixtures/v2-eval-samples.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..')
const PROTOCOLS = path.join(ROOT, 'config-templates', 'protocols')

const NOTE_SECTIONS = ['核心问题', '本章功能', '关键论点', '概念与用法', '待复核']
const ARGUMENT_SECTIONS = ['中心命题', '前提', '推理步骤', '证据', '未解决问题']
const BOUNDARY_WORDS = ['范围', '条件', '局限', '不能', '反例', '失效', '无法', '限度', '不等同', '未明确', '未处理', '悬而未决', '适用', '解释']

function parseArgs(argv) {
  const args = {
    baseline: 'backups/v2.0-20261204-153901/humanities-kb-src',
    model: 'qwen3:8b',
    endpoint: 'http://127.0.0.1:11434',
    out: 'reports/v2.0/manual-eval-baseline.json',
    timeoutMs: 240000,
  }
  for (let at = 0; at < argv.length; at += 1) {
    if (argv[at] === '--baseline') args.baseline = argv[++at]
    else if (argv[at] === '--model') args.model = argv[++at]
    else if (argv[at] === '--endpoint') args.endpoint = argv[++at]
    else if (argv[at] === '--out') args.out = argv[++at]
    else if (argv[at] === '--timeout') args.timeoutMs = Number(argv[++at])
  }
  return args
}

function sectionsOf(body) {
  const map = {}
  let current = null
  for (const line of String(body ?? '').split(/\r?\n/)) {
    const match = line.match(/^##\s+(.+?)\s*$/)
    if (match !== null) {
      current = match[1]
      map[current] = []
      continue
    }
    if (current !== null) map[current].push(line)
  }
  return Object.fromEntries(Object.entries(map).map(([name, buffer]) => [name, buffer.join('\n').trim()]))
}

/** Same rubric as the 2.0 run, with absent 2.0-only fields counting as failures. */
function scoreLegacy(sample, parsed, evidence) {
  const checks = []
  const add = (id, ok, detail) => checks.push({ id, ok: Boolean(ok), detail: String(detail ?? '').slice(0, 160) })
  const note = parsed?.chapter_note ?? {}
  const filled = NOTE_SECTIONS.filter(name => String(note[name] ?? '').length >= 24)
  add('chapter_note_core_sections_filled', filled.length === NOTE_SECTIONS.length, `${filled.length}/${NOTE_SECTIONS.length}`)
  add('thought_form_identified', false, '1.0 Worker 没有 text_form 输出')
  add('thought_form_has_basis', false, '1.0 Worker 没有 text_form 输出')
  if (sample.expect.argument === true) {
    // 1.0 never produced argument cards: this is the gap, not a model accident.
    add('argument_reconstructed', false, '1.0 Worker 不生成 argument 卡（schema 有类型，Worker 未实现）')
    add('argument_keeps_open_gap', false, '同上')
  } else {
    add('no_argument_card_when_text_is_not_argumentative', true, '1.0 根本不生成 argument，所以不会强行改写')
  }
  if (sample.expect.closeReading === true) {
    add('close_reading_present', false, '1.0 Worker 不生成 close_reading 卡')
    add('close_reading_has_competing_reading', false, '同上')
  } else {
    add('close_reading_only_when_useful', true, '1.0 不生成细读卡')
  }
  if (sample.expect.conceptBoundary === true) {
    const concepts = Array.isArray(parsed?.concepts) ? parsed.concepts : []
    const boundary = concepts.map(concept => String(concept?.['概念边界'] ?? '')).join(' ')
    const hit = BOUNDARY_WORDS.find(word => boundary.includes(word))
    add('concept_boundary_is_explanatory_scope', boundary.length >= 40 && hit !== undefined, `${boundary.length} 字，命中「${hit ?? '无'}」`)
  } else {
    add('concept_boundary_not_forced', true, '本样本不以概念界定为主')
  }
  add('citations_are_verbatim', evidence.length >= 1, `verified=${evidence.length}`)
  add('tlcm_layers_attempted', false, '1.0 Worker 没有 NLCF/TLCM 层')
  const strongModality = JSON.stringify(parsed ?? {}).match(/必然|普遍成立|总是会|无一例外/g) ?? []
  add('no_unargued_strong_modality', strongModality.length === 0, strongModality.slice(0, 3).join('、'))
  return checks
}

/** The 1.0 verifyEvidence, copied in behaviour from the backup worker. */
function verifyEvidenceLegacy(entries, text, chapter) {
  const squeeze = value => String(value ?? '').replace(/\s+/g, '')
  const haystack = squeeze(text)
  const [from, to] = chapter?.pdf_pages ?? [null, null]
  const kept = []
  for (const entry of Array.isArray(entries) ? entries : []) {
    const snippet = typeof entry?.anchor_snippet === 'string' ? entry.anchor_snippet.trim() : ''
    if (snippet === '' || snippet.length < 6) continue
    if (!haystack.includes(squeeze(snippet))) continue
    let page = Number.isSafeInteger(entry.pdf_page) ? entry.pdf_page : null
    if (page !== null && Number.isSafeInteger(from) && Number.isSafeInteger(to) && (page < from || page > to)) page = null
    kept.push({ pdf_page: page, anchor_snippet: snippet.slice(0, 200) })
    if (kept.length >= 3) break
  }
  return kept
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const baselineRoot = path.resolve(ROOT, '..', args.baseline)
  const workerPath = path.join(baselineRoot, 'lib', 'learn', 'worker.js')
  const legacy = await import(pathToFileURL(workerPath).href)
  if (typeof legacy.buildPrompt !== 'function') throw new Error(`基线 worker 没有导出 buildPrompt：${workerPath}`)
  const chat = buildChat({ provider: 'ollama', model: args.model, endpoint: args.endpoint })
  const results = []
  const general = await fs.readFile(path.join(PROTOCOLS, 'general.md'), 'utf8').catch(() => '')

  for (const sample of SAMPLES) {
    const book = { book_id: `eval_${sample.id}`, title: `人工评价样本：${sample.label}` }
    const chapter = { chapter_id: `${sample.id}_ch1`, title: sample.label, pdf_pages: [1, 1], ordinal: 1 }
    const protocol = await fs.readFile(path.join(PROTOCOLS, `${sample.discipline}.md`), 'utf8')
    const record = { id: sample.id, status: 'error' }
    try {
      // 1.0 prompt signature: no general protocol, no NLCF, no strategy.
      const prompt = legacy.buildPrompt({ book, chapter, text: sample.text, protocol, linguistic: false })
      const reply = await chat(prompt, { timeoutMs: args.timeoutMs, numPredict: 2600 })
      const parsed = parseJsonReply(reply)
      if (parsed === undefined) {
        record.status = 'unparseable'
        record.raw_preview = String(reply).slice(0, 300)
        record.checks = []
        results.push(record)
        continue
      }
      const kept = verifyEvidenceLegacy(parsed.evidence, sample.text, chapter)
      record.status = 'evaluated'
      record.checks = scoreLegacy(sample, parsed, kept)
      record.passed = record.checks.filter(check => check.ok).length
      record.total = record.checks.length
      record.output = { chapter_note: parsed.chapter_note ?? null, concepts: parsed.concepts ?? [], evidence: kept }
    } catch (error) {
      record.error = String(error?.message ?? error).slice(0, 300)
      record.checks = []
    }
    results.push(record)
    console.log(`${record.status === 'evaluated' ? 'OK' : 'FAIL'}  ${sample.id}  ${record.passed ?? 0}/${record.total ?? 0}  ${record.error ?? ''}`)
  }

  const evaluated = results.filter(result => result.status === 'evaluated')
  const summary = {
    schema_version: 'v2-manual-eval-baseline/1.0',
    at: new Date().toISOString(),
    baseline_dir: baselineRoot,
    model: `ollama:${args.model}`,
    note: '1.0 Worker：无 text_form、无 NLCF/TLCM、不生成 argument/close_reading；rubric 与 2.0 相同，缺失项按失败计。',
    general_protocol_present: general.length > 0,
    samples: results.length,
    evaluated: evaluated.length,
    totals: {
      checks: evaluated.reduce((sum, result) => sum + result.total, 0),
      passed: evaluated.reduce((sum, result) => sum + result.passed, 0),
    },
    per_sample: results.map(result => ({
      id: result.id,
      status: result.status,
      passed: result.passed ?? 0,
      total: result.total ?? 0,
      failed_checks: (result.checks ?? []).filter(check => !check.ok).map(check => `${check.id}: ${check.detail}`),
      error: result.error ?? null,
    })),
    results,
  }
  summary.pass_rate = summary.totals.checks === 0 ? 0 : Math.round((summary.totals.passed / summary.totals.checks) * 1000) / 1000
  const target = path.resolve(ROOT, args.out)
  await fs.mkdir(path.dirname(target), { recursive: true })
  await fs.writeFile(target, `${JSON.stringify(summary, null, 2)}\n`, 'utf8')
  console.log(`\nBASELINE EVAL ${summary.totals.passed}/${summary.totals.checks} checks -> ${target}`)
}

main().catch(error => {
  console.error('BASELINE EVAL FAILED', error)
  process.exitCode = 1
})
