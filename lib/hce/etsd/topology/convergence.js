/**
 * Convergence detector: two or more distinct sources pointing at one target.
 *
 * @module humanities-kb/lib/hce/etsd/topology/convergence
 */

import { refKey } from '../graph-builder.js'
import { patternBase } from './common.js'

export function detectConvergence(graph, options = {}) {
  const maxPatterns = Math.max(1, options.maxPatterns ?? 100)
  const groups = new Map()
  for (const edge of graph.edges) {
    if (edge.directionality !== 'directed') continue
    const to = refKey(edge.to_ref)
    if (!groups.has(to)) groups.set(to, [])
    groups.get(to).push(edge)
  }
  const patterns = []
  for (const [target, edges] of groups) {
    const sources = new Set(edges.map(edge => refKey(edge.from_ref)))
    if (sources.size < 2) continue
    if (new Set(edges.map(edge => edge.scope_key)).size > 1 && options.allowCrossScope !== true) continue
    patterns.push(patternBase('convergence', edges, {
      target_ref: edges[0].to_ref,
      source_count: sources.size,
      common_conditions: [...new Set(edges.flatMap(edge => edge.conditions ?? []))],
      scope_keys: [...new Set(edges.map(edge => edge.scope_key))],
    }))
    if (patterns.length >= maxPatterns) break
  }
  return patterns
}
