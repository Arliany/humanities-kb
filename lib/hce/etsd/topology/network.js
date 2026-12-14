/**
 * Network detector over bounded connected components.
 *
 * Connectivity does not imply theoretical unity; the pattern records internal
 * groups, degrees and the share of low-confidence candidate edges. Components are
 * computed per scope key so two different historical/population scopes are never
 * merged into one network by default.
 *
 * @module humanities-kb/lib/hce/etsd/topology/network
 */

import { refKey } from '../graph-builder.js'
import { patternBase } from './common.js'

function componentsFor(edges) {
  const adjacency = new Map()
  const add = (a, b, edge) => {
    if (!adjacency.has(a)) adjacency.set(a, [])
    adjacency.get(a).push({ to: b, edge })
  }
  for (const edge of edges) {
    add(refKey(edge.from_ref), refKey(edge.to_ref), edge)
    add(refKey(edge.to_ref), refKey(edge.from_ref), edge)
  }
  const visited = new Set()
  const components = []
  for (const start of adjacency.keys()) {
    if (visited.has(start)) continue
    const component = new Set()
    const stack = [start]
    while (stack.length > 0) {
      const node = stack.pop()
      if (component.has(node)) continue
      component.add(node)
      visited.add(node)
      for (const next of adjacency.get(node) ?? []) stack.push(next.to)
    }
    components.push(component)
  }
  return { adjacency, components }
}

export function detectNetwork(graph, options = {}) {
  const maxPatterns = Math.max(1, options.maxPatterns ?? 20)
  const groups = new Map()
  for (const edge of graph.edges) {
    if (!groups.has(edge.scope_key)) groups.set(edge.scope_key, [])
    groups.get(edge.scope_key).push(edge)
  }
  const conceptKeys = new Set(graph.nodes.filter(node => node.ref_type === 'hce_concept').map(node => refKey(node.ref)))
  const patterns = []
  for (const [scopeKey, edges] of groups) {
    const { adjacency, components } = componentsFor(edges)
    for (const component of components) {
      const componentEdges = edges.filter(edge => component.has(refKey(edge.from_ref)) && component.has(refKey(edge.to_ref)))
      const conceptNodes = [...component].filter(key => conceptKeys.has(key))
      if (conceptNodes.length < 4 || componentEdges.length < 4) continue
      const candidateEdges = componentEdges.filter(edge => edge.lifecycle_status === 'candidate')
      const degrees = Object.fromEntries([...component].map(node => [node, (adjacency.get(node) ?? []).filter(next => component.has(next.to)).length]))
      patterns.push(patternBase('network', componentEdges, {
        node_count: conceptNodes.length,
        edge_count: componentEdges.length,
        component_nodes: [...component],
        degrees,
        isolated_nodes: [...component].filter(node => (degrees[node] ?? 0) === 0),
        low_quality: candidateEdges.length / componentEdges.length > 0.7,
        edge_type_distribution: componentEdges.reduce((acc, edge) => { acc[edge.relation_type] = (acc[edge.relation_type] ?? 0) + 1; return acc }, {}),
        scope_keys: [scopeKey],
        scope_partitioned: true,
      }))
      if (patterns.length >= maxPatterns) return patterns
    }
  }
  return patterns
}
