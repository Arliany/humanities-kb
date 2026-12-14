/**
 * PCD validators: gap draft, coverage honesty, focus proposal.
 *
 * @module humanities-kb/lib/hce/pcd/validator
 */

import { PCD_CODES, PCD_GAP_TYPES } from './constants.js'

export function validateGapDraft(draft, sourceData) {
  const errors = []
  const warnings = []
  if (!PCD_GAP_TYPES.includes(draft.gap_type)) errors.push({ code: PCD_CODES.GAP_INVALID, message: `未知 gap_type：${draft.gap_type}` })
  if (String(draft.description ?? '').trim() === '') errors.push({ code: PCD_CODES.GAP_INVALID, message: '缺少 description' })
  if (String(draft.why_it_matters ?? '').trim() === '') errors.push({ code: PCD_CODES.GAP_INVALID, message: '缺少 why_it_matters' })
  if ((draft.detected_in_refs ?? []).length === 0) errors.push({ code: PCD_CODES.GAP_INVALID, message: 'detected_in_refs 至少一条来源' })
  if ((draft.candidate_questions ?? []).length < 2 && !draft.single_question_reason) errors.push({ code: PCD_CODES.GAP_INVALID, message: '至少两个 candidate_questions 或说明唯一理由' })
  if (String(draft.risk_and_uncertainty ?? '').trim() === '') errors.push({ code: PCD_CODES.GAP_INVALID, message: '缺少 risk_and_uncertainty' })
  if (draft.source_type === 'coverage_unknown') errors.push({ code: PCD_CODES.GAP_INVALID, message: 'coverage_unknown 不能升级为正式 Gap' })
  if (draft.gap_type === 'evidence_gap') {
    if ((draft.supporting_evidence_refs ?? []).length === 0) errors.push({ code: PCD_CODES.GAP_INVALID, message: 'evidence_gap 必须引用覆盖/证据边界' })
    if (draft.coverage_boundary === undefined) errors.push({ code: PCD_CODES.GAP_INVALID, message: 'evidence_gap 缺少 coverage_boundary' })
  }
  if (draft.proposal_status === 'approved') errors.push({ code: PCD_CODES.DECISION_INVALID, message: '生成阶段不能自动 approved' })
  if (sourceData?.sources?.length === 0) errors.push({ code: PCD_CODES.SOURCE_EMPTY, message: '没有来源不能创建 Gap' })
  if ((draft.supporting_evidence_refs ?? []).length === 0 && draft.gap_type !== 'evidence_gap') warnings.push({ code: PCD_CODES.GAP_INVALID, message: 'Gap 没有 Evidence；需确保来源可追溯' })
  return { ok: errors.length === 0, errors, warnings }
}

export function validateFocusProposal(proposal, existingFocus) {
  const errors = []
  if (proposal?.approval?.approved !== true) errors.push({ code: PCD_CODES.FOCUS_NOT_APPROVED, message: 'Focus 变更未获用户审批 B' })
  if ((proposal?.diff ?? []).length === 0) errors.push({ code: PCD_CODES.FOCUS_CHANGE_INVALID, message: 'Focus diff 为空' })
  if (proposal?.patch?.epistemic_constraints !== undefined && existingFocus !== null) {
    const oldConstraints = new Set(existingFocus?.data?.epistemic_constraints ?? [])
    if (proposal.patch.epistemic_constraints.some(value => !oldConstraints.has(value))) errors.push({ code: PCD_CODES.FOCUS_CHANGE_INVALID, message: '不能放宽 epistemic_constraints' })
  }
  if (proposal?.gap_ref === undefined) errors.push({ code: PCD_CODES.GAP_NOT_APPROVED, message: 'Focus 变更缺少来源 Gap' })
  return { ok: errors.length === 0, errors }
}
