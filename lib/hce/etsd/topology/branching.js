/**
 * Branching detector: one source with two or more distinct targets.
 * An n-ary hyperedge is never converted into branching.
 *
 * @module humanities-kb/lib/hce/etsd/topology/branching
 */

import { refKey } from '../graph-builder.js'
import { patternBase } from './common.js'

export function detectBranching(graph, options = {}) {
  const maxPatterns = Math.max(1, options.maxPatterns ?? 100)
  const groups = new Map()
  for (const edge of graph.edges) {
    if (edge.directionality !== 'directed') continue
    const from = refKey(edge.from_ref)
    if (!groups.has(from)) groups.set(from, [])
    groups.get(from).push(edge)
  }
  const patterns = []
  for (const [source, edges] of groups) {
    const targets = new Set(edges.map(edge => refKey(edge.to_ref)))
    if (targets.size < 2) continue
    if (new Set(edges.map(edge => edge.scope_key)).size > 1 && options.allowCrossScope !== true) continue
    patterns.push(patternBase('branching', edges, {
      source_ref: edges[0].from_ref,
      branch_count: targets.size,
      scope_keys: [...new Set(edges.map(edge => edge.scope_key))],
    }))
    if (patterns.length >= maxPatterns) break
  }
  return patterns
}
