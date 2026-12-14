/**
 * Shared topology helpers for ETSD detectors.
 *
 * @module humanities-kb/lib/hce/etsd/topology/common
 */

import { DETECTOR_VERSIONS } from '../constants.js'
import { refKey } from '../graph-builder.js'

export { refKey }

export function topologyEdge(edge) {
  return {
    relation_ref: edge.relation_ref,
    relation_type: edge.relation_type,
    family: edge.family,
    from_ref: edge.from_ref,
    to_ref: edge.to_ref,
    claim_refs: edge.claim_refs,
    claim_types: edge.claim_types,
    evidence_refs: edge.evidence_refs,
    evidence_ids: edge.evidence_refs.map(entry => entry.evidence_ref_id ?? entry.snippet_key ?? null).filter(Boolean),
    counterevidence_refs: edge.counterevidence_refs ?? [],
    conditions: edge.conditions,
    boundary_conditions: edge.boundary_conditions,
    mechanism_explanation: edge.mechanism_explanation,
    alternative_explanations: edge.alternative_explanations ?? [],
    scope_key: edge.scope_key,
    lifecycle_status: edge.lifecycle_status,
  }
}

export function patternBase(patternType, edges, extra = {}) {
  return {
    pattern_type: patternType,
    detector: patternType,
    detector_version: DETECTOR_VERSIONS[patternType],
    nodes: [...new Set(edges.flatMap(edge => [refKey(edge.from_ref), refKey(edge.to_ref)]))],
    directed_edges: edges.map(topologyEdge),
    scope_keys: [...new Set(edges.map(edge => edge.scope_key))],
    trace: {
      algorithm: `${patternType}/v1`,
      edge_count: edges.length,
      relation_refs: edges.map(edge => edge.relation_ref.ref_id),
    },
    ...extra,
  }
}

export function uniqueEdges(edges) {
  const seen = new Set()
  return edges.filter(edge => {
    const key = edge.relation_ref.ref_id
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

export function pathKey(edges) {
  return edges.map(edge => edge.relation_ref.ref_id).join('>')
}

export function claimIdSet(edges) {
  return new Set(edges.flatMap(edge => (edge.claim_refs ?? []).map(ref => ref.ref_id)))
}

export function evidenceKey(entry) {
  if (entry === null || entry === undefined) return 'missing'
  if (typeof entry === 'string') return entry
  const source = entry.source ?? {}
  const locator = entry.locator ?? {}
  return [
    entry.evidence_ref_id ?? '',
    `${source.ref_type ?? ''}:${source.ref_id ?? ''}`,
    locator.book_id ?? '',
    locator.chapter_id ?? '',
    locator.pdf_page ?? '',
    locator.printed_page ?? '',
    locator.edition ?? '',
    String(locator.anchor_snippet ?? '').slice(0, 120),
  ].join('|')
}

function disjointAcross(sets) {
  if (sets.length < 2) return false
  for (const set of sets) if (set.size === 0) return false
  for (let left = 0; left < sets.length; left += 1) {
    for (let right = left + 1; right < sets.length; right += 1) {
      for (const item of sets[left]) if (sets[right].has(item)) return false
    }
  }
  return true
}

export function evidenceIdSet(edges) {
  return new Set(edges.flatMap(edge => (edge.evidence_refs ?? []).map(entry => evidenceKey(entry))))
}

/**
 * Strict independence: no shared Claim and no shared evidence source/locator.
 * Partial overlap (for example {c1, shared}/{shared, c2}) is NOT independent.
 */
export function isIndependent(edges) {
  if (edges.length < 2) return false
  const claimSets = edges.map(edge => new Set((edge.claim_refs ?? []).map(ref => ref.ref_id).filter(Boolean)))
  const evidenceSets = edges.map(edge => new Set((edge.evidence_refs ?? []).map(entry => evidenceKey(entry))))
  return disjointAcross(claimSets) && disjointAcross(evidenceSets)
}
