/**
 * Interdisciplinary bridge discovery (Phase 4.5).
 *
 * @module humanities-kb/lib/hce/phase4/bridge-discovery
 */

import { PHASE4_BRIDGE_TYPES, PHASE4_CODES } from './constants.js'
import { callPhase4Model, filterAllowedEvidence, filterAllowedRefs, loadPhase4Prompt, researchQuestionBlock } from './model.js'

export async function proposeBridges(context, contextData, resolved, state = {}) {
  const template = await loadPhase4Prompt('discover-bridge.md')
  const prompt = [
    template,
    '',
    ...researchQuestionBlock(contextData.research_question),
    '<ALLOWED_REFS>',
    JSON.stringify(contextData.allowed_refs, null, 2),
    '</ALLOWED_REFS>',
    '',
    '<ALLOWED_EVIDENCE>',
    JSON.stringify(contextData.allowed_evidence.map(entry => ({ evidence_ref_id: entry.evidence_ref_id, source: entry.source })), null, 2),
    '</ALLOWED_EVIDENCE>',
    '',
    '<DATA>',
    JSON.stringify({
      theories: contextData.objects.theories.map(theory => ({ ref: { ref_type: 'hce_theory', ref_id: theory.object_id }, label: theory.data?.theory_label, commitments: theory.data?.ontological_commitments })),
      concepts: (contextData.endpoints ?? []).filter(endpoint => endpoint.ref_type === 'hce_concept').slice(0, 60),
      snippets: contextData.snippets.map(snippet => ({ key: snippet.snippet_key, source: snippet.source_ref, text: snippet.excerpt })),
    }, null, 2),
    '</DATA>',
  ].join('\n')
  const response = await callPhase4Model(context, prompt, {
    timeoutMs: resolved.limits.model_timeout_ms,
    signal: state.signal,
    state,
    maxContextChars: resolved.limits.max_context_chars,
    purpose: 'phase4.bridge',
  })
  if (response.ok !== true) return { ok: false, bridges: [], errors: response.errors }
  const rawCandidates = Array.isArray(response.parsed?.candidates) ? response.parsed.candidates : []
  const allowed = new Set(contextData.allowed_refs)
  const bridges = []
  const errors = []
  for (const [index, raw] of rawCandidates.slice(0, resolved.limits.max_bridges).entries()) {
    const candidateErrors = []
    const source = filterAllowedRefs([raw.source_concept_ref], allowed, 'source_concept_ref', candidateErrors)
    const target = filterAllowedRefs([raw.target_concept_ref], allowed, 'target_concept_ref', candidateErrors)
    const evidence = filterAllowedEvidence(raw.evidence_refs, contextData.allowed_evidence, candidateErrors)
    if (!PHASE4_BRIDGE_TYPES.includes(raw.bridge_type)) candidateErrors.push({ code: PHASE4_CODES.BRIDGE_INVALID, message: `bridge_type 不合法：${raw.bridge_type}` })
    if (String(raw.bridge_rule ?? '').trim().length < 10) candidateErrors.push({ code: PHASE4_CODES.BRIDGE_INVALID, message: 'bridge_rule 必须说明具体转译规则' })
    if ((raw.additional_assumptions ?? []).length === 0) candidateErrors.push({ code: PHASE4_CODES.BRIDGE_INVALID, message: 'Bridge 缺少 additional_assumptions' })
    if ((raw.non_equivalences ?? []).length === 0) candidateErrors.push({ code: PHASE4_CODES.BRIDGE_INVALID, message: 'Bridge 缺少 non_equivalences' })
    if (typeof raw.claim_id !== 'string' || !allowed.has(`epistemic_claim:${raw.claim_id}`)) candidateErrors.push({ code: PHASE4_CODES.BRIDGE_INVALID, message: `Bridge claim_id 不在授权范围：${raw.claim_id}` })
    if (evidence.length === 0) candidateErrors.push({ code: PHASE4_CODES.BRIDGE_INVALID, message: 'Bridge 没有可回查 evidence' })
    bridges.push({
      bridge_id: raw.bridge_id ?? `bridge_${index + 1}`,
      source_concept_ref: source[0] ?? null,
      target_concept_ref: target[0] ?? null,
      source_theory_ref: raw.source_theory_ref ?? null,
      target_theory_ref: raw.target_theory_ref ?? null,
      bridge_type: raw.bridge_type,
      bridge_rule: raw.bridge_rule ?? '',
      additional_assumptions: raw.additional_assumptions ?? [],
      non_equivalences: raw.non_equivalences ?? [],
      claim_id: raw.claim_id ?? null,
      evidence_refs: evidence,
      scope: raw.scope ?? [],
      exclusions: raw.exclusions ?? [],
      unresolved: raw.unresolved ?? [],
      errors: candidateErrors,
    })
    errors.push(...candidateErrors.map(error => ({ ...error, bridge: raw.bridge_id ?? `bridge_${index + 1}` })))
  }
  return { ok: errors.length === 0, bridges, errors }
}
