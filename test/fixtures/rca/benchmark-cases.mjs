/**
 * RCA deterministic benchmark cases (30).
 *
 * Gold labels were authored against the task-book acceptance scenarios, not
 * produced by a model. They measure the normalization/validation pipeline and
 * the auto-publish gate; they do NOT measure an LLM's extraction quality.
 */

import { makeCandidate } from '../rca-fixture.mjs'

export function benchmarkCases({ concepts, cardKey, lensId }) {
  const { A, B, C } = concepts
  const p = (role, id) => ({ role, ref_id: id })
  const baseEvidence = [cardKey]
  const cases = []
  const add = (id, rationale, raw, expected) => cases.push({ id, rationale, raw, expected })

  add('b01', 'explicit explains B→A', makeCandidate({ participants: [p('explainer', B.object_id), p('explained', A.object_id)], evidenceKeys: baseEvidence }), { status: 'ready', type: 'explains', family: 'explanatory', direction: [B.object_id, A.object_id], publish: true })
  add('b02', 'explicit component_of part→whole', makeCandidate({ relation_type: 'component_of', participants: [p('part', B.object_id), p('whole', A.object_id)], evidenceKeys: baseEvidence }), { status: 'ready', type: 'component_of', family: 'concept_structure', direction: [B.object_id, A.object_id], publish: true })
  add('b03', 'co-occurrence without evidence', makeCandidate({ participants: [p('left', A.object_id), p('right', B.object_id)], evidenceKeys: [] }), { status: 'blocked', type: 'explains' })
  add('b04', 'similarity score only', makeCandidate({ participants: [p('left', A.object_id), p('right', B.object_id)], evidenceKeys: baseEvidence, overrides: { similarity_score: 0.95 } }), { status: 'blocked', type: 'explains' })
  add('b05', 'explicit explains A→B (reverse direction is a different claim)', makeCandidate({ participants: [p('explainer', A.object_id), p('explained', B.object_id)], evidenceKeys: baseEvidence }), { status: 'ready', type: 'explains', family: 'explanatory', direction: [A.object_id, B.object_id], publish: true })
  add('b06', 'symmetric overlaps_with', makeCandidate({ relation_type: 'overlaps_with', participants: [p('left', A.object_id), p('right', B.object_id)], evidenceKeys: baseEvidence }), { status: 'ready', type: 'overlaps_with', family: 'concept_comparison', direction: [A.object_id, B.object_id], publish: true })
  add('b07', 'same endpoints under a lens', makeCandidate({ relation_type: 'contrasts_with', participants: [p('left', A.object_id), p('right', B.object_id)], evidenceKeys: baseEvidence, lensRefs: [{ ref_type: 'hce_lens', ref_id: lensId }] }), { status: 'ready', type: 'contrasts_with', family: 'concept_comparison', direction: [A.object_id, B.object_id], publish: true })
  add('b08', 'nary with two participants', makeCandidate({ relation_type: 'jointly_contributes_to', participants: [p('factor_1', A.object_id), p('factor_2', B.object_id)], evidenceKeys: baseEvidence }), { status: 'blocked', type: 'jointly_contributes_to' })
  add('b09', 'nary missing role', makeCandidate({ relation_type: 'jointly_contributes_to', participants: [p('factor_1', A.object_id), p('', B.object_id), p('factor_3', C.object_id)], evidenceKeys: baseEvidence, supports_whole_relation: true }), { status: 'blocked', type: 'jointly_contributes_to' })
  add('b10', 'nary without joint evidence', makeCandidate({ relation_type: 'jointly_contributes_to', participants: [p('factor_1', A.object_id), p('factor_2', B.object_id), p('factor_3', C.object_id)], evidenceKeys: baseEvidence, supports_whole_relation: false }), { status: 'needs_review', type: 'jointly_contributes_to' })
  add('b11', 'lone reciprocal direction', makeCandidate({ relation_type: 'feeds_back_to', participants: [p('source', A.object_id), p('target', B.object_id)], evidenceKeys: baseEvidence, reciprocal_group_key: 'loop_a' }), { status: 'needs_review', type: 'feeds_back_to', family: 'mechanism' })
  add('b12', 'reciprocal candidate sharing evidence', makeCandidate({ relation_type: 'feeds_back_to', participants: [p('source', B.object_id), p('target', A.object_id)], evidenceKeys: baseEvidence, reciprocal_group_key: 'loop_a' }), { status: 'needs_review', type: 'feeds_back_to', family: 'mechanism' })
  add('b13', 'causes with non-causal claim', makeCandidate({ relation_type: 'causes', participants: [p('cause', A.object_id), p('effect', B.object_id)], evidenceKeys: baseEvidence, claim_type: 'theoretical-mechanistic' }), { status: 'blocked', type: 'causes' })
  add('b14', 'causes without alternatives', makeCandidate({ relation_type: 'causes', participants: [p('cause', A.object_id), p('effect', B.object_id)], evidenceKeys: baseEvidence, claim_type: 'causal', alternative_explanations: [] }), { status: 'blocked', type: 'causes' })
  add('b15', 'author text labelled agent inference', makeCandidate({ participants: [p('explainer', B.object_id), p('explained', A.object_id)], evidenceKeys: baseEvidence, generation_basis: 'explicit_textual', speaker_status: 'agent_inference' }), { status: 'blocked', type: 'explains' })
  add('b16', 'cross-source inference labelled author', makeCandidate({ participants: [p('explainer', B.object_id), p('explained', A.object_id)], evidenceKeys: baseEvidence, generation_basis: 'cross_source_synthesis', speaker_status: 'author_explicit' }), { status: 'blocked', type: 'explains' })
  add('b17', 'unknown snippet key', makeCandidate({ participants: [p('explainer', B.object_id), p('explained', A.object_id)], evidenceKeys: ['src_deadbeef00'] }), { status: 'blocked', type: 'explains' })
  add('b18', 'claim text too short', makeCandidate({ participants: [p('explainer', B.object_id), p('explained', A.object_id)], evidenceKeys: baseEvidence, claim_text: '太短' }), { status: 'blocked', type: 'explains' })
  add('b19', 'unknown claim type', makeCandidate({ participants: [p('explainer', B.object_id), p('explained', A.object_id)], evidenceKeys: baseEvidence, claim_type: 'invented-type' }), { status: 'blocked', type: 'explains' })
  add('b20', 'support plus counterevidence', makeCandidate({ participants: [p('explainer', B.object_id), p('explained', A.object_id)], evidenceKeys: baseEvidence, counterKeys: [cardKey] }), { status: 'needs_review', type: 'explains' })
  add('b21', 'analogy without non-equivalence', makeCandidate({ relation_type: 'functionally_analogous_to', participants: [p('left', A.object_id), p('right', B.object_id)], evidenceKeys: baseEvidence, boundary_conditions: [], alternative_explanations: [] }), { status: 'blocked', type: 'functionally_analogous_to' })
  add('b22', 'genealogy influence type', makeCandidate({ relation_type: 'influenced_by', participants: [p('later', A.object_id), p('earlier', B.object_id)], evidenceKeys: baseEvidence }), { status: 'blocked', type: 'influenced_by' })
  add('b23', 'missing endpoint', makeCandidate({ participants: [p('explainer', 'hce_cpt_ffffffffffff'), p('explained', A.object_id)], evidenceKeys: baseEvidence }), { status: 'blocked', type: 'explains' })
  add('b24', 'equivalence with bridge details', makeCandidate({ relation_type: 'partially_equivalent_to', participants: [p('left', A.object_id), p('right', B.object_id)], evidenceKeys: baseEvidence, boundary_conditions: ['仅在符号边界功能上可比'], alternative_explanations: ['制度维度不同'], mechanism_explanation: '两者都用于维持群体边界，但理论前提不同，不能直接互换。' }), { status: 'needs_review', type: 'partially_equivalent_to', family: 'concept_comparison', direction: [A.object_id, B.object_id] })
  add('b25', 'argumentation supports', makeCandidate({ relation_type: 'supports', participants: [p('source', A.object_id), p('target', B.object_id)], evidenceKeys: baseEvidence, claim_type: 'theoretical-mechanistic' }), { status: 'ready', type: 'supports', family: 'argumentation', direction: [A.object_id, B.object_id], publish: true })
  add('b26', 'argumentation challenges', makeCandidate({ relation_type: 'challenges', participants: [p('source', A.object_id), p('target', B.object_id)], evidenceKeys: baseEvidence, claim_type: 'theoretical-mechanistic' }), { status: 'ready', type: 'challenges', family: 'argumentation', direction: [A.object_id, B.object_id], publish: true })
  add('b27', 'concept structure defines', makeCandidate({ relation_type: 'defines', participants: [p('source', B.object_id), p('target', A.object_id)], evidenceKeys: baseEvidence }), { status: 'ready', type: 'defines', family: 'concept_structure', direction: [B.object_id, A.object_id], publish: true })
  add('b28', 'explanatory exemplifies', makeCandidate({ relation_type: 'exemplifies', participants: [p('case', A.object_id), p('concept', B.object_id)], evidenceKeys: baseEvidence }), { status: 'ready', type: 'exemplifies', family: 'explanatory', direction: [A.object_id, B.object_id], publish: true })
  add('b29', 'conditional conditions', makeCandidate({ relation_type: 'conditions', participants: [p('condition', B.object_id), p('outcome', A.object_id)], evidenceKeys: baseEvidence }), { status: 'ready', type: 'conditions', family: 'condition', direction: [B.object_id, A.object_id], publish: true })
  add('b30', 'exploratory hypothesis without evidence', makeCandidate({ participants: [p('explainer', B.object_id), p('explained', A.object_id)], evidenceKeys: [], generation_basis: 'exploratory_hypothesis' }), { status: 'needs_review', type: 'explains' })

  return cases
}
