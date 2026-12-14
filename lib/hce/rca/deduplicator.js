/**
 * RCA candidate deduplication and conflict detection.
 *
 * Phase 1 ids already encode type, participants, direction and scope, so the id
 * is the primary duplicate key. Same endpoints under a different scope/lens keep
 * different ids by design; the conflict scan reports them for review instead of
 * merging them.
 *
 * @module humanities-kb/lib/hce/rca/deduplicator
 */

import { normalizeHceObject } from '../model.js'
import { listHceObjects } from '../store.js'

function signature(object) {
  const copy = JSON.parse(JSON.stringify(object))
  delete copy.validation
  // Lifecycle is a review disposition, not relation content. A candidate that
  // was stored as under_review must still match the same candidate next run.
  delete copy.lifecycle_status
  // Run-local RCA metadata (candidate id/run trace) does not change the relation
  // itself; comparing it would make every rerun look like a content conflict.
  if (copy.extensions !== undefined) delete copy.extensions.rca
  if (copy.provenance !== undefined) {
    delete copy.provenance.created_at
    delete copy.provenance.updated_at
    delete copy.provenance.change_reason
    delete copy.provenance.generation_run_id
  }
  return JSON.stringify(copy)
}

/** Compute the Phase 1 id for a candidate relation without writing it. */
export function candidateRelationId(relationInput) {
  return normalizeHceObject(relationInput).object_id
}

/**
 * Find an existing relation with the same Phase 1 id.
 * @returns {Promise<{exists: boolean, duplicate: boolean, conflict: boolean, object_id: string, existing?: object}>}
 */
export async function findExistingRelation(context, relationInput) {
  const normalized = normalizeHceObject(relationInput)
  const existing = (await listHceObjects(context.root, 'relation')).find(record => record.object_id === normalized.object_id)
  if (existing === undefined) return { exists: false, duplicate: false, conflict: false, object_id: normalized.object_id }
  return {
    exists: true,
    duplicate: signature(existing) === signature(normalized),
    conflict: signature(existing) !== signature(normalized),
    object_id: normalized.object_id,
    existing,
  }
}

function participantKey(ref) {
  return `${ref.ref_type}:${ref.ref_id}`
}

/**
 * Relations with the same endpoint pair but a different direction/type. These do
 * not necessarily contradict, but a reviewer should see them before a new
 * published relation is created.
 */
export async function findRelationConflicts(context, relationInput) {
  const normalized = normalizeHceObject(relationInput)
  const participants = new Set((normalized.data.participants ?? []).map(entry => participantKey(entry.ref)))
  const existing = await listHceObjects(context.root, 'relation')
  const conflicts = []
  for (const record of existing) {
    if (record.object_id === normalized.object_id) continue
    const other = new Set((record.data?.participants ?? []).map(entry => participantKey(entry.ref)))
    if (other.size !== participants.size) continue
    if ([...participants].every(key => other.has(key))) {
      conflicts.push({
        object_id: record.object_id,
        relation_type: record.data?.relation_type,
        directionality: record.data?.directionality,
        lifecycle_status: record.lifecycle_status,
        participants: record.data?.participants,
      })
    }
  }
  return conflicts
}

/** True when two reciprocal candidates form opposite directed pairs. */
export function isOppositeDirection(left, right) {
  const leftParticipants = (left.data?.participants ?? []).map(entry => participantKey(entry.ref))
  const rightParticipants = (right.data?.participants ?? []).map(entry => participantKey(entry.ref))
  if (leftParticipants.length !== 2 || rightParticipants.length !== 2) return false
  return leftParticipants[0] === rightParticipants[1] && leftParticipants[1] === rightParticipants[0]
}
