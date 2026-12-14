/**
 * Research Gap user-decision state machine.
 *
 * This module is a runtime API, not a model tool. A decision must carry an
 * explicit user actor and confirmation; a model cannot self-approve.
 *
 * @module humanities-kb/lib/hce/pcd/approval
 */

import { getHceObject, reviseHceObject } from '../store.js'
import { PCD_CODES } from './constants.js'
import { gapContentHash } from './gap-identity.js'
import { appendPcdDecision } from './run-store.js'

const DECISIONS = {
  approve: 'approved',
  reject: 'rejected',
  defer: 'deferred',
  explore: 'exploratory',
  propose: 'proposed',
}

function assertUserDecision(decision) {
  if (decision === null || typeof decision !== 'object') throw Object.assign(new Error('必须提供用户决定对象'), { code: PCD_CODES.DECISION_INVALID })
  if (decision.actor !== 'user') throw Object.assign(new Error('只有明确用户操作可以决定 Research Gap；模型不能伪造 actor'), { code: PCD_CODES.DECISION_INVALID })
  if (decision.confirmed !== true) throw Object.assign(new Error('用户决定必须显式 confirmed=true'), { code: PCD_CODES.DECISION_INVALID })
  if (typeof decision.reason !== 'string' || decision.reason.trim() === '') throw Object.assign(new Error('用户决定必须记录 reason'), { code: PCD_CODES.DECISION_INVALID })
  if (!Object.keys(DECISIONS).includes(decision.action)) throw Object.assign(new Error(`未知决定动作：${decision.action}`), { code: PCD_CODES.DECISION_INVALID })
}

export async function decideResearchGap(context, gapId, decision) {
  assertUserDecision(decision)
  const gap = await getHceObject(context.root, 'research_gap', gapId)
  if (gap === undefined) throw Object.assign(new Error(`Research Gap 不存在：${gapId}`), { code: PCD_CODES.GAP_INVALID })
  if (gap.lifecycle_status === 'withdrawn') throw Object.assign(new Error('已撤回的 Gap 不能重新决定'), { code: PCD_CODES.GAP_INVALID })
  const targetStatus = DECISIONS[decision.action]
  const contentHash = gap.data?.content_hash ?? gapContentHash(gap.data)
  if (gap.data?.proposal_status === targetStatus && gap.data?.content_hash === contentHash) {
    return { ok: true, duplicate: true, object: gap, object_id: gap.object_id, decision: gap.data.user_decision }
  }
  const record = {
    approved: decision.action === 'approve',
    action: decision.action,
    actor: 'user',
    source: decision.source ?? 'explicit_user_interaction',
    at: new Date().toISOString(),
    gap_version: gap.object_version,
    content_hash: contentHash,
    reason: decision.reason.trim(),
    scope: decision.scope ?? gap.data?.scope ?? null,
    exclusions: decision.exclusions ?? [],
  }
  const revised = await reviseHceObject(context, gapId, {
    data: {
      proposal_status: targetStatus,
      user_decision: record,
      decision_reason: record.reason,
    },
    lifecycle_status: targetStatus === 'approved' ? 'under_review' : gap.lifecycle_status,
  }, `用户决定 Research Gap：${targetStatus}`)
  const result = { ok: true, duplicate: false, object: revised.object, object_id: revised.object.object_id, decision: record }
  if (decision.run_id !== undefined) await appendPcdDecision(context, decision.run_id, { gap_id: gapId, ...record })
  return result
}

export async function getResearchGapProposal(root, gapId) { return getHceObject(root, 'research_gap', gapId) }
