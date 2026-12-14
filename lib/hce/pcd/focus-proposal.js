/**
 * Learning Focus change proposal and double approval.
 *
 * Approval A = Research Gap approved.
 * Approval B = Focus patch approved.
 *
 * @module humanities-kb/lib/hce/pcd/focus-proposal
 */

import { getLearningFocusProfile, createLearningFocusProfile, reviseLearningFocusProfile } from '../focus.js'
import { getHceObject } from '../store.js'
import { PCD_CODES, FOCUS_CHANGE_LEVELS } from './constants.js'
import { appendPcdFocusApproval, appendPcdFocusProposal } from './run-store.js'

const PATCH_FIELDS = ['primary_focus', 'research_questions', 'attention_priorities', 'theoretical_lens_refs', 'epistemic_constraints', 'excluded_focus', 'expected_transfer', 'expected_outputs']

function preview(profile, patch) {
  const before = profile?.data ?? {}
  const after = { ...before, ...patch }
  const diff = []
  for (const field of PATCH_FIELDS) {
    if (patch[field] === undefined) continue
    const oldValue = before[field] ?? null
    if (JSON.stringify(oldValue) !== JSON.stringify(patch[field])) diff.push({ field, before: oldValue, after: patch[field] })
  }
  return { before, after, diff }
}

function assertUserApproval(approval) {
  if (approval === null || typeof approval !== 'object') throw Object.assign(new Error('Focus 变更必须单独获得用户审批'), { code: PCD_CODES.FOCUS_NOT_APPROVED })
  if (approval.actor !== 'user' || approval.confirmed !== true) throw Object.assign(new Error('Focus 审批必须来自明确用户操作'), { code: PCD_CODES.FOCUS_NOT_APPROVED })
  if (typeof approval.reason !== 'string' || approval.reason.trim() === '') throw Object.assign(new Error('Focus 审批必须记录理由'), { code: PCD_CODES.FOCUS_NOT_APPROVED })
}

export async function proposeLearningFocusChange(context, request = {}) {
  if (typeof request.gap_id !== 'string') throw Object.assign(new Error('Focus 变更必须绑定已批准 Gap'), { code: PCD_CODES.GAP_INVALID })
  const gap = await getHceObject(context.root, 'research_gap', request.gap_id)
  if (gap === undefined) throw Object.assign(new Error(`Gap 不存在：${request.gap_id}`), { code: PCD_CODES.GAP_INVALID })
  if (gap.data?.proposal_status !== 'approved' || gap.data?.user_decision?.approved !== true) {
    throw Object.assign(new Error('只有用户已批准的 Research Gap 才能提出 Focus 变更'), { code: PCD_CODES.GAP_NOT_APPROVED })
  }
  const focusLevel = request.focus_level ?? 'task'
  if (!FOCUS_CHANGE_LEVELS.includes(focusLevel)) throw Object.assign(new Error(`focus_level 不合法：${focusLevel}`), { code: PCD_CODES.FOCUS_CHANGE_INVALID })
  const targetFocusId = request.target_focus_ref ?? null
  const existing = targetFocusId === null ? null : await getLearningFocusProfile(context.root, targetFocusId)
  if (targetFocusId !== null && existing === undefined) throw Object.assign(new Error(`目标 Focus 不存在：${targetFocusId}`), { code: PCD_CODES.REFERENCE_UNRESOLVED })
  const patch = request.patch ?? {}
  for (const field of Object.keys(patch)) if (!PATCH_FIELDS.includes(field)) throw Object.assign(new Error(`不允许通过 PCD 修改字段：${field}`), { code: PCD_CODES.FOCUS_CHANGE_INVALID })
  if (patch.epistemic_constraints !== undefined && existing !== null) {
    const oldConstraints = new Set(existing.data?.epistemic_constraints ?? [])
    if (patch.epistemic_constraints.some(value => !oldConstraints.has(value))) {
      throw Object.assign(new Error('Focus 变更不能新增/放宽 epistemic_constraints；如确需修改请单独人工治理'), { code: PCD_CODES.FOCUS_CHANGE_INVALID })
    }
  }
  if (patch.theoretical_lens_refs !== undefined) {
    for (const ref of patch.theoretical_lens_refs) {
      const lens = await getHceObject(context.root, 'lens', ref.ref_id)
      if (lens === undefined || lens.lifecycle_status === 'withdrawn') throw Object.assign(new Error(`Lens ref 无效：${ref.ref_id}`), { code: PCD_CODES.REFERENCE_UNRESOLVED })
    }
  }
  const { before, after, diff } = preview(existing, patch)
  if (diff.length === 0) throw Object.assign(new Error('Focus patch 没有实际变化'), { code: PCD_CODES.FOCUS_CHANGE_INVALID })
  const impact = {
    changes_long_term_goal: focusLevel === 'long_term',
    changes_book_scope: focusLevel === 'book',
    changes_task_goal: focusLevel === 'task',
    adds_or_removes_lens: patch.theoretical_lens_refs !== undefined,
    changes_attention_or_questions: patch.attention_priorities !== undefined || patch.research_questions !== undefined,
    changes_epistemic_constraints: patch.epistemic_constraints !== undefined,
    changes_excluded_focus: patch.excluded_focus !== undefined,
  }
  const proposal = {
    proposal_key: `focus_proposal:${dateKey()}:${gap.object_id}:${focusLevel}`,
    proposal_status: 'proposed',
    gap_ref: { ref_type: 'hce_gap', ref_id: gap.object_id },
    gap_version: gap.object_version,
    gap_content_hash: gap.data?.content_hash ?? null,
    focus_level: focusLevel,
    target_focus_ref: targetFocusId,
    target_job_id: request.target_job_id ?? null,
    target_book_id: request.target_book_id ?? null,
    change_type: targetFocusId === null ? 'create' : 'revise',
    patch,
    before,
    after,
    diff,
    impact,
    minimality_reason: request.minimality_reason ?? '只修改与已批准 Gap 直接相关的字段；不触碰长期目标与其他层 Focus。',
    risk_and_uncertainty: request.risk_and_uncertainty ?? 'Focus 变更会改变后续任务注意力，但不改变知识真假。',
    approval: null,
    created_at: new Date().toISOString(),
  }
  if (request.run_id !== undefined) await appendPcdFocusProposal(context, request.run_id, proposal)
  return { ok: true, proposal }
}

function dateKey() { return new Date().toISOString().slice(0, 10) }

export async function approveLearningFocusChange(context, proposal, approval) {
  assertUserApproval(approval)
  if (proposal === null || typeof proposal !== 'object') throw Object.assign(new Error('缺少 Focus 变更提案'), { code: PCD_CODES.FOCUS_CHANGE_INVALID })
  const record = {
    approved: true,
    actor: 'user',
    source: approval.source ?? 'explicit_user_interaction',
    at: new Date().toISOString(),
    reason: approval.reason.trim(),
    gap_ref: proposal.gap_ref,
    gap_version: proposal.gap_version,
    proposal_key: proposal.proposal_key,
  }
  if (approval.run_id !== undefined) await appendPcdFocusApproval(context, approval.run_id, { proposal_key: proposal.proposal_key, ...record })
  return { ok: true, proposal: { ...proposal, approval: record } }
}

export async function executeApprovedFocusChange(context, proposal) {
  if (proposal?.approval?.approved !== true || proposal?.approval?.actor !== 'user') throw Object.assign(new Error('Focus 变更尚未获得用户审批 B'), { code: PCD_CODES.FOCUS_NOT_APPROVED })
  const gap = await getHceObject(context.root, 'research_gap', proposal.gap_ref.ref_id)
  if (gap === undefined || gap.data?.proposal_status !== 'approved' || gap.data?.user_decision?.approved !== true) {
    throw Object.assign(new Error('Gap 审批 A 不再有效；不能执行 Focus 变更'), { code: PCD_CODES.GAP_NOT_APPROVED })
  }
  const reason = `用户批准 Focus 变更（来源 Gap ${gap.object_id}）：${proposal.approval.reason}`
  const approval = {
    approved: true,
    actor: 'user',
    source: proposal.approval.source,
    at: proposal.approval.at,
    reason: proposal.approval.reason,
    gap_ref: proposal.gap_ref,
    gap_version: proposal.gap_version,
    proposal_key: proposal.proposal_key,
  }
  if (proposal.change_type === 'create') {
    const input = {
      object_type: 'learning_focus',
      lifecycle_status: 'under_review',
      title: proposal.patch.primary_focus ?? `PCD ${proposal.focus_level} focus`,
      data: {
        focus_level: proposal.focus_level,
        target_job_id: proposal.target_job_id ?? null,
        target_book_id: proposal.target_book_id ?? null,
        primary_focus: proposal.patch.primary_focus ?? '',
        research_questions: proposal.patch.research_questions ?? [],
        attention_priorities: proposal.patch.attention_priorities ?? [],
        theoretical_lens_refs: proposal.patch.theoretical_lens_refs ?? [],
        epistemic_constraints: proposal.patch.epistemic_constraints ?? [],
        excluded_focus: proposal.patch.excluded_focus ?? [],
        expected_transfer: proposal.patch.expected_transfer ?? [],
        expected_outputs: proposal.patch.expected_outputs ?? [],
        source_gap_refs: [{ ref_type: 'hce_gap', ref_id: gap.object_id }],
        approval,
        proposal_status: 'approved',
      },
      provenance: { created_by: 'user', derivation_kind: 'user_approved_revision', change_reason: reason, generation_run_id: null, derived_from: [{ ref_type: 'hce_gap', ref_id: gap.object_id }] },
    }
    const result = await createLearningFocusProfile(context, input)
    return { ok: true, created: result.created, duplicate: result.duplicate === true, object: result.object, object_id: result.object.object_id }
  }
  const existing = await getLearningFocusProfile(context.root, proposal.target_focus_ref)
  if (existing === undefined) throw Object.assign(new Error(`目标 Focus 不存在：${proposal.target_focus_ref}`), { code: PCD_CODES.REFERENCE_UNRESOLVED })
  const oldConstraints = new Set(existing.data?.epistemic_constraints ?? [])
  if ((proposal.patch.epistemic_constraints ?? []).some(value => !oldConstraints.has(value))) {
    throw Object.assign(new Error('不能通过 PCD 放宽 epistemic_constraints'), { code: PCD_CODES.FOCUS_CHANGE_INVALID })
  }
  const mergedGapRefs = [...(existing.data?.source_gap_refs ?? [])]
  if (!mergedGapRefs.some(ref => ref.ref_id === gap.object_id)) mergedGapRefs.push({ ref_type: 'hce_gap', ref_id: gap.object_id })
  const result = await reviseLearningFocusProfile(context, proposal.target_focus_ref, {
    lifecycle_status: 'under_review',
    data: { ...proposal.patch, approval, source_gap_refs: mergedGapRefs },
  }, reason)
  return { ok: true, created: false, duplicate: false, object: result.object, object_id: result.object.object_id }
}
