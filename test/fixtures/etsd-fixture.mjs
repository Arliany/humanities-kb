/**
 * ETSD fixture: real HCE concepts/relations inside one temporary knowledge base.
 */

import { createRcaFixture } from './rca-fixture.mjs'
import { makeConcept, makeRelation } from './hce-objects.mjs'
import { createHceObject } from '../../lib/hce/store.js'
import { saveClaim } from '../../lib/epistemic/store.js'

export function refOf(concept) {
  return { ref_type: 'hce_concept', ref_id: concept.object_id }
}

export function cardEvidence(fixture) {
  return {
    source: { ref_type: 'knowledge_card', ref_id: fixture.cardId },
    locator: {
      book_id: fixture.bookId,
      chapter_id: fixture.chapterId,
      pdf_page: 12,
      anchor_snippet: '集体认同由共同符号与实践形成',
    },
    evidence_role: 'supports',
    evidence_kind: 'textual_passage',
    note: '测试证据',
  }
}

export async function addClaim(fixture, input) {
  const saved = await saveClaim(fixture.context, {
    claim_text: input.text,
    claim_type: input.type ?? 'theoretical-mechanistic',
    speaker_status: input.speaker ?? 'agent_inference',
    epistemic_status: input.status ?? 'hypothesis_or_unverified',
    modality: input.modality ?? 'contingent',
    uncertainty_reason: '测试夹具中的候选关系，尚待独立复核。',
    evidence_links: [{ book_id: fixture.bookId, chapter_id: fixture.chapterId, pdf_page: 12, anchor_snippet: '集体认同由共同符号与实践形成' }],
  })
  return saved.claim
}

export function claimEvidence(claim) {
  return {
    source: { ref_type: 'epistemic_claim', ref_id: claim.claim_id },
    locator: {},
    evidence_role: 'supports',
    evidence_kind: 'agent_derived',
    note: '测试 Claim 证据',
  }
}

export async function addRelation(fixture, options) {
  const participants = options.participants ?? (options.from && options.to
    ? [
        { role: options.roles?.[0] ?? 'source', ref: refOf(options.from) },
        { role: options.roles?.[1] ?? 'target', ref: refOf(options.to) },
      ]
    : [])
  const claim = options.claim ?? null
  const evidence = options.evidence ?? [cardEvidence(fixture)]
  const created = await createHceObject(fixture.context, makeRelation(fixture, {
    type: options.type,
    lifecycle: options.lifecycle ?? 'candidate',
    participants,
    claimId: claim?.claim_id,
    claimRefs: claim === null ? [] : [{ ref_type: 'epistemic_claim', ref_id: claim.claim_id }],
    evidenceRefs: evidence,
    data: {
      ...(options.data ?? {}),
      ...(options.reciprocalGroupId === undefined ? {} : { reciprocal_group_id: options.reciprocalGroupId }),
    },
    generationBasis: options.generationBasis,
  }))
  return created.object
}

export async function createEtsdFixture() {
  const base = await createRcaFixture()
  const make = async (label, extras = {}) => (await createHceObject(base.context, makeConcept(base, {
    label,
    data: { conceptual_definition: `${label}的测试定义，用于结构发现。` },
    extensions: extras.extensions,
  }))).object
  const E = await make('微观仪式', {
    extensions: { etsd: { level_annotations: [{ level: 'micro', basis: 'source_explicit', evidence_refs: [cardEvidence(base)], note: '微观层' }] } },
  })
  const F = await make('宏观制度', {
    extensions: { etsd: { level_annotations: [{ level: 'macro', basis: 'source_explicit', evidence_refs: [cardEvidence(base)], note: '宏观层' }] } },
  })
  const all = { ...base.concepts, E, F }
  return {
    ...base,
    concepts: all,
    async addRelation(options) { return addRelation(base, options) },
    async addClaim(input) { return addClaim(base, input) },
    cardEvidence: () => cardEvidence(base),
    claimEvidence,
    refOf,
  }
}
