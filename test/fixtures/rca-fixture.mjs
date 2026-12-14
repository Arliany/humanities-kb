/**
 * RCA test fixture: real HCE concepts, lens, focus snapshot and model seams.
 *
 * Every test root is a temporary knowledge base; nothing here touches the live
 * library. `createQueueChat` is a deterministic fake model: it lets the suites
 * drive JSON, timeouts, cancellation and invalid output without a network call.
 */

import { createHceFixture } from './hce-fixture.mjs'
import { makeConcept, makeFocus, makeLens } from './hce-objects.mjs'
import { createHceObject } from '../../lib/hce/store.js'
import { createLearningFocusProfile, createLearningIntentSnapshot } from '../../lib/hce/focus.js'

/** Deterministic chat queue. Responses may be strings, objects, functions or Errors. */
export function createQueueChat(responses) {
  const calls = []
  let index = 0
  const chat = async (prompt, options = {}) => {
    calls.push({ prompt, options })
    if (options.signal?.aborted === true) {
      const error = new Error('aborted before call')
      error.code = 'RCA_CANCELLED'
      throw error
    }
    const response = responses[Math.min(index, responses.length - 1)]
    index += 1
    if (response instanceof Error) throw response
    if (typeof response === 'function') return response(prompt, options)
    return typeof response === 'string' ? response : JSON.stringify(response)
  }
  return { chat, calls, get count() { return calls.length } }
}

/** Parse the `<DATA>` block injected into the extraction prompt. */
export function promptData(prompt) {
  const start = prompt.lastIndexOf('<DATA>')
  const end = prompt.indexOf('</DATA>', start)
  if (start === -1 || end === -1) return null
  try {
    return JSON.parse(prompt.slice(start + '<DATA>'.length, end).trim())
  } catch {
    return null
  }
}

/** Build a candidate JSON for a fake model response. */
export function makeCandidate(options = {}) {
  const participants = options.participants ?? []
  const evidenceKeys = options.evidenceKeys ?? []
  const generationBasis = options.generation_basis ?? 'explicit_textual'
  const defaultSpeaker = generationBasis === 'explicit_textual'
    ? 'author_explicit'
    : generationBasis === 'contextual_inference' ? 'text_implied' : 'agent_inference'
  return {
    candidate_key: options.candidate_key ?? 'local_candidate_001',
    generation_basis: generationBasis,
    relation_type: options.relation_type ?? 'explains',
    relation_family: options.relation_family,
    arity: options.arity,
    directionality: options.directionality,
    participants: participants.map(entry => ({
      role: entry.role,
      ref_type: entry.ref_type ?? 'hce_concept',
      ref_id: entry.ref_id,
    })),
    direction_basis: options.direction_basis ?? '作者在定义句中把前者作为解释因素、后者作为被解释项。',
    mechanism_explanation: options.mechanism_explanation ?? '共同符号的反复使用使成员共享意义，从而形成归属感。',
    conditions: options.conditions ?? ['存在持续的符号互动'],
    scope_note: options.scope_note ?? '仅限明确的现代群体语境。',
    boundary_conditions: options.boundary_conditions ?? ['不能推广到所有群体'],
    supports_whole_relation: options.supports_whole_relation === true,
    reciprocal_group_key: options.reciprocal_group_key ?? null,
    alternative_explanations: options.alternative_explanations ?? ['制度压力单独解释'],
    claim_draft: {
      claim_text: options.claim_text ?? '共同符号与实践的反复使用解释了群体归属感的形成。',
      claim_type: options.claim_type ?? 'theoretical-mechanistic',
      speaker_status: options.speaker_status ?? defaultSpeaker,
      epistemic_status: options.epistemic_status ?? 'provisionally_supported',
      modality: options.modality ?? 'contingent',
      assessment_basis: options.assessment_basis ?? null,
      uncertainty_reason: options.uncertainty_reason ?? null,
      derived_from_claim_ids: options.derivedFromClaimIds ?? [],
    },
    evidence_refs: evidenceKeys.map(key => ({
      snippet_key: key,
      evidence_role: 'supports',
      evidence_kind: 'textual_passage',
      note: '文本材料支持该关系。',
    })),
    counterevidence_refs: (options.counterKeys ?? []).map(key => ({
      snippet_key: key,
      evidence_role: 'challenges',
      evidence_kind: 'textual_passage',
      note: '这段材料与关系描述存在张力。',
    })),
    scope: { disciplines: options.disciplines ?? ['sociology'], traditions: [] },
    lens_refs: options.lensRefs ?? [],
    unresolved_questions: [],
    ...(options.overrides ?? {}),
  }
}

/**
 * Build one isolated RCA fixture.
 * @returns {Promise<object>} shared ids and helper spawn.
 */
export async function createRcaFixture() {
  const base = await createHceFixture()
  const context = base.context
  const make = async (label, definition) => {
    const created = await createHceObject(context, makeConcept(base, {
      label,
      data: { conceptual_definition: definition },
    }))
    return created.object
  }
  const A = await make('集体认同', '群体成员在共同符号与实践中形成的归属感。')
  const B = await make('符号边界', '区分群体内外、并被成员共同承认的符号差异。')
  const C = await make('制度条件', '通过规则与资源分配约束群体互动的制度安排。')
  const D = await make('仪式实践', '群体重复进行的象征性共同活动。')
  const lens = (await createHceObject(context, makeLens(base, {
    title: '社会学机制视角',
    data: { lens_name: '社会学机制视角' },
  }))).object
  const focus = (await createLearningFocusProfile(context, makeFocus(base, {
    level: 'long_term',
    primaryFocus: '解释集体认同的形成机制',
    priorities: ['机制', '制度条件'],
  }))).object
  const snapshot = (await createLearningIntentSnapshot(context, 'job_rca_fixture', [focus.object_id], {
    raw_text: '先解释集体认同的形成机制。',
    source: 'user_message',
  })).snapshot

  return {
    ...base,
    concepts: { A, B, C, D },
    lens,
    focus,
    snapshot,
    /** A scope that references the real card and the four concepts. */
    scope(overrides = {}) {
      return {
        concept_refs: [A.object_id, B.object_id, C.object_id, D.object_id].map(ref_id => ({ ref_type: 'hce_concept', ref_id })),
        card_refs: [{ ref_type: 'knowledge_card', ref_id: base.cardId }],
        allow_cross_book: false,
        discipline_filter: ['sociology'],
        ...overrides,
      }
    },
    chat(responses) {
      return createQueueChat(responses)
    },
  }
}
