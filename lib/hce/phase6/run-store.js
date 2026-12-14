/**
 * Phase 6 execution audit store.
 *
 * @module humanities-kb/lib/hce/phase6/run-store
 */

import { appendJsonl, ensureDir, readJson, readJsonl, writeAtomic, writeJson } from '../../core/fsx.js'
import { shortHash } from '../../core/ids.js'
import { layout } from '../../core/paths.js'
import { withFileLock } from '../../core/lock.js'
import { PHASE6_CODES } from './constants.js'

export function newExecutionId() { return `research_exec_${shortHash(`${Date.now()}::${Math.random()}::${process.pid}`, 12)}` }

export async function createExecutionRecord(context, input) {
  const executionId = input.execution_id ?? newExecutionId()
  const now = new Date().toISOString()
  const record = {
    protocol_version: 'research-loop/1.0.0',
    execution_id: executionId,
    status: 'draft',
    approved_gap_ref: input.approved_gap_ref ?? null,
    source_kind: input.source_kind ?? 'approved_gap',
    manual_question: input.manual_question ?? null,
    focus_snapshot_ref: input.focus_snapshot_ref,
    focus_snapshot_hash: input.focus_snapshot_hash ?? null,
    practice_case_id: null,
    plan: input.plan,
    plan_approval: null,
    related_refs: input.related_refs ?? [],
    observations: [],
    claim_candidates: [],
    review_items: [],
    pcd_feedback: [],
    object_reviews: [],
    status_history: [{ at: now, from: null, to: 'draft', actor: 'agent' }],
    created_at: now,
    updated_at: now,
    closed_at: null,
  }
  await ensureDir(layout(context.root).researchRunDir(executionId))
  await withFileLock(layout(context.root).researchRunFile(executionId), async () => writeJson(layout(context.root).researchRunFile(executionId), record))
  return record
}

export async function getExecutionRecord(root, executionId) { return readJson(layout(root).researchRunFile(executionId)) }

export async function updateExecutionRecord(context, executionId, patch, actor = 'agent') {
  return withFileLock(layout(context.root).researchRunFile(executionId), async () => {
    const current = await readJson(layout(context.root).researchRunFile(executionId))
    if (current === undefined) throw Object.assign(new Error(`执行记录不存在：${executionId}`), { code: PHASE6_CODES.STATE_INVALID })
    const next = { ...current, ...patch, updated_at: new Date().toISOString() }
    if (patch.status !== undefined && patch.status !== current.status) next.status_history = [...(current.status_history ?? []), { at: next.updated_at, from: current.status, to: patch.status, actor }]
    if (patch.status === 'closed') next.closed_at = next.updated_at
    await writeJson(layout(context.root).researchRunFile(executionId), next)
    return next
  })
}

export async function appendExecutionEvent(context, executionId, record) { await appendJsonl(layout(context.root).researchEvents(executionId), { at: new Date().toISOString(), ...record }) }
export async function appendExecutionCandidate(context, executionId, record) { await appendJsonl(layout(context.root).researchCandidates(executionId), { at: new Date().toISOString(), ...record }) }
export async function appendReviewItem(context, executionId, record) { await appendJsonl(layout(context.root).researchReviewItems(executionId), { at: new Date().toISOString(), ...record }) }
export async function writeExecutionSummary(context, executionId, markdown) { await writeAtomic(layout(context.root).researchSummary(executionId), `${String(markdown).trimEnd()}\n`) }
export async function readExecutionCandidates(root, executionId) { return readJsonl(layout(root).researchCandidates(executionId)) }
export async function readExecutionEvents(root, executionId) { return readJsonl(layout(root).researchEvents(executionId)) }
