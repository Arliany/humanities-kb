/**
 * ETSD mechanism integrity and causal guard.
 *
 *   node test/hce-etsd-mechanism-validation-check.mjs
 */

import { createSuite, describeError } from './fixtures/hce-runner.mjs'
import { createEtsdFixture } from './fixtures/etsd-fixture.mjs'
import { addChain, graphFor } from './fixtures/etsd-graphs.mjs'
import { detectChain } from '../lib/hce/etsd/topology/chain.js'
import { buildMechanismCandidate, buildStructureCandidate } from '../lib/hce/etsd/candidate-builder.js'
import { validateEtsdCandidate } from '../lib/hce/etsd/validator.js'
import { mechanismId } from '../lib/hce/ids.js'

const { check, report } = createSuite('HCE-ETSD-MECHANISM')

async function main() {
  const fixture = await createEtsdFixture()
  try {
    await addChain(fixture)
    const { graph, resolved } = await graphFor(fixture)
    const pattern = detectChain(graph, { maxDepth: 4 }).find(entry => entry.directed_edges.length === 2)
    const structure = buildStructureCandidate(graph, pattern, { resolved, runId: 'etsd_mech' })
    const mechanism = buildMechanismCandidate(graph, structure, { resolved, runId: 'etsd_mech' })
    const allowedRelationIds = new Set(graph.edges.map(edge => edge.relation_ref.ref_id))
    const validation = await validateEtsdCandidate(fixture.context, {
      kind: 'mechanism', object: mechanism.mechanism, pattern, topology: structure.topology,
    }, { allowedRelationIds, policy: resolved.policy, resolved, scope: resolved.scope })
    check('mechanism passes stage/reference validation', validation.checks.layer1.ok === true, JSON.stringify(validation.errors).slice(0, 240))
    check('every stage keeps relation and claim/evidence links', mechanism.mechanism.data.stages.every(stage => stage.relation_refs.length === 1 && (stage.claim_id !== null || stage.evidence_refs.length > 0)))
    check('mechanism key separates explanations', mechanismId({ mechanism_key: 'm-a' }) !== mechanismId({ mechanism_key: 'm-b' }))

    const unlinked = JSON.parse(JSON.stringify(mechanism.mechanism))
    unlinked.data.stages[0].claim_id = null
    unlinked.data.stages[0].evidence_refs = []
    unlinked.data.stages[0].relation_refs = []
    const unlinkedValidation = await validateEtsdCandidate(fixture.context, {
      kind: 'mechanism', object: unlinked, pattern, topology: structure.topology,
    }, { allowedRelationIds, policy: resolved.policy, resolved, scope: resolved.scope })
    check('stage without claim/relation/evidence is rejected', unlinkedValidation.ok === false)

    const badType = JSON.parse(JSON.stringify(mechanism.mechanism))
    badType.data.mechanism_type = 'made-up-type'
    const badTypeValidation = await validateEtsdCandidate(fixture.context, {
      kind: 'mechanism', object: badType, pattern, topology: structure.topology,
    }, { allowedRelationIds, policy: resolved.policy, resolved, scope: resolved.scope })
    check('unknown mechanism_type is rejected', badTypeValidation.ok === false && badTypeValidation.errors.some(error => error.code === 'ETSD_MECHANISM_INVALID'))
  } finally {
    await fixture.close()
  }
}

await main()
  .catch(error => check('mechanism suite completed', false, describeError(error)))
  .finally(() => report())
