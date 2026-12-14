/**
 * Structure identity and draft normalization helpers for ETSD.
 *
 * @module humanities-kb/lib/hce/etsd/structure-normalizer
 */

import { normalizeIdentity } from '../ids.js'

/** Stable key for a detected structure. Ordered patterns keep edge order. */
export function buildStructureKey(pattern, options = {}) {
  const ordered = ['chain', 'feedback_loop'].includes(pattern.pattern_type)
  const relationRefs = (pattern.directed_edges ?? []).map(edge => edge.relation_ref?.ref_id).filter(Boolean)
  const keyRelations = ordered ? relationRefs : [...relationRefs].sort()
  return `etsd:structure:${normalizeIdentity(pattern.pattern_type)}:${normalizeIdentity(keyRelations.join('>'))}:${normalizeIdentity(options.scopeKey ?? '')}:${normalizeIdentity(options.lensKey ?? '')}`
}

/** Stable key for a mechanism derived from one structure. */
export function buildMechanismKey(pattern, structureData, options = {}) {
  const ordered = ['chain', 'feedback_loop'].includes(pattern.pattern_type)
  const relationRefs = (pattern.directed_edges ?? []).map(edge => edge.relation_ref?.ref_id).filter(Boolean)
  const keyRelations = ordered ? relationRefs : [...relationRefs].sort()
  return `etsd:mechanism:${normalizeIdentity(structureData.structure_key ?? '')}:${normalizeIdentity(keyRelations.join('>'))}:${normalizeIdentity(options.scopeKey ?? '')}`
}

/** Union of the scopes touched by the pattern's relations. */
export function patternScope(pattern, graph, resolved) {
  const edgeKeys = new Set((pattern.directed_edges ?? []).map(edge => edge.scope_key))
  const disciplines = new Set(resolved?.scope?.discipline_filter ?? [])
  for (const key of edgeKeys) {
    try {
      const parsed = JSON.parse(key)
      for (const discipline of parsed.disciplines ?? []) disciplines.add(discipline)
    } catch {
      // A malformed scope key is not silently expanded; it simply adds no discipline.
    }
  }
  const books = new Set((pattern.directed_edges ?? []).flatMap(edge => edge.books ?? []))
  return {
    disciplines: [...disciplines],
    traditions: [],
    time_range: null,
    geography: null,
    population_or_object: null,
    conditions: [...new Set((pattern.directed_edges ?? []).flatMap(edge => edge.conditions ?? []))],
    exclusions: [],
    books: [...books],
  }
}
