/**
 * Read-only adapter for epistemic claims and observations.
 *
 * HCE deliberately has no second truth vocabulary: a claim's epistemic status is
 * read from `epistemic/claims/`, so an HCE object can point at it without ever
 * disagreeing about whether the claim is supported.
 *
 * @module humanities-kb/lib/hce/adapters/epistemic
 */

import { readJson, readText, sha256 } from '../../core/fsx.js'
import { layout } from '../../core/paths.js'

async function resolveRecord(file, id, kind) {
  const text = await readText(file)
  if (text === undefined) return { status: 'missing', target: null, revision: null }
  let record
  try {
    record = JSON.parse(text)
  } catch {
    // A damaged authoritative record is reported as corrupt, never as absent:
    // treating it as missing would let a later write overwrite it.
    return { status: 'corrupt', target: null, revision: null }
  }
  return {
    status: 'resolved',
    target: { [kind]: id, record },
    revision: sha256(text),
  }
}

/** Resolve one `epistemic_claim` reference. */
export async function resolveClaim(context, id) {
  return resolveRecord(layout(context.root).epistemicClaim(id), id, 'claim_id')
}

/** Resolve one `epistemic_observation` reference. */
export async function resolveObservation(context, id) {
  return resolveRecord(layout(context.root).epistemicObservation(id), id, 'observation_id')
}

/** Load one claim for semantic checks (causal type, status). */
export async function loadClaim(context, id) {
  const record = await readJson(layout(context.root).epistemicClaim(id))
  if (record !== undefined) return record
  // A pending (unsaved) claim only exists in this validation context.
  const pending = context.pendingObjects
  if (pending instanceof Map) {
    const entry = pending.get(`epistemic_claim:${id}`) ?? pending.get(id)
    if (entry !== undefined && entry !== null) return entry.record ?? entry
  }
  return undefined
}
