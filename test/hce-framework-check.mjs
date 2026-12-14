/**
 * HCE Phase 1 — theory, lens and integrative framework (§15.4, §11.6).
 *
 *   node test/hce-framework-check.mjs
 */

import { createSuite, describeError } from './fixtures/hce-runner.mjs'
import { createHceFixture } from './fixtures/hce-fixture.mjs'
import {
  makeBridge, makeConcept, makeFramework, makeLens, makeMechanism, makeRelation, makeStructure, makeTheory, ref,
} from './fixtures/hce-objects.mjs'
import { normalizeHceObject } from '../lib/hce/model.js'
import { validateHceObject } from '../lib/hce/validate.js'
import { createHceObject, getHceObject } from '../lib/hce/store.js'

const { check, report } = createSuite('HCE-FRAMEWORK')

const participant = (role, id) => ({ role, ref: ref('hce_concept', id) })

async function main() {
  const fixture = await createHceFixture()
  try {
    const a = (await createHceObject(fixture.context, makeConcept(fixture, { label: '框架概念甲' }))).object
    const b = (await createHceObject(fixture.context, makeConcept(fixture, { label: '框架概念乙' }))).object

    // A lens is not a theory: both are stored separately and cross-reference.
    const theory = await createHceObject(fixture.context, makeTheory(fixture, { conceptRefs: [ref('hce_concept', a.object_id)] }))
    check('theory records premises, targets, methods and limits', theory.created === true, JSON.stringify(theory.object.validation.errors).slice(0, 160))
    const lens = await createHceObject(fixture.context, makeLens(fixture, { theoryRefs: [ref('hce_theory', theory.object.object_id)] }))
    check('lens is stored separately from theory', lens.created === true && lens.object.object_type === 'lens')
    check('lens can reference a theory', lens.object.data.theory_refs[0].ref_id === theory.object.object_id)

    const incompleteLens = makeLens(fixture, {
      lifecycle: 'published',
      data: { typical_questions: [], analysis_procedure: [], admissible_evidence: [], forbidden_inferences: [], known_blind_spots: [], scope_and_limits: '' },
    })
    const lensCheck = await validateHceObject(normalizeHceObject(incompleteLens), fixture.context)
    check('a published lens needs procedure, evidence rules and blind spots', lensCheck.ok === false && lensCheck.errors.some(error => String(error).includes('Lens')), JSON.stringify(lensCheck.errors).slice(0, 240))
    let lensRefused = null
    try {
      await createHceObject(fixture.context, incompleteLens)
    } catch (error) {
      lensRefused = error
    }
    check('incomplete published lens is refused by the store', lensRefused !== null)

    const draftLens = await createHceObject(fixture.context, makeLens(fixture, {
      lifecycle: 'draft', title: '草稿视角',
      data: { lens_name: '草稿视角', typical_questions: [], analysis_procedure: [], admissible_evidence: [], forbidden_inferences: [], known_blind_spots: [], scope_and_limits: '' },
    }))
    check('an incomplete lens may stay a draft with recorded gaps', draftLens.created === true && draftLens.object.validation.warnings.length > 0)

    const mechanism = await createHceObject(fixture.context, makeMechanism(fixture, {
      relationRefs: [],
      theoryRefs: [ref('hce_theory', theory.object.object_id)],
      schemaRefs: [ref('ideational_schema', fixture.schemaId)],
    }))
    check('mechanism records stages, conditions and alternatives', mechanism.created === true, JSON.stringify(mechanism.object.validation.errors).slice(0, 160))

    const relation = await createHceObject(fixture.context, makeRelation(fixture, {
      type: 'explains',
      participants: [participant('explainer', a.object_id), participant('explained', b.object_id)],
    }))
    const structure = await createHceObject(fixture.context, makeStructure(fixture, {
      componentRefs: [ref('hce_concept', a.object_id), ref('hce_concept', b.object_id), ref('hce_relation', relation.object.object_id)],
      derivedFromRefs: [ref('hce_relation', relation.object.object_id)],
      data: { participant_roles: [{ role: 'condition', ref: ref('hce_concept', a.object_id) }] },
    }))
    check('structure model carries components and inference chain', structure.created === true, JSON.stringify(structure.object.validation.errors).slice(0, 160))

    // Framework: several schemas, theories, mechanism, structure and two concepts.
    const bridge = makeBridge(fixture, ref('hce_concept', a.object_id), ref('hce_concept', b.object_id))
    const framework = makeFramework(fixture, {
      conceptRefs: [ref('hce_concept', a.object_id), ref('hce_concept', b.object_id)],
      theoryRefs: [ref('hce_theory', theory.object.object_id)],
      mechanismRefs: [ref('hce_mechanism', mechanism.object.object_id)],
      structureRefs: [ref('hce_structure', structure.object.object_id)],
      lensRefs: [ref('hce_lens', lens.object.object_id)],
      bridges: [bridge],
      data: { constituent_schema_refs: [ref('ideational_schema', fixture.schemaId)] },
    })
    const frameworkValidation = await validateHceObject(normalizeHceObject(framework), fixture.context)
    check('framework validates with schema, theory, mechanism, structure, lens and bridge', frameworkValidation.ok === true, JSON.stringify(frameworkValidation.errors).slice(0, 240))
    const frameworkCreated = await createHceObject(fixture.context, framework)
    check('framework is persisted', frameworkCreated.created === true)
    check('framework keeps competing views and limits', (await getHceObject(fixture.root, 'framework', frameworkCreated.object.object_id)).data.unresolved_disagreements.length === 1)

    const badBridge = makeFramework(fixture, {
      conceptRefs: [ref('hce_concept', a.object_id), ref('hce_concept', b.object_id)],
      theoryRefs: [ref('hce_theory', theory.object.object_id)],
      bridges: [makeBridge(fixture, ref('hce_concept', a.object_id), ref('hce_concept', b.object_id), { non_equivalences: [] })],
    })
    const badBridgeResult = await validateHceObject(normalizeHceObject(badBridge), fixture.context)
    check('bridge without non-equivalences is refused', badBridgeResult.ok === false && badBridgeResult.errors.some(error => String(error).includes('non_equivalences')), JSON.stringify(badBridgeResult.errors).slice(0, 240))

    const emptyFramework = makeFramework(fixture, {
      data: {
        constituent_schema_refs: [], concept_refs: [], theory_refs: [], mechanism_refs: [],
        structure_refs: [], lens_refs: [], framework_relations: [], disciplinary_bridges: [],
      },
    })
    const emptyResult = await validateHceObject(normalizeHceObject(emptyFramework), fixture.context)
    check('framework without constituents cannot be published', emptyResult.ok === false, JSON.stringify(emptyResult.errors).slice(0, 200))

    const secondTheory = await createHceObject(fixture.context, makeTheory(fixture, { title: '竞争理论', data: { theory_label: '竞争理论' } }))
    const unified = makeFramework(fixture, {
      theoryRefs: [ref('hce_theory', theory.object.object_id), ref('hce_theory', secondTheory.object.object_id)],
      conceptRefs: [ref('hce_concept', a.object_id)],
      data: { claims_unified_theory: true },
    })
    const unifiedResult = await validateHceObject(normalizeHceObject(unified), fixture.context)
    check('quoting several theories does not assert a unified theory', unifiedResult.ok === false && unifiedResult.errors.some(error => String(error).includes('统一理论')))

    // Incommensurability and complementarity can coexist.
    const incommensurable = await createHceObject(fixture.context, makeRelation(fixture, {
      type: 'incommensurable_with', participants: [participant('left', a.object_id), participant('right', b.object_id)],
    }))
    const complementary = await createHceObject(fixture.context, makeRelation(fixture, {
      type: 'complementary_to', participants: [participant('left', a.object_id), participant('right', b.object_id)],
    }))
    check('competing and complementary relations both persist', incommensurable.created === true && complementary.created === true)
  } finally {
    await fixture.close()
  }
}

await main()
  .catch(error => check('framework suite completed', false, describeError(error)))
  .finally(() => report())
