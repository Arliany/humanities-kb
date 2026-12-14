/**
 * v2.0 P1-4 long-chapter coverage checks.
 *
 * What this proves:
 *  1. a short chapter keeps the single-call path (no extra passage calls);
 *  2. a long chapter is segmented, and the first / middle / last third all reach the
 *     model through real passage prompts — no `slice(0, max)` prefix truncation;
 *  3. coverage is proved from contiguous offsets: processed chars == total chars and no
 *     unexplained range;
 *  4. the final result is a chapter-level card set; passage analysis is not written as
 *     paragraph cards;
 *  5. a checkpoint makes a resumed chapter skip finished passages and only redo the
 *     rest;
 *  6. a failed passage makes coverage `partial`, tags the cards, and the note says the
 *     chapter was not fully read;
 *  7. the temporary checkpoint is removed after a successful commit.
 *
 *   node --experimental-sqlite test/v2-long-chapter-check.mjs
 */

import fs from 'node:fs/promises'
import path from 'node:path'

import { openIndex } from '../lib/search/index.js'
import { rebuildIndex } from '../lib/ingest/rebuild.js'
import { ensureKb, normalizeConfig } from '../lib/core/config.js'
import { layout } from '../lib/core/paths.js'
import { ensureDir, readJson, writeJson, sha256 } from '../lib/core/fsx.js'
import { prepareChapter, commitPrepared } from '../lib/learn/worker.js'
import { segmentChapter, passageCheckpointFile, loadPassageCheckpoint, savePassageCheckpoint, SEGMENTATION_VERSION } from '../lib/learn/chapter-segment.js'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

const root = path.join(import.meta.dirname, '..', 'tmp', `v2-long-${Date.now().toString(36)}`)
const BOOK = 'bk_long'
const SHORT = 'bk_long_short'
const LONG_A = 'bk_long_a'
const LONG_B = 'bk_long_b'
const LONG_C = 'bk_long_c'
const LONG_D = 'bk_long_d'
const LONG_E = 'bk_long_e'

function paragraph(index, fillerLength = 110) {
  const marker = `可核句子${index}：这一句用于证明第${index}个段落进入了处理链路。`
  const filler = '本节讨论意义如何在使用中生成，并指出定义依赖未被说明的背景。作者随后提出反驳，认为循环不是缺陷而是条件。在论证结构上，作者把条件关系放在结论之前，并用一个让步句收束。为了检验完整性，这一句继续延长文本，使每一段都足够长。'
  return `${marker}${filler.repeat(Math.ceil(fillerLength / filler.length)).slice(0, fillerLength)}`
}

const SHORT_TEXT = [paragraph(0), paragraph(1), paragraph(2)].join('\n\n')
const BASE_PARAGRAPHS = Array.from({ length: 60 }, (_, at) => paragraph(at))
const BROKEN_AT = 34
const LONG_A_TEXT = BASE_PARAGRAPHS.join('\n\n')
const LONG_B_TEXT = BASE_PARAGRAPHS.map((part, at) => (at === BROKEN_AT ? `BROKEN_PASSAGE ${part}` : part)).join('\n\n')
// A synthetic "huge" chapter long enough to produce ~16 passages; each local summary is
// deliberately long so the chapter synthesis material exceeds its 12,000-char budget.
const HUGE_TEXT = Array.from({ length: 240 }, (_, at) => paragraph(at, 500)).join('\n\n')

function evidenceOf(anchor) {
  return anchor === null ? [] : [{ pdf_page: null, anchor_snippet: anchor }]
}

function nlcfReply(anchor, { deep = 'success' } = {}) {
  return JSON.stringify({
    contract_version: 'nlcf-output/1.0',
    nlcf_version: 'nlcf/2.0.0',
    tlcm_version: 'tlcm/1.0.0',
    status: 'complete',
    layers: {
      surface: { status: 'success', summary: '有定义与条件句。', observations: [] },
      deep: deep === 'success'
        ? { status: 'success', summary: '有未论证前提。', alternative_analyses: [] }
        : { status: 'failed', summary: '', alternative_analyses: [] },
      pragmatic: { status: 'success', summary: '提出反驳。', function_hypotheses: [] },
    },
    ambiguities: [],
    uncertainties: [],
    evidence_refs: evidenceOf(anchor),
    warnings: [],
  })
}

function passageReply(anchor) {
  return JSON.stringify({
    status: 'ok',
    summary: `本段围绕「${anchor}」展开定义与反驳。`,
    key_claims: ['定义依赖背景'],
    concepts: ['背景'],
    tensions: ['循环是缺陷还是条件'],
    evidence: evidenceOf(anchor),
    not_applicable_reason: '',
  })
}

/** Same shape, but long enough that 16 passages overflow the synthesis-material budget. */
function passageReplyLong(anchor) {
  const padding = '补充说明：这一段用于占满章节综合材料预算，并验证截断处理不会把后半章当作未读。'
  return JSON.stringify({
    status: 'ok',
    summary: `本段围绕「${anchor}」展开定义与反驳。${padding.repeat(3)}`,
    key_claims: [
      `主张一：${padding}`,
      `主张二：${padding}`,
      `主张三：${padding}`,
      `主张四：${padding}`,
    ],
    concepts: [`背景：${padding}`, `循环：${padding}`, `条件：${padding}`],
    tensions: [`张力一：${padding}`, `张力二：${padding}`, `张力三：${padding}`],
    evidence: [evidenceOf(anchor)[0], evidenceOf(anchor)[0], evidenceOf(anchor)[0]],
    not_applicable_reason: '',
  })
}

function chapterReply(anchor) {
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
    evidence: evidenceOf(anchor),
    confidence: 'low',
    confidence_reason: '长章节测试',
  })
}

/** First verifiable marker inside a prompt (stable, short, verbatim in the source). */
function markerOf(prompt) {
  const match = String(prompt).match(/可核句子\d+：[^。\n]*。/)
  return match === null ? null : match[0]
}

function chat(log, options = {}) {
  let nlcfCalls = 0
  return async prompt => {
    const text = String(prompt)
    if (text.includes('NLCF（自然语言理解基础层）')) {
      log.nlcf.push(text)
      nlcfCalls += 1
      const deep = options.failDeepAt === nlcfCalls ? 'failed' : 'success'
      return nlcfReply(markerOf(text), { deep })
    }
    if (text.includes('局部分析器')) {
      log.passages.push(text)
      if (text.includes('BROKEN_PASSAGE')) return 'not json at all'
      return options.longPassage === true ? passageReplyLong(markerOf(text)) : passageReply(markerOf(text))
    }
    if (text.includes('分段阅读材料')) {
      log.synthesis.push(text)
      return chapterReply(markerOf(text))
    }
    log.chapters.push(text)
    return chapterReply(markerOf(text))
  }
}

async function seedBook(bookId, chapters) {
  await writeJson(layout(root).metadata(bookId), { book_id: bookId, title: `书 ${bookId}`, primary_discipline: 'philosophy', file: { source_path: 'C:/nope.pdf' } })
  await writeJson(layout(root).chapterMap(bookId), {
    book_id: bookId,
    chapters: chapters.map((entry, at) => ({ chapter_id: entry.id, ordinal: at + 1, title: `第 ${at + 1} 章`, level: 1, parent_id: null, pdf_pages: [1, 40], printed_pages: [null, null], status: 'pending' })),
  })
  await ensureDir(path.join(layout(root).sourceDir(bookId), 'text'))
  for (const chapter of chapters) await fs.writeFile(path.join(layout(root).sourceDir(bookId), 'text', `${chapter.id}.txt`), chapter.text, 'utf8')
}

async function seed() {
  await ensureKb(root)
  await seedBook(SHORT, [{ id: 'short_ch1', text: SHORT_TEXT }])
  await seedBook(LONG_A, [{ id: 'long_a_ch1', text: LONG_A_TEXT }])
  await seedBook(LONG_B, [{ id: 'long_b_ch1', text: LONG_B_TEXT }])
  await seedBook(LONG_C, [{ id: 'long_c_ch1', text: LONG_A_TEXT }])
  await seedBook(LONG_D, [{ id: 'long_d_ch1', text: HUGE_TEXT }])
  await seedBook(LONG_E, [{ id: 'long_e_ch1', text: LONG_A_TEXT }])
  const config = normalizeConfig({})
  config.embedding = { ...config.embedding, model: '' }
  const index = await openIndex(root)
  await rebuildIndex({ root, index, config }, { embed: false })
  return { index, config }
}

async function main() {
  await fs.rm(root, { recursive: true, force: true })
  const { index, config } = await seed()

  // ── segmentation unit checks ──────────────────────────────────────────────
  const unit = segmentChapter({ text: LONG_A_TEXT, chapter_id: 'ch', maxChars: 3000 })
  check('segmentation covers the full interval with no gaps', unit.ok === true && unit.coverage.source_chars_processed === LONG_A_TEXT.length && unit.coverage.unprocessed_ranges.length === 0, JSON.stringify(unit.coverage))
  check('segmentation respects the structure-first strategy', unit.strategy.name.startsWith('structural'), JSON.stringify(unit.strategy))
  check('passages are contiguous', unit.passages.every((passage, at) => at === 0 || passage.char_start === unit.passages[at - 1].char_end))
  check('passage ids are stable for the same offsets/text', segmentChapter({ text: LONG_A_TEXT, chapter_id: 'ch', maxChars: 3000 }).passages[0].passage_id === unit.passages[0].passage_id)

  // ── short chapter: single call, no passage prompts ────────────────────────
  const shortLog = { nlcf: [], passages: [], synthesis: [], chapters: [] }
  const shortPrepared = await prepareChapter(
    { root, index, config, chat: chat(shortLog), modelLabel: 'test:long:short' },
    { book: index.getBook(SHORT), chapter: index.listChapters(SHORT)[0] },
    { timeoutMs: 8000 },
  )
  check('a short chapter keeps the single-reading-call path', shortLog.passages.length === 0 && shortLog.synthesis.length === 0 && shortLog.chapters.length === 1, JSON.stringify({ passages: shortLog.passages.length, sessions: shortLog.synthesis.length, chapters: shortLog.chapters.length }))
  check('a short chapter is labelled single_pass and complete', shortPrepared.log?.text_coverage?.segmentation_strategy === 'single_pass' && shortPrepared.log?.text_coverage?.status === 'complete')

  // ── long chapter: full coverage incl. first/middle/last third ─────────────
  const longLog = { nlcf: [], passages: [], synthesis: [], chapters: [] }
  const longPrepared = await prepareChapter(
    { root, index, config, chat: chat(longLog), modelLabel: 'test:long:a' },
    { book: index.getBook(LONG_A), chapter: index.listChapters(LONG_A)[0] },
    { timeoutMs: 8000 },
  )
  const coverage = longPrepared.log?.text_coverage ?? {}
  check('long chapter is segmented and coverage is complete', coverage.status === 'complete' && coverage.passage_count >= 2 && coverage.source_chars_processed === coverage.source_chars_total, JSON.stringify({ status: coverage.status, passages: coverage.passage_count }))
  check('no unprocessed range is left unexplained', (coverage.unprocessed_ranges ?? []).length === 0)
  const allPassagePrompts = longLog.passages.join('\n')
  check('the first third reaches the model', allPassagePrompts.includes('可核句子0：'))
  check('the middle third reaches the model', longLog.passages.some(prompt => prompt.includes('可核句子30：')))
  check('the last third reaches the model', allPassagePrompts.includes('可核句子59：'))
  check('the final synthesis is a chapter-level call, not a passage call', longLog.synthesis.length === 1 && longLog.chapters.length === 0)
  check('the synthesis prompt carries all passage summaries', (longLog.synthesis[0] ?? '').includes('【段落 1/2') && (longLog.synthesis[0] ?? '').includes('【段落 2/2'))
  check('the synthesis prompt is labelled as partial material, not full text', (longLog.synthesis[0] ?? '').includes('不是全文原文'))
  check('only chapter-level cards are produced', (longPrepared.cards ?? []).every(card => ['chapter_note', 'concept', 'argument', 'close_reading'].includes(card.type)) && (longPrepared.cards ?? []).some(card => card.type === 'chapter_note'), JSON.stringify({ status: longPrepared.status, reason: longPrepared.log?.reason, cards: (longPrepared.cards ?? []).map(card => card.type) }))
  check('the log records passage ids and per-passage NLCF status', (coverage.passage_ids ?? []).length === coverage.passage_count && Array.isArray(coverage.nlcf_layer_status_by_passage), JSON.stringify({ ids: (coverage.passage_ids ?? []).length, layers: coverage.nlcf_layer_status_by_passage?.length }))

  // ── resume (realistic): checkpointed TLCM and local analysis are reused ───
  // 2.0.1 repair: the passage checkpoint also stores each finished passage's TLCM
  // output. A second attempt must not re-pay for language-analysis calls (§5.5).
  const reuseLog = { nlcf: [], passages: [], synthesis: [], chapters: [] }
  const reusedPrepare = await prepareChapter(
    { root, index, config, chat: chat(reuseLog), modelLabel: 'test:long:a' },
    { book: index.getBook(LONG_A), chapter: index.listChapters(LONG_A)[0] },
    { timeoutMs: 8000 },
  )
  check('resume reuses checkpointed TLCM runs instead of calling the model again', reuseLog.nlcf.length === 0 && reusedPrepare.log?.nlcf?.passages_reused === coverage.passage_count, JSON.stringify({ nlcf_calls: reuseLog.nlcf.length, reused: reusedPrepare.log?.nlcf?.passages_reused, passages: coverage.passage_count }))
  check('resume also skips finished local passage analysis', reuseLog.passages.length === 0, JSON.stringify({ passage_calls: reuseLog.passages.length }))
  check('resume still performs exactly one chapter synthesis', reuseLog.synthesis.length === 1 && reusedPrepare.status === 'ready', JSON.stringify({ synthesis: reuseLog.synthesis.length, status: reusedPrepare.status }))

  // ── a layer failing on one passage is aggregated truthfully ───────────────
  // 2.0.1 repair: a layer that failed on passage 2 of 2 must not be relabelled
  // `success` at the chapter level (§2.5/§8).
  const layerLog = { nlcf: [], passages: [], synthesis: [], chapters: [] }
  const layerPartial = await prepareChapter(
    { root, index, config, chat: chat(layerLog, { failDeepAt: 2 }), modelLabel: 'test:long:layer' },
    { book: index.getBook(LONG_C), chapter: index.listChapters(LONG_C)[0] },
    { timeoutMs: 8000 },
  )
  check('a layer that fails on one passage is aggregated as partial, never success', layerPartial.log?.nlcf?.layers?.deep === 'partial', JSON.stringify({ deep: layerPartial.log?.nlcf?.layers?.deep, status: layerPartial.log?.nlcf?.status }))
  check('the aggregated partial layer is named in the degraded reason', layerPartial.log?.degraded === true && String(layerPartial.log?.degraded_reason ?? '').includes('deep'), String(layerPartial.log?.degraded_reason))
  check('the per-passage failure detail is preserved for diagnosis', layerPartial.log?.nlcf?.layer_status_by_passage?.[1]?.layers?.deep === 'failed', JSON.stringify(layerPartial.log?.nlcf?.layer_status_by_passage))

  // ── synthesis material over budget: tail is covered by a directory, not dropped ──
  // 2.0.1 repair: a very long chapter must not silently lose its tail from the
  // chapter synthesis while still reporting complete coverage (§5.4/§5.6).
  const truncLog = { nlcf: [], passages: [], synthesis: [], chapters: [] }
  const truncated = await prepareChapter(
    { root, index, config, chat: chat(truncLog, { longPassage: true }), modelLabel: 'test:long:trunc' },
    { book: index.getBook(LONG_D), chapter: index.listChapters(LONG_D)[0] },
    { timeoutMs: 20000 },
  )
  const truncCoverage = truncated.log?.text_coverage ?? {}
  const truncSynthesis = truncLog.synthesis[0] ?? ''
  check('synthesis material truncation is reported instead of silently cutting the tail', truncCoverage.synthesis_material_truncated === true && truncCoverage.synthesis_coverage === 'partial', JSON.stringify({ truncated: truncCoverage.synthesis_material_truncated, coverage: truncCoverage.synthesis_coverage, chars: truncCoverage.synthesis_material_chars, omitted: truncCoverage.synthesis_omitted_passages }))
  check('the synthesis prompt keeps a coverage directory line for the last passage', truncSynthesis.includes(`- 段落 ${truncCoverage.passage_count}/${truncCoverage.passage_count}｜`), JSON.stringify({ passages: truncCoverage.passage_count }))
  check('the synthesis prompt states that some passages have no detailed summary', truncSynthesis.includes('没有详细摘要'))
  check('a truncated synthesis is marked degraded and named in the log', truncated.log?.degraded === true && String(truncated.log?.degraded_reason ?? '').includes('章节综合材料超出预算'), String(truncated.log?.degraded_reason))
  check('the chapter note discloses the synthesis material gap', (truncated.cards ?? []).some(card => card.type === 'chapter_note' && card.body.includes('综合材料说明') && card.body.includes('没有详细摘要')))
  check('the chapter card carries the synthesis:partial tag', (truncated.cards ?? []).filter(card => card.type === 'chapter_note').every(card => (card.tags ?? []).includes('synthesis:partial')), JSON.stringify((truncated.cards ?? [])[0]?.tags))

  // ── a smaller chapter input budget must segment, not truncate ───────────────
  // 2.0.1 repair: the discipline reading budget can be smaller than the NLCF budget;
  // the smaller one decides the passage size so the tail is never dropped silently.
  const smallBudgetLog = { nlcf: [], passages: [], synthesis: [], chapters: [] }
  const smallBudget = await prepareChapter(
    { root, index, config, chat: chat(smallBudgetLog), modelLabel: 'test:long:small-budget' },
    { book: index.getBook(LONG_E), chapter: index.listChapters(LONG_E)[0] },
    { timeoutMs: 8000, maxCharsPerChapter: 3000 },
  )
  const smallCoverage = smallBudget.log?.text_coverage ?? {}
  check('a smaller discipline budget triggers segmentation instead of prefix truncation', smallCoverage.segmentation_strategy !== 'single_pass' && smallCoverage.status === 'complete', JSON.stringify({ strategy: smallCoverage.segmentation_strategy, status: smallCoverage.status, passages: smallCoverage.passage_count }))
  check('the last passage still reaches the synthesis under the smaller budget', (smallBudgetLog.synthesis[0] ?? '').includes(`段落 ${smallCoverage.passage_count}/${smallCoverage.passage_count}`))

  // ── resume: finished passages are not re-requested ────────────────────────
  const checkpointFile = passageCheckpointFile(root, LONG_A, 'long_a_ch1')
  await fs.rm(checkpointFile, { force: true })
  const segmented = segmentChapter({ text: LONG_A_TEXT, chapter_id: 'long_a_ch1', maxChars: 6000 })
  const checkpoint = await loadPassageCheckpoint(checkpointFile, { chapterId: 'long_a_ch1', sourceHash: sha256(LONG_A_TEXT) })
  for (const passage of segmented.passages.slice(0, 1)) {
    checkpoint.passages[passage.passage_id] = {
      status: 'done',
      summary: `已完成段落 ${passage.ordinal}`,
      key_claims: ['已完成'],
      concepts: [],
      tensions: [],
      evidence: [],
      text_hash: passage.text_hash,
      ordinal: passage.ordinal,
      at: new Date().toISOString(),
    }
  }
  await savePassageCheckpoint(checkpointFile, checkpoint)
  const resumeLog = { nlcf: [], passages: [], synthesis: [], chapters: [] }
  const resumed = await prepareChapter(
    { root, index, config, chat: chat(resumeLog), modelLabel: 'test:long:a' },
    { book: index.getBook(LONG_A), chapter: index.listChapters(LONG_A)[0] },
    { timeoutMs: 8000 },
  )
  check('resume skips the checkpointed passage', !resumeLog.passages.join('\n').includes('本段：第 1/2 段') && resumeLog.passages.some(prompt => prompt.includes('本段：第 2/2 段')), JSON.stringify({ asked: resumeLog.passages.length, total: segmented.passages.length }))
  check('resume completes the chapter synthesis', resumed.status === 'ready' && (resumed.cards ?? []).some(card => card.type === 'chapter_note'))
  check('resume reuses the same source_hash checkpoint', resumed.log?.text_coverage?.source_chars_total === LONG_A_TEXT.length)

  // Commit and verify the checkpoint is deleted afterwards.
  const committed = await commitPrepared({ root, index, config }, resumed)
  check('commit succeeds for the resumed long chapter', committed.log?.status === 'ok', JSON.stringify(committed.log?.status))
  check('temporary passage checkpoint is removed after commit', (await readJson(checkpointFile).catch(() => undefined)) === undefined)

  // ── partial coverage when a passage cannot be analysed ────────────────────
  const partialLog = { nlcf: [], passages: [], synthesis: [], chapters: [] }
  const partial = await prepareChapter(
    { root, index, config, chat: chat(partialLog), modelLabel: 'test:long:b' },
    { book: index.getBook(LONG_B), chapter: index.listChapters(LONG_B)[0] },
    { timeoutMs: 8000 },
  )
  check('a failed passage makes coverage partial, not complete', partial.log?.text_coverage?.status === 'partial' && partial.log?.text_coverage?.passages_completed < partial.log?.text_coverage?.passage_count, JSON.stringify({ status: partial.log?.text_coverage?.status, done: partial.log?.text_coverage?.passages_completed }))
  check('the partial chapter is marked degraded with a reason', partial.log?.degraded === true && String(partial.log?.degraded_reason ?? '').includes('覆盖不完整'), String(partial.log?.degraded_reason))
  check('partial cards carry the coverage:partial tag', (partial.cards ?? []).filter(card => card.type === 'chapter_note').every(card => (card.tags ?? []).includes('coverage:partial')), JSON.stringify((partial.cards ?? [])[0]?.tags))
  check('the chapter note states the coverage gap instead of claiming full reading', (partial.cards ?? []).some(card => card.type === 'chapter_note' && card.body.includes('不声称已完整阅读全章')))
  check('still only chapter-level cards after a partial run', (partial.cards ?? []).every(card => ['chapter_note', 'concept', 'argument', 'close_reading'].includes(card.type)))

  const failed = results.filter(result => !result.ok)
  console.log('')
  console.log(failed.length === 0 ? `ALL PASS (${results.length} checks)` : `FAILED ${failed.length}/${results.length}`)
  if (failed.length > 0) process.exitCode = 1
}

main().catch(error => {
  console.error('FATAL', error)
  process.exitCode = 1
})
