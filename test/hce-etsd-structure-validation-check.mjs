/**
 * ETSD Structure / Mechanism candidate validation and model-ref containment.
 *
 *   node test/hce-etsd-structure-validation-check.mjs
 */

import { createSuite, describeError } from './fixtures/hce-runner.mjs'
import { createEtsdFixture } from './fixtures/etsd-fixture.mjs'
import { addChain, etsdRequest, graphFor } from './fixtures/etsd-graphs.mjs'
import { detectChain } from '../lib/hce/etsd/topology/chain.js'
import { buildMechanismCandidate, buildStructureCandidate } from '../lib/hce/etsd/candidate-builder.js'
import { validateEtsdCandidate } from '../lib/hce/etsd/validator.js'
import { interpretFixedPattern } from '../lib/hce/etsd/interpretation.js'
import { structureId } from '../lib/hce/ids.js'
import { createQueueChat } from './fixtures/rca-fixture.mjs'

const { check, report } = createSuite('HCE-ETSD-STRUCTURE')

async function main() {
  const fixture = await createEtsdFixture()
  try {
    await addChain(fixture)
    const { graph, resolved } = await graphFor(fixture)
    const pattern = detectChain(graph, { maxDepth: 4 }).find(candidate => candidate.directed_edges.length === 2)
    const candidate = buildStructureCandidate(graph, pattern, { resolved, runId: 'etsd_test', lensRefs: [] })
    const allowedRelationIds = new Set(graph.edges.map(edge => edge.relation_ref.ref_id))
    const validation = await validateEtsdCandidate(fixture.context, {
      kind: 'structure', object: candidate.structure, pattern, topology: candidate.topology,
    }, { allowedRelationIds, policy: resolved.policy, resolved, scope: resolved.scope, runId: 'etsd_test' })
    check('structure candidate validates topology', validation.checks.layer1.ok === true, JSON.stringify(validation.errors).slice(0, 240))
    check('structure without adversarial review needs review', validation.ok === true && validation.candidate_status === 'needs_review')
    check('structure never auto-publishes', validation.publish_eligible === false)
    check('structure key is stable', candidate.structure_key === buildStructureCandidate(graph, pattern, { resolved, runId: 'etsd_other' }).structure_key)
    check('different structure keys get different ids', structureId({ structure_key: candidate.structure_key, pattern_type: 'chain' }) !== structureId({ structure_key: `${candidate.structure_key}:other`, pattern_type: 'chain' }))

    // Dangling stage relation ref is rejected by the generic validator.
    const broken = JSON.parse(JSON.stringify(candidate.structure))
    broken.data.ordered_stages[0].relation_refs = [{ ref_type: 'hce_relation', ref_id: 'hce_rel_ffffffffffff' }]
    const brokenValidation = await validateEtsdCandidate(fixture.context, {
      kind: 'structure', object: broken, pattern, topology: candidate.topology,
    }, { allowedRelationIds, policy: resolved.policy, resolved, scope: resolved.scope })
    check('dangling stage relation ref is rejected', brokenValidation.ok === false)

    // Mechanism draft from a two-stage chain.
    const mechanism = buildMechanismCandidate(graph, candidate, { resolved, runId: 'etsd_test' })
    check('mechanism is built from a linked chain', mechanism.ok === true && mechanism.mechanism.data.stages.length === 2)
    const mechanismValidation = await validateEtsdCandidate(fixture.context, {
      kind: 'mechanism', object: mechanism.mechanism, pattern, topology: candidate.topology,
    }, { allowedRelationIds, policy: resolved.policy, resolved, scope: resolved.scope })
    check('mechanism validates its stages', mechanismValidation.checks.layer1.ok === true, JSON.stringify(mechanismValidation.errors).slice(0, 200))
    check('non-causal chain does not become a causal mechanism', mechanism.mechanism.data.mechanism_type !== 'causal_candidate')

    // Causal label without causal claims is rejected.
    const forced = JSON.parse(JSON.stringify(mechanism.mechanism))
    forced.data.mechanism_type = 'causal_candidate'
    forced.data.failure_conditions = []
    const forcedValidation = await validateEtsdCandidate(fixture.context, {
      kind: 'mechanism', object: forced, pattern, topology: candidate.topology,
    }, { allowedRelationIds, policy: resolved.policy, resolved, scope: resolved.scope })
    check('causal_candidate without causal claims is rejected', forcedValidation.ok === false && forcedValidation.errors.some(error => error.code === 'ETSD_SEMANTIC_UPGRADE'))

    // Model interpretation may not reference ids outside the fixed subgraph.
    const chat = createQueueChat([{
      structural_question: '测试',
      used_relation_refs: [{ ref_type: 'hce_relation', ref_id: 'hce_rel_ffffffffffff' }],
      used_claim_refs: [],
      used_evidence_refs: [],
    }])
    const interpretation = await interpretFixedPattern({ ...fixture.context, chat: chat.chat }, candidate, { timeoutMs: 1000 })
    check('hallucinated model refs are rejected', interpretation.ok === false && interpretation.errors.some(error => error.code === 'ETSD_REFERENCE_UNRESOLVED'))
  } finally {
    await fixture.close()
  }
}

await main()
  .catch(error => check('structure validation suite completed', false, describeError(error)))
  .finally(() => report())
