/**
 * Phase 4 identity/dedup helpers.
 *
 * @module humanities-kb/lib/hce/phase4/deduplicator
 */

import { getHceObject } from '../store.js'
import { normalizeHceObject } from '../model.js'

function signature(object) {
  const copy = JSON.parse(JSON.stringify(object))
  delete copy.validation
  delete copy.lifecycle_status
  if (copy.extensions?.phase4 !== undefined) {
    delete copy.extensions.phase4.adversarial_review
  }
  if (copy.provenance !== undefined) {
    delete copy.provenance.created_at
    delete copy.provenance.updated_at
    delete copy.provenance.change_reason
    delete copy.provenance.generation_run_id
  }
  return JSON.stringify(copy)
}

export async function findExisting(context, object, type) {
  const normalized = normalizeHceObject(object)
  const existing = await getHceObject(context.root, type, normalized.object_id)
  if (existing === undefined) return { exists: false, duplicate: false, conflict: false, object_id: normalized.object_id }
  return { exists: true, duplicate: signature(existing) === signature(normalized), conflict: signature(existing) !== signature(normalized), object_id: normalized.object_id, existing }
}

export function findExistingTheory(context, object) { return findExisting(context, object, 'theory') }
export function findExistingLens(context, object) { return findExisting(context, object, 'lens') }
export function findExistingFramework(context, object) { return findExisting(context, object, 'framework') }
