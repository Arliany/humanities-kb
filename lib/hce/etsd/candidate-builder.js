/**
 * Map detected patterns to Phase 1 Structure / Mechanism drafts.
 *
 * The detector decides which relations exist; this module only assembles a
 * reviewable object and records the topology that justifies it. Lifecycle is
 * always candidate/under_review; nothing here publishes.
 *
 * @module humanities-kb/lib/hce/etsd/candidate-builder
 */

import { normalizeHceObject } from '../model.js'
import { buildMechanismKey, buildStructureKey, patternScope } from './structure-normalizer.js'
import { MECHANISM_TYPES } from './constants.js'

function refKey(ref) {
  return `${ref?.ref_type}:${ref?.ref_id}`
}

function uniqueRefs(refs) {
  const seen = new Set()
  return refs.filter(ref => {
    const key = refKey(ref)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function stageFromEdge(edge, ordinal) {
  return {
    stage_id: `stage_${String(ordinal).padStart(2, '0')}`,
    ordinal,
    description: edge.mechanism_explanation ?? `${edge.relation_type}: ${refKey(edge.from_ref)} → ${refKey(edge.to_ref)}`,
    participant_refs: [edge.from_ref, edge.to_ref],
    relation_refs: [edge.relation_ref],
    claim_id: edge.claim_refs?.[0]?.ref_id ?? null,
    evidence_refs: edge.evidence_refs ?? [],
  }
}

/** Assemble one Structure draft from a pattern. */
export function buildStructureCandidate(graph, pattern, options = {}) {
  const scope = patternScope(pattern, graph, options.resolved)
  const scopeKey = JSON.stringify({ disciplines: scope.disciplines, conditions: scope.conditions })
  const lensKey = JSON.stringify((options.lensRefs ?? []).map(ref => ref.ref_id).sort())
  const structureKey = buildStructureKey(pattern, { scopeKey, lensKey })
  const relationRefs = uniqueRefs((pattern.directed_edges ?? []).map(edge => edge.relation_ref))
  const nodeRefs = uniqueRefs((graph.nodes ?? []).filter(node => pattern.nodes?.includes(refKey(node.ref))).map(node => node.ref))
  const componentRefs = uniqueRefs([...relationRefs, ...nodeRefs])
  const supportsOrder = ['chain', 'feedback_loop'].includes(pattern.pattern_type)
  const orderedStages = supportsOrder
    ? (pattern.directed_edges ?? []).map((edge, index) => stageFromEdge(edge, index + 1))
    : []
  const participantRoles = []
  if (pattern.pattern_type === 'branching' && pattern.source_ref) participantRoles.push({ role: 'source', ref: pattern.source_ref })
  if (pattern.pattern_type === 'convergence' && pattern.target_ref) participantRoles.push({ role: 'target', ref: pattern.target_ref })
  if (pattern.pattern_type === 'network') for (const node of nodeRefs) participantRoles.push({ role: 'member', ref: node })
  if (pattern.pattern_type === 'multi_level' && pattern.directed_edges?.[0]) {
    participantRoles.push({ role: 'from_level', ref: pattern.directed_edges[0].from_ref })
    participantRoles.push({ role: 'to_level', ref: pattern.directed_edges[0].to_ref })
  }
  const gaps = pattern.gaps ?? []
  const supported = pattern.feedback_interpretation_supported !== false && gaps.length === 0 && pattern.low_quality !== true
  const discoveryStage = supported ? 'candidate_structure' : 'observed_pattern'
  const claimRefs = uniqueRefs((pattern.directed_edges ?? []).flatMap(edge => edge.claim_refs ?? []))
  const counterRefs = (pattern.directed_edges ?? []).flatMap(edge => edge.counterevidence_refs ?? [])
  const relationTypes = [...new Set((pattern.directed_edges ?? []).map(edge => edge.relation_type))]
  const title = `候选结构：${pattern.pattern_type}（${relationRefs.map(ref => ref.ref_id).join(' + ') || '无关系'}）`.slice(0, 200)
  const topology = {
    detector: pattern.detector,
    detector_version: pattern.detector_version,
    node_count: pattern.node_count ?? pattern.nodes?.length ?? 0,
    edge_count: pattern.directed_edges?.length ?? 0,
    directed_edges: pattern.directed_edges ?? [],
    cycle_detected: pattern.cycle_detected === true,
    feedback_interpretation_supported: pattern.feedback_interpretation_supported === true,
    independent_claim_and_evidence: pattern.independent_claim_and_evidence === true,
    levels: pattern.levels ?? [],
    contradictions: pattern.contradictions ?? [],
    gaps,
    trace: pattern.trace ?? null,
    relation_types: relationTypes,
  }
  const structure = normalizeHceObject({
    object_type: 'structure',
    lifecycle_status: 'candidate',
    title,
    scope,
    data: {
      structure_key: structureKey,
      pattern_type: pattern.pattern_type,
      structural_question: `这些关系如何共同构成 ${pattern.pattern_type}，以及它们解释了什么？`,
      component_refs: componentRefs,
      ordered_stages: orderedStages,
      participant_roles: participantRoles,
      conditions: scope.conditions,
      boundary_conditions: [...new Set((pattern.directed_edges ?? []).flatMap(edge => edge.boundary_conditions ?? []))],
      inference_description: [
        `确定性 detector ${pattern.detector_version} 识别 ${pattern.directed_edges?.length ?? 0} 条关系。`,
        `拓扑：${pattern.pattern_type}；边类型：${relationTypes.join(', ') || '无'}。`,
        pattern.cycle_detected === true ? `cycle_detected=true；feedback_interpretation_supported=${pattern.feedback_interpretation_supported === true}` : null,
        gaps.length > 0 ? `未决缺口：${gaps.join(', ')}` : null,
      ].filter(Boolean).join(' '),
      derived_from_refs: relationRefs,
      supporting_claim_refs: claimRefs,
      counterevidence_refs: counterRefs,
      alternative_structure_refs: [],
      scope_and_limits: `scope_key=${scopeKey}; books=${scope.books.join(',') || 'unknown'}`,
      validation_findings: gaps.map(gap => ({ finding: gap, status: 'open' })),
      discovery_stage: discoveryStage,
    },
    claim_refs: claimRefs,
    source_refs: uniqueRefs([...relationRefs, ...(pattern.directed_edges ?? []).flatMap(edge => edge.claim_refs ?? [])]),
    evidence_refs: (pattern.directed_edges ?? []).flatMap(edge => edge.evidence_refs ?? []),
    provenance: {
      created_by: 'agent',
      derivation_kind: scope.books.length > 1 ? 'cross_source_synthesis' : 'agent_inference',
      derived_from: uniqueRefs([...relationRefs, ...claimRefs]),
      generation_run_id: null,
      prompt_snapshot_id: null,
      change_reason: 'ETSD 结构发现',
    },
    extensions: {
      etsd: {
        topology,
        scope_key: scopeKey,
        supported,
        gaps,
      },
    },
  })
  return {
    structure,
    structure_key: structureKey,
    pattern,
    topology,
    gaps,
    supported,
  }
}

/** Assemble one Mechanism draft, only when the pattern has linked stages. */
export function buildMechanismCandidate(graph, structureCandidate, options = {}) {
  const pattern = structureCandidate.pattern
  if (!['chain', 'feedback_loop', 'multi_level'].includes(pattern.pattern_type)) {
    return { ok: false, reason: 'pattern_not_mechanism_bearing', mechanism: null }
  }
  const edges = pattern.directed_edges ?? []
  if (edges.length < 2) return { ok: false, reason: 'too_few_stages', mechanism: null }
  const unlinked = edges.filter(edge => (edge.claim_refs ?? []).length === 0 && (edge.evidence_refs ?? []).length === 0)
  if (unlinked.length > 0) return { ok: false, reason: 'unlinked_stage', unlinked: unlinked.map(edge => edge.relation_ref.ref_id), mechanism: null }
  const scope = patternScope(pattern, graph, options.resolved)
  const scopeKey = JSON.stringify({ disciplines: scope.disciplines, conditions: scope.conditions })
  const mechanismKey = buildMechanismKey(pattern, structureCandidate.structure.data, { scopeKey })
  const causal = edges.every(edge => edge.relation_type === 'causes' && (edge.claim_types ?? []).includes('causal'))
  const mechanismType = causal
    ? 'causal_candidate'
    : edges.every(edge => ['defines', 'component_of', 'part_of'].includes(edge.relation_type)) ? 'constitutive'
      : edges.every(edge => ['conditions', 'enables', 'moderates', 'mediates'].includes(edge.relation_type)) ? 'process'
        : 'undetermined'
  if (!MECHANISM_TYPES.includes(mechanismType)) throw new Error(`unexpected mechanism type: ${mechanismType}`)
  const stages = edges.map((edge, index) => stageFromEdge(edge, index + 1))
  const mechanism = normalizeHceObject({
    object_type: 'mechanism',
    lifecycle_status: causal ? 'under_review' : 'candidate',
    title: `候选机制：${pattern.pattern_type}（${edges.length} 阶段）`.slice(0, 200),
    scope,
    data: {
      mechanism_key: mechanismKey,
      explanandum: `由 ${edges.length} 条关系共同解释的现象或过程`,
      mechanism_type: mechanismType,
      inputs: [edges[0].from_ref.ref_id],
      stages,
      enabling_conditions: [...new Set(edges.flatMap(edge => edge.conditions ?? []))],
      trigger_conditions: [],
      moderators: edges.some(edge => edge.relation_type === 'moderates') ? edges.filter(edge => edge.relation_type === 'moderates').map(edge => edge.relation_ref.ref_id) : [],
      mediators: edges.some(edge => edge.relation_type === 'mediates') ? edges.filter(edge => edge.relation_type === 'mediates').map(edge => edge.relation_ref.ref_id) : [],
      feedback_relation_refs: pattern.pattern_type === 'feedback_loop' ? edges.map(edge => edge.relation_ref) : [],
      outputs: [edges[edges.length - 1].to_ref.ref_id],
      alternative_mechanisms: [...new Set(edges.flatMap(edge => edge.alternative_explanations ?? []))],
      failure_conditions: [...new Set(edges.flatMap(edge => edge.boundary_conditions ?? []))],
      scope_note: `scope_key=${scopeKey}; books=${scope.books.join(',') || 'unknown'}`,
      linked_theory_refs: [],
      linked_schema_refs: [],
    },
    claim_refs: uniqueRefs(edges.flatMap(edge => edge.claim_refs ?? [])),
    source_refs: uniqueRefs(edges.map(edge => edge.relation_ref)),
    evidence_refs: edges.flatMap(edge => edge.evidence_refs ?? []),
    provenance: {
      created_by: 'agent',
      derivation_kind: 'agent_inference',
      derived_from: uniqueRefs([...edges.map(edge => edge.relation_ref), ...edges.flatMap(edge => edge.claim_refs ?? [])]),
      generation_run_id: null,
      prompt_snapshot_id: null,
      change_reason: 'ETSD 机制发现',
    },
    extensions: {
      etsd: {
        structure_ref: { ref_type: 'hce_structure', ref_id: structureCandidate.structure.object_id },
        mechanism_key: mechanismKey,
        causal_guard: causal ? 'all_edges_causal_claim' : 'not_causal',
        mechanism_grade: 'scaffold',
        scaffold_note: '从确定性拓扑生成的阶段脚手架，未经独立机制提案模型与人工理论复核；不得当作完整机制。',
      },
    },
  })
  return { ok: true, mechanism, mechanism_key: mechanismKey, causal, reason: null }
}
