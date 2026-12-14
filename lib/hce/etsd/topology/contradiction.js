/**
 * Contradictory-structure detector.
 *
 * Finds supports vs challenges/contradicts edges on the same target. Different
 * historical periods or different populations are not automatically logical
 * contradictions; differing scope keys are recorded as a comparability gap.
 *
 * @module humanities-kb/lib/hce/etsd/topology/contradiction
 */

import { refKey } from '../graph-builder.js'
import { isIndependent, patternBase } from './common.js'

const OPPOSING = new Set(['challenges', 'contradicts'])

export function detectContradictions(graph, options = {}) {
  const maxPatterns = Math.max(1, options.maxPatterns ?? 50)
  const groups = new Map()
  for (const edge of graph.edges) {
    if (!['supports', ...OPPOSING].includes(edge.relation_type)) continue
    const key = refKey(edge.to_ref)
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(edge)
  }
  const patterns = []
  for (const [target, edges] of groups) {
    const supporting = edges.filter(edge => edge.relation_type === 'supports')
    const opposing = edges.filter(edge => OPPOSING.has(edge.relation_type))
    if (supporting.length === 0 || opposing.length === 0) continue
    const selected = [...supporting.slice(0, 2), ...opposing.slice(0, 2)]
    const scopeKeys = new Set(selected.map(edge => edge.scope_key))
    const independent = isIndependent(selected)
    patterns.push(patternBase('contradictory_structure', selected, {
      target_ref: selected[0].to_ref,
      supporting_refs: supporting.map(edge => edge.relation_ref),
      opposing_refs: opposing.map(edge => edge.relation_ref),
      same_explanandum: false,
      opposing_arguments_candidate: true,
      comparison_kind: 'same_target_different_argument',
      claim_comparison_available: false,
      scope_comparable: scopeKeys.size === 1,
      independent_evidence: independent,
      gaps: [
        ...(scopeKeys.size === 1 ? [] : ['scope_not_comparable']),
        ...(independent ? [] : ['evidence_not_independent']),
        'proposition_level_comparison_missing',
      ],
      scope_keys: [...scopeKeys],
    }))
    if (patterns.length >= maxPatterns) break
  }
  return patterns
}
