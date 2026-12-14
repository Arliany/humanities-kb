/**
 * Chain detector: ordered directed paths of two or more distinct relations.
 * Topology only; a path is never labelled causal by itself.
 *
 * @module humanities-kb/lib/hce/etsd/topology/chain
 */

import { directedAdjacency, refKey } from '../graph-builder.js'
import { pathKey, patternBase, uniqueEdges } from './common.js'

function semanticKind(edges) {
  const types = edges.map(edge => edge.relation_type)
  const families = new Set(edges.map(edge => edge.family))
  const causal = edges.every(edge => edge.relation_type === 'causes' && (edge.claim_types ?? []).includes('causal'))
  if (causal) return 'causal_candidate'
  if (families.size === 1 && families.has('explanatory')) return 'explanatory'
  if (families.size === 1 && families.has('concept_structure')) return 'conceptual_dependency'
  if (families.size === 1 && (families.has('mechanism') || families.has('condition'))) return 'process_sequence'
  if (types.every(type => ['supports', 'challenges', 'contradicts', 'derived_from'].includes(type))) return 'argument_chain'
  return 'mixed'
}

/**
 * @param {object} graph result of `buildEtsdGraph`.
 * @param {object} options `{ maxDepth, maxPatterns, allowCrossScope }`.
 */
export function detectChain(graph, options = {}) {
  const maxDepth = Math.max(2, Math.min(6, options.maxDepth ?? 4))
  const maxPatterns = Math.max(1, options.maxPatterns ?? 100)
  const adjacency = directedAdjacency(graph)
  const patterns = []
  const seen = new Set()

  const walk = (node, path) => {
    if (patterns.length >= maxPatterns) return
    if (path.length >= 2) {
      const edges = uniqueEdges(path)
      if (edges.length !== path.length) return
      const key = pathKey(path)
      if (!seen.has(key)) {
        seen.add(key)
        const scopeKeys = new Set(path.map(edge => edge.scope_key))
        if (scopeKeys.size === 1 || options.allowCrossScope === true) {
          patterns.push(patternBase('chain', path, {
            ordered_relation_refs: path.map(edge => edge.relation_ref),
            semantic_chain_kind: semanticKind(path),
            scope_keys: [...scopeKeys],
          }))
        }
      }
    }
    if (path.length >= maxDepth) return
    for (const next of adjacency.get(node) ?? []) {
      if (path.some(edge => edge.relation_ref.ref_id === next.edge.relation_ref.ref_id)) continue
      walk(next.to, [...path, next.edge])
    }
  }

  for (const start of adjacency.keys()) walk(start, [])
  return patterns.slice(0, maxPatterns)
}

export { refKey }
