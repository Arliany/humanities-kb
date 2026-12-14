/**
 * Multi-level detector. Only explicit, source-traceable level annotations count;
 * discipline names are never used to guess micro/meso/macro.
 *
 * @module humanities-kb/lib/hce/etsd/topology/multi-level
 */

import { refKey } from '../graph-builder.js'
import { ANALYSIS_LEVELS, LEVEL_BASES } from '../constants.js'
import { patternBase } from './common.js'

function validLevel(annotation) {
  if (annotation === null || typeof annotation !== 'object') return false
  if (typeof annotation.level !== 'string' || !LEVEL_BASES.includes(annotation.basis)) return false
  if (!ANALYSIS_LEVELS.includes(annotation.level) && annotation.registered !== true) return false
  if (annotation.basis === 'source_explicit') {
    return Array.isArray(annotation.evidence_refs) && annotation.evidence_refs.length > 0
  }
  if (annotation.basis === 'user_supplied') {
    return annotation.user_decision?.approved === true || annotation.approved_by_user === true
  }
  if (annotation.basis === 'agent_inference') {
    return (annotation.evidence_refs ?? []).length > 0 || (annotation.claim_refs ?? []).length > 0
  }
  return false
}

export function detectMultiLevel(graph, options = {}) {
  const maxPatterns = Math.max(1, options.maxPatterns ?? 100)
  const levelByNode = new Map()
  const levels = []
  for (const node of graph.nodes) {
    for (const annotation of node.level_annotations ?? []) {
      if (!validLevel(annotation)) continue
      levelByNode.set(refKey(node.ref), annotation.level)
      levels.push({ ref: node.ref, level: annotation.level, basis: annotation.basis, evidence_refs: annotation.evidence_refs ?? [], claim_refs: annotation.claim_refs ?? [], note: annotation.note ?? '', candidate_only: annotation.basis === 'agent_inference' })
    }
  }
  for (const edge of graph.edges) {
    for (const annotation of edge.level_annotations ?? []) {
      if (!validLevel(annotation)) continue
      if (annotation.ref !== undefined) levelByNode.set(refKey(annotation.ref), annotation.level)
      levels.push({ ref: annotation.ref ?? edge.relation_ref, level: annotation.level, basis: annotation.basis, evidence_refs: annotation.evidence_refs ?? [], claim_refs: annotation.claim_refs ?? [], note: annotation.note ?? '', candidate_only: annotation.basis === 'agent_inference' })
    }
  }
  const distinct = new Set(levelByNode.values())
  if (distinct.size < 2) return []

  const patterns = []
  for (const edge of graph.edges) {
    const fromLevel = levelByNode.get(refKey(edge.from_ref))
    const toLevel = levelByNode.get(refKey(edge.to_ref))
    if (fromLevel === undefined || toLevel === undefined || fromLevel === toLevel) continue
    const crossEvidence = edge.evidence_refs.length > 0
    patterns.push(patternBase('multi_level', [edge], {
      levels: levels.filter(entry => entry.level === fromLevel || entry.level === toLevel),
      level_transition: { from: fromLevel, to: toLevel },
      cross_level_evidence: crossEvidence,
      gaps: crossEvidence ? [] : ['cross_level_evidence_missing'],
      scope_keys: [edge.scope_key],
    }))
    if (patterns.length >= maxPatterns) break
  }
  return patterns
}
