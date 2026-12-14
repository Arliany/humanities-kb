/**
 * v2.0 P2 card-quality checks.
 *
 * P2-1 Argument is fail-closed: missing/empty/non-argumentative `text_form.forms` never
 * opens the argument gate, and an argument whose premises/reasoning/evidence are too
 * thin is refused with a reason.
 *
 * P2-2 Close Reading is bound to a verbatim anchor: the card carries its own verified
 * `anchor_snippet` as first evidence, a fabricated anchor is refused, a page outside the
 * chapter range is nulled, and a quoted paraphrase inside `文本定位` is refused.
 *
 *   node --experimental-sqlite test/v2-card-quality-check.mjs
 */

import fs from 'node:fs/promises'
import path from 'node:path'

import { openIndex } from '../lib/search/index.js'
import { rebuildIndex } from '../lib/ingest/rebuild.js'
import { ensureKb, normalizeConfig } from '../lib/core/config.js'
import { layout } from '../lib/core/paths.js'
import { ensureDir, writeJson } from '../lib/core/fsx.js'
import { prepareChapter } from '../lib/learn/worker.js'
import { CARD_TYPES } from '../lib/knowledge/schema.js'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

const root = path.join(import.meta.dirname, '..', 'tmp', `v2-quality-${Date.now().toString(36)}`)
const bookId = 'bk_q'
const chapterId = 'bk_q_ch1'
const CHAPTER_TEXT = [
  '本章讨论意义如何在语境中生成。作者先给出一个定义，再指出定义依赖未被定义的背景，因此单靠定义不能说明理解。',
  '因此，如果定义依赖背景，那么把理解等同于定义就会循环。作者进一步指出，这种循环不是缺陷，而是理解的条件。',
  '不过，这个论证依赖一个未加论证的前提：背景本身必须可被理解。作者没有回应这个反驳，只留下一个注释。',
  '在风格上，本章不断使用「深渊」「迷雾」一类空间表达，使抽象的困难获得可感的形态。',
].join('\n').repeat(3)

const NOTE = {
  '核心问题': '本章追问意义能否被定义穷尽，并给出否定回答。',
  '本章功能': '承接定义讨论，转入解释学循环的条件分析。',
  '关键论点': '整体理解是「定义不足以承载理解」；局部证据显示论证依赖未论证前提，故修正为条件性结论。',
  '概念与用法': '「解释学循环」在本章是理解的条件而非缺陷，边界是无法解释不可理解的背景。',
  '与前后的关系': '上承定义的限度，下启背景条件的追问。',
  '待复核': '「背景可理解」这一前提仍未论证，需要回查其他章节。',
}

const ARGUMENT = {
  '中心命题': '理解不能被还原为概念定义的集合，因为定义总已预设未被定义的背景。',
  '前提': '任何定义都需要一个未被定义的背景才能被理解；若背景也需要定义，则陷入循环。',
  '推理步骤': '从定义依赖背景出发，推出还原论会导致循环；再把解释学循环重新描述为理解的条件。',
  '证据': '作者以定义与背景的关系为例，并用注释形式承认循环问题，但未提供经验证据。',
  '未解决问题': '作者没有论证「背景本身可被理解」，该前提仍然是开放的，构成论证缺口。',
}

/** Exactly `length` characters: enough to pass the per-section check, not enough overall. */
function exact(text, length = 32) {
  const source = `${text}${'字'.repeat(length)}`
  return source.slice(0, length)
}

const THIN_ARGUMENT = {
  '中心命题': exact('理解不能被还原为概念定义。'),
  '前提': exact('前提是定义依赖背景。'),
  '推理步骤': exact('由前提推出结论。'),
  '证据': exact('作者开头这样说。'),
  '未解决问题': exact('背景是否可理解没有论证。'),
}

const CLOSE_READING = {
  '文本定位': '本章关于「深渊」「迷雾」的空间表达，位于论证收束之后。',
  '形式观察': '用垂直空间词与视觉障碍词描述抽象思维，句法上以「陷入」「走出」搭配。',
  '解释主张': '这些表达把不可见的思维困难呈现为可感的空间处境，使读者获得方向感。',
  '其他可能解释': '也可以读作单纯的修辞装饰，因为作者没有延续同一映射；需要比较全书用例才能判断。',
  anchor_snippet: '本章不断使用「深渊」「迷雾」一类空间表达',
  pdf_page: 1,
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

function readingReply({ forms = ['argumentative', 'hermeneutic'], argument = ARGUMENT, closeReadings = [CLOSE_READING], textForm } = {}) {
  const body = {
    chapter_note: NOTE,
    concepts: [],
    argument,
    close_readings: closeReadings,
    evidence: [
      { pdf_page: 1, anchor_snippet: '任何定义都预设了一个未被定义的背景' },
      { pdf_page: 1, anchor_snippet: '这种循环不是缺陷' },
    ],
    confidence: 'low',
    confidence_reason: '卡片质量测试',
  }
  if (textForm !== undefined) body.text_form = textForm
  else if (forms !== null) body.text_form = { forms, basis: '有反驳结构', uncertain: '' }
  return JSON.stringify(body)
}

function chat(reading) {
  return async prompt => {
    if (String(prompt).includes('NLCF（自然语言理解基础层）')) return nlcfReply()
    return reading()
  }
}

async function seed() {
  await ensureKb(root)
  await writeJson(layout(root).metadata(bookId), { book_id: bookId, title: '卡片质量测试书', primary_discipline: 'philosophy', file: { source_path: 'C:/nope.pdf' } })
  await writeJson(layout(root).chapterMap(bookId), {
    book_id: bookId,
    chapters: [{ chapter_id: chapterId, ordinal: 1, title: '第一章 理解', level: 1, parent_id: null, pdf_pages: [1, 4], printed_pages: [null, null], status: 'pending' }],
  })
  await ensureDir(path.join(layout(root).sourceDir(bookId), 'text'))
  await fs.writeFile(path.join(layout(root).sourceDir(bookId), 'text', `${chapterId}.txt`), CHAPTER_TEXT, 'utf8')
  const config = normalizeConfig({})
  config.embedding = { ...config.embedding, model: '' }
  const index = await openIndex(root)
  await rebuildIndex({ root, index, config }, { embed: false })
  return { index, config }
}

async function main() {
  await fs.rm(root, { recursive: true, force: true })
  const { index, config } = await seed()
  const target = { book: index.getBook(bookId), chapter: index.listChapters(bookId)[0] }
  let counter = 0
  const prepare = reading => prepareChapter(
    { root, index, config, chat: chat(reading), modelLabel: `test:quality:${counter += 1}` },
    target,
    { timeoutMs: 8000 },
  )

  // ── P2-1 argument gate ──────────────────────────────────────────────────────
  const missingForm = await prepare(() => readingReply({ textForm: null }))
  check('missing text_form does not open the argument gate', !(missingForm.cards ?? []).some(card => card.type === 'argument'), JSON.stringify((missingForm.skippedCards ?? []).map(card => card.reason)))
  check('the missing-form refusal says fail-closed', (missingForm.skippedCards ?? []).some(card => String(card.reason).includes('fail-closed')))
  const emptyForm = await prepare(() => readingReply({ forms: [] }))
  check('forms=[] does not open the argument gate', !(emptyForm.cards ?? []).some(card => card.type === 'argument'))
  const descriptive = await prepare(() => readingReply({ forms: ['descriptive', 'narrative'] }))
  check('a non-argumentative form refuses the argument card', !(descriptive.cards ?? []).some(card => card.type === 'argument') && (descriptive.skippedCards ?? []).some(card => String(card.reason).includes('text_form')))
  const thin = await prepare(() => readingReply({ argument: THIN_ARGUMENT }))
  check('a declared argument with thin reasoning is refused', !(thin.cards ?? []).some(card => card.type === 'argument') && (thin.skippedCards ?? []).some(card => String(card.reason).includes('材料不足')), JSON.stringify((thin.skippedCards ?? []).map(card => card.reason)))
  const argument = await prepare(() => readingReply())
  check('a real argument with enough material still produces the card', (argument.cards ?? []).some(card => card.type === 'argument'), (argument.cards ?? []).map(card => card.type).join(','))
  check('the argument card keeps the shipped type', (argument.cards ?? []).filter(card => card.type === 'argument').every(card => CARD_TYPES[card.type] !== undefined))

  // ── P2-2 close reading anchor ──────────────────────────────────────────────
  const good = await prepare(() => readingReply({ argument: null }))
  const closeCard = (good.cards ?? []).find(card => card.type === 'close_reading')
  check('a real verbatim anchor produces the close reading card', closeCard !== undefined)
  check('the card evidence starts with the reading-specific anchor', closeCard?.evidence?.[0]?.anchor_snippet === CLOSE_READING.anchor_snippet, JSON.stringify(closeCard?.evidence?.[0]))
  check('the verified anchor is marked on the card', (closeCard?.tags ?? []).includes('anchor:verified'))
  check('the explanation is not merely reusing chapter-level evidence', closeCard?.evidence?.[0]?.anchor_snippet !== '任何定义都预设了一个未被定义的背景')

  const fake = await prepare(() => readingReply({ argument: null, closeReadings: [{ ...CLOSE_READING, anchor_snippet: '这句话根本不在正文里，纯属模型编造' }] }))
  check('a fabricated anchor refuses the close reading card', !(fake.cards ?? []).some(card => card.type === 'close_reading') && (fake.skippedCards ?? []).some(card => String(card.reason).includes('找不到')), JSON.stringify((fake.skippedCards ?? []).map(card => card.reason)))

  const outOfRange = await prepare(() => readingReply({ argument: null, closeReadings: [{ ...CLOSE_READING, pdf_page: 999 }] }))
  const ranged = (outOfRange.cards ?? []).find(card => card.type === 'close_reading')
  check('a page outside the chapter range is nulled, not kept', ranged !== undefined && ranged.evidence?.[0]?.pdf_page === null, JSON.stringify(ranged?.evidence?.[0]))

  const paraphrase = await prepare(() => readingReply({ argument: null, closeReadings: [{ ...CLOSE_READING, '文本定位': '本章关于「原文里没有的转述」的讨论，位于论证收束之后。' }] }))
  check('a quoted paraphrase in 文本定位 is refused', !(paraphrase.cards ?? []).some(card => card.type === 'close_reading') && (paraphrase.skippedCards ?? []).some(card => String(card.reason).includes('无法在正文逐字核对')), JSON.stringify((paraphrase.skippedCards ?? []).map(card => card.reason)))

  const missingAlternative = await prepare(() => readingReply({ argument: null, closeReadings: [{ ...CLOSE_READING, '其他可能解释': '也许吧' }] }))
  check('a close reading without a competing reading is refused', !(missingAlternative.cards ?? []).some(card => card.type === 'close_reading'))

  // ── every generated card keeps the shipped review contract ────────────────
  check('every generated card stays needs_review', (argument.cards ?? []).every(card => card.review_status === 'needs_review'))
  check('no card type is invented', (argument.cards ?? []).every(card => CARD_TYPES[card.type] !== undefined), (argument.cards ?? []).map(card => card.type).join(','))

  const failed = results.filter(result => !result.ok)
  console.log('')
  console.log(failed.length === 0 ? `ALL PASS (${results.length} checks)` : `FAILED ${failed.length}/${results.length}`)
  if (failed.length > 0) process.exitCode = 1
}

main().catch(error => {
  console.error('FATAL', error)
  process.exitCode = 1
})
