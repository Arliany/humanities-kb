/**
 * Feedback-loop detector.
 *
 * Detects graph cycles, but keeps `cycle_detected` separate from
 * `feedback_interpretation_supported`. A cycle alone is not a feedback mechanism:
 * the edges must carry feedback semantics, and each direction must have
 * independent Claim and evidence.
 *
 * @module humanities-kb/lib/hce/etsd/topology/feedback-loop
 */

import { directedAdjacency, refKey } from '../graph-builder.js'
import { FEEDBACK_TYPES } from '../constants.js'
import { isIndependent, patternBase } from './common.js'

export function detectFeedbackLoops(graph, options = {}) {
  const maxDepth = Math.max(2, Math.min(6, options.maxDepth ?? 4))
  const maxPatterns = Math.max(1, options.maxPatterns ?? 100)
  const adjacency = directedAdjacency(graph)
  const patterns = []
  const seen = new Set()

  const walk = (start, node, path) => {
    if (patterns.length >= maxPatterns) return
    if (path.length >= maxDepth) return
    for (const next of adjacency.get(node) ?? []) {
      if (path.some(edge => edge.relation_ref.ref_id === next.edge.relation_ref.ref_id)) continue
      const nextPath = [...path, next.edge]
      if (next.to !== start) {
        walk(start, next.to, nextPath)
        continue
      }
      if (nextPath.length < 2) continue
      const relationIds = nextPath.map(edge => edge.relation_ref.ref_id)
      const signature = [...relationIds].sort().join('|')
      if (seen.has(signature)) continue
      seen.add(signature)
      const scopeKeys = new Set(nextPath.map(edge => edge.scope_key))
      if (scopeKeys.size > 1 && options.allowCrossScope !== true) continue
      const semantic = nextPath.every(edge => FEEDBACK_TYPES.includes(edge.relation_type))
      const independent = isIndependent(nextPath)
      patterns.push(patternBase('feedback_loop', nextPath, {
        cycle_detected: true,
        feedback_interpretation_supported: semantic && independent,
        independent_claim_and_evidence: independent,
        feedback_semantics: semantic,
        cycle_kind: nextPath.length === 2 ? 'two_node_reciprocal' : 'multi_node_cycle',
        ordered_relation_refs: nextPath.map(edge => edge.relation_ref),
        scope_keys: [...scopeKeys],
      }))
    }
  }

  for (const start of adjacency.keys()) walk(start, start, [])
  return patterns.slice(0, maxPatterns)
}
