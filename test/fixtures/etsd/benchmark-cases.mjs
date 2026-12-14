/**
 * ETSD deterministic detector benchmark (20 authored cases).
 *
 * These cases measure detector topology decisions, NOT an LLM interpretation
 * quality or human-labelled real-text accuracy.
 */

function conceptId(id) {
  return `hce_cpt_${String(id).padEnd(12, '0').slice(0, 12)}`
}

function node(id, annotations = []) {
  return {
    ref: { ref_type: 'hce_concept', ref_id: conceptId(id) },
    ref_type: 'hce_concept',
    level_annotations: annotations,
    books: ['bk_bench'],
  }
}

function edge(from, to, options = {}) {
  const refId = `hce_rel_${options.key ?? `${from}${to}`.padEnd(12, '0').slice(0, 12)}`
  const claims = options.claims ?? [`clm_${`${from}${to}`.padEnd(12, '0').slice(0, 12)}`]
  return {
    relation_ref: { ref_type: 'hce_relation', ref_id: refId },
    relation_type: options.type ?? 'explains',
    family: options.family ?? 'explanatory',
    directionality: options.directionality ?? 'directed',
    arity: 'binary',
    from_ref: { ref_type: 'hce_concept', ref_id: conceptId(from) },
    to_ref: { ref_type: 'hce_concept', ref_id: conceptId(to) },
    participant_roles: [],
    claim_refs: claims.map(id => ({ ref_type: 'epistemic_claim', ref_id: id })),
    claim_types: options.claimTypes ?? ['theoretical-mechanistic'],
    claim_statuses: ['hypothesis_or_unverified'],
    evidence_refs: options.evidence ?? [{ evidence_ref_id: `evd_${refId.slice(-8)}`, source: { ref_type: 'knowledge_card', ref_id: 'k_bench' }, locator: {}, evidence_role: 'supports', evidence_kind: 'textual_passage' }],
    counterevidence_refs: [],
    scope_key: '{"disciplines":["sociology"],"conditions":[]}',
    lifecycle_status: 'candidate',
    validation_status: 'passed',
    derivation_kind: 'agent_inference',
    books: ['bk_bench'],
    chapters: [],
    conditions: options.conditions ?? [],
    boundary_conditions: options.boundary ?? [],
    mechanism_explanation: null,
    alternative_explanations: [],
    reciprocal_group_id: null,
    level_annotations: [],
  }
}

function graph(nodes, edges, hyperedges = []) {
  return { nodes, edges, hyperedges, node_index: {} }
}

const micro = [{ level: 'micro', basis: 'source_explicit', evidence_refs: [{ evidence_ref_id: 'evd_level_micro' }], note: '' }]
const macro = [{ level: 'macro', basis: 'source_explicit', evidence_refs: [{ evidence_ref_id: 'evd_level_macro' }], note: '' }]

export function benchmarkCases() {
  const A = node('A'); const B = node('B'); const C = node('C'); const D = node('D')
  const E = node('E', micro); const F = node('F', macro)
  return [
    { id: 'c01', expected_type: 'chain', expect_present: true, graph: graph([A, B, C], [edge('A', 'B'), edge('B', 'C')]) },
    { id: 'c02', expected_type: 'chain', expect_present: false, graph: graph([A, B, C, D], [edge('A', 'B'), edge('C', 'D')]) },
    { id: 'c03', expected_type: 'branching', expect_present: true, graph: graph([A, B, C], [edge('A', 'B'), edge('A', 'C', { key: 'ac' })]) },
    { id: 'c04', expected_type: 'branching', expect_present: false, graph: graph([A, B, C], [edge('A', 'B'), edge('C', 'B', { key: 'cb' })]) },
    { id: 'c05', expected_type: 'convergence', expect_present: true, graph: graph([A, B, C], [edge('A', 'C'), edge('B', 'C', { key: 'bc' })]) },
    { id: 'c06', expected_type: 'convergence', expect_present: false, graph: graph([A, B, C], [edge('A', 'B'), edge('B', 'C')]) },
    { id: 'c07', expected_type: 'feedback_loop', expect_present: true, expect_supported: true, graph: graph([A, B], [edge('A', 'B', { type: 'feeds_back_to', family: 'mechanism', claims: ['clm_ab'] }), edge('B', 'A', { type: 'feeds_back_to', family: 'mechanism', claims: ['clm_ba'], evidence: [{ evidence_ref_id: 'evd_ba', source: { ref_type: 'knowledge_card', ref_id: 'k_bench2' }, locator: {}, evidence_role: 'supports', evidence_kind: 'textual_passage' }] })]) },
    { id: 'c08', expected_type: 'feedback_loop', expect_present: true, expect_supported: false, graph: graph([A, B], [edge('A', 'B'), edge('B', 'A', { key: 'ba' })]) },
    { id: 'c09', expected_type: 'feedback_loop', expect_present: true, expect_supported: false, graph: graph([A, B], [edge('A', 'B', { type: 'feeds_back_to', family: 'mechanism', claims: ['clm_same'] }), edge('B', 'A', { type: 'feeds_back_to', family: 'mechanism', claims: ['clm_same'], key: 'ba' })]) },
    { id: 'c10', expected_type: 'conditional_structure', expect_present: true, expect_supported: true, graph: graph([A, B], [edge('A', 'B', { type: 'conditions', family: 'condition', conditions: ['条件'], boundary: ['边界'] })]) },
    { id: 'c11', expected_type: 'conditional_structure', expect_present: true, expect_supported: false, graph: graph([A, B], [edge('A', 'B', { type: 'conditions', family: 'condition' })]) },
    { id: 'c12', expected_type: 'multi_level', expect_present: true, graph: graph([E, F], [edge('E', 'F')]) },
    { id: 'c13', expected_type: 'multi_level', expect_present: false, graph: graph([A, B], [edge('A', 'B')]) },
    { id: 'c14', expected_type: 'network', expect_present: true, graph: graph([A, B, C, D], [edge('A', 'B'), edge('B', 'C'), edge('A', 'C', { key: 'ac' }), edge('A', 'D', { key: 'ad' })]) },
    { id: 'c15', expected_type: 'network', expect_present: false, graph: graph([A, B, C], [edge('A', 'B'), edge('B', 'C'), edge('A', 'C', { key: 'ac' })]) },
    { id: 'c16', expected_type: 'contradictory_structure', expect_present: true, graph: graph([A, B], [edge('A', 'B', { type: 'supports', family: 'argumentation' }), edge('A', 'B', { type: 'challenges', family: 'argumentation', key: 'challenge' })]) },
    { id: 'c17', expected_type: 'contradictory_structure', expect_present: false, graph: graph([A, B], [edge('A', 'B', { type: 'supports', family: 'argumentation' })]) },
    { id: 'c18', expected_type: 'chain', expect_present: true, graph: graph([A, B, C], [edge('A', 'B', { type: 'explains' }), edge('B', 'C', { type: 'exemplifies' })]) },
    { id: 'c19', expected_type: 'branching', expect_present: false, graph: graph([A, B, C], [], [{ relation_ref: { ref_type: 'hce_relation', ref_id: 'hce_rel_hyper' }, relation_type: 'jointly_contributes_to', participants: [{ role: 'f1', ref: A.ref }, { role: 'f2', ref: B.ref }, { role: 'f3', ref: C.ref }] }]) },
    { id: 'c20', expected_type: 'feedback_loop', expect_present: false, graph: graph([A, B], [edge('A', 'B', { directionality: 'symmetric', type: 'overlaps_with', family: 'concept_comparison' })]) },
  ]
}
