/**
 * RCA claim linking.
 *
 * A formal relation must point at a claim owned by the existing epistemic
 * module. This module drafts that claim in the epistemic vocabulary (never a
 * second enum), validates it with `validateClaim`, and only persists it through
 * `saveClaim` on commit. Dry runs keep the claim pending in the validation
 * context and never write.
 *
 * @module humanities-kb/lib/hce/rca/claim-linker
 */

import { HkbError } from '../../core/errors.js'
import {
  CLAIM_TYPES,
  EPISTEMIC_STATUSES,
  MODALITIES,
  SPEAKER_STATUSES,
} from '../../epistemic/profiles.js'
import { claimId, getClaim, saveClaim, validateClaim, effectiveProfile } from '../../epistemic/store.js'
import {
  BASIS_TO_SPEAKER,
  RCA_CODES,
} from './constants.js'

function locatorForClaim(evidenceRefs) {
  return (evidenceRefs ?? []).map(entry => ({
    book_id: entry.locator?.book_id ?? null,
    chapter_id: entry.locator?.chapter_id ?? null,
    pdf_page: entry.locator?.pdf_page ?? null,
    printed_page: entry.locator?.printed_page ?? null,
    edition: entry.locator?.edition ?? null,
    anchor_snippet: entry.locator?.anchor_snippet ?? null,
    relation_evidence_role: entry.evidence_role ?? null,
    snippet_key: entry.snippet_key ?? null,
  }))
}

function defaultEpistemicStatus(generationBasis) {
  return generationBasis === 'explicit_textual' ? 'provisionally_supported' : 'hypothesis_or_unverified'
}

function defaultUncertainty(generationBasis) {
  if (generationBasis === 'exploratory_hypothesis') return '该关系只是待检验假设，当前材料不足以支持或反驳。'
  if (generationBasis === 'cross_source_synthesis') return '关系由多个来源综合得出，尚待独立材料复核与反例检验。'
  return '当前材料只支持候选关系，尚待独立证据与反例检验。'
}

/**
 * Build the claim payload for a draft, in the epistemic module's vocabulary.
 * @param {object} draft model-supplied claim draft.
 * @param {object} options `{ generationBasis, evidenceRefs, counterEvidenceRefs, scope }`.
 */
export function buildClaimDraft(draft, options) {
  const errors = []
  const basis = options.generationBasis
  const requestedSpeaker = String(draft?.speaker_status ?? '').trim()
  const mappedSpeaker = BASIS_TO_SPEAKER[basis] ?? 'agent_inference'
  // Preserve an explicitly supplied legal speaker identity so the RCA validator
  // can catch a basis/speaker mismatch instead of silently rewriting history.
  const speaker = SPEAKER_STATUSES[requestedSpeaker] ? requestedSpeaker : mappedSpeaker
  if (!SPEAKER_STATUSES[speaker]) errors.push({ code: RCA_CODES.CLAIM_INVALID, message: `speaker_status 不合法：${speaker}` })

  const claimType = String(draft?.claim_type ?? '').trim()
  if (CLAIM_TYPES[claimType] === undefined) errors.push({ code: RCA_CODES.CLAIM_INVALID, message: `claim_type 不在现有枚举：${claimType}` })
  const requestedStatus = String(draft?.epistemic_status ?? '').trim()
  const epistemicStatus = EPISTEMIC_STATUSES[requestedStatus] === undefined ? defaultEpistemicStatus(basis) : requestedStatus
  const modality = MODALITIES[String(draft?.modality ?? '')] === undefined ? 'unknown' : String(draft.modality)

  const assertive = ['supported_under_applicable_standard', 'contradicted_by_available_evidence'].includes(epistemicStatus)
  const assessmentBasis = draft?.assessment_basis === undefined || draft?.assessment_basis === null
    ? (assertive ? '作者在文本中明确陈述该关系，且证据锚点可在来源章节中回查。' : null)
    : String(draft.assessment_basis)
  const uncertaintyReason = epistemicStatus === 'hypothesis_or_unverified' || epistemicStatus.startsWith('undetermined') || epistemicStatus === 'not_assessable_from_current_material'
    ? (draft?.uncertainty_reason ?? defaultUncertainty(basis))
    : (draft?.uncertainty_reason ?? null)

  const evidenceLinks = locatorForClaim(options.evidenceRefs)
  const counterLinks = locatorForClaim(options.counterEvidenceRefs)
  const claim = {
    claim_text: String(draft?.claim_text ?? '').trim(),
    claim_type: claimType,
    speaker_status: speaker,
    epistemic_status: epistemicStatus,
    modality,
    modality_basis: draft?.modality_basis ?? null,
    scope: options.scope ?? null,
    assessment_basis: assessmentBasis,
    uncertainty_reason: uncertaintyReason,
    phenomenon_links: [],
    observation_links: [],
    evidence_links: evidenceLinks,
    counterevidence_links: counterLinks,
    alternative_explanations: Array.isArray(draft?.alternative_explanations) ? draft.alternative_explanations : [],
    derived_from_claim_ids: Array.isArray(draft?.derived_from_claim_ids) ? draft.derived_from_claim_ids.map(String) : [],
    inference_chain: draft?.inference_chain ?? `RCA ${basis} 候选关系`,
    confidence: ['high', 'medium', 'low'].includes(draft?.confidence) ? draft.confidence : 'low',
    confidence_reason: draft?.confidence_reason ?? 'RCA 草拟候选，置信度只表示模型内部把握，不等于认识论状态',
  }
  claim.claim_id = claimId(claim.claim_text, claim.claim_type)
  return { claim, errors }
}

/**
 * Validate and (optionally) persist the claim behind a candidate.
 * @param {object} context `{ root }`.
 * @param {object} draft claim draft.
 * @param {object} options `{ generationBasis, evidenceRefs, counterEvidenceRefs, discipline, persist, runId }`.
 */
export async function planRcaClaim(context, draft, options) {
  const errors = []
  const warnings = []
  const { claim, errors: shapeErrors } = buildClaimDraft(draft, options)
  errors.push(...shapeErrors)
  if (claim.claim_text.length < 12) errors.push({ code: RCA_CODES.CLAIM_INVALID, message: 'claim_text 至少 12 字' })

  const derivedTypes = []
  for (const id of claim.derived_from_claim_ids) {
    const record = await getClaim(context.root, id)
    if (record === undefined) {
      errors.push({ code: RCA_CODES.CLAIM_INVALID, message: `derived_from_claim_ids 引用不存在：${id}` })
    } else {
      derivedTypes.push(record.claim_type)
    }
  }

  let profile = null
  if (errors.length === 0) {
    const effective = await effectiveProfile(context.root, options.discipline ?? (claim.scope?.discipline ?? undefined))
    profile = effective.profile
    const validation = validateClaim(claim, { profile, derivedFromTypes: derivedTypes, observations: new Map() })
    for (const error of validation.errors) errors.push({ code: RCA_CODES.CLAIM_INVALID, message: error })
    for (const warning of validation.warnings) warnings.push({ code: RCA_CODES.CLAIM_INVALID, message: warning })
  }
  if (errors.length > 0) {
    return { ok: false, claim_id: claim.claim_id, record: null, persisted: false, created: false, errors, warnings, profile }
  }

  const existing = await getClaim(context.root, claim.claim_id)
  if (existing !== undefined) {
    if (existing.claim_text !== claim.claim_text || existing.claim_type !== claim.claim_type) {
      return { ok: false, claim_id: claim.claim_id, record: existing, persisted: true, created: false, errors: [{ code: RCA_CODES.CLAIM_INVALID, message: 'Claim ID 冲突：同 ID 已存在但文本/类型不同' }], warnings, profile }
    }
    return { ok: true, claim_id: claim.claim_id, record: existing, persisted: true, created: false, errors, warnings, profile }
  }
  if (options.persist !== true) {
    return { ok: true, claim_id: claim.claim_id, record: claim, persisted: false, created: false, errors, warnings, profile }
  }
  try {
    const saved = await saveClaim(context, claim)
    return { ok: true, claim_id: saved.claim.claim_id, record: saved.claim, persisted: true, created: true, errors, warnings, profile }
  } catch (error) {
    if (error instanceof HkbError) {
      return { ok: false, claim_id: claim.claim_id, record: null, persisted: false, created: false, errors: [{ code: RCA_CODES.CLAIM_INVALID, message: error.message, problems: error.details?.problems ?? [] }], warnings, profile }
    }
    throw error
  }
}

/** Add a pending claim to a validation context without writing it. */
export function withPendingClaim(context, plan) {
  if (plan?.record === null || plan?.record === undefined) return context
  const pending = new Map(context.pendingObjects instanceof Map ? context.pendingObjects : [])
  pending.set(`epistemic_claim:${plan.claim_id}`, { record: plan.record })
  return { ...context, pendingObjects: pending }
}
