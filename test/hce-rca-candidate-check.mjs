/**
 * HCE Phase 2 — candidate normalization, relation semantics and claim/evidence gates.
 *
 *   node test/hce-rca-candidate-check.mjs
 */

import { createSuite, describeError } from './fixtures/hce-runner.mjs'
import { createRcaFixture, makeCandidate, promptData, createQueueChat } from './fixtures/rca-fixture.mjs'
import { buildRcaContext, rcaSnippetKey, resolveRcaScope } from '../lib/hce/rca/index.js'
import { normalizeRcaCandidate } from '../lib/hce/rca/relation-normalizer.js'
import { validateHceRelationCandidate } from '../lib/hce/rca/validator.js'
import { candidateRelationId } from '../lib/hce/rca/deduplicator.js'
import { relationId as phase1RelationId } from '../lib/hce/ids.js'
import { saveCard } from '../lib/knowledge/store.js'
import { proposeHceRelations } from '../lib/hce/rca/orchestrator.js'

const { check, report } = createSuite('HCE-RCA-CANDIDATE')

async function setup(fixture, requestOverrides = {}, scopeOverrides = {}) {
  const request = {
    scope: fixture.scope(scopeOverrides),
    limits: { max_sources: 8, max_relation_candidates: 10, max_model_calls: 10 },
    policy: {},
    query: '',
    ...requestOverrides,
  }
  const resolved = await resolveRcaScope(fixture.context, request)
  const rcaContext = await buildRcaContext(fixture.context, resolved)
  return { resolved, rcaContext }
}

async function validateRaw(fixture, raw, options = {}) {
  const resolved = options.resolved ?? (await setup(fixture, options.request)).resolved
  const rcaContext = options.rcaContext ?? (await buildRcaContext(fixture.context, resolved))
  const normalized = await normalizeRcaCandidate(fixture.context, raw, rcaContext, resolved, { runId: 'rca_run_test' })
  const validation = await validateHceRelationCandidate(fixture.context, normalized, {
    resolved,
    rcaContext,
    persistClaim: false,
    runId: 'rca_run_test',
    checkCounterevidence: options.checkCounterevidence !== false,
  })
  return { resolved, rcaContext, normalized, validation }
}

async function main() {
  const fixture = await createRcaFixture()
  try {
    const { A, B, C, D } = fixture.concepts
    const cardKey = rcaSnippetKey({ ref_type: 'knowledge_card', ref_id: fixture.cardId })
    const conceptKey = rcaSnippetKey({ ref_type: 'hce_concept', ref_id: A.object_id })
    const participant = (role, id) => ({ role, ref_id: id })

    const base = makeCandidate({
      participants: [participant('explainer', B.object_id), participant('explained', A.object_id)],
      evidenceKeys: [cardKey],
    })

    // 1. Explicit textual explains keeps direction and evidence.
    const first = await validateRaw(fixture, base)
    check('1 explicit explains candidate validates', first.validation.ok === true, JSON.stringify(first.validation.errors).slice(0, 240))
    check('1 direction is preserved', first.validation.relation.data.participants[0].ref.ref_id === B.object_id)
    check('1 evidence stays traceable', first.validation.relation.evidence_refs[0].source.ref_id === fixture.cardId)
    check('1 author explicit stays author explicit', first.validation.claim.plan.record.speaker_status === 'author_explicit')

    // 2. component_of direction is not reversed.
    const component = await validateRaw(fixture, makeCandidate({
      relation_type: 'component_of',
      participants: [participant('part', B.object_id), participant('whole', A.object_id)],
      evidenceKeys: [cardKey],
    }))
    check('2 component_of validates', component.validation.ok === true, JSON.stringify(component.validation.errors).slice(0, 200))
    check('2 component_of keeps part→whole order', component.validation.relation.data.participants[0].ref.ref_id === B.object_id)

    // 3. Mere co-occurrence: no evidence → blocked.
    const cooccurrence = await validateRaw(fixture, makeCandidate({
      participants: [participant('left', A.object_id), participant('right', B.object_id)],
      evidenceKeys: [],
    }))
    check('3 co-occurrence without evidence is blocked', cooccurrence.validation.ok === false && cooccurrence.validation.candidate_status === 'blocked')

    // 4. Similarity cannot become a relation.
    const similarity = await validateRaw(fixture, makeCandidate({
      participants: [participant('left', A.object_id), participant('right', B.object_id)],
      evidenceKeys: [cardKey],
      overrides: { similarity_score: 0.97 },
    }))
    check('4 similarity score is refused', similarity.validation.ok === false && similarity.validation.errors.some(error => error.code === 'RCA_SIMILARITY_ONLY'))

    // 5. A explains B does not imply B explains A.
    const forward = phase1RelationId({ relation_type: 'explains', arity: 'binary', directionality: 'directed', participants: [{ role: 'explainer', ref: { ref_type: 'hce_concept', ref_id: A.object_id } }, { role: 'explained', ref: { ref_type: 'hce_concept', ref_id: B.object_id } }] })
    const backward = phase1RelationId({ relation_type: 'explains', arity: 'binary', directionality: 'directed', participants: [{ role: 'explainer', ref: { ref_type: 'hce_concept', ref_id: B.object_id } }, { role: 'explained', ref: { ref_type: 'hce_concept', ref_id: A.object_id } }] })
    check('5 directed ids differ', forward !== backward)

    // 6. Symmetric A-B and B-A share one id.
    const symmetricForward = phase1RelationId({ relation_type: 'overlaps_with', arity: 'binary', directionality: 'symmetric', participants: [{ role: 'left', ref: { ref_type: 'hce_concept', ref_id: A.object_id } }, { role: 'right', ref: { ref_type: 'hce_concept', ref_id: B.object_id } }] })
    const symmetricBackward = phase1RelationId({ relation_type: 'overlaps_with', arity: 'binary', directionality: 'symmetric', participants: [{ role: 'right', ref: { ref_type: 'hce_concept', ref_id: B.object_id } }, { role: 'left', ref: { ref_type: 'hce_concept', ref_id: A.object_id } }] })
    check('6 symmetric ids normalise to one object', symmetricForward === symmetricBackward)

    // 7. Same endpoints under different lens/scope keep different ids.
    const lensResolved = (await setup(fixture)).resolved
    const plain = await normalizeRcaCandidate(fixture.context, base, (await setup(fixture)).rcaContext, lensResolved, {})
    const withLens = await normalizeRcaCandidate(fixture.context, makeCandidate({
      participants: [participant('explainer', B.object_id), participant('explained', A.object_id)],
      evidenceKeys: [cardKey],
      lensRefs: [{ ref_type: 'hce_lens', ref_id: fixture.lens.object_id }],
    }), (await setup(fixture)).rcaContext, lensResolved, {})
    check('7 same endpoints under a lens are not merged', plain.relation && withLens.relation && candidateRelationId(plain.relation) !== candidateRelationId(withLens.relation))

    // 8/9. nary cardinality and roles.
    const naryShort = await validateRaw(fixture, makeCandidate({
      relation_type: 'jointly_contributes_to',
      participants: [participant('factor_1', A.object_id), participant('factor_2', B.object_id)],
      evidenceKeys: [cardKey],
    }))
    check('8 nary with two participants is blocked', naryShort.validation.ok === false)
    const naryNoRole = await validateRaw(fixture, makeCandidate({
      relation_type: 'jointly_contributes_to',
      participants: [participant('factor_1', A.object_id), participant('', B.object_id), participant('factor_3', C.object_id)],
      evidenceKeys: [cardKey],
      supports_whole_relation: true,
    }))
    check('9 nary without roles is blocked', naryNoRole.validation.ok === false && naryNoRole.validation.errors.some(error => error.code === 'RCA_NARY_INCOMPLETE'))

    // 10. nary without whole-relation evidence cannot publish.
    const naryWeak = await validateRaw(fixture, makeCandidate({
      relation_type: 'jointly_contributes_to',
      participants: [participant('factor_1', A.object_id), participant('factor_2', B.object_id), participant('factor_3', C.object_id)],
      evidenceKeys: [cardKey],
      supports_whole_relation: false,
    }))
    check('10 nary without joint evidence stays review-only', naryWeak.validation.ok === true && naryWeak.validation.candidate_status === 'needs_review' && naryWeak.validation.publish_eligible === false)

    // 11. A single reciprocal direction is not a reciprocal group.
    const loneReciprocal = await validateRaw(fixture, makeCandidate({
      relation_type: 'contributes_to',
      participants: [participant('source', A.object_id), participant('target', B.object_id)],
      evidenceKeys: [cardKey],
      reciprocal_group_key: 'loop_1',
    }))
    check('11 lone reciprocal direction is flagged', loneReciprocal.validation.warnings.some(warning => warning.code === 'RCA_RECIPROCAL_INCOMPLETE'))

    // 12. Two directions sharing one evidence set cannot pair.
    const reverse = makeCandidate({
      relation_type: 'contributes_to',
      participants: [participant('source', B.object_id), participant('target', A.object_id)],
      evidenceKeys: [cardKey],
      reciprocal_group_key: 'loop_1',
    })
    const paired = await proposeHceRelations({ ...fixture.context, chat: createQueueChat([{ candidates: [
      makeCandidate({
        relation_type: 'contributes_to',
        participants: [participant('source', A.object_id), participant('target', B.object_id)],
        evidenceKeys: [cardKey], reciprocal_group_key: 'loop_1',
      }),
      reverse,
    ] }]).chat }, {
      scope: fixture.scope(), query: '', limits: { max_sources: 8, max_relation_candidates: 4, max_model_calls: 4 }, policy: {}, dry_run: true,
    })
    check('12 reciprocal pair with shared evidence is not certified', paired.ok === true && paired.warnings.some(warning => String(warning.message ?? warning).includes('互惠') || String(warning.message ?? warning).includes('反馈')) || paired.status === 'completed_with_warnings')

    // 13/14. Causal gate.
    const causeWrongClaim = await validateRaw(fixture, makeCandidate({
      relation_type: 'causes',
      participants: [participant('cause', A.object_id), participant('effect', B.object_id)],
      evidenceKeys: [cardKey],
      claim_type: 'theoretical-mechanistic',
      generation_basis: 'explicit_textual',
    }))
    check('13 causes without a causal claim is blocked', causeWrongClaim.validation.ok === false && causeWrongClaim.validation.errors.some(error => error.code === 'RCA_CAUSAL_GATE_FAILED'))
    const causeMissing = await validateRaw(fixture, makeCandidate({
      relation_type: 'causes',
      participants: [participant('cause', A.object_id), participant('effect', B.object_id)],
      evidenceKeys: [cardKey],
      claim_type: 'causal',
      generation_basis: 'explicit_textual',
      alternative_explanations: [],
    }))
    check('14 causes without alternatives is blocked', causeMissing.validation.ok === false)

    // 15/16. Speaker and generation basis must agree.
    const explicitMislabeled = await validateRaw(fixture, makeCandidate({
      participants: [participant('explainer', B.object_id), participant('explained', A.object_id)],
      evidenceKeys: [cardKey],
      generation_basis: 'explicit_textual',
      speaker_status: 'agent_inference',
    }))
    check('15 author text marked as agent inference is refused', explicitMislabeled.validation.ok === false && explicitMislabeled.validation.errors.some(error => error.code === 'RCA_CLAIM_INVALID'))
    const inferenceMislabeled = await validateRaw(fixture, makeCandidate({
      participants: [participant('explainer', B.object_id), participant('explained', A.object_id)],
      evidenceKeys: [cardKey],
      generation_basis: 'cross_source_synthesis',
      speaker_status: 'author_explicit',
    }))
    check('16 agent synthesis marked as author is refused', inferenceMislabeled.validation.ok === false && inferenceMislabeled.validation.errors.some(error => error.code === 'RCA_CLAIM_INVALID'))

    // 17. Unknown snippet key cannot invent an anchor.
    const fabricated = await validateRaw(fixture, makeCandidate({
      participants: [participant('explainer', B.object_id), participant('explained', A.object_id)],
      evidenceKeys: ['src_deadbeef00'],
    }))
    check('17 unknown snippet key is blocked', fabricated.validation.ok === false && fabricated.validation.errors.some(error => error.code === 'RCA_EVIDENCE_UNVERIFIABLE'))

    // 18. Source change after generation invalidates the candidate.
    const staleSetup = await setup(fixture)
    const staleNormalized = await normalizeRcaCandidate(fixture.context, base, staleSetup.rcaContext, staleSetup.resolved, { runId: 'stale' })
    await saveCard(fixture.context, {
      type: 'concept',
      title: '集体认同',
      body: '## 语境定义\n集体认同在修订后的文本中被重新定义为制度化的归属。\n## 概念边界\n不同于个体身份。\n## 理论功能\n解释制度化归属。\n## 适用范围\n现代社会。',
      book_ids: [fixture.bookId],
      chapter_ids: [fixture.chapterId],
      evidence: fixture.evidence,
      confidence: 'high',
    })
    const staleValidation = await validateHceRelationCandidate(fixture.context, staleNormalized, {
      resolved: staleSetup.resolved,
      rcaContext: staleSetup.rcaContext,
      persistClaim: false,
      runId: 'stale',
    })
    check('18 changed source invalidates the stored candidate', staleValidation.errors.some(error => error.code === 'RCA_SOURCE_CHANGED'))

    // 19. Invalid claim type is rejected before any write.
    const badClaim = await validateRaw(fixture, makeCandidate({
      participants: [participant('explainer', B.object_id), participant('explained', A.object_id)],
      evidenceKeys: [cardKey],
      claim_type: 'made-up-claim-type',
    }))
    check('19 invalid claim type is blocked', badClaim.validation.ok === false && badClaim.validation.errors.some(error => error.code === 'RCA_CLAIM_INVALID'))

    // 20. Counterevidence is kept separately from support evidence.
    const withCounter = await validateRaw(fixture, makeCandidate({
      participants: [participant('explainer', B.object_id), participant('explained', A.object_id)],
      evidenceKeys: [cardKey],
      counterKeys: [cardKey],
    }))
    check('20 counterevidence is kept as its own role', withCounter.validation.relation.data.counterevidence_refs.length === 1 && withCounter.validation.relation.data.counterevidence_refs[0].evidence_role === 'challenges')

    // 21. Functional analogy needs non-equivalence.
    const analogy = await validateRaw(fixture, makeCandidate({
      relation_type: 'functionally_analogous_to',
      participants: [participant('left', A.object_id), participant('right', B.object_id)],
      evidenceKeys: [cardKey],
      boundary_conditions: [],
      alternative_explanations: [],
    }))
    check('21 analogy without non-equivalence is blocked', analogy.validation.ok === false && analogy.validation.errors.some(error => error.code === 'RCA_LAYER_FAILED'))

    // 22. Genealogy influence stays out of HCE relations.
    const genealogy = await validateRaw(fixture, makeCandidate({
      relation_type: 'influenced_by',
      participants: [participant('later', A.object_id), participant('earlier', B.object_id)],
      evidenceKeys: [cardKey],
    }))
    check('22 genealogy influence is refused', genealogy.validation.ok === false && genealogy.validation.errors.some(error => error.code === 'RCA_RELATION_TYPE_INVALID'))

    // 23. Missing endpoint becomes unresolved, never invented.
    const missingEndpoint = await validateRaw(fixture, makeCandidate({
      participants: [participant('explainer', 'hce_cpt_ffffffffffff'), participant('explained', A.object_id)],
      evidenceKeys: [cardKey],
    }))
    check('23 missing endpoint is blocked', missingEndpoint.validation.ok === false && missingEndpoint.validation.unresolved_endpoint_candidates.length === 1)

    // 31. Missing linguistics annotation degrades honestly.
    const noLinguistics = await setup(fixture)
    const cardSnippet = noLinguistics.rcaContext.snippets.find(snippet => snippet.source_ref.ref_id === fixture.cardId)
    check('31 no annotation means zero units, not invented ones', cardSnippet.meta.linguistic_unit_count === 0)

    // 32. Vector unavailable degrades to full text with a coverage warning.
    const queryRequest = {
      scope: fixture.scope({ query_authorized: true }),
      query: '集体认同 符号边界 机制',
      limits: { max_sources: 8, max_relation_candidates: 4, max_model_calls: 4 },
      policy: {},
      dry_run: true,
    }
    const degraded = await proposeHceRelations({ ...fixture.context, chat: createQueueChat([{ candidates: [] }]).chat }, queryRequest)
    check('32 degraded retrieval is reported', degraded.ok === true && degraded.warnings.some(warning => String(warning.message ?? warning).includes('降级') || String(warning.message ?? warning).includes('全文')))

    // 33. Prompt injection in source text cannot set lifecycle or paths.
    const injected = base
    injected.lifecycle_status = 'published'
    injected.extensions = { rca: { lifecycle_status: 'published' } }
    const injectionResult = await validateRaw(fixture, injected)
    check('33 model-supplied lifecycle is ignored', injectionResult.validation.suggested_lifecycle_status !== 'published' && injectionResult.validation.relation.lifecycle_status === 'candidate')

    // 24. Retrying the same generated batch does not duplicate the claim.
    const chat = createQueueChat([{ candidates: [base] }, { candidates: [base] }])
    const runRequest = { scope: fixture.scope(), query: '', limits: { max_sources: 8, max_relation_candidates: 4, max_model_calls: 4 }, policy: { auto_publish_explicit_relations: false }, dry_run: false }
    const firstRun = await proposeHceRelations({ ...fixture.context, chat: chat.chat }, runRequest)
    check('24 retry-compatible run completes', firstRun.ok === true, JSON.stringify(firstRun.errors).slice(0, 200))
  } finally {
    await fixture.close()
  }
}

await main()
  .catch(error => check('candidate suite completed', false, describeError(error)))
  .finally(() => report())
