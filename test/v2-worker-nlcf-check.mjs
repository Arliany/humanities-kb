/**
 * v2.0 Worker / NLCF integration checks.
 *
 * What this proves (not "the code runs"):
 *  1. the Worker loads the MLF package, the general protocol and a task strategy
 *     before reading, and records their versions on the chapter log;
 *  2. NLCF attempts all three TLCM layers, and a single failed layer yields `partial`
 *     while the other layers survive;
 *  3. NLCF total failure degrades honestly: reading continues on the original text and
 *     the card is tagged `nlcf:unavailable` (no fake "complete analysis");
 *  4. fabricated citations in NLCF output are dropped before they can reach a card;
 *  5. Argument / Close Reading cards are generated only when the text supports them,
 *     and reuse the shipped templates (no new card type, no schema change);
 *  6. the observatory stores task-level statistics only (no per-sentence reasoning).
 *
 *   node --experimental-sqlite test/v2-worker-nlcf-check.mjs
 */

import fs from 'node:fs/promises'
import path from 'node:path'

import { openIndex } from '../lib/search/index.js'
import { rebuildIndex } from '../lib/ingest/rebuild.js'
import { ensureKb, normalizeConfig } from '../lib/core/config.js'
import { layout } from '../lib/core/paths.js'
import { ensureDir, readJson, writeJson } from '../lib/core/fsx.js'
import { prepareChapter, commitPrepared } from '../lib/learn/worker.js'
import { observatorySummary, listRuns } from '../lib/nlcf/observatory.js'
import { mlfStatus } from '../lib/mlf/governance.js'
import { mlfLayout } from '../lib/mlf/store.js'
import { validateCard, CARD_TYPES, REQUIRED_SECTIONS } from '../lib/knowledge/schema.js'
import { getCard } from '../lib/knowledge/store.js'
import { bodySections } from '../lib/knowledge/frontmatter.js'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

const root = path.join(import.meta.dirname, '..', 'tmp', `v2-nlcf-${Date.now().toString(36)}`)
const bookId = 'bk_v2'
const CHAPTER_TEXT = [
  '本章要回答的问题是：理解是否可以被还原为概念定义的集合。作者认为不能，因为任何定义都预设了一个未被定义的背景。',
  '因此，如果定义依赖背景，那么把理解等同于定义就会循环。作者进一步指出，解释学的循环不是缺陷，而是理解的条件。',
  '不过，这个论证依赖一个未加论证的前提：背景本身必须可被理解。作者没有回应这个反驳，只留下一个注释。',
  '在风格上，本章不断使用「深渊」「迷雾」一类空间表达来描述思维困境，使抽象的困难获得可感的形态。',
].join('\n').repeat(3)

const NOTE = {
  '核心问题': '本章追问理解能否被还原为概念定义的集合，并给出否定回答。',
  '本章功能': '承接上章对定义的讨论，转入解释学循环的条件分析，为后文铺垫。',
  '关键论点': '暂定整体是「定义不足以承载理解」；局部证据显示论证依赖「背景可理解」这一未论证前提，因此修正为「理解依赖背景，而背景本身仍需说明」。',
  '概念与用法': '「解释学循环」在本章不是方法论缺陷，而是理解得以发生的条件；其边界是不能解释为何某些背景不可理解。',
  '与前后的关系': '上承定义的限度，下启对背景条件的追问，形成从形式到条件的过渡。',
  '待复核': '未解决的张力：背景可理解这一前提作者没有论证，需要回查其他章节。',
}

const ARGUMENT = {
  '中心命题': '理解不能被还原为概念定义的集合，因为定义总已预设未被定义的背景。',
  '前提': '任何定义都需要一个未被定义的背景才能被理解；若背景也需要定义，则陷入循环。',
  '推理步骤': '从定义依赖背景出发，推出还原论会导致循环；再把解释学循环重新描述为理解的条件。',
  '证据': '作者以定义与背景的关系为例，并用注释形式承认循环问题，但未提供经验证据。',
  '未解决问题': '作者没有论证「背景本身可被理解」，该前提仍然是开放的，构成论证缺口。',
}

const CLOSE_READING = {
  '文本定位': '本章第四段关于「深渊」「迷雾」的空间表达，位于论证收束之后。',
  '形式观察': '用垂直空间词（深渊）与视觉障碍词（迷雾）描述抽象思维，句法上以「陷入」「走出」搭配。',
  '解释主张': '这些表达把不可见的思维困难呈现为可感的空间处境，使读者获得方向感。',
  '其他可能解释': '也可以读作单纯的修辞装饰，因为作者没有延续同一映射；需要比较全书用例才能判断。',
  // v2.0 repair: a close reading must carry its own verbatim anchor.
  anchor_snippet: '本章不断使用「深渊」「迷雾」一类空间表达',
  pdf_page: 1,
}

function nlcfReply({ layers, evidence, status = 'complete' } = {}) {
  return JSON.stringify({
    contract_version: 'nlcf-output/1.0',
    nlcf_version: 'nlcf/2.0.0',
    tlcm_version: 'tlcm/1.0.0',
    status,
    layers: layers ?? {
      surface: { status: 'success', summary: '本章用定义与背景的关系展开论述，含否定与条件句。', observations: ['出现「不能」「如果…那么」等否定与条件结构'] },
      deep: { status: 'success', summary: '空间表达把抽象困难呈现为可感处境，但未形成稳定的概念隐喻。', alternative_analyses: ['也可能只是修辞装饰'] },
      pragmatic: { status: 'success', summary: '主要功能是提出反驳并给出替代解释。', function_hypotheses: ['对还原论的反驳'] },
    },
    ambiguities: ['「背景」未定义'],
    uncertainties: ['空间表达是否构成稳定隐喻'],
    evidence_refs: evidence ?? [
      { pdf_page: 1, anchor_snippet: '任何定义都预设了一个未被定义的背景', layer: 'surface' },
      { pdf_page: 1, anchor_snippet: '解释学的循环不是缺陷', layer: 'deep' },
    ],
    warnings: [],
  })
}

function readingReply({ argument = ARGUMENT, closeReadings = [CLOSE_READING], concepts = [] } = {}) {
  return JSON.stringify({
    text_form: { forms: ['argumentative', 'hermeneutic'], basis: '有明确反驳结构与诠释学讨论', uncertain: '是否属于谱系追溯' },
    chapter_note: NOTE,
    concepts,
    argument,
    close_readings: closeReadings,
    evidence: [
      { pdf_page: 1, anchor_snippet: '任何定义都预设了一个未被定义的背景' },
      { pdf_page: 1, anchor_snippet: '解释学的循环不是缺陷' },
    ],
    confidence: 'low',
    confidence_reason: '假模型用于契约测试',
  })
}

/** Fake model: inspects the prompt to answer the NLCF call or the reading call. */
function stagedChat({ nlcf = () => nlcfReply(), reading = () => readingReply(), counter = { nlcf: 0, reading: 0 } } = {}) {
  return async prompt => {
    if (String(prompt).includes('NLCF（自然语言理解基础层）')) {
      counter.nlcf += 1
      return nlcf()
    }
    counter.reading += 1
    return reading()
  }
}

async function seed() {
  await ensureKb(root)
  const chapters = [{
    chapter_id: 'bk_v2_ch1',
    ordinal: 1,
    title: '第一章 理解与定义',
    level: 1,
    parent_id: null,
    pdf_pages: [1, 4],
    printed_pages: [null, null],
    status: 'pending',
  }]
  await writeJson(layout(root).metadata(bookId), {
    book_id: bookId,
    title: '理解的条件',
    primary_discipline: 'philosophy',
    file: { source_path: 'C:/nope.pdf' },
  })
  await writeJson(layout(root).chapterMap(bookId), { book_id: bookId, chapters })
  await ensureDir(path.join(layout(root).sourceDir(bookId), 'text'))
  await fs.writeFile(path.join(layout(root).sourceDir(bookId), 'text', 'bk_v2_ch1.txt'), CHAPTER_TEXT, 'utf8')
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

  // ── 1. complete NLCF + argument + close reading ──────────────────────────────
  const counter = { nlcf: 0, reading: 0 }
  const prepared = await prepareChapter({ root, index, config, chat: stagedChat({ counter }), modelLabel: 'test:v2:' + Math.random().toString(36).slice(2, 8) }, target, { timeoutMs: 8000, jobId: 'job_nlcf_1' })
  check('prepare succeeds', prepared.status === 'ready', JSON.stringify(prepared.log?.status ?? prepared.status))
  check('NLCF runs exactly once, then one discipline reading call', counter.nlcf === 1 && counter.reading === 1, JSON.stringify(counter))
  check('all three TLCM layers attempted', ['surface', 'deep', 'pragmatic'].every(layer => prepared.log?.nlcf?.layers?.[layer] === 'success'), JSON.stringify(prepared.log?.nlcf?.layers))
  check('complete NLCF is not marked degraded', prepared.log?.nlcf?.status === 'complete' && prepared.log?.degraded === false, JSON.stringify({ status: prepared.log?.nlcf?.status, degraded: prepared.log?.degraded }))
  check('the chapter log carries the job id for observatory aggregation', prepared.log?.job_id === 'job_nlcf_1', String(prepared.log?.job_id))
  check('worker snapshot records MLF/NLCF/protocol/strategy versions',
    prepared.log?.mlf_versions?.methods?.version !== undefined
    && prepared.log?.mlf_versions?.nlcf?.version !== undefined
    && prepared.log?.general_protocol?.hash !== null
    && typeof prepared.log?.strategy?.hash === 'string',
    JSON.stringify({ mlf: prepared.log?.mlf_versions?.methods?.version, nlcf: prepared.log?.mlf_versions?.nlcf?.version, strategy: prepared.log?.strategy?.depth }))
  const types = (prepared.cards ?? []).map(card => card.type)
  check('chapter_note generated', types.includes('chapter_note'), types.join(','))
  check('argument card generated from a real argumentative chapter', types.includes('argument'), `${types.join(',')} | skipped=${JSON.stringify((prepared.skippedCards ?? []).map(card => card.reason))}`)
  check('close reading card generated from an interpretable passage', types.includes('close_reading'), types.join(','))
  const argumentCard = (prepared.cards ?? []).find(card => card.type === 'argument')
  const argumentSections = bodySections(argumentCard?.body ?? '')
  check('argument card fills every shipped required section',
    REQUIRED_SECTIONS.argument.map(section => section[0]).every(name => (argumentSections.get(name) ?? '').length >= 32),
    JSON.stringify([...argumentSections.keys()]))
  const closeCard = (prepared.cards ?? []).find(card => card.type === 'close_reading')
  const closeSections = bodySections(closeCard?.body ?? '')
  check('close reading card fills every shipped required section',
    REQUIRED_SECTIONS.close_reading.map(section => section[0]).every(name => (closeSections.get(name) ?? '').length >= 24),
    JSON.stringify([...closeSections.keys()]))
  check('no new card type is introduced', types.every(type => CARD_TYPES[type] !== undefined), types.join(','))
  check('every generated card carries the NLCF status tag',
    (prepared.cards ?? []).every(card => (card.tags ?? []).includes('nlcf:complete')), JSON.stringify(prepared.cards?.map(card => card.tags)))

  // Commit: real files + index + chapter state.
  const committed = await commitPrepared({ root, index, config }, prepared)
  check('commit writes cards', committed.log?.status === 'ok', JSON.stringify(committed.log?.status))
  const saved = index.listItems({})
  check('index holds argument and close_reading cards',
    saved.some(item => item.type === 'argument') && saved.some(item => item.type === 'close_reading'),
    saved.map(item => item.type).join(','))
  for (const item of saved) {
    // The index payload omits the body for size; validate the real file on disk.
    const card = await getCard({ root, index }, item.id)
    const validation = validateCard({ meta: { ...item, ...card.meta }, body: card.body ?? '' })
    check(`saved ${item.type} card passes the shipped validator`, validation.ok, validation.errors.slice(0, 2).join('；'))
  }

  // ── 2. partial NLCF ──────────────────────────────────────────────────────────
  const partialCounter = { nlcf: 0, reading: 0 }
  const partial = await prepareChapter({ root, index, config, chat: stagedChat({ counter: partialCounter, nlcf: () => nlcfReply({ status: 'partial', layers: {
    surface: { status: 'success', summary: '表层事实可用。' },
    deep: { status: 'failed', summary: '' },
    pragmatic: { status: 'success', summary: '语用功能可用。' },
  } }) }), modelLabel: 'test:v2:partial' }, target, { timeoutMs: 8000 })
  check('single failed layer yields partial, not unavailable', partial.log?.nlcf?.status === 'partial', JSON.stringify(partial.log?.nlcf))
  check('partial run is marked degraded', partial.log?.degraded === true && String(partial.log?.degraded_reason).includes('deep'), String(partial.log?.degraded_reason))
  check('reading still produces a chapter note after a partial NLCF', (partial.cards ?? []).some(card => card.type === 'chapter_note'))

  // ── 2b. not_applicable is a legitimate outcome, not a failed layer ──────────
  // 2.0.1 repair: §2.5/§8 forbid reporting a layer the text does not support as a
  // failure; only `failed`/`partial` may appear as unfinished layers.
  const naCounter = { nlcf: 0, reading: 0 }
  const notApplicable = await prepareChapter({ root, index, config, chat: stagedChat({ counter: naCounter, nlcf: () => nlcfReply({ status: 'partial', layers: {
    surface: { status: 'success', summary: '表层事实可用。' },
    deep: { status: 'not_applicable', summary: '本章没有可验证的深层意义现象。' },
    pragmatic: { status: 'success', summary: '语用功能可用。' },
  } }) }), modelLabel: 'test:v2:na' }, target, { timeoutMs: 8000 })
  check('not_applicable layer is recorded as not applicable, not as failed',
    (notApplicable.log?.nlcf?.not_applicable_layers ?? []).includes('deep') && !(notApplicable.log?.nlcf?.failed_layers ?? []).includes('deep'),
    JSON.stringify(notApplicable.log?.nlcf))
  check('degraded reason does not call a not_applicable layer a failure',
    String(notApplicable.log?.degraded_reason ?? '').includes('不适用层 deep') && !String(notApplicable.log?.degraded_reason ?? '').includes('失败/部分完成层 deep'),
    String(notApplicable.log?.degraded_reason))

  // ── 2c. one explicit-format retry on unparsable NLCF JSON (2.0.3) ───────────
  // Production data: 48 of 172 real NLCF runs returned prose/truncated JSON from
  // deepseek-flash; without a format retry those chapters degraded for a recoverable
  // formatting failure. The retry must stay a single extra attempt, not a third call.
  const retryCounter = { nlcf: 0, reading: 0 }
  let nlcfAttempt = 0
  const retried = await prepareChapter({ root, index, config, chat: stagedChat({ counter: retryCounter, nlcf: () => {
    nlcfAttempt += 1
    return nlcfAttempt === 1 ? '好的，我先分析这段文本，然后再给出 JSON。' : nlcfReply()
  } }), modelLabel: 'test:v2:retry' }, target, { timeoutMs: 8000 })
  check('a prose-only NLCF reply is retried once with a strict JSON demand', retryCounter.nlcf === 2 && retried.log?.nlcf?.status === 'complete', JSON.stringify({ calls: retryCounter.nlcf, status: retried.log?.nlcf?.status }))
  check('the NLCF log records the injected language-layer methods', Array.isArray(retried.log?.nlcf?.methods_injected?.injected) && retried.log.nlcf.methods_injected.injected.length > 0, JSON.stringify(retried.log?.nlcf?.methods_injected).slice(0, 320))
  const obsText = await fs.readFile(mlfLayout(root).observatoryRuns, 'utf8')
  const lastRecord = JSON.parse(obsText.trim().split('\n').at(-1))
  check('the observatory record carries the NLCF method audit and retry flag', Array.isArray(lastRecord.methods_injected) && lastRecord.methods_injected.length > 0 && lastRecord.format_retry === true, JSON.stringify({ methods: lastRecord.methods_injected?.length, retry: lastRecord.format_retry }))

  // ── 3. total NLCF failure: degrade, keep original text ──────────────────────
  const downCounter = { nlcf: 0, reading: 0 }
  const degraded = await prepareChapter({ root, index, config, chat: stagedChat({ counter: downCounter, nlcf: () => 'not json at all' }), modelLabel: 'test:v2:' + Math.random().toString(36).slice(2, 8) }, target, { timeoutMs: 8000 })
  check('NLCF failure does not throw and reading continues', degraded.status === 'ready' && downCounter.reading === 1, JSON.stringify({ status: degraded.status, calls: downCounter }))
  check('an unparsable NLCF reply is attempted twice before degradation', downCounter.nlcf === 2, JSON.stringify(downCounter))
  check('unavailable NLCF is marked on the log and the card tag',
    degraded.log?.nlcf?.status === 'unavailable' && (degraded.cards ?? []).every(card => (card.tags ?? []).includes('nlcf:unavailable')),
    JSON.stringify(degraded.log?.degraded_reason))

  // ── 4. fabricated NLCF citations are dropped ────────────────────────────────
  const fabricated = await prepareChapter({ root, index, config, chat: stagedChat({ counter: { nlcf: 0, reading: 0 }, nlcf: () => nlcfReply({ evidence: [{ pdf_page: 1, anchor_snippet: '这句话根本不在正文里', layer: 'surface' }] }) }), modelLabel: 'test:v2:' + Math.random().toString(36).slice(2, 8) }, target, { timeoutMs: 8000 })
  check('fabricated NLCF citation is rejected before it can reach a card', fabricated.log?.nlcf?.evidence_verified === 0, JSON.stringify(fabricated.log?.nlcf))

  // ── 5. no argument / close reading when the text does not support them ──────
  const plain = await prepareChapter({ root, index, config, chat: stagedChat({ counter: { nlcf: 0, reading: 0 }, reading: () => readingReply({ argument: null, closeReadings: [] }) }), modelLabel: 'test:v2:' + Math.random().toString(36).slice(2, 8) }, target, { timeoutMs: 8000 })
  const plainTypes = (plain.cards ?? []).map(card => card.type)
  check('no forced argument card when the text has no argument', !plainTypes.includes('argument'), plainTypes.join(','))
  check('no forced close reading when nothing needs close reading', !plainTypes.includes('close_reading'), plainTypes.join(','))
  // Model overreach: it returns a five-section argument but its own text_form says the
  // text is descriptive. The Worker must trust the declared form and skip the card.
  const overreach = await prepareChapter({ root, index, config, chat: stagedChat({ counter: { nlcf: 0, reading: 0 }, reading: () => JSON.stringify({ ...JSON.parse(readingReply()), text_form: { forms: ['descriptive'], basis: '纯描写', uncertain: '' } }) }), modelLabel: 'test:v2:' + Math.random().toString(36).slice(2, 8) }, target, { timeoutMs: 8000 })
  check('an argument card is refused when text_form is not argumentative', !(overreach.cards ?? []).some(card => card.type === 'argument') && (overreach.skippedCards ?? []).some(card => card.type === 'argument' && String(card.reason).includes('text_form')), JSON.stringify((overreach.skippedCards ?? []).map(card => card.reason)))

  // ── 5b. incompatible contract is refused, not interpreted ───────────────────
  const badContract = await prepareChapter({ root, index, config, chat: stagedChat({ counter: { nlcf: 0, reading: 0 }, nlcf: () => JSON.stringify({ ...JSON.parse(nlcfReply()), contract_version: 'nlcf-output/9.9' }) }), modelLabel: 'test:v2:' + Math.random().toString(36).slice(2, 8) }, target, { timeoutMs: 8000 })
  check('an incompatible contract_version degrades instead of being interpreted', badContract.log?.nlcf?.status === 'unavailable' && badContract.log?.nlcf?.contract_ok === false, JSON.stringify(badContract.log?.nlcf))

  // ── 6. observatory: task-level statistics only ──────────────────────────────
  const summary = await observatorySummary(root)
  check('observatory records every NLCF run', summary.runs >= 5, `runs=${summary.runs}`)
  check('observatory aggregates three-layer outcomes', Object.keys(summary.layers).length === 3 && summary.layers.deep.failed >= 1, JSON.stringify(summary.layers))
  const runs = await listRuns(root, { limit: 5 })
  check('stored runs carry version identity and no per-sentence log',
    runs.every(run => run.versions?.nlcf_version !== undefined) && !JSON.stringify(runs).includes('sentence_log'),
    JSON.stringify(runs[0]?.versions))
  check('observatory records rejected citations', summary.evidence.rejected >= 1, JSON.stringify(summary.evidence))
  check('observatory runs carry the job id', (await listRuns(root, { limit: 50 })).some(run => run.job_id === 'job_nlcf_1'), 'job_nlcf_1')

  // ── 7. MLF active package is loadable and says where it came from ───────────
  const status = await mlfStatus(root)
  check('MLF baseline package is loadable before any approval', status.active.methods.length >= 10 && status.versions.methods.origin === 'shipped_baseline', JSON.stringify({ methods: status.active.methods.length, origin: status.versions.methods.origin }))
  check('MLF skeleton exists on disk', (await readJson(mlfLayout(root).active)) !== undefined || status.origin === 'baseline_fallback')

  const failed = results.filter(result => !result.ok)
  console.log('')
  console.log(failed.length === 0 ? `ALL PASS (${results.length} checks)` : `FAILED ${failed.length}/${results.length}`)
  if (failed.length > 0) process.exitCode = 1
}

main().catch(error => {
  console.error('FATAL', error)
  process.exitCode = 1
})
