/**
 * v2.0 P1-3 Comprehensive semantic-synthesis checks.
 *
 * What this proves:
 *  1. the model prompt contains the real card/annotation text, not only source ids and
 *     keyword counts;
 *  2. fabricated source ids are rejected before they can enter any report;
 *  3. both frozen knowledge domains get their own batches and traceable results;
 *  4. `inventory_complete` and `semantic_synthesis_complete` are separate states and a
 *     run without a model can never claim the latter;
 *  5. an interrupted run resumes from the last completed batch and does not re-call a
 *     finished one;
 *  6. candidates stay `needs_research`; a re-run never demotes an approved proposal;
 *  7. the required artifacts exist (inventory/coverage/semantic reports, divergence
 *     registry, candidate methods, run state).
 *
 *   node --experimental-sqlite test/v2-comprehensive-semantic-check.mjs
 */

import fs from 'node:fs/promises'
import path from 'node:path'

import { openIndex } from '../lib/search/index.js'
import { rebuildIndex } from '../lib/ingest/rebuild.js'
import { ensureKb, normalizeConfig } from '../lib/core/config.js'
import { layout } from '../lib/core/paths.js'
import { ensureDir, readJson, readText, writeJson } from '../lib/core/fsx.js'
import { runComprehensive } from '../lib/mlf/comprehensive.js'
import { runSemanticSynthesis, semanticLayout } from '../lib/mlf/semantic-synthesis.js'
import { readProposal, decideProposal } from '../lib/mlf/governance.js'
import { mlfPath, ensureMlf } from '../lib/mlf/store.js'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

const root = path.join(import.meta.dirname, '..', 'tmp', `v2-semantic-${Date.now().toString(36)}`)
const BOOK = 'bk_sem'
const CHAPTER = 'bk_sem_ch1'

function card(id, type, title, bodySections) {
  return [
    '---',
    `id: ${id}`,
    `type: ${type}`,
    `title: ${title}`,
    'review_status: needs_review',
    'confidence: low',
    'confidence_reason: 语义综合测试',
    'created_at: 2026-01-01T00:00:00.000Z',
    'updated_at: 2026-01-01T00:00:00.000Z',
    `book_ids: ["${BOOK}"]`,
    `chapter_ids: ["${CHAPTER}"]`,
    'evidence:',
    `  - book_id: ${BOOK}`,
    `    chapter_id: ${CHAPTER}`,
    '    pdf_page: 1',
    '    anchor_snippet: 测试用原文片段',
    '---',
    '',
    ...Object.entries(bodySections).flatMap(([name, value]) => [`## ${name}`, value, '']),
  ].join('\n')
}

const CARDS = [
  card('k_sem_metaphor', 'concept', '隐喻映射与意义生成', {
    '语境定义': '隐喻不是词语替换，而是源域向目标域的结构映射；意义在映射中被生成，而不是被搬运。',
    '概念边界': '隐喻解释范围限于有系统映射的表达；单一修辞装饰不能直接推为概念隐喻。',
    '理论功能': '说明意义生成研究如何把隐喻映射操作化，并保留替代解释。',
    '适用范围': '适用于理论文本中的稳定隐喻；不适合无重复映射的偶发比喻。',
  }),
  card('k_sem_epistemology', 'concept', '认识的条件与限度', {
    '语境定义': '认识论讨论知识成立的条件，康德式先验进路追问经验所以可能的条件。',
    '概念边界': '认识条件不等同于心理过程；怀疑论挑战不能靠定义消解。',
    '理论功能': '为认知与认识论研究提供条件分析框架，并标出归纳与因果推断的局限。',
    '适用范围': '适用于经验与先验条件的区分；不适用于纯形式逻辑证明。',
  }),
  card('k_sem_note', 'chapter_note', '第一章 意义与认识', {
    '核心问题': '意义如何生成，认识的条件是什么；本章把隐喻映射与先验条件并置讨论。',
    '本章功能': '把意义生成研究与认识论问题连接起来，形成跨学科的问题结构。',
    '关键论点': '暂定整体是意义在映射中生成；局部证据显示作者还依赖未被论证的背景条件。',
    '概念与用法': '隐喻与先验在章内承担不同功能，不能因为同属“结构”就视为同一概念。',
    '与前后的关系': '上承语言分析，下启认识条件。',
    '待复核': '背景条件是否可被经验检验仍未解决。',
  }),
]

function fabricatedReply() {
  return JSON.stringify({
    theory_traditions: [{ name: '编造传统', authors: ['无'], object: '无', problem: '无', source_refs: ['k_fabricated_999'] }],
    concepts: [],
    claims: [],
    divergences: [],
    candidate_methods: [],
    coverage: { topics_covered: [], source_missing: [] },
    warnings: [],
  })
}

/** Fake model: reads the allowlist from the prompt and returns valid + invalid items. */
function semanticReply(prompt) {
  const text = String(prompt)
  const allow = (text.match(/来源 id 白名单：([^\n]+)/)?.[1] ?? '').split(',').map(value => value.trim()).filter(Boolean)
  const refs = allow.slice(0, 2)
  if (refs.length === 0) return fabricatedReply()
  return JSON.stringify({
    theory_traditions: [{ name: `传统-${refs[0]}`, authors: ['作者A'], object: '意义/认识', problem: '条件问题', source_refs: [refs[0]] }],
    concepts: [
      { name: '映射', contextual_sense: '源域到目标域的结构对应', theoretical_function: '解释意义生成', limitations: '只适用于有系统映射的文本', source_refs: [refs[0]] },
      { name: '无来源概念', contextual_sense: '测试', theoretical_function: '测试', limitations: '测试', source_refs: [] },
    ],
    claims: [
      { claim: '意义在映射中生成，而不是词语替换。', claim_kind: 'theoretical', source_refs: [refs[0]] },
      { claim: '编造来源的判断', claim_kind: 'theoretical', source_refs: ['k_fabricated_999'] },
    ],
    divergences: [{ between: ['映射理论', '先验条件论'], relation: 'competing', basis: '一个从语言结构出发，一个从认识条件出发', source_refs: [refs[0]] }],
    candidate_methods: [{
      name: '源域—目标域—证据三元组检查',
      layer: 'deep',
      problem: '避免把一切深层意义都判为隐喻',
      steps: ['定位表达并抽出源域与目标域', '为每组映射写逐字证据', '检查未投射特征与替代解释'],
      inputs: ['章节原文', '语言学注释'],
      outputs: ['映射记录', '证据片段'],
      text_types: ['theoretical', 'literary'],
      not_applicable: ['没有重复映射的偶发比喻'],
      limitations: ['依赖足够的上下文'],
      source_refs: [refs[0]],
    }],
    coverage: { topics_covered: ['metaphor'], source_missing: [] },
    warnings: [],
  })
}

function goodChat(counter) {
  return async prompt => {
    counter.calls += 1
    counter.prompts.push(String(prompt))
    return semanticReply(prompt)
  }
}

function failingChat(counter) {
  return async prompt => {
    counter.calls += 1
    if (counter.calls > 1) throw new Error('模拟模型中断')
    counter.prompts.push(String(prompt))
    return semanticReply(prompt)
  }
}

async function seed() {
  await ensureKb(root)
  await ensureMlf(root)
  await writeJson(layout(root).metadata(BOOK), { book_id: BOOK, title: '意义与认识', primary_discipline: 'philosophy', file: { source_path: 'C:/nope.pdf' } })
  await writeJson(layout(root).chapterMap(BOOK), {
    book_id: BOOK,
    chapters: [{ chapter_id: CHAPTER, ordinal: 1, title: '第一章 意义与认识', level: 1, parent_id: null, pdf_pages: [1, 10], printed_pages: [null, null], status: 'analyzed' }],
  })
  await ensureDir(path.join(layout(root).sourceDir(BOOK), 'text'))
  await fs.writeFile(path.join(layout(root).sourceDir(BOOK), 'text', `${CHAPTER}.txt`), '本章讨论隐喻映射与认识条件。'.repeat(20), 'utf8')
  await ensureDir(layout(root).itemsDir('concept'))
  await ensureDir(layout(root).itemsDir('chapter_note'))
  await fs.writeFile(layout(root).item('concept', 'k_sem_metaphor'), CARDS[0], 'utf8')
  await fs.writeFile(layout(root).item('concept', 'k_sem_epistemology'), CARDS[1], 'utf8')
  await fs.writeFile(layout(root).item('chapter_note', 'k_sem_note'), CARDS[2], 'utf8')
  const config = normalizeConfig({})
  config.embedding = { ...config.embedding, model: '' }
  const index = await openIndex(root)
  await rebuildIndex({ root, index, config }, { embed: false })
  return { index, config }
}

async function main() {
  await fs.rm(root, { recursive: true, force: true })
  const { index, config } = await seed()

  // ── no model: inventory only, never semantic complete ─────────────────────
  const deterministic = await runComprehensive({ root, index, config }, { resume: false, useModel: false })
  check('a deterministic run reports inventory_complete', deterministic.completion?.inventory_complete === true)
  check('a deterministic run does NOT claim semantic synthesis', deterministic.completion?.semantic_synthesis_complete === false && deterministic.semantic === null, JSON.stringify(deterministic.completion))
  check('the skip reason is explicit, not silent', String(deterministic.completion?.semantic_skipped ?? '').includes('不声称已完成语义综合'))
  check('inventory report exists', (await readText(semanticLayout(root).inventoryReport)) !== undefined)
  check('coverage report exists', (await readText(semanticLayout(root).coverageReport)) !== undefined)

  // ── model run: real material, both domains, traceable output ──────────────
  const counter = { calls: 0, prompts: [] }
  const run = await runComprehensive({ root, index, config, chat: goodChat(counter), modelLabel: 'test:semantic' }, { resume: false, useModel: true })
  check('the semantic run completes', run.status === 'completed' && run.completion?.semantic_synthesis_complete === true, JSON.stringify({ status: run.status, completion: run.completion }))
  check('the model prompt contains real card text, not only ids/counts', counter.prompts.some(prompt => prompt.includes('源域向目标域的结构映射')) && counter.prompts.some(prompt => prompt.includes('康德式先验进路')))
  check('the model prompt carries source ids alongside the material', counter.prompts.every(prompt => /k_sem_/.test(prompt)), JSON.stringify(counter.prompts.map(prompt => prompt.slice(0, 60))))
  check('both frozen knowledge domains produce their own batches', new Set(counter.prompts.map(prompt => prompt.match(/domain_id=([^\s；]+)/)?.[1])).size === 2, JSON.stringify(counter.prompts.map(prompt => prompt.match(/domain_id=([^\s；]+)/)?.[1])))
  const semanticState = await readJson(semanticLayout(root).state)
  check('semantic state records completed batches and source coverage', semanticState?.completion?.completed_batches === semanticState?.completion?.planned_batches && semanticState?.completion?.processed_sources > 0, JSON.stringify(semanticState?.completion?.completed_batches))
  check('every completed batch has a durable output file', (await fs.readdir(semanticLayout(root).batchDir)).length === semanticState?.completion?.planned_batches)
  check('fabricated source ids are rejected before entering a report', (await fs.readdir(semanticLayout(root).batchDir)).length > 0 && JSON.stringify(await readJson(semanticLayout(root).batchDir + '/' + (await fs.readdir(semanticLayout(root).batchDir))[0])).includes('白名单之外的来源'))
  check('the semantic report exists and mentions theory traditions', String(await readText(semanticLayout(root).semanticReport)).includes('理论传统'))
  check('the divergence registry exists with a recorded divergence', (await readJson(semanticLayout(root).divergenceRegistry))?.divergences?.length >= 1)
  const candidates = (await readJson(semanticLayout(root).candidateMethods))?.candidates ?? []
  check('candidate methods are proposals, not Active', candidates.length >= 1 && candidates.every(candidate => candidate.status === 'needs_research'), JSON.stringify(candidates.map(candidate => candidate.status)))
  const proposal = await readProposal(root, candidates[0].proposal_id)
  check('the candidate proposal content carries executable steps and sources', proposal !== undefined && (proposal.content.steps ?? []).length >= 1 && (proposal.content.theory_sources ?? []).length >= 1)
  check('a run with useful batches cannot silently claim failure', run.completion?.semantic?.failed_batches === 0, JSON.stringify(run.completion?.semantic))
  check('result.json separates the two completion states', (await readJson(mlfPath(root, 'comprehensive', 'result.json')))?.completion?.semantic_synthesis_complete === true)

  // ── resume: failed batches rerun, finished batches are not re-called ──────
  const firstCounter = { calls: 0, prompts: [] }
  await fs.rm(semanticLayout(root).state, { force: true })
  const interrupted = await runSemanticSynthesis({ root, index, chat: failingChat(firstCounter), modelLabel: 'test:semantic' }, { resume: false })
  check('an interrupted run is partial and names failed batches', interrupted.status === 'partial' && interrupted.completion.failed_batches >= 1 && interrupted.completion.completed_batches >= 1, JSON.stringify({ status: interrupted.status, completion: interrupted.completion }))
  check('an interrupted run does NOT set semantic_synthesis_complete', interrupted.semantic_synthesis_complete === false)
  const resumeCounter = { calls: 0, prompts: [] }
  const resumed = await runSemanticSynthesis({ root, index, chat: goodChat(resumeCounter), modelLabel: 'test:semantic' }, { resume: true })
  check('resume finishes the synthesis', resumed.semantic_synthesis_complete === true, JSON.stringify({ calls: resumeCounter.calls, completion: resumed.completion }))
  check('resume does not re-call the already-finished batch', resumeCounter.calls < interrupted.completion.planned_batches, JSON.stringify({ calls: resumeCounter.calls, planned: interrupted.completion.planned_batches }))
  check('resume keeps the completed batch output', (await fs.readdir(semanticLayout(root).batchDir)).length === interrupted.completion.planned_batches)

  // ── approved proposals are not demoted by a re-run ────────────────────────
  const approvedCandidate = (await readJson(semanticLayout(root).candidateMethods)).candidates[0]
  await decideProposal(root, { proposalId: approvedCandidate.proposal_id, decision: 'approved', actor: 'human', note: '测试批准' })
  const rerunCounter = { calls: 0, prompts: [] }
  const rerun = await runSemanticSynthesis({ root, index, chat: goodChat(rerunCounter), modelLabel: 'test:semantic' }, { resume: false })
  check('a fresh re-run keeps the approved proposal approved', (await readProposal(root, approvedCandidate.proposal_id))?.status === 'approved', JSON.stringify({ status: rerun.status, calls: rerunCounter.calls }))
  const rerunCandidate = (await readJson(semanticLayout(root).candidateMethods)).candidates.find(candidate => candidate.proposal_id === approvedCandidate.proposal_id)
  check('the re-run reports the candidate as already approved', rerunCandidate?.status === 'already_approved', JSON.stringify(rerunCandidate))

  const failed = results.filter(result => !result.ok)
  console.log('')
  console.log(failed.length === 0 ? `ALL PASS (${results.length} checks)` : `FAILED ${failed.length}/${results.length}`)
  if (failed.length > 0) process.exitCode = 1
}

main().catch(error => {
  console.error('FATAL', error)
  process.exitCode = 1
})
