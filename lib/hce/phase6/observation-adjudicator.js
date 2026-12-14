/**
 * Phase 6 observation adjudication and epistemic candidates.
 *
 * @module humanities-kb/lib/hce/phase6/observation-adjudicator
 */

import { validateClaim } from '../../epistemic/store.js'
import { OBSERVATION_KINDS, PHASE6_CODES } from './constants.js'

export function adjudicateObservations(records) {
  const candidates = []
  const errors = []
  for (const [index, record] of (records ?? []).entries()) {
    const kind = record.kind ?? 'observed'
    if (!OBSERVATION_KINDS.includes(kind)) { errors.push({ code: PHASE6_CODES.OBSERVATION_INVALID, message: `未知观察类型：${kind}` }); continue }
    if (String(record.description ?? '').trim() === '') { errors.push({ code: PHASE6_CODES.OBSERVATION_INVALID, message: `观察 ${index + 1} 缺少 description` }); continue }
    if (kind === 'not_recorded' && record.treated_as_absent === true) {
      errors.push({ code: PHASE6_CODES.OBSERVATION_INVALID, message: 'not_recorded 不能写成“没有发生”或 negative_result' })
      continue
    }
    candidates.push({
      candidate_key: `observation_${index + 1}`,
      observation_type: kind,
      description: record.description,
      source_locator: record.source_locator ?? null,
      observed_by: record.observed_by ?? null,
      observed_at: record.observed_at ?? null,
      method: record.method ?? null,
      limitations: record.limitations ?? [],
      not_recorded: kind === 'not_recorded',
    })
  }
  return { ok: errors.length === 0, candidates, errors }
}

export function proposeClaimCandidates(observations, claimDraft) {
  const errors = []
  const claim = {
    claim_text: claimDraft?.claim_text ?? '',
    claim_type: claimDraft?.claim_type ?? 'empirical',
    epistemic_status: 'hypothesis',
    assessment_basis: claimDraft?.assessment_basis ?? '研究观察候选，尚未由用户/验证规则确认',
    uncertainty_reason: claimDraft?.uncertainty_reason ?? '来自单次实践观察，不能直接确认理论',
    scope: claimDraft?.scope ?? {},
    evidence_links: claimDraft?.evidence_links ?? [],
    alternative_explanations: claimDraft?.alternative_explanations ?? [],
    inference_steps: claimDraft?.inference_steps ?? [],
  }
  const validation = validateClaim(claim)
  if (validation.ok !== true) errors.push(...(validation.errors ?? []).map(message => ({ code: PHASE6_CODES.OBSERVATION_INVALID, message })))
  return { ok: errors.length === 0, claim, validation, errors, saved: false }
}
