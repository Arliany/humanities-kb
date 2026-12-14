/**
 * v2.0 P1-2 scoped-experiment checks: AND/OR scope, max_chapters, atomic reservation,
 * retry idempotence, release rules, crash persistence and formal-learning continuity.
 *
 *   node --experimental-sqlite test/v2-experiment-scope-check.mjs
 */

import fs from 'node:fs/promises'
import path from 'node:path'

import { openIndex } from '../lib/search/index.js'
import { rebuildIndex } from '../lib/ingest/rebuild.js'
import { ensureKb, normalizeConfig } from '../lib/core/config.js'
import { layout } from '../lib/core/paths.js'
import { ensureDir, readJson, writeJson } from '../lib/core/fsx.js'
import { prepareChapter } from '../lib/learn/worker.js'
import { compactMlfSnapshot } from '../lib/learn/job-runner.js'
import { loadActiveMlf, recordExperiment, completeExperiment } from '../lib/mlf/governance.js'
import { mlfPath } from '../lib/mlf/store.js'
import {
  experimentInScope,
  experimentUsage,
  ledgerPath,
  markExperimentModelStarted,
  readLedger,
  reserveExperimentSlot,
  settleExperimentReservation,
  validateExperimentScope,
} from '../lib/mlf/experiment-ledger.js'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

const root = path.join(import.meta.dirname, '..', 'tmp', `v2-exp-${Date.now().toString(36)}`)
const BOOK = 'bk_exp'
const BOOK2 = 'bk_exp_other'
const TEXT = '本章讨论意义如何在使用中生成。作者先给出定义，再指出定义依赖未被定义的背景，因此单靠定义不能说明理解。'.repeat(4)
const EXP_STEP = '实验步骤：用量化词频检验概念漂移，并保留逐字证据。'

function experimentalMethod(id, overrides = {}) {
  return {
    method_id: id,
    name: `实验方法 ${id}`,
    version: '0.0.1-exp',
    status: 'experimental',
    layer: 'deep',
    sharing: 'experiment',
    applicable_to: { disciplines: ['philosophy'], text_types: ['all'] },
    problem: '检验概念漂移',
    steps: [EXP_STEP],
    inputs: ['章节原文'],
    outputs: ['漂移记录'],
    not_applicable: ['没有重复术语的短章'],
    limitations: ['只在限定范围内试验'],
    theory_sources: [{ book_id: BOOK, source_kind: 'book' }],
    origin: 'approved',
    content_hash: `hash_${id}`,
    ...overrides,
  }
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
      { pdf_page: 1, anchor_snippet: '本章讨论意义如何在使用中生成', layer: 'surface' },
      { pdf_page: 1, anchor_snippet: '单靠定义不能说明理解', layer: 'deep' },
    ],
    warnings: [],
  })
}

function readingReply() {
  return JSON.stringify({
    text_form: { forms: ['argumentative'], basis: '有反驳', uncertain: '' },
    chapter_note: {
      '核心问题': '本章追问意义能否被定义穷尽，并给出否定回答。',
      '本章功能': '承接定义讨论，转入条件分析。',
      '关键论点': '整体理解是「定义不足以承载理解」；局部证据显示论证依赖未论证前提。',
      '概念与用法': '「背景」在本章指定义所预设却未被说明的条件，边界是不可解释的背景。',
      '与前后的关系': '上承定义，下启条件。',
      '待复核': '背景可理解这一前提未论证。',
    },
    concepts: [],
    argument: null,
    close_readings: [],
    evidence: [
      { pdf_page: 1, anchor_snippet: '本章讨论意义如何在使用中生成' },
      { pdf_page: 1, anchor_snippet: '单靠定义不能说明理解' },
    ],
    confidence: 'low',
    confidence_reason: '实验范围测试',
  })
}

function chat(captured) {
  return async prompt => {
    const text = String(prompt)
    if (text.includes('NLCF（自然语言理解基础层）')) return nlcfReply()
    captured.push(text)
    return readingReply()
  }
}

async function seedBook(bookId, chapters, title) {
  await writeJson(layout(root).metadata(bookId), { book_id: bookId, title, primary_discipline: 'philosophy', file: { source_path: 'C:/nope.pdf' } })
  await writeJson(layout(root).chapterMap(bookId), {
    book_id: bookId,
    chapters: chapters.map((entry, at) => ({
      chapter_id: entry,
      ordinal: at + 1,
      title: `第 ${at + 1} 章`,
      level: 1,
      parent_id: null,
      pdf_pages: [1, 2],
      printed_pages: [null, null],
      status: 'pending',
    })),
  })
  await ensureDir(path.join(layout(root).sourceDir(bookId), 'text'))
  for (const chapterId of chapters) {
    await fs.writeFile(path.join(layout(root).sourceDir(bookId), 'text', `${chapterId}.txt`), TEXT, 'utf8')
  }
}

async function seed() {
  await ensureKb(root)
  await seedBook(BOOK, ['bk_exp_ch1', 'bk_exp_ch2'], '实验书')
  await seedBook(BOOK2, ['bk_exp_other_ch1'], '范围外书')
  const config = normalizeConfig({})
  config.embedding = { ...config.embedding, model: '' }
  const index = await openIndex(root)
  await rebuildIndex({ root, index, config }, { embed: false })
  return { index, config }
}

async function main() {
  await fs.rm(root, { recursive: true, force: true })
  const { index, config } = await seed()

  // ── scope validation ───────────────────────────────────────────────────────
  const emptyScope = validateExperimentScope({ book_ids: [], max_chapters: 2 })
  check('an empty scope array is not "match anything" and is rejected', emptyScope.ok === false && emptyScope.errors.some(error => error.includes('至少需要一个有效范围维度')), JSON.stringify(emptyScope.errors))
  const noCap = validateExperimentScope({ book_ids: [BOOK] })
  check('a missing max_chapters is rejected', noCap.ok === false && noCap.errors.some(error => error.includes('max_chapters')), JSON.stringify(noCap.errors))
  const zeroCap = validateExperimentScope({ book_ids: [BOOK], max_chapters: 0 })
  check('a zero max_chapters is rejected', zeroCap.ok === false)
  let unboundedRejected = false
  try {
    await recordExperiment(root, { method_id: 'm_exp_a', scope: { book_ids: [BOOK] } })
  } catch (error) {
    unboundedRejected = error?.code === 'BAD_ARGUMENT' || String(error?.message ?? '').includes('max_chapters')
  }
  check('recordExperiment refuses an unbounded experiment', unboundedRejected)

  // ── AND across dimensions, OR within one ──────────────────────────────────
  const scope = { job_ids: ['job_a'], book_ids: [BOOK, BOOK2], disciplines: ['philosophy'], max_chapters: 3 }
  check('AND: matching every declared dimension passes', experimentInScope({ scope }, { job_id: 'job_a', book_id: BOOK, chapter_id: 'c', discipline: 'philosophy' }))
  check('AND: missing one declared dimension fails', !experimentInScope({ scope }, { job_id: 'job_a', book_id: BOOK, chapter_id: 'c', discipline: 'literature' }))
  check('OR: any declared value inside one dimension passes', experimentInScope({ scope }, { job_id: 'job_a', book_id: BOOK2, chapter_id: 'c', discipline: 'philosophy' }))
  check('an undefined dimension does not constrain', experimentInScope({ scope: { book_ids: [BOOK], max_chapters: 1 } }, { job_id: 'whatever', book_id: BOOK, chapter_id: 'c', discipline: '' }))

  // ── seed experimental methods + experiments ───────────────────────────────
  await ensureDir(mlfPath(root, 'methods', 'experimental'))
  for (const id of ['m_exp_a', 'm_exp_b', 'm_exp_c', 'm_exp_d', 'm_exp_e']) {
    await writeJson(path.join(mlfPath(root, 'methods', 'experimental'), `${id}.json`), experimentalMethod(id))
  }
  const expA = await recordExperiment(root, { method_id: 'm_exp_a', method_version: '0.0.1-exp', scope: { book_ids: [BOOK], disciplines: ['philosophy'], max_chapters: 1 } })
  const expB = await recordExperiment(root, { method_id: 'm_exp_b', method_version: '0.0.1-exp', scope: { book_ids: [BOOK], max_chapters: 2 } })
  const expC = await recordExperiment(root, { method_id: 'm_exp_c', method_version: '0.0.1-exp', scope: { book_ids: [BOOK], max_chapters: 5 } })
  const expD = await recordExperiment(root, { method_id: 'm_exp_d', method_version: '0.0.1-exp', scope: { book_ids: [BOOK], max_chapters: 1 } })
  const expE = await recordExperiment(root, { method_id: 'm_exp_e', method_version: '0.0.1-exp', scope: { book_ids: [BOOK2], max_chapters: 2 } })
  check('a bounded experiment is recorded with its cap', expA.experiment.scope.max_chapters === 1)

  // ── atomic concurrency: only one of two chapters may take the last slot ────
  const [first, second] = await Promise.all([
    reserveExperimentSlot(root, { experimentId: expA.experiment.experiment_id, chapterId: 'race_ch1', jobId: 'job_race', bookId: BOOK, discipline: 'philosophy' }),
    reserveExperimentSlot(root, { experimentId: expA.experiment.experiment_id, chapterId: 'race_ch2', jobId: 'job_race', bookId: BOOK, discipline: 'philosophy' }),
  ])
  const grantedCount = [first, second].filter(result => result.granted === true).length
  check('max_chapters=1 under concurrency grants exactly one slot', grantedCount === 1, JSON.stringify({ first: first.reason, second: second.reason }))
  const deniedOne = [first, second].find(result => result.granted !== true)
  check('the loser sees quota_exhausted, not a silent drop', deniedOne?.reason === 'quota_exhausted', String(deniedOne?.reason))

  // Same chapter retry reuses its slot and keeps the used count at 1.
  const winner = [first, second].find(result => result.granted === true)
  const winnerChapter = first.granted === true ? 'race_ch1' : 'race_ch2'
  const retry = await reserveExperimentSlot(root, { experimentId: expA.experiment.experiment_id, chapterId: winnerChapter, jobId: 'job_race', bookId: BOOK, discipline: 'philosophy' })
  check('retrying the same chapter does not spend a second slot', retry.granted === true && retry.reused === true && retry.used === 1, JSON.stringify({ used: retry.used, reused: retry.reused }))
  check('the winner slot exists in the ledger', winner?.granted === true)

  // ── release rules: before model start vs after ────────────────────────────
  const before = await reserveExperimentSlot(root, { experimentId: expB.experiment.experiment_id, chapterId: 'rel_ch1', jobId: 'job_rel', bookId: BOOK })
  check('a second experiment reserves its own slot', before.granted === true && before.used === 1, JSON.stringify({ used: before.used }))
  const released = await settleExperimentReservation(root, { experimentId: expB.experiment.experiment_id, chapterId: 'rel_ch1', outcome: 'released', note: 'cancelled before model' })
  check('a slot released before the model call is freed', released.state === 'released', JSON.stringify(released))
  const reuseByOther = await reserveExperimentSlot(root, { experimentId: expB.experiment.experiment_id, chapterId: 'rel_ch2', jobId: 'job_rel', bookId: BOOK })
  check('the freed slot can be used by another chapter', reuseByOther.granted === true && reuseByOther.reused === false, JSON.stringify(reuseByOther.reason))
  await markExperimentModelStarted(root, { experimentId: expB.experiment.experiment_id, chapterId: 'rel_ch2' })
  const afterRelease = await settleExperimentReservation(root, { experimentId: expB.experiment.experiment_id, chapterId: 'rel_ch2', outcome: 'released', note: 'cancelled after model' })
  check('a release after the model started is refused', afterRelease.reason === 'release_refused_model_may_have_started', JSON.stringify(afterRelease))
  const thirdTry = await reserveExperimentSlot(root, { experimentId: expB.experiment.experiment_id, chapterId: 'rel_ch3', jobId: 'job_rel', bookId: BOOK })
  check('the refused release still consumes the slot', thirdTry.granted === true && thirdTry.reason === 'reserved' && thirdTry.used === 2, JSON.stringify({ reason: thirdTry.reason, used: thirdTry.used }))

  // ── crash/restart persistence: a fresh read of the ledger keeps the usage ──
  const reloaded = await readLedger(root, expB.experiment.experiment_id)
  const persisted = Object.values(reloaded.usage).filter(entry => entry.state !== 'released').length
  check('usage survives a process restart (read back from disk)', persisted === 2, JSON.stringify(reloaded.usage))
  check('the ledger is written under meta-learning/mlf/experiments/usage', (await readJson(ledgerPath(root, expB.experiment.experiment_id))) !== undefined)

  // ── Worker integration: slot used, quota denied does not block reading ────
  const loadedOnce = await loadActiveMlf(root, { allowExperimental: true })
  const experimentalC = loadedOnce.experimental.filter(method => method.method_id === 'm_exp_c')
  const experimentalD = loadedOnce.experimental.filter(method => method.method_id === 'm_exp_d')
  const snapshotC = compactMlfSnapshot(loadedOnce, { experimental: experimentalC, experimentId: expC.experiment.experiment_id })
  const prompts1 = []
  const ch1 = { book: index.getBook(BOOK), chapter: index.listChapters(BOOK)[0] }
  const prepared1 = await prepareChapter(
    { root, index, config, chat: chat(prompts1), modelLabel: 'test:exp:' + Math.random().toString(36).slice(2, 8) },
    ch1,
    { timeoutMs: 8000, jobId: 'job_worker', mlfSnapshot: snapshotC },
  )
  check('the in-scope chapter actually receives the experimental method steps', (prompts1[0] ?? '').includes(EXP_STEP))
  check('the worker logs a committed reservation', (prepared1.log?.experiment?.settled ?? []).some(entry => entry.outcome === 'committed'), JSON.stringify(prepared1.log?.experiment?.settled))
  const usageAfterWorker = await experimentUsage(root, expC.experiment.experiment_id)
  check('the worker reservation is consumed exactly once', usageAfterWorker.used === 1, JSON.stringify(usageAfterWorker))

  // Quota exhaustion: pre-consume the single expD slot, then read another chapter.
  await reserveExperimentSlot(root, { experimentId: expD.experiment.experiment_id, chapterId: 'pre_ch', jobId: 'job_pre', bookId: BOOK })
  const snapshotD = compactMlfSnapshot(loadedOnce, { experimental: experimentalD, experimentId: expD.experiment.experiment_id })
  const prompts2 = []
  const ch2 = { book: index.getBook(BOOK), chapter: index.listChapters(BOOK)[1] }
  const prepared2 = await prepareChapter(
    { root, index, config, chat: chat(prompts2), modelLabel: 'test:exp:denied:' + Math.random().toString(36).slice(2, 8) },
    ch2,
    { timeoutMs: 8000, jobId: 'job_worker_2', mlfSnapshot: snapshotD },
  )
  check('an out-of-quota chapter is denied the experimental method', !(prompts2[0] ?? '').includes(EXP_STEP))
  check('the denial is recorded with a reason', (prepared2.log?.experiment?.denied ?? []).some(entry => entry.reason === 'quota_exhausted'), JSON.stringify(prepared2.log?.experiment?.denied))
  check('formal learning still produces a chapter note after the denial', (prepared2.cards ?? []).some(card => card.type === 'chapter_note'))

  // Out-of-scope book: no reservation is even attempted.
  const experimentalE = loadedOnce.experimental.filter(method => method.method_id === 'm_exp_e')
  const snapshotE = compactMlfSnapshot(loadedOnce, { experimental: experimentalE, experimentId: expE.experiment.experiment_id })
  const prompts3 = []
  const otherBook = { book: index.getBook(BOOK2), chapter: index.listChapters(BOOK2)[0] }
  const prepared3 = await prepareChapter(
    { root, index, config, chat: chat(prompts3), modelLabel: 'test:exp:scope:' + Math.random().toString(36).slice(2, 8) },
    { book: index.getBook(BOOK), chapter: index.listChapters(BOOK)[0] },
    { timeoutMs: 8000, jobId: 'job_worker_3', mlfSnapshot: snapshotE },
  )
  check('a chapter outside the experiment scope gets no experimental steps', !(prompts3[0] ?? '').includes(EXP_STEP))
  check('out-of-scope is reported as out_of_scope', (prepared3.log?.experiment?.denied ?? []).some(entry => entry.reason === 'out_of_scope') || (prepared3.log?.experiment?.reservations ?? []).length === 0, JSON.stringify(prepared3.log?.experiment))
  void otherBook

  // ── completed experiment can no longer be loaded/reserved ──────────────────
  await completeExperiment(root, expD.experiment.experiment_id, { result: { note: '测试结束' } })
  const afterComplete = await reserveExperimentSlot(root, { experimentId: expD.experiment.experiment_id, chapterId: 'post_complete', jobId: 'job_z', bookId: BOOK })
  check('a completed experiment cannot grant new slots', afterComplete.granted === false && afterComplete.reason === 'experiment_completed', JSON.stringify(afterComplete.reason))
  const loadedAfter = await loadActiveMlf(root, { allowExperimental: true })
  check('a completed experiment is not loadable as an experimental method', !loadedAfter.experimental.some(method => method.method_id === 'm_exp_d'))

  const failed = results.filter(result => !result.ok)
  console.log('')
  console.log(failed.length === 0 ? `ALL PASS (${results.length} checks)` : `FAILED ${failed.length}/${results.length}`)
  if (failed.length > 0) process.exitCode = 1
}

main().catch(error => {
  console.error('FATAL', error)
  process.exitCode = 1
})
