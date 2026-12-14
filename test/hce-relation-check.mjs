/**
 * HCE Phase 1 — relation semantics (§15.3, §6.2, §11.4).
 *
 *   node test/hce-relation-check.mjs
 */

import { createSuite, describeError } from './fixtures/hce-runner.mjs'
import { createHceFixture } from './fixtures/hce-fixture.mjs'
import { makeConcept, makeRelation, ref } from './fixtures/hce-objects.mjs'
import { normalizeHceObject } from '../lib/hce/model.js'
import { validateHceObject } from '../lib/hce/validate.js'
import { createHceObject, validateReciprocalGroup } from '../lib/hce/store.js'

const { check, report } = createSuite('HCE-RELATION')

const participant = (role, id) => ({ role, ref: ref('hce_concept', id) })

async function main() {
  const fixture = await createHceFixture()
  try {
    const a = (await createHceObject(fixture.context, makeConcept(fixture, { label: '概念甲' }))).object
    const b = (await createHceObject(fixture.context, makeConcept(fixture, { label: '概念乙' }))).object
    const c = (await createHceObject(fixture.context, makeConcept(fixture, { label: '概念丙' }))).object

    // Direction is preserved and symmetric participants normalise.
    const directed = makeRelation(fixture, { type: 'explains', participants: [participant('explainer', a.object_id), participant('explained', b.object_id)] })
    const directedResult = await validateHceObject(normalizeHceObject(directed), fixture.context)
    check('directed relation validates', directedResult.ok === true, JSON.stringify(directedResult.errors).slice(0, 240))
    check('directed relation keeps participant order', normalizeHceObject(directed).data.participants[0].ref.ref_id === a.object_id)

    const symmetricForward = makeRelation(fixture, { type: 'overlaps_with', participants: [participant('left', a.object_id), participant('right', b.object_id)] })
    const symmetricBackward = makeRelation(fixture, { type: 'overlaps_with', participants: [participant('right', b.object_id), participant('left', a.object_id)] })
    const forward = normalizeHceObject(symmetricForward)
    const backward = normalizeHceObject(symmetricBackward)
    check('symmetric relations normalise participant order', JSON.stringify(forward.data.participants) === JSON.stringify(backward.data.participants))
    const symmetricCreate = await createHceObject(fixture.context, symmetricForward)
    const symmetricAgain = await createHceObject(fixture.context, symmetricBackward)
    check('A-B and B-A symmetric writes share one object', symmetricCreate.object.object_id === symmetricAgain.object.object_id && symmetricAgain.duplicate === true)

    // Hyperedge rules.
    const twoParticipantNary = makeRelation(fixture, {
      type: 'jointly_contributes_to', family: 'mechanism', arity: 'nary', directionality: 'nary',
      participants: [participant('factor_1', a.object_id), participant('factor_2', b.object_id)],
    })
    const naryShort = await validateHceObject(normalizeHceObject(twoParticipantNary), fixture.context)
    check('nary relation with fewer than three participants fails', naryShort.ok === false && naryShort.fatal === true, JSON.stringify(naryShort.errors).slice(0, 200))

    const missingRole = makeRelation(fixture, {
      type: 'jointly_contributes_to', family: 'mechanism', arity: 'nary', directionality: 'nary',
      participants: [participant('factor_1', a.object_id), participant('', b.object_id), participant('factor_3', c.object_id)],
    })
    const naryRole = await validateHceObject(normalizeHceObject(missingRole), fixture.context)
    check('nary relation without participant roles fails', naryRole.ok === false && naryRole.errors.some(error => String(error).includes('角色')), JSON.stringify(naryRole.errors).slice(0, 200))

    // causes: claim, mechanism, conditions, alternatives, boundary.
    const causeBase = {
      type: 'causes', family: 'condition', directionality: 'directed',
      participants: [participant('cause', a.object_id), participant('effect', b.object_id)],
      claimId: fixture.causalClaimId,
    }
    const causeMissingClaim = await validateHceObject(normalizeHceObject(makeRelation(fixture, { ...causeBase, claimRefs: [] , data: { claim_id: null } })), fixture.context)
    check('causes without a claim cannot be supported', causeMissingClaim.ok === false && causeMissingClaim.errors.some(error => String(error).includes('因果')), JSON.stringify(causeMissingClaim.errors).slice(0, 240))

    const causeMissingMechanism = await validateHceObject(normalizeHceObject(makeRelation(fixture, {
      ...causeBase, mechanismExplanation: '', conditions: [], alternatives: [], boundaryConditions: [],
    })), fixture.context)
    check('causes without mechanism/conditions/alternatives/boundary fails', causeMissingMechanism.ok === false, JSON.stringify(causeMissingMechanism.errors).slice(0, 240))

    const causeComplete = await validateHceObject(normalizeHceObject(makeRelation(fixture, causeBase)), fixture.context)
    check('causes with all five elements validates', causeComplete.ok === true, JSON.stringify(causeComplete.errors).slice(0, 240))

    // Genealogy stays in its own module.
    const genealogy = await validateHceObject(normalizeHceObject(makeRelation(fixture, {
      type: 'influenced_by', family: 'genealogy', participants: [participant('later', a.object_id), participant('earlier', b.object_id)],
    })), fixture.context)
    check('influence types are refused as HCE relations', genealogy.ok === false && genealogy.fatal === true && genealogy.errors.some(error => String(error).includes('genealogy')), JSON.stringify(genealogy.errors).slice(0, 240))

    // Similarity is recall only.
    const similarityKind = await validateHceObject(normalizeHceObject(makeRelation(fixture, {
      participants: [participant('from', a.object_id), participant('to', b.object_id)],
      derivationKind: 'vector_similarity',
    })), fixture.context)
    check('vector similarity is not a derivation kind', similarityKind.ok === false && similarityKind.fatal === true)

    const similarityScore = await validateHceObject(normalizeHceObject(makeRelation(fixture, {
      participants: [participant('from', a.object_id), participant('to', b.object_id)],
      data: { similarity_score: 0.93 },
    })), fixture.context)
    check('similarity scores cannot be written as a relation', similarityScore.ok === false && similarityScore.errors.some(error => String(error).includes('相似度')))

    // Reciprocal feedback: two directed edges sharing one group id.
    const groupId = 'recip_group_test_01'
    const forwardEdge = makeRelation(fixture, {
      type: 'contributes_to', family: 'condition', reciprocalGroupId: groupId,
      participants: [participant('source', a.object_id), participant('target', b.object_id)],
    })
    const backwardEdge = makeRelation(fixture, {
      type: 'contributes_to', family: 'condition', reciprocalGroupId: groupId,
      participants: [participant('source', b.object_id), participant('target', a.object_id)],
    })
    const forwardCreated = await createHceObject(fixture.context, forwardEdge)
    const backwardCreated = await createHceObject(fixture.context, backwardEdge)
    check('both feedback directions exist independently', forwardCreated.object.object_id !== backwardCreated.object.object_id)
    const group = await validateReciprocalGroup(fixture.root, groupId)
    check('reciprocal group validates with two directed edges', group.ok === true && group.count === 2, JSON.stringify(group.errors))

    const fakeMutual = await validateHceObject(normalizeHceObject(makeRelation(fixture, {
      type: 'contributes_to', family: 'condition',
      participants: [participant('source', a.object_id), participant('target', b.object_id)],
      data: { reciprocal: true },
    })), fixture.context)
    check('a single bidirectional edge is refused', fakeMutual.ok === false && fakeMutual.errors.some(error => String(error).includes('双向')))

    // Missing claims are explicit, not silently skipped.
    const missingClaim = await validateHceObject(normalizeHceObject(makeRelation(fixture, {
      participants: [participant('from', a.object_id), participant('to', b.object_id)],
      claimRefs: [ref('epistemic_claim', 'clm_ffffffffffff')], data: { claim_id: 'clm_ffffffffffff' },
    })), fixture.context)
    check('a relation pointing at a missing claim fails', missingClaim.ok === false && missingClaim.errors.some(error => String(error).includes('clm_ffffffffffff')), JSON.stringify(missingClaim.errors).slice(0, 200))
  } finally {
    await fixture.close()
  }
}

await main()
  .catch(error => check('relation suite completed', false, describeError(error)))
  .finally(() => report())
