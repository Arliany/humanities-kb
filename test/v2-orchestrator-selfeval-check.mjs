/**
 * v2.0 Strategy Orchestrator, capability self-evaluation and incremental synthesis.
 *
 * Phase 5 acceptance (§29):
 *  - depth follows text size/complexity and never skips the NLCF layers;
 *  - a task-level strategy writes nothing back to the formal library;
 *  - self-evaluation uses observable signals and may only produce a candidate;
 *  - an experiment is scoped, closable, and moves the method to `tested` (never Active);
 *  - incremental synthesis analyses only what changed and never re-reads the whole library.
 *
 *   node --experimental-sqlite test/v2-orchestrator-selfeval-check.mjs
 */

import fs from 'node:fs/promises'
import path from 'node:path'

import { ensureKb, normalizeConfig } from '../lib/core/config.js'
import { layout } from '../lib/core/paths.js'
import { ensureDir, readJson, writeJson } from '../lib/core/fsx.js'
import { openIndex } from '../lib/search/index.js'
import { rebuildIndex } from '../lib/ingest/rebuild.js'
import { buildTaskStrategy, chooseDepth, profileText } from '../lib/mlf/orchestrator.js'
import { loadActiveMlf, recordExperiment, completeExperiment, listExperiments, mlfStatus } from '../lib/mlf/governance.js'
import { evaluateCapability } from '../lib/mlf/self-eval.js'
import { runComprehensive, runIncrementalComprehensive } from '../lib/mlf/comprehensive.js'
import { mlfLayout } from '../lib/mlf/store.js'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

const root = path.join(import.meta.dirname, '..', 'tmp', `v2-orch-${Date.now().toString(36)}`)
const BOOK = 'bk_orch'

function conceptCard(id, title, annotationExpression, createdAt) {
  return [
    '---',
    `id: ${id}`,
    'type: concept',
    `title: ${title}`,
    'review_status: needs_review',
    'confidence: low',
    'confidence_reason: 测试卡',
    `created_at: ${createdAt}`,
    `updated_at: ${createdAt}`,
    `book_ids: ["${BOOK}"]`,
    `chapter_ids: ["bk_orch_ch1"]`,
    'evidence:',
    `  - book_id: ${BOOK}`,
    '    chapter_id: bk_orch_ch1',
    '    pdf_page: 1',
    `    anchor_snippet: ${annotationExpression}`,
    '---',
    '',
    '## 语境定义',
    '测试用概念卡，用于验证增量综合是否只读取变化部分。',
    '',
    '## 概念边界',
    '测试用概念卡。',
    '',
    '## 理论功能',
    '测试用概念卡。',
    '',
    '## 适用范围',
    '测试用概念卡。',
    '',
    '## 语言学分析',
    '<!-- hkb-linguistics:begin -->',
    JSON.stringify({
      schema_version: 'hkb-linguistics-annotation/v1',
      created_by: 'agent',
      units: [{
        unit_id: 'u1',
        unit_type: 'metaphor_mapping',
        analysis_origin: 'agent_analysis',
        expression: annotationExpression,
        mechanism: 'metaphor',
        source_domain: '建筑',
        target_domain: '理论',
        mapping_pairs: [{ source_element: '地基', target_element: '前提', evidence_refs: [] }],
        evidence_refs: [{ book_id: BOOK, chapter_id: 'bk_orch_ch1', pdf_page: 1, anchor_snippet: annotationExpression }],
        knowledge_kind: 'AGENT_ANALYSIS',
        support_status: 'supported',
        confidence_label: 'medium',
      }],
    }),
    '<!-- hkb-linguistics:end -->',
    '',
  ].join('\n')
}

async function reindex(index, config) {
  await rebuildIndex({ root, index, config }, { embed: false })
}

async function main() {
  await fs.rm(root, { recursive: true, force: true })
  await ensureKb(root)
  await writeJson(layout(root).metadata(BOOK), { book_id: BOOK, title: '编排测试书', primary_discipline: 'philosophy', file: { source_path: 'C:/nope.pdf' } })
  await writeJson(layout(root).chapterMap(BOOK), {
    book_id: BOOK,
    chapters: [{ chapter_id: 'bk_orch_ch1', ordinal: 1, title: '第一章', level: 1, parent_id: null, pdf_pages: [1, 2], printed_pages: [null, null], status: 'pending' }],
  })
  await ensureDir(path.join(layout(root).sourceDir(BOOK), 'text'))
  await fs.writeFile(path.join(layout(root).sourceDir(BOOK), 'text', 'bk_orch_ch1.txt'), '思想是一栋建筑。'.repeat(30), 'utf8')
  await ensureDir(layout(root).itemsDir('concept'))
  await fs.writeFile(path.join(layout(root).itemsDir('concept'), 'k_orch_1.md'), conceptCard('k_orch_1', '建筑隐喻', '思想是一栋建筑', '2026-01-01T00:00:00.000Z'), 'utf8')
  const config = normalizeConfig({})
  config.embedding = { ...config.embedding, model: '' }
  const index = await openIndex(root)
  try {
    await reindex(index, config)

    // ── depth classification ───────────────────────────────────────────────────
    const shortProfile = profileText('本章交代背景。'.repeat(20))
    const mediumProfile = profileText('作者因此提出前提，并给出结论。'.repeat(400))
    const deepProfile = profileText(`${'辩证运动 扬弃 谱系追溯 因此 所以 前提 结论 隐喻 象征 如同 数据 样本 '.repeat(400)}`)
    check('a short simple chapter is classified light', chooseDepth(shortProfile) === 'light', JSON.stringify(shortProfile.chars))
    check('a medium argumentative chapter is standard', chooseDepth(mediumProfile) === 'standard', JSON.stringify({ chars: mediumProfile.chars, complexity: mediumProfile.complexity }))
    check('a long, dialectical/figurative chapter is deep', chooseDepth(deepProfile) === 'deep', JSON.stringify({ chars: deepProfile.chars, complexity: deepProfile.complexity }))
    const mlf = await loadActiveMlf(root)
    const strategy = buildTaskStrategy({ text: '作者因此提出前提，并给出结论。'.repeat(200), book: { book_id: BOOK, primary_discipline: 'philosophy' }, chapter: { chapter_id: 'bk_orch_ch1' }, mlf, jobId: 'job_o' })
    check('the strategy selects formal methods and records risks', strategy.methods.length >= 2 && Array.isArray(strategy.risks) && typeof strategy.strategy_hash === 'string', JSON.stringify({ methods: strategy.methods.length }))
    check('the strategy never writes a method back to disk', (await mlfStatus(root)).versions.methods.origin === 'shipped_baseline')

    // ── self evaluation ────────────────────────────────────────────────────────
    const evaluation = await evaluateCapability({ root, index }, { capabilityId: 'natural_language_comprehension' })
    check('self-evaluation records scope, materials and versions', evaluation.ok === true && evaluation.evaluation.scope.includes('natural_language_comprehension') && evaluation.evaluation.materials.length >= 2 && evaluation.evaluation.versions.methods !== undefined)
    check('self-evaluation declares unknown when there is no NLCF run or human review', evaluation.evaluation.uncertain_samples.length >= 1 && evaluation.evaluation.unknowns.length >= 2, JSON.stringify(evaluation.evaluation.uncertain_samples.slice(0, 2)))
    check('self-evaluation writes a report but does not touch Active', (await readJson(path.join(mlfLayout(root).evaluationsDir, `${evaluation.evaluation.evaluation_id}.json`))) !== undefined && (await readJson(mlfLayout(root).active)).methods.origin === 'shipped_baseline')
    check('self-evaluation without traceable sources refuses to fabricate a candidate', evaluation.proposal === null || evaluation.proposal.skipped === true || evaluation.proposal.ok === false, JSON.stringify(evaluation.proposal))

    // ── experiment: scoped, closable, never Active ─────────────────────────────
    const experimental = {
      method_id: 'm_exp_orch',
      name: '实验性隐喻追踪',
      version: '0.0.1',
      layer: 'deep',
      status: 'experimental',
      problem: '限定范围内试验隐喻追踪',
      steps: ['定位', '比较'],
      inputs: ['原文'],
      outputs: ['记录'],
      applicable_to: { disciplines: ['philosophy'], text_types: ['all'] },
      not_applicable: ['无'],
      limitations: ['仅实验'],
      theory_sources: [{ book_id: BOOK, source_kind: 'book' }],
      content_hash: 'placeholder',
    }
    await writeJson(path.join(mlfLayout(root).methodsDir('experimental'), 'm_exp_orch.json'), experimental)
    // 2.0 repair: a running experiment must carry a positive max_chapters (bounded trial).
    const experiment = await recordExperiment(root, { method_id: 'm_exp_orch', method_version: '0.0.1', scope: { book_ids: [BOOK], max_chapters: 1 } })
    const completed = await completeExperiment(root, experiment.experiment.experiment_id, {
      observations: ['在 1 个章节上运行', '出现一次过度解释'],
      result: { passed: 1, failed: 0, uncertain: 1 },
      note: '实验结束',
    })
    check('completing an experiment records observations and result', completed.ok === true && completed.experiment.status === 'completed' && completed.experiment.result.passed === 1)
    const tested = await readJson(path.join(mlfLayout(root).methodsDir('tested'), 'm_exp_orch.json'))
    check('a completed experiment moves the method to tested, not Active', tested?.status === 'tested' && !(await loadActiveMlf(root)).methods.some(method => method.method_id === 'm_exp_orch'))
    check('the completion message says approval is still required', String(completed.next_step).includes('人类审批'))
    check('a completed experiment cannot be completed twice', await completeExperiment(root, experiment.experiment.experiment_id, {}).then(() => false).catch(() => true))

    // ── incremental synthesis ─────────────────────────────────────────────────
    const full = await runComprehensive({ root, index }, { resume: false })
    check('a full run exists before incremental', full.ok === true && full.status === 'completed')
    const noChange = await runIncrementalComprehensive({ root, index }, {})
    check('an unchanged library produces no writes and says so', noChange.ok === true && noChange.changed_cards === 0 && String(noChange.note).includes('不做任何写入'), JSON.stringify(noChange.changed_cards))
    // Add a new card after the full run: only this card should be analysed.
    await fs.writeFile(path.join(layout(root).itemsDir('concept'), 'k_orch_2.md'), conceptCard('k_orch_2', '光照隐喻', '理解是照亮', new Date(Date.now() + 1000).toISOString()), 'utf8')
    await fs.writeFile(path.join(layout(root).itemsDir('concept'), 'k_orch_3.md'), conceptCard('k_orch_3', '通道隐喻', '交流是通道', new Date(Date.now() + 1000).toISOString()), 'utf8')
    await reindex(index, config)
    const incremental = await runIncrementalComprehensive({ root, index }, {})
    check('incremental synthesis analyses only the changed cards', incremental.ok === true && incremental.changed_cards === 2 && incremental.changed_books === 0, JSON.stringify({ cards: incremental.changed_cards, books: incremental.changed_books }))
    check('incremental synthesis extracts candidates from the new annotation', (incremental.candidates ?? []).some(candidate => candidate.method_id === 'm_annot_metaphor'), JSON.stringify(incremental.candidates))
    check('incremental synthesis reports affected formal methods for re-test', Array.isArray(incremental.affected_active_methods))
    check('incremental synthesis publishes nothing', incremental.auto_published === false && (await readJson(mlfLayout(root).active)).methods.origin === 'shipped_baseline')
    check('incremental run is persisted as its own report', (await readJson(path.join(mlfLayout(root).root, 'comprehensive', 'incremental', `${incremental.run_id}.json`))) !== undefined)
    const experiments = await listExperiments(root)
    check('experiment history is kept', experiments.some(entry => entry.experiment_id === experiment.experiment.experiment_id && entry.status === 'completed'))
  } finally {
    index.close?.()
  }

  const failed = results.filter(result => !result.ok)
  console.log('')
  console.log(failed.length === 0 ? `ALL PASS (${results.length} checks)` : `FAILED ${failed.length}/${results.length}`)
  if (failed.length > 0) process.exitCode = 1
}

main().catch(error => {
  console.error('FATAL', error)
  process.exitCode = 1
})
