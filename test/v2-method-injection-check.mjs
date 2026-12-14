/**
 * v2.0 P1-1 method-injection checks.
 *
 * What this proves (behaviour, not "the file compiles"):
 *  1. a selected method's *steps* (not just its id/name) reach the NLCF prompt and the
 *     discipline reading prompt;
 *  2. inputs / outputs / not_applicable / limitations travel with it;
 *  3. only layers relevant to the stage are injected (NLCF gets language layers only);
 *  4. a method whose applicable_to does not match the task is not selected;
 *  5. competing methods are both present, never merged into one anonymous method;
 *  6. the job snapshot freezes method content: changing the source record afterwards
 *     does not change the strategy built from the snapshot;
 *  7. an over-budget method is skipped as a whole with an observable audit warning —
 *     its name is never passed off as "steps injected".
 *
 *   node --experimental-sqlite test/v2-method-injection-check.mjs
 */

import fs from 'node:fs/promises'
import path from 'node:path'

import { openIndex } from '../lib/search/index.js'
import { rebuildIndex } from '../lib/ingest/rebuild.js'
import { ensureKb, normalizeConfig } from '../lib/core/config.js'
import { layout } from '../lib/core/paths.js'
import { ensureDir, writeJson } from '../lib/core/fsx.js'
import { prepareChapter } from '../lib/learn/worker.js'
import { compactMlfSnapshot } from '../lib/learn/job-runner.js'
import { buildTaskStrategy } from '../lib/mlf/orchestrator.js'
import { buildMethodInjection, METHOD_BUDGETS } from '../lib/mlf/injection.js'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

const root = path.join(import.meta.dirname, '..', 'tmp', `v2-injection-${Date.now().toString(36)}`)
const bookId = 'bk_inj'
const chapterId = 'bk_inj_ch1'
const CHAPTER_TEXT = [
  '本章讨论意义如何在语境中生成。作者先给出一个定义，再指出定义依赖未被定义的背景，因此单靠定义不能说明理解。',
  '因此，如果定义依赖背景，那么把理解等同于定义就会循环。作者进一步指出，这种循环不是缺陷，而是理解的条件。',
  '不过，这个论证依赖一个未加论证的前提：背景本身必须可被理解。作者没有回应这个反驳，只留下一个注释。',
  '在风格上，本章使用「深渊」「迷雾」一类空间表达，使抽象的困难获得可感的形态。',
].join('\n').repeat(3)

const UNIQUE_STEP = '独特步骤：把每个概念放进四象限（文本事实/作者主张/理论解释/未决），逐格标注证据。'
const COMPETING_STEP = '竞争步骤：用谱系追溯检查概念在历史语境中的变形，不得与四象限结论合并。'
const CROSS_LAYER_STEP = '跨层步骤：写出暂定整体理解，再用局部证据修正。'

function method(overrides = {}) {
  return {
    method_id: 'm_test_quadrant',
    name: '四象限证据标注',
    version: '1.0.0',
    status: 'active',
    layer: 'deep',
    sharing: 'shared',
    applicable_to: { disciplines: ['philosophy'], text_types: ['all'] },
    problem: '把文本事实、作者主张、理论解释与未决判断混为一谈。',
    steps: [UNIQUE_STEP, '给每条判断标注来源类型。'],
    inputs: ['章节原文', 'NLCF 输出'],
    outputs: ['四象限标注', '未决清单'],
    not_applicable: ['纯列表页或无正文的章节'],
    limitations: ['依赖足够长的正文才能判断理论解释'],
    relations: ['与谱系追溯互补但不可通约，不得合并'],
    theory_sources: [{ book_id: bookId, source_kind: 'book', title: '注入测试书' }],
    origin: 'shipped_baseline',
    content_hash: 'hash_test_1',
    ...overrides,
  }
}

function competingMethod() {
  return method({
    method_id: 'm_test_genealogy',
    name: '谱系追溯',
    version: '0.9.0',
    steps: [COMPETING_STEP],
    content_hash: 'hash_test_2',
  })
}

function crossLayerMethod() {
  return method({
    method_id: 'm_test_cross',
    name: '整体—局部检验',
    version: '1.0.0',
    layer: 'cross_layer',
    steps: [CROSS_LAYER_STEP],
    applicable_to: { disciplines: ['philosophy'], text_types: ['all'] },
    content_hash: 'hash_test_3',
  })
}

function wrongDisciplineMethod() {
  return method({
    method_id: 'm_test_sociology',
    name: '社会学抽样检验',
    version: '1.0.0',
    steps: ['独特错误步骤：按抽样框计算置信区间。'],
    applicable_to: { disciplines: ['sociology'], text_types: ['all'] },
    content_hash: 'hash_test_4',
  })
}

function snapshotWith(methods) {
  return compactMlfSnapshot({
    origin: 'baseline_fallback',
    versions: { methods: { version: 'test/1', hash: 'bundle_test' }, capabilities: { version: 'test/1' }, nlcf: { version: 'nlcf/2.0.0' } },
    warnings: [],
    methods,
    capabilities: [],
  })
}

function nlcfReply() {
  return JSON.stringify({
    contract_version: 'nlcf-output/1.0',
    nlcf_version: 'nlcf/2.0.0',
    tlcm_version: 'tlcm/1.0.0',
    status: 'complete',
    layers: {
      surface: { status: 'success', summary: '出现定义、条件与否定结构。', observations: [] },
      deep: { status: 'success', summary: '存在空间表达与未论证前提。', alternative_analyses: [] },
      pragmatic: { status: 'success', summary: '功能是提出反驳。', function_hypotheses: [] },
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
    text_form: { forms: ['argumentative', 'hermeneutic'], basis: '有反驳结构', uncertain: '' },
    chapter_note: {
      '核心问题': '本章追问意义能否被定义穷尽，并给出否定回答。',
      '本章功能': '承接定义讨论，转入解释学循环的条件分析。',
      '关键论点': '整体理解是「定义不足以承载理解」；局部证据显示论证依赖未论证前提，故修正为条件性结论。',
      '概念与用法': '「解释学循环」在本章是理解的条件而非缺陷，边界是无法解释不可理解的背景。',
      '与前后的关系': '上承定義的限度，下启背景条件的追问。',
      '待复核': '「背景可理解」这一前提仍未论证，需要回查其他章节。',
    },
    concepts: [],
    argument: null,
    close_readings: [],
    evidence: [
      { pdf_page: 1, anchor_snippet: '任何定义都预设了一个未被定义的背景' },
      { pdf_page: 1, anchor_snippet: '这种循环不是缺陷' },
    ],
    confidence: 'low',
    confidence_reason: '注入测试',
  })
}

async function seed() {
  await ensureKb(root)
  await writeJson(layout(root).metadata(bookId), {
    book_id: bookId,
    title: '注入测试书',
    primary_discipline: 'philosophy',
    file: { source_path: 'C:/nope.pdf' },
  })
  await writeJson(layout(root).chapterMap(bookId), {
    book_id: bookId,
    chapters: [{ chapter_id: chapterId, ordinal: 1, title: '第一章 意义', level: 1, parent_id: null, pdf_pages: [1, 4], printed_pages: [null, null], status: 'pending' }],
  })
  await ensureDir(path.join(layout(root).sourceDir(bookId), 'text'))
  await fs.writeFile(path.join(layout(root).sourceDir(bookId), 'text', `${chapterId}.txt`), CHAPTER_TEXT, 'utf8')
  const config = normalizeConfig({})
  config.embedding = { ...config.embedding, model: '' }
  const index = await openIndex(root)
  await rebuildIndex({ root, index, config }, { embed: false })
  return { index, config }
}

function capturingChat(store) {
  return async prompt => {
    const text = String(prompt)
    if (text.includes('NLCF（自然语言理解基础层）')) {
      store.nlcf.push(text)
      return nlcfReply()
    }
    store.reading.push(text)
    return readingReply()
  }
}

async function main() {
  await fs.rm(root, { recursive: true, force: true })
  const { index, config } = await seed()
  const target = { book: index.getBook(bookId), chapter: index.listChapters(bookId)[0] }

  const mlf = snapshotWith([method(), competingMethod(), crossLayerMethod(), wrongDisciplineMethod()])
  const prompts = { nlcf: [], reading: [] }
  const prepared = await prepareChapter(
    { root, index, config, chat: capturingChat(prompts), modelLabel: 'test:inject:' + Math.random().toString(36).slice(2, 8) },
    target,
    { timeoutMs: 8000, mlfSnapshot: mlf, generalProtocolSnapshot: { text: '总协议：证据先行。', id: 'general', version: 1, hash: 'h1', source: 'test' } },
  )
  const nlcfPrompt = prompts.nlcf[0] ?? ''
  const readingPrompt = prompts.reading[0] ?? ''
  check('prepare succeeds with an injected snapshot', prepared.status === 'ready', String(prepared.status))
  check('selected method steps reach the discipline prompt', readingPrompt.includes(UNIQUE_STEP), UNIQUE_STEP.slice(0, 20))
  check('inputs reach the discipline prompt', readingPrompt.includes('需要的输入：章节原文；NLCF 输出'))
  check('outputs reach the discipline prompt', readingPrompt.includes('预期输出：四象限标注；未决清单'))
  check('not_applicable reaches the discipline prompt', readingPrompt.includes('不适用条件：纯列表页或无正文的章节'))
  check('limitations reach the discipline prompt', readingPrompt.includes('局限：依赖足够长的正文'))
  check('the model is told it may answer "not applicable this time"', readingPrompt.includes('本次不适用'))
  check('NLCF prompt carries language-layer method steps', nlcfPrompt.includes(UNIQUE_STEP))
  check('NLCF prompt excludes cross-layer-only methods', !nlcfPrompt.includes(CROSS_LAYER_STEP))
  check('NLCF prompt sections only language-layer methods', nlcfPrompt.includes('只注入 TLCM 语言层方法'))
  check('discipline prompt carries cross-layer methods', readingPrompt.includes(CROSS_LAYER_STEP))
  check('a method whose discipline does not match is not selected', !readingPrompt.includes('抽样框') && !nlcfPrompt.includes('抽样框'))
  check('competing methods are both present and not merged', readingPrompt.includes(UNIQUE_STEP) && readingPrompt.includes(COMPETING_STEP) && readingPrompt.includes('不得合并'))
  check('the log records injected method ids, versions and content hashes', (prepared.log?.method_injection?.injected ?? []).some(entry => entry.method_id === 'm_test_quadrant' && entry.version === '1.0.0' && entry.content_hash === 'hash_test_1'), JSON.stringify(prepared.log?.method_injection?.injected))
  check('the NLCF run records its own injection audit', (prepared.log?.nlcf?.run_id ?? '') !== '' && prepared.log?.method_injection?.stage === 'discipline')

  // ── snapshot freezing ──────────────────────────────────────────────────────
  const liveMethod = method()
  const frozen = compactMlfSnapshot({ origin: 'active', versions: {}, warnings: [], methods: [liveMethod], capabilities: [] })
  liveMethod.steps = ['被修改后的新步骤：这条不应出现在冻结策略里。']
  const strategyFromFrozen = buildTaskStrategy({ text: CHAPTER_TEXT, book: target.book, chapter: target.chapter, mlf: frozen, discipline: 'philosophy' })
  const frozenMethod = (strategyFromFrozen.methods ?? []).find(entry => entry.method_id === 'm_test_quadrant')
  check('job snapshot preserves the old steps after the source record changes', frozenMethod?.steps?.includes(UNIQUE_STEP) === true && !frozenMethod?.steps?.some(step => step.includes('被修改后的新步骤')), JSON.stringify(frozenMethod?.steps?.slice(0, 1)))

  // ── budget: skip the whole method, never silently cut its steps ─────────────
  const hugeSteps = Array.from({ length: 5 }, (_, at) => `超长步骤${at}：${'证据与推理说明'.repeat(120)}`)
  const huge = method({ method_id: 'm_test_huge', name: '超预算方法', steps: hugeSteps, content_hash: 'hash_big' })
  const budgetInput = [huge]
  const injection = buildMethodInjection(budgetInput, { stage: 'discipline', budget: METHOD_BUDGETS.discipline })
  check('an over-budget method is skipped as a whole', injection.audit.injected.length === 0 && injection.audit.skipped.length === 1, JSON.stringify(injection.audit.skipped))
  check('the skip reason is observable and mentions the budget', String(injection.audit.skipped[0]?.reason).includes('预算'))
  check('skipped method steps are not rendered at all', !injection.lines.join('\n').includes('超长步骤0'))

  // ── a method with more than five short steps is not silently cut ────────────
  const sixSteps = Array.from({ length: 6 }, (_, at) => `第六条步骤${at + 1}：把四象限结论与局部证据逐条对照。`)
  const sixMethod = method({ method_id: 'm_test_six_steps', name: '六步方法', steps: sixSteps, content_hash: 'hash_six' })
  const sixInjection = buildMethodInjection([sixMethod], { stage: 'discipline' })
  check('every declared step of a six-step method is injected (no silent drop at step 6)',
    sixSteps.every(step => sixInjection.lines.join('\n').includes(step)) && sixInjection.audit.injected.length === 1,
    JSON.stringify({ injected_steps: sixInjection.audit.injected[0]?.steps, lines: sixInjection.lines.length }))

  const prompts2 = { nlcf: [], reading: [] }
  const budgetPrepared = await prepareChapter(
    { root, index, config, chat: capturingChat(prompts2), modelLabel: 'test:inject:budget:' + Math.random().toString(36).slice(2, 8) },
    target,
    { timeoutMs: 8000, mlfSnapshot: snapshotWith([huge]), generalProtocolSnapshot: { text: '总协议。', id: 'general', version: 1, hash: 'h1', source: 'test' } },
  )
  const budgetPrompt = prompts2.reading[0] ?? ''
  check('over-budget method reaches the log as a warning', (budgetPrepared.log?.method_injection?.warnings ?? []).length >= 1, JSON.stringify(budgetPrepared.log?.method_injection?.warnings))
  check('the prompt states the method was not injected instead of pretending', budgetPrompt.includes('未注入：m_test_huge') && !budgetPrompt.includes('超长步骤0'))

  const failed = results.filter(result => !result.ok)
  console.log('')
  console.log(failed.length === 0 ? `ALL PASS (${results.length} checks)` : `FAILED ${failed.length}/${results.length}`)
  if (failed.length > 0) process.exitCode = 1
}

main().catch(error => {
  console.error('FATAL', error)
  process.exitCode = 1
})
