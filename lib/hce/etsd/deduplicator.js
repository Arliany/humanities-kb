/**
 * ETSD identity and duplicate detection.
 *
 * Structure identity uses `structure_key`; mechanism identity uses
 * `mechanism_key`. Same id + same content is a duplicate; same id + different
 * content is an identity conflict that must not be overwritten.
 *
 * @module humanities-kb/lib/hce/etsd/deduplicator
 */

import { getHceObject } from '../store.js'
import { normalizeHceObject } from '../model.js'

function signature(object) {
  const copy = JSON.parse(JSON.stringify(object))
  delete copy.validation
  delete copy.lifecycle_status
  if (copy.provenance !== undefined) {
    delete copy.provenance.created_at
    delete copy.provenance.updated_at
    delete copy.provenance.change_reason
    delete copy.provenance.generation_run_id
  }
  return JSON.stringify(copy)
}

async function findExisting(context, objectType, object) {
  const normalized = normalizeHceObject(object)
  const existing = await getHceObject(context.root, objectType, normalized.object_id)
  if (existing === undefined) return { exists: false, duplicate: false, conflict: false, object_id: normalized.object_id }
  return {
    exists: true,
    duplicate: signature(existing) === signature(normalized),
    conflict: signature(existing) !== signature(normalized),
    object_id: normalized.object_id,
    existing,
  }
}

export function findExistingStructure(context, structure) {
  return findExisting(context, 'structure', structure)
}

export function findExistingMechanism(context, mechanism) {
  return findExisting(context, 'mechanism', mechanism)
}
