/**
 * Conditional-structure detector.
 *
 * Conditional/promoting/inhibiting edges are identified deterministically, but a
 * structure is only "supported" when conditions and boundary conditions are
 * present; missing fields become recorded gaps.
 *
 * @module humanities-kb/lib/hce/etsd/topology/conditional
 */

import { CONDITIONAL_TYPES } from '../constants.js'
import { patternBase } from './common.js'

export function detectConditionalStructures(graph, options = {}) {
  const maxPatterns = Math.max(1, options.maxPatterns ?? 100)
  const edges = graph.edges.filter(edge => CONDITIONAL_TYPES.includes(edge.relation_type))
  const patterns = []
  for (const edge of edges) {
    const gaps = []
    if ((edge.conditions ?? []).length === 0) gaps.push('conditions_missing')
    if ((edge.boundary_conditions ?? []).length === 0) gaps.push('boundary_conditions_missing')
    patterns.push(patternBase('conditional_structure', [edge], {
      conditional_edges: [edge.relation_ref],
      conditions: edge.conditions,
      boundary_conditions: edge.boundary_conditions,
      supported: gaps.length === 0,
      gaps,
      scope_keys: [edge.scope_key],
    }))
    if (patterns.length >= maxPatterns) break
  }
  return patterns
}
