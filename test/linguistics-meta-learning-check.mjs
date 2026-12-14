/**
 * Phase 5 checks: a linguistics learning-method change goes through observation →
 * proposal → sandbox → user approval → release → rollback, and the released field
 * has a real consumer (annotation validation).
 *
 *   node test/linguistics-meta-learning-check.mjs
 */

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { ensureKb } from '../lib/core/config.js'
import { openIndex } from '../lib/search/index.js'
import { saveCard } from '../lib/knowledge/store.js'
import {
  addObservation,
  approve,
  createProposal,
  ensureBaseline,
  release,
  requestApproval,
  rollback,
  simulate,
  status,
} from '../lib/meta/store.js'
import { loadActiveStrategy } from '../lib/meta/strategy.js'
import { validateLinguisticAnnotations } from '../lib/linguistics/validate.js'
import { upsertAnnotationSection } from '../lib/linguistics/annotation.js'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

const BOOK = 'bk_meta'
const CHAPTER = 'bk_meta_ch1'
const EVIDENCE = [{ book_id: BOOK, chapter_id: CHAPTER, pdf_page: 1, anchor_snippet: '陷入思想的深渊' }]

function bodyWithMetaphor(alternatives) {
  const body = [
    '## 文本定位\n本章用「思想的深渊」描述抽象思维困境。',
    '## 形式观察\n句子把抽象名词放进表示深度的空间结构。',
    '## 解释主张\n空间深度映射为困境程度。',
    '## 其他可能解释\n也可能是惯用化表达。',
  ].join('\n\n')
  return upsertAnnotationSection(body, {
    schema_version: 'hkb-linguistics-annotation/v1',
    created_by: 'agent',
    units: [{
      unit_type: 'metaphor_mapping',
      analysis_origin: 'agent_analysis',
      expression: '思想的深渊',
      context_summary: '抽象思维困境的表达。',
      basic_sense: '很深的物理空间。',
      contextual_sense: '思维困境的程度。',
      mechanism: 'metaphor',
      source_domain: '空间深度',
      target_domain: '思维困境',
      mapping_pairs: [{ source_element: '深度', target_element: '困境程度' }],
      alternative_analyses: alternatives,
      knowledge_kind: 'AGENT_INFERENCE',
      support_status: 'hypothesized',
      confidence_label: 'low',
      evidence_refs: EVIDENCE.map(entry => ({ ...entry, printed_page: null })),
    }],
  })
}

async function main() {
  const root = path.join(os.tmpdir(), `hkb-ling-meta-${Date.now().toString(36)}`)
  try {
    await ensureKb(root)
    await ensureBaseline(root)

    // ---- 1. Baseline is observable -------------------------------------
    const baseline = await loadActiveStrategy(root)
    check('baseline carries a linguistics policy', baseline.strategy.retrieval?.linguistic?.enabled === true)
    check('baseline does not require alternatives yet', baseline.strategy.retrieval.linguistic.require_alternative_analysis === false)

    // ---- 2. Observation + proposal -------------------------------------
    const observation = await addObservation({ root }, {
      observation: '语言学协议目前不强制隐喻给出替代解释，导致单一只读法被当成唯一解释。',
      trigger_type: 'new_method_knowledge',
      source_refs: ['Lakoff & Johnson 1980, ch.1'],
    })
    check('observation is recorded without changing the strategy', observation.ok === true && observation.active_strategy_changed === false)

    const proposal = await createProposal({ root }, {
      observation_id: observation.observation.observation_id,
      summary: '要求隐喻分析必须给出至少一项替代解释',
      rationale: '现行协议允许只给一种读法，容易把 Agent 的推断写成唯一解释；替代解释是理论边界的可检验形式。',
      change: { retrieval: { linguistic: { require_alternative_analysis: true } } },
      scope: ['global'],
      risks: ['可能让部分自动学习草稿在保存时降级为 needs_review'],
      source_refs: ['Lakoff & Johnson 1980, ch.1'],
      trigger_type: 'new_method_knowledge',
    })
    const proposalId = proposal.proposal.proposal_id
    check('proposal starts as draft', proposal.proposal.status === 'draft' && proposal.diff.some(change => change.path.includes('require_alternative_analysis')))

    // ---- 3. Sandbox: the probe flips and the change is observable -------
    const simulation = await simulate(root, proposalId)
    check('sandbox passes', simulation.ok === true, JSON.stringify(simulation.cases.filter(entry => !entry.ok)))
    const probe = simulation.cases.find(entry => entry.id === 'linguistic_alternative_required')
    check('the linguistics probe flips after the change', probe?.flipped === true, JSON.stringify(probe))
    check('the meta suite confirms the change is observable', simulation.cases.some(entry => entry.id === 'change_is_observable' && entry.ok === true))
    check('simulation did not change the active strategy', (await loadActiveStrategy(root)).strategy.retrieval.linguistic.require_alternative_analysis === false)

    // ---- 4. Approval is user-bound and release is refused before approval -
    const requested = await requestApproval(root, proposalId)
    check('approval request exposes hash and confirmation instructions', requested.ok === true && String(requested.user_action_required.approve).includes(`approve:${proposalId}:${requested.candidate_hash}`))
    let earlyRelease = null
    try {
      await release(root, { proposal_id: proposalId })
    } catch (error) {
      earlyRelease = error?.code
    }
    check('release before approval is refused', earlyRelease === 'VALIDATION_FAILED', String(earlyRelease))
    const confirmation = `approve:${proposalId}:${requested.candidate_hash}`
    const approved = await approve(root, { proposal_id: proposalId, candidate_hash: requested.candidate_hash, confirmation })
    check('user-bound approval is recorded', approved.ok === true && approved.active_strategy_changed === false)
    const released = await release(root, { proposal_id: proposalId })
    check('approved proposal releases', released.ok === true && released.active_strategy_changed === true, released.released ?? '')

    const active = await loadActiveStrategy(root)
    check('released policy is active', active.strategy.retrieval.linguistic.require_alternative_analysis === true && active.strategy.version === '1.1.0', active.strategy.version)
    const state = await status(root)
    check('status exposes the effective linguistic policy', state.effective.linguistic_policy?.require_alternative_analysis === true)

    // ---- 5. The released field has a real consumer ---------------------
    const strict = validateLinguisticAnnotations({
      annotations: {
        schema_version: 'hkb-linguistics-annotation/v1',
        units: [{
          unit_type: 'metaphor_mapping', analysis_origin: 'agent_analysis', expression: '思想的深渊',
          mechanism: 'metaphor', source_domain: '空间', target_domain: '思维',
          mapping_pairs: [{ source_element: '深度', target_element: '程度' }],
          knowledge_kind: 'AGENT_INFERENCE', support_status: 'hypothesized', confidence_label: 'low',
          evidence_refs: EVIDENCE.map(entry => ({ ...entry, printed_page: null })),
        }],
      },
      requireAlternativeAnalysis: true,
    })
    check('strict validation rejects a metaphor without alternatives', strict.ok === false)

    const index = await openIndex(root)
    const context = { root, index, config: { retrieval: {}, embedding: {} } }
    const rejected = await saveCard(context, {
      type: 'close_reading',
      title: '严格策略下的隐喻卡',
      body: bodyWithMetaphor([]),
      book_ids: [BOOK],
      chapter_ids: [CHAPTER],
      evidence: EVIDENCE,
      confidence: 'high',
    })
    check('card save consumes the released policy', rejected.ok === false && rejected.errors.some(error => String(error).includes('alternative_analyses')), JSON.stringify(rejected.errors))
    const accepted = await saveCard(context, {
      type: 'close_reading',
      title: '带替代解释的隐喻卡',
      body: bodyWithMetaphor(['也可能是惯用化表达']),
      book_ids: [BOOK],
      chapter_ids: [CHAPTER],
      evidence: EVIDENCE,
      confidence: 'high',
    })
    check('a compliant card still saves under the strict policy', accepted.ok === true, JSON.stringify(accepted.errors ?? []))

    // ---- 6. Rollback restores the old policy ---------------------------
    const back = await rollback(root, { version: '1.0.0', reason: '测试回滚：恢复默认策略以验证可回退性' })
    check('rollback succeeds', back.ok === true && back.active_version === '1.0.0')
    const restored = await loadActiveStrategy(root)
    check('rollback restores the old behaviour', restored.strategy.retrieval.linguistic.require_alternative_analysis === false)
    const relaxed = await saveCard(context, {
      type: 'close_reading',
      title: '回滚后的隐喻卡',
      body: bodyWithMetaphor([]),
      book_ids: [BOOK],
      chapter_ids: [CHAPTER],
      evidence: EVIDENCE,
      confidence: 'high',
    })
    check('after rollback the previous acceptance returns', relaxed.ok === true, JSON.stringify(relaxed.errors ?? []))

    index.close?.()
  } finally {
    await fs.rm(root, { recursive: true, force: true }).catch(() => {})
  }
}

await main()
  .catch(error => check('meta-learning suite completed', false, String(error?.stack ?? error).slice(0, 500)))
  .finally(() => {
    const failed = results.filter(entry => !entry.ok)
    console.log(`\nLINGUISTICS-META-LEARNING ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
    if (failed.length > 0) process.exitCode = 1
  })
