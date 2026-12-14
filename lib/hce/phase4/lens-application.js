/**
 * Independent lens application (Phase 4.3).
 *
 * One lens, one evidence context. The function deliberately accepts no other
 * lens application as input, which makes contamination a structural rather than
 * a prompt instruction problem.
 *
 * @module humanities-kb/lib/hce/phase4/lens-application
 */

import { getHceObject } from '../store.js'
import { APPLICATION_REQUIRED_FIELDS, PHASE4_CODES } from './constants.js'
import { callPhase4Model, filterAllowedEvidence, filterAllowedRefs, loadPhase4Prompt, researchQuestionBlock } from './model.js'

export async function applyCognitiveLens(context, input) {
  const { lensRef, contextData, resolved, state = {} } = input
  const lens = input.lensObject ?? await getHceObject(context.root, 'lens', lensRef.ref_id)
  if (lens === undefined || lens.lifecycle_status === 'withdrawn') {
    return { ok: false, errors: [{ code: PHASE4_CODES.REFERENCE_UNRESOLVED, message: `Lens 不存在或已撤回：${lensRef.ref_id}` }], application: null }
  }
  const template = await loadPhase4Prompt('apply-lens.md')
  const prompt = [
    template,
    '',
    ...researchQuestionBlock(contextData.research_question),
    '<ALLOWED_REFS>',
    JSON.stringify(contextData.allowed_refs, null, 2),
    '</ALLOWED_REFS>',
    '',
    '<ALLOWED_EVIDENCE>',
    JSON.stringify(contextData.allowed_evidence.map(entry => ({ evidence_ref_id: entry.evidence_ref_id, source: entry.source, locator: entry.locator })), null, 2),
    '</ALLOWED_EVIDENCE>',
    '',
    '<DATA>',
    JSON.stringify({
      lens: {
        lens_ref: { ref_type: 'hce_lens', ref_id: lens.object_id },
        lens_key: lens.data?.lens_key ?? null,
        name: lens.data?.lens_name,
        kind: lens.data?.lens_kind,
        typical_questions: lens.data?.typical_questions,
        attention_targets: lens.data?.attention_targets,
        analysis_procedure: lens.data?.analysis_procedure,
        interpretation_rules: lens.data?.interpretation_rules,
        admissible_evidence: lens.data?.admissible_evidence,
        forbidden_inferences: lens.data?.forbidden_inferences,
        known_blind_spots: lens.data?.known_blind_spots,
        scope_and_limits: lens.data?.scope_and_limits,
      },
      snippets: contextData.snippets.map(snippet => ({ key: snippet.snippet_key, source: snippet.source_ref, text: snippet.excerpt })),
      focus: contextData.focus,
    }, null, 2),
    '</DATA>',
  ].join('\n')
  const response = await callPhase4Model(context, prompt, {
    timeoutMs: resolved.limits.model_timeout_ms,
    signal: state.signal,
    state,
    maxContextChars: resolved.limits.max_context_chars,
    purpose: `phase4.apply.${lens.object_id}`,
  })
  if (response.ok !== true) {
    return { ok: false, status: 'failed', errors: response.errors, application: { lens_ref: lensRef, status: 'failed', errors: response.errors } }
  }
  const raw = response.parsed ?? {}
  const errors = []
  const refErrors = []
  const allowed = new Set(contextData.allowed_refs)
  const claimRefs = filterAllowedRefs(raw.supporting_claim_refs, allowed, 'supporting_claim_refs', refErrors)
  const evidence = filterAllowedEvidence(raw.evidence_refs, contextData.allowed_evidence, refErrors)
  const missing = APPLICATION_REQUIRED_FIELDS.filter(field => {
    const value = raw[field]
    return Array.isArray(value) ? value.length === 0 : String(value ?? '').trim() === ''
  })
  if (missing.length > 0) errors.push({ code: PHASE4_CODES.LENS_INCOMPLETE, message: `Lens 应用缺少字段：${missing.join(', ')}` })
  const hasEvidence = evidence.length > 0
  if (!hasEvidence) errors.push({ code: PHASE4_CODES.LENS_INCOMPLETE, message: 'Lens 应用没有可回查 Evidence；不能标记 completed' })
  // Normalization can fail per entry (empty target/statement, refs outside the
  // allowed set). Those errors must be collected BEFORE the final status, otherwise
  // a reply whose claims are all filtered out still reports `completed`.
  const interpretationClaims = (raw.interpretation_claims ?? []).map(claim => ({
    target: String(claim.target ?? raw.explanandum ?? '').trim(),
    stance: ['supports', 'challenges', 'conditions', 'ambiguous'].includes(claim.stance) ? claim.stance : 'ambiguous',
    statement: String(claim.statement ?? '').trim(),
    rationale: String(claim.rationale ?? '').trim(),
    claim_refs: filterAllowedRefs(claim.claim_refs, allowed, 'interpretation_claims.claim_refs', refErrors),
    evidence_refs: filterAllowedEvidence(claim.evidence_refs, contextData.allowed_evidence, refErrors, 'interpretation_claims.evidence_refs'),
  })).filter(claim => claim.target !== '' && claim.statement !== '')
  if (interpretationClaims.length === 0) errors.push({ code: PHASE4_CODES.LENS_INCOMPLETE, message: 'Lens 应用没有结构化 interpretation_claims，不能做语义比较' })
  errors.push(...refErrors)
  // Final status is decided only after every check has run. Precedence, in order:
  //   failed (model) > under_review (missing structure, filtered claims, bad refs)
  //   > insufficient_evidence (structure and refs valid, evidence absent) > completed.
  const structureComplete = missing.length === 0 && interpretationClaims.length > 0
  const status = !structureComplete || refErrors.length > 0
    ? 'under_review'
    : hasEvidence ? 'completed' : 'insufficient_evidence'
  const ok = status === 'completed'
  const application = {
    application_key: `application:${lens.object_id}`,
    lens_ref: { ref_type: 'hce_lens', ref_id: lens.object_id },
    lens_version: lens.object_version,
    lens_key: lens.data?.lens_key ?? null,
    lens_profile: {
      ontological_assumptions: lens.data?.ontological_assumptions ?? [],
      epistemological_assumptions: lens.data?.epistemological_assumptions ?? [],
      value_assumptions: lens.data?.value_assumptions ?? [],
      admissible_evidence: lens.data?.admissible_evidence ?? [],
      forbidden_inferences: lens.data?.forbidden_inferences ?? [],
      known_blind_spots: lens.data?.known_blind_spots ?? [],
      scope_and_limits: lens.data?.scope_and_limits ?? '',
    },
    status,
    status_reason: status === 'completed' ? null : errors.map(error => error.message).join('；'),
    explanandum: raw.explanandum ?? '',
    observations: raw.observations ?? [],
    salient_factors: raw.salient_factors ?? [],
    interpretations: raw.interpretations ?? [],
    interpretation_claims: interpretationClaims,
    supporting_claim_refs: claimRefs,
    evidence_refs: evidence,
    excluded_or_unexplained_material: raw.excluded_or_unexplained_material ?? [],
    known_blind_spots_triggered: raw.known_blind_spots_triggered ?? [],
    unresolved_questions: raw.unresolved_questions ?? [],
    scope_and_confidence_notes: raw.scope_and_confidence_notes ?? '',
    errors,
    coverage: contextData.coverage,
  }
  return { ok, status, errors, application }
}
