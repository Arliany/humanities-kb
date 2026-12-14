/**
 * Phase 6 governed research execution orchestrator.
 *
 * @module humanities-kb/lib/hce/phase6/execution-orchestrator
 */

import { getHceObject } from '../store.js'
import { getLearningIntentSnapshot } from '../focus.js'
import { validateResearchPlan, buildResearchPlan } from './plan-builder.js'
import { adjudicateObservations, proposeClaimCandidates } from './observation-adjudicator.js'
import { runPracticeStage } from './practice-adapter.js'
import { buildReviewItems } from './review-adapter.js'
import { buildPcdFeedbackCandidates } from './pcd-feedback.js'
import { proposeObjectReview } from './object-review.js'
import { PHASE6_CODES, TRANSITIONS } from './constants.js'
import {
  appendExecutionCandidate, appendExecutionEvent, appendReviewItem, createExecutionRecord,
  getExecutionRecord, updateExecutionRecord, writeExecutionSummary,
} from './run-store.js'

function assertTransition(current, next) {
  if (!(TRANSITIONS[current] ?? []).includes(next)) throw Object.assign(new Error(`执行状态不能从 ${current} 变为 ${next}`), { code: PHASE6_CODES.STATE_INVALID })
}

function assertUser(decision, label) {
  if (decision?.actor !== 'user' || decision?.confirmed !== true || String(decision?.reason ?? '').trim() === '') {
    throw Object.assign(new Error(`${label} 必须由明确用户操作确认并记录理由`), { code: PHASE6_CODES['PLAN_NOT_APPROVED'] })
  }
}

export async function createResearchExecution(context, request = {}) {
  let sourceKind = 'approved_gap'
  let gapRef = null
  if (request.gap_id !== undefined && request.gap_id !== null) {
    const gap = await getHceObject(context.root, 'research_gap', request.gap_id)
    if (gap === undefined) throw Object.assign(new Error(`Gap 不存在：${request.gap_id}`), { code: PHASE6_CODES.REFERENCE_UNRESOLVED })
    if (gap.data?.proposal_status !== 'approved' || gap.data?.user_decision?.approved !== true) {
      throw Object.assign(new Error('未批准 Gap 不能启动正式研究任务'), { code: PHASE6_CODES.GAP_NOT_APPROVED })
    }
    gapRef = { ref_type: 'hce_gap', ref_id: gap.object_id }
  } else {
    sourceKind = 'manual_question'
    if (String(request.manual_question ?? '').trim() === '') throw Object.assign(new Error('没有已批准 Gap 时必须由用户手动给出研究问题'), { code: PHASE6_CODES.GAP_NOT_APPROVED })
  }
  if (typeof request.focus_snapshot_ref !== 'string') throw Object.assign(new Error('必须绑定不可变 Learning Focus Snapshot'), { code: PHASE6_CODES.SNAPSHOT_REQUIRED })
  const snapshot = await getLearningIntentSnapshot(context.root, request.focus_snapshot_ref)
  if (snapshot === undefined) throw Object.assign(new Error(`Focus Snapshot 不存在：${request.focus_snapshot_ref}`), { code: PHASE6_CODES.REFERENCE_UNRESOLVED })
  const { plan, validation } = buildResearchPlan(request.plan ?? {})
  if (!validation.ok) throw Object.assign(new Error('研究计划不完整'), { code: PHASE6_CODES.PLAN_INVALID, details: validation.errors })
  const record = await createExecutionRecord(context, {
    approved_gap_ref: gapRef,
    source_kind: sourceKind,
    manual_question: request.manual_question ?? null,
    focus_snapshot_ref: snapshot.object_id,
    focus_snapshot_hash: snapshot.data?.snapshot_hash ?? null,
    plan,
    related_refs: request.related_refs ?? [],
  })
  const next = await updateExecutionRecord(context, record.execution_id, { status: 'plan_review' })
  await appendExecutionEvent(context, record.execution_id, { event: 'created', source_kind: sourceKind, focus_snapshot_ref: snapshot.object_id })
  await writeExecutionSummary(context, record.execution_id, summary(next))
  return { ok: true, execution: next }
}

export async function approveResearchPlan(context, executionId, decision) {
  const record = await getExecutionRecord(context.root, executionId)
  if (record === undefined) throw Object.assign(new Error(`执行记录不存在：${executionId}`), { code: PHASE6_CODES.STATE_INVALID })
  assertUser(decision, '研究计划批准')
  if (record.status !== 'plan_review') throw Object.assign(new Error(`当前状态 ${record.status} 不能批准计划`), { code: PHASE6_CODES.STATE_INVALID })
  const approval = { approved: true, actor: 'user', at: new Date().toISOString(), reason: decision.reason.trim(), plan_hash: hashPlan(record.plan) }
  const next = await updateExecutionRecord(context, executionId, { status: 'approved_to_execute', plan_approval: approval }, 'user')
  await appendExecutionEvent(context, executionId, { event: 'plan_approved', approval })
  await writeExecutionSummary(context, executionId, summary(next))
  return { ok: true, execution: next }
}

function hashPlan(plan) {
  return JSON.stringify(plan).length.toString(16) + ':' + JSON.stringify(plan).slice(0, 32)
}

export async function startResearchExecution(context, executionId) {
  const record = await getExecutionRecord(context.root, executionId)
  if (record === undefined) throw Object.assign(new Error(`执行记录不存在：${executionId}`), { code: PHASE6_CODES.STATE_INVALID })
  if (record.status !== 'approved_to_execute' || record.plan_approval?.approved !== true) throw Object.assign(new Error('研究计划未获用户批准，不能开始执行'), { code: PHASE6_CODES.PLAN_NOT_APPROVED })
  const next = await updateExecutionRecord(context, executionId, { status: 'executing' })
  await appendExecutionEvent(context, executionId, { event: 'execution_started' })
  return { ok: true, execution: next }
}

export async function recordPracticeStage(context, executionId, stage, payload) {
  const record = await getExecutionRecord(context.root, executionId)
  if (record === undefined) throw Object.assign(new Error(`执行记录不存在：${executionId}`), { code: PHASE6_CODES.STATE_INVALID })
  const result = await runPracticeStage(context, record, stage, payload)
  const next = await updateExecutionRecord(context, executionId, {
    practice_case_id: result.case_id,
    ...(stage === 'log' ? { status: 'awaiting_adjudication' } : {}),
  })
  await appendExecutionEvent(context, executionId, { event: `practice_${stage}`, case_id: result.case_id })
  await writeExecutionSummary(context, executionId, summary(next))
  return { ok: true, execution: next, case: result.case }
}

export async function adjudicateExecutionObservations(context, executionId, records, claimDraft) {
  const record = await getExecutionRecord(context.root, executionId)
  if (record === undefined) throw Object.assign(new Error(`执行记录不存在：${executionId}`), { code: PHASE6_CODES.STATE_INVALID })
  if (record.status !== 'awaiting_adjudication') throw Object.assign(new Error(`当前状态 ${record.status} 不能裁决观察`), { code: PHASE6_CODES.STATE_INVALID })
  const observations = adjudicateObservations(records)
  if (observations.ok !== true) {
    return { ok: false, execution: record, observations, claim_candidate: null, errors: observations.errors }
  }
  const claims = claimDraft !== undefined ? proposeClaimCandidates(observations.candidates, claimDraft) : { candidates: [], errors: [] }
  const candidates = [...observations.candidates, ...(claims.claim === undefined ? [] : [{ candidate_key: 'claim_1', claim: claims.claim, validation: claims.validation, saved: false }])]
  for (const candidate of candidates) await appendExecutionCandidate(context, executionId, candidate)
  const next = await updateExecutionRecord(context, executionId, {
    observations: observations.candidates,
    claim_candidates: claims.claim === undefined ? [] : [{ claim: claims.claim, validation: claims.validation, saved: false }],
    status: 'review_pending',
  })
  await appendExecutionEvent(context, executionId, { event: 'observations_adjudicated', observations: observations.candidates.length, claims: claims.claim === undefined ? 0 : 1 })
  await writeExecutionSummary(context, executionId, summary(next))
  return { ok: observations.ok, execution: next, observations, claim_candidate: claims.claim ?? null, errors: [...(observations.errors ?? []), ...(claims.errors ?? [])] }
}

export async function buildExecutionReviewItems(context, executionId) {
  const record = await getExecutionRecord(context.root, executionId)
  if (record === undefined) throw Object.assign(new Error(`执行记录不存在：${executionId}`), { code: PHASE6_CODES.STATE_INVALID })
  if (record.status !== 'review_pending') throw Object.assign(new Error(`当前状态 ${record.status} 不能生成复核项`), { code: PHASE6_CODES.STATE_INVALID })
  const built = await buildReviewItems(context, record.related_refs)
  for (const item of built.items) await appendReviewItem(context, executionId, item)
  const next = await updateExecutionRecord(context, executionId, { review_items: built.items })
  return { ok: built.ok, execution: next, items: built.items, errors: built.errors }
}

export async function proposePcdFeedback(context, executionId, signals) {
  const record = await getExecutionRecord(context.root, executionId)
  if (record === undefined) throw Object.assign(new Error(`执行记录不存在：${executionId}`), { code: PHASE6_CODES.STATE_INVALID })
  const result = buildPcdFeedbackCandidates(signals, record)
  const next = await updateExecutionRecord(context, executionId, { pcd_feedback: result.candidates })
  await appendExecutionEvent(context, executionId, { event: 'pcd_feedback_candidates', count: result.candidates.length })
  return { ok: result.ok, execution: next, candidates: result.candidates, errors: result.errors, note: result.note }
}

export async function proposeExecutionObjectReview(context, executionId, ref, changeType, diff) {
  const record = await getExecutionRecord(context.root, executionId)
  if (record === undefined) throw Object.assign(new Error(`执行记录不存在：${executionId}`), { code: PHASE6_CODES.STATE_INVALID })
  const review = await proposeObjectReview(context, ref, changeType, diff)
  const next = await updateExecutionRecord(context, executionId, { object_reviews: [...(record.object_reviews ?? []), review] })
  return { ok: true, execution: next, review }
}

export async function closeResearchExecution(context, executionId, decision) {
  const record = await getExecutionRecord(context.root, executionId)
  if (record === undefined) throw Object.assign(new Error(`执行记录不存在：${executionId}`), { code: PHASE6_CODES.STATE_INVALID })
  if (record.status !== 'review_pending') throw Object.assign(new Error(`当前状态 ${record.status} 不能关闭`), { code: PHASE6_CODES.CLOSE_INVALID })
  assertUser(decision, '研究任务关闭')
  const next = await updateExecutionRecord(context, executionId, {
    status: 'closed',
    close_decision: { actor: 'user', at: new Date().toISOString(), reason: decision.reason.trim() },
  }, 'user')
  await appendExecutionEvent(context, executionId, { event: 'closed', decision: next.close_decision })
  await writeExecutionSummary(context, executionId, summary(next))
  return { ok: true, execution: next }
}

export async function getResearchExecutionReport(context, executionId) {
  const record = await getExecutionRecord(context.root, executionId)
  if (record === undefined) return { ok: false, errors: [{ code: PHASE6_CODES.STATE_INVALID, message: '执行记录不存在' }] }
  return { ok: true, execution: record, report_ref: `reports/hce/research-runs/${executionId}/summary.md` }
}

function summary(execution) {
  return [
    '# HCE Research Execution', '',
    `- execution_id：\`${execution.execution_id}\``,
    `- status：\`${execution.status}\``,
    `- approved_gap_ref：${execution.approved_gap_ref === null ? 'none (manual question)' : execution.approved_gap_ref.ref_id}`,
    `- focus_snapshot_ref：${execution.focus_snapshot_ref}`,
    `- practice_case_id：${execution.practice_case_id ?? '—'}`,
    `- plan approved：${execution.plan_approval?.approved === true}`, '',
    '## 边界', '',
    '- 观察只是候选，不自动改写 Claim / Theory / Lens / Framework。',
    '- 复习等级不改变 epistemic status。',
    '- PCD 回流只产生候选事件，不绕过 Phase 5 用户审批。',
  ].join('\n')
}
