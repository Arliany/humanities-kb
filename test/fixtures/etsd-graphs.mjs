/**
 * Shared ETSD scenario helpers.
 */

import { ETSD_PATTERN_TYPES } from '../../lib/hce/etsd/constants.js'
import { resolveEtsdScope } from '../../lib/hce/etsd/scope.js'
import { buildEtsdGraph } from '../../lib/hce/etsd/graph-builder.js'

export function etsdRequest(fixture, overrides = {}) {
  const concepts = Object.values(fixture.concepts)
  return {
    request_id: 'etsd-test',
    scope: {
      concept_refs: concepts.map(concept => ({ ref_type: 'hce_concept', ref_id: concept.object_id })),
      card_refs: [{ ref_type: 'knowledge_card', ref_id: fixture.cardId }],
      allow_cross_book: false,
      discipline_filter: ['sociology'],
    },
    query: '',
    query_authorized: false,
    generation_mode: 'within_scope',
    pattern_types: [...ETSD_PATTERN_TYPES],
    limits: {
      max_relations: 100,
      max_nodes: 100,
      max_pattern_candidates: 100,
      max_model_calls: 10,
      max_context_chars: 40000,
      max_depth: 4,
      batch_size: 30,
      model_timeout_ms: 1000,
    },
    policy: {
      allow_candidate_relations: true,
      allow_under_review_relations: true,
      allow_published_relations: false,
      create_mechanisms: true,
      interpret_with_model: false,
      require_adversarial_review: true,
    },
    dry_run: true,
    ...overrides,
  }
}

export async function graphFor(fixture, request = etsdRequest(fixture)) {
  const resolved = await resolveEtsdScope(fixture.context, request)
  if (resolved.ok !== true) return { resolved, graph: null }
  const graph = await buildEtsdGraph(fixture.context, resolved)
  return { resolved, graph }
}

export async function addChain(fixture) {
  const { A, B, C } = fixture.concepts
  const first = await fixture.addRelation({ type: 'explains', from: B, to: A })
  const second = await fixture.addRelation({ type: 'explains', from: C, to: B })
  return [first, second]
}

export async function addBranch(fixture) {
  const { A, B, C } = fixture.concepts
  const first = await fixture.addRelation({ type: 'explains', from: B, to: A })
  const second = await fixture.addRelation({ type: 'exemplifies', from: B, to: C })
  return [first, second]
}

export async function addConverge(fixture) {
  const { A, B, C } = fixture.concepts
  const first = await fixture.addRelation({ type: 'explains', from: A, to: C })
  const second = await fixture.addRelation({ type: 'explains', from: B, to: C })
  return [first, second]
}

export async function addFeedback(fixture, options = {}) {
  const { A, B } = fixture.concepts
  const claimForward = await fixture.addClaim({ text: '符号边界促进集体认同的维持。', type: 'theoretical-mechanistic' })
  const claimBackward = await fixture.addClaim({ text: '集体认同反过来强化符号边界的再生产。', type: 'theoretical-mechanistic' })
  const group = options.group ?? 'etsd_feedback_1'
  const forwardEvidence = options.sharedEvidence === true ? [fixture.cardEvidence()] : [fixture.cardEvidence()]
  const backwardEvidence = options.sharedEvidence === true ? [fixture.cardEvidence()] : [fixture.claimEvidence(claimForward)]
  const forward = await fixture.addRelation({
    type: 'feeds_back_to', from: B, to: A, claim: claimForward, evidence: forwardEvidence,
    data: { reciprocal_group_id: group },
  })
  const backward = await fixture.addRelation({
    type: 'feeds_back_to', from: A, to: B, claim: claimBackward, evidence: backwardEvidence,
    data: { reciprocal_group_id: group },
  })
  return { forward, backward, claimForward, claimBackward }
}

export async function addConditional(fixture) {
  const { A, B } = fixture.concepts
  return [await fixture.addRelation({ type: 'conditions', from: B, to: A })]
}

export async function addMultiLevel(fixture) {
  const { E, F } = fixture.concepts
  return [await fixture.addRelation({ type: 'explains', from: E, to: F })]
}

export async function addNetwork(fixture) {
  const { A, B, C, D } = fixture.concepts
  return [
    await fixture.addRelation({ type: 'explains', from: A, to: B }),
    await fixture.addRelation({ type: 'explains', from: B, to: C }),
    await fixture.addRelation({ type: 'explains', from: A, to: C }),
    await fixture.addRelation({ type: 'explains', from: A, to: D }),
  ]
}

export async function addContradiction(fixture) {
  const { A, D } = fixture.concepts
  const supporting = await fixture.addRelation({ type: 'supports', from: D, to: A })
  const opposing = await fixture.addRelation({ type: 'challenges', from: D, to: A })
  return { supporting, opposing }
}
