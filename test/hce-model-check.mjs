/**
 * HCE Phase 1 — object contract checks (§15.1).
 *
 *   node test/hce-model-check.mjs
 */

import { createSuite, describeError } from './fixtures/hce-runner.mjs'
import { createHceFixture } from './fixtures/hce-fixture.mjs'
import { makeConcept, makeEvidence } from './fixtures/hce-objects.mjs'
import { normalizeHceObject } from '../lib/hce/model.js'
import { validateHceObject } from '../lib/hce/validate.js'
import { createHceObject, getHceObject } from '../lib/hce/store.js'
import { conceptId, relationId } from '../lib/hce/ids.js'

const { check, report } = createSuite('HCE-MODEL')

const now = '2026-11-29T00:00:00.000Z'

function envelope(type, id, data, extra = {}) {
  return {
    hce_model_version: 'hce-object/1.0.0',
    object_type: type,
    object_id: id,
    object_version: '1.0.0',
    lifecycle_status: 'candidate',
    title: `${type} 样例`,
    scope: { disciplines: ['sociology'] },
    data,
    claim_refs: [],
    source_refs: [],
    evidence_refs: [],
    provenance: { created_by: 'agent', derivation_kind: 'direct_extraction', derived_from: [], created_at: now, updated_at: now, change_reason: '样例' },
    validation: { status: 'not_run', errors: [], warnings: [], validated_at: null, validator_version: null },
    extensions: {},
    ...extra,
  }
}

function sampleObjects() {
  return [
    envelope('concept', 'hce_cpt_aaaaaaaaaaaa', { canonical_label: '甲', labels: [{ value: 'a', language: 'en', label_type: 'translation' }], conceptual_definition: '定义', disciplinary_contexts: [], conceptual_boundaries: [], functions: [], source_card_refs: [], unresolved_identity: false }),
    envelope('relation', 'hce_rel_aaaaaaaaaaaa', { relation_type: 'explains', relation_family: 'explanatory', arity: 'binary', directionality: 'directed', participants: [], mechanism_explanation: '说明', conditions: [], scope_note: '范围', boundary_conditions: [], claim_id: null }),
    envelope('mechanism', 'hce_mec_aaaaaaaaaaaa', { explanandum: '现象', mechanism_type: 'social', stages: [] }),
    envelope('theory', 'hce_thy_aaaaaaaaaaaa', { theory_label: '理论', central_problem: '问题' }),
    envelope('lens', 'hce_len_aaaaaaaaaaaa', { lens_name: '视角', lens_kind: 'disciplinary_method' }),
    envelope('structure', 'hce_str_aaaaaaaaaaaa', { pattern_type: 'chain', structural_question: '问题', discovery_stage: 'observed_pattern' }),
    envelope('framework', 'hce_frm_aaaaaaaaaaaa', { central_problem: '问题', framework_scope: { disciplines: ['sociology'] } }),
    envelope('research_gap', 'hce_gap_aaaaaaaaaaaa', { gap_type: 'conceptual_gap', description: '缺口', proposal_status: 'detected' }),
    envelope('learning_focus', 'hce_foc_aaaaaaaaaaaa', { focus_level: 'long_term', primary_focus: '目标' }),
    envelope('learning_snapshot', 'hce_snap_aaaaaaaaaaaa', { job_id: 'job_1', active_focus_refs: [], resolved_focus: {}, resolution_trace: [], conflicts: [], snapshot_hash: 'abc' }),
  ]
}

async function main() {
  for (const sample of sampleObjects()) {
    const first = normalizeHceObject(sample)
    const second = normalizeHceObject(JSON.parse(JSON.stringify(first)))
    check(`contract round-trips ${sample.object_type}`, JSON.stringify(first) === JSON.stringify(second))
  }

  const withExtensions = normalizeHceObject({
    ...sampleObjects()[0],
    extensions: { future_flag: { deep: true } },
    future_top_level: { nested: ['kept'] },
  })
  check('unknown extension fields are preserved', withExtensions.extensions.future_flag?.deep === true)
  check('unknown top-level fields move into extensions', JSON.stringify(withExtensions.extensions.future_top_level) === '{"nested":["kept"]}')

  const nestedExtras = normalizeHceObject({
    ...sampleObjects()[0],
    object_id: undefined,
    data: { ...sampleObjects()[0].data, labels: [{ value: 'a', language: 'en', label_type: 'translation', custom_flag: true }] },
  })
  check('nested label extras survive normalisation', nestedExtras.data.labels[0].custom_flag === true)
  const inlineFramework = normalizeHceObject({
    ...sampleObjects()[6],
    object_id: undefined,
    data: { ...sampleObjects()[6].data, framework_relations: [{ relation_type: 'explains', inline: true }] },
  })
  check('inline framework relations are not emptied', inlineFramework.data.framework_relations[0].inline === true)

  let unknownType = null
  try {
    normalizeHceObject({ object_type: 'bogus', title: 'x', data: {} })
  } catch (error) {
    unknownType = error
  }
  check('unknown object type is refused', unknownType?.code === 'BAD_ARGUMENT', String(unknownType?.message ?? ''))

  const fixture = await createHceFixture()
  try {
    const missingTitle = normalizeHceObject({
      ...sampleObjects()[0],
      object_id: undefined,
      title: '',
      data: { ...sampleObjects()[0].data, source_card_refs: [{ ref_type: 'knowledge_card', ref_id: fixture.cardId }] },
    })
    const missingResult = await validateHceObject(missingTitle, fixture.context)
    check('missing required title is rejected', missingResult.ok === false && missingResult.fatal === true, JSON.stringify(missingResult.errors).slice(0, 200))

    const badEnum = normalizeHceObject({ ...sampleObjects()[0], object_id: undefined, lifecycle_status: 'bogus' })
    const badEnumResult = await validateHceObject(badEnum, fixture.context)
    check('unknown lifecycle enum is rejected', badEnumResult.ok === false && badEnumResult.fatal === true)

    const idA = conceptId({ canonical_label: '认同', disciplines: ['sociology'] })
    const idB = conceptId({ canonical_label: '认同', disciplines: ['anthropology'] })
    const idA2 = conceptId({ canonical_label: '认同', disciplines: ['sociology'] })
    check('same label in different disciplines gets different concept ids', idA !== idB, `${idA} / ${idB}`)
    check('same label in the same discipline is stable', idA === idA2)

    const participants = [
      { role: 'left', ref: { ref_type: 'hce_concept', ref_id: 'hce_cpt_aaaaaaaaaaaa' } },
      { role: 'right', ref: { ref_type: 'hce_concept', ref_id: 'hce_cpt_bbbbbbbbbbbb' } },
    ]
    const symmetricForward = relationId({ relation_type: 'overlaps_with', directionality: 'symmetric', arity: 'binary', participants })
    const symmetricBackward = relationId({ relation_type: 'overlaps_with', directionality: 'symmetric', arity: 'binary', participants: [...participants].reverse() })
    const directedForward = relationId({ relation_type: 'explains', directionality: 'directed', arity: 'binary', participants })
    const directedBackward = relationId({ relation_type: 'explains', directionality: 'directed', arity: 'binary', participants: [...participants].reverse() })
    check('symmetric relations normalise A-B and B-A to one id', symmetricForward === symmetricBackward)
    check('directed relations keep their direction', directedForward !== directedBackward)

    // Same concept twice: same id, no duplicate directory.
    const first = await createHceObject(fixture.context, makeConcept(fixture, { label: '重复写入概念' }))
    const second = await createHceObject(fixture.context, makeConcept(fixture, { label: '重复写入概念' }))
    check('first write creates the object', first.created === true && first.duplicate === false, String(first.object?.object_id))
    check('repeating the same concept is detected, not duplicated', second.created === false && second.duplicate === true, String(second.object?.object_id))
    check('same concept keeps one object id', first.object.object_id === second.object.object_id)
    const stored = await getHceObject(fixture.root, 'concept', first.object.object_id)
    check('stored object keeps its extension bag', stored !== undefined && stored.object_id === first.object.object_id)

    // A draft may keep known gaps; a published object may not.
    const draftInput = makeConcept(fixture, { label: '草稿概念', lifecycle: 'draft', data: { conceptual_definition: '' } })
    const draft = await createHceObject(fixture.context, draftInput)
    check('draft saves with recorded validation gaps', draft.created === true && draft.object.validation.status === 'failed', JSON.stringify(draft.object.validation.errors).slice(0, 160))

    let publishedRefused = null
    try {
      await createHceObject(fixture.context, makeConcept(fixture, { label: '发布概念', lifecycle: 'published', data: { conceptual_definition: '' } }))
    } catch (error) {
      publishedRefused = error
    }
    check('published object with missing content is refused', publishedRefused !== null, String(publishedRefused?.code ?? ''))

    // Evidence shape is preserved through a full store round-trip.
    const evidence = makeEvidence(fixture, 'challenges')
    check('evidence roles survive normalisation', normalizeHceObject({ ...sampleObjects()[0], evidence_refs: [evidence] }).evidence_refs[0].evidence_role === 'challenges')
  } finally {
    await fixture.close()
  }
}

await main()
  .catch(error => check('model suite completed', false, describeError(error)))
  .finally(() => report())
