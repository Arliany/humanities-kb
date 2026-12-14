/**
 * Cognitive Lens candidate builder (Phase 4.2).
 *
 * @module humanities-kb/lib/hce/phase4/lens-builder
 */

import { normalizeHceObject } from '../model.js'
import { LENS_REQUIRED_FIELDS, PHASE4_CODES } from './constants.js'
import { callPhase4Model, filterAllowedEvidence, filterAllowedRefs, loadPhase4Prompt, researchQuestionBlock } from './model.js'

export async function proposeLensCandidates(context, contextData, resolved, state = {}) {
  const template = await loadPhase4Prompt('build-lens.md')
  const prompt = [
    template,
    '',
    ...researchQuestionBlock(contextData.research_question),
    '<ALLOWED_REFS>',
    JSON.stringify(contextData.allowed_refs, null, 2),
    '</ALLOWED_REFS>',
    '',
    '<DATA>',
    JSON.stringify({
      theories: contextData.objects.theories.map(theory => ({ ref: { ref_type: 'hce_theory', ref_id: theory.object_id }, label: theory.data?.theory_label, problem: theory.data?.central_problem, commitments: { ontological: theory.data?.ontological_commitments, epistemological: theory.data?.epistemological_commitments } })),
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
    purpose: 'phase4.lens',
  })
  if (response.ok !== true) return { ok: false, candidates: [], errors: response.errors }
  const rawCandidates = Array.isArray(response.parsed?.candidates) ? response.parsed.candidates : []
  const allowed = new Set(contextData.allowed_refs)
  const candidates = []
  const errors = []
  for (const [index, raw] of rawCandidates.slice(0, resolved.limits.max_lenses).entries()) {
    const candidateErrors = []
    for (const field of LENS_REQUIRED_FIELDS) {
      const value = raw[field]
      const empty = Array.isArray(value) ? value.length === 0 : String(value ?? '').trim() === ''
      if (empty) candidateErrors.push({ code: PHASE4_CODES.LENS_INCOMPLETE, message: `Lens 缺少 ${field}，不能成为可调用工具` })
    }
    if (!['philosophical_tradition', 'disciplinary_method', 'analytical_method', 'interpretive_approach'].includes(raw.lens_kind)) {
      candidateErrors.push({ code: PHASE4_CODES.LENS_INCOMPLETE, message: `lens_kind 不合法：${raw.lens_kind}` })
    }
    const theoryRefs = filterAllowedRefs(raw.theory_refs, allowed, 'theory_refs', candidateErrors)
    const sourceRefs = filterAllowedRefs(raw.source_refs, allowed, 'source_refs', candidateErrors)
    const evidence = filterAllowedEvidence(raw.evidence_refs, contextData.allowed_evidence, candidateErrors)
    const lensKey = raw.lens_key ?? `lens:${raw.lens_name ?? ''}:${raw.lens_kind ?? ''}`
    const lens = normalizeHceObject({
      object_type: 'lens',
      lifecycle_status: 'candidate',
      title: String(raw.lens_name ?? `Lens 候选 ${index + 1}`).slice(0, 200),
      scope: { disciplines: raw.discipline_contexts ?? resolved.scope.discipline_filter },
      data: {
        lens_key: lensKey,
        lens_name: raw.lens_name ?? '',
        lens_kind: raw.lens_kind ?? '',
        tradition_refs: [],
        theory_refs: theoryRefs,
        epistemic_profile_refs: [],
        ontological_assumptions: raw.ontological_assumptions ?? [],
        epistemological_assumptions: raw.epistemological_assumptions ?? [],
        value_assumptions: raw.value_assumptions ?? [],
        typical_questions: raw.typical_questions ?? [],
        attention_targets: raw.attention_targets ?? [],
        analysis_procedure: raw.analysis_procedure ?? [],
        interpretation_rules: raw.interpretation_rules ?? [],
        admissible_evidence: raw.admissible_evidence ?? [],
        forbidden_inferences: raw.forbidden_inferences ?? [],
        known_blind_spots: raw.known_blind_spots ?? [],
        scope_and_limits: raw.scope_and_limits ?? '',
        source_refs: sourceRefs,
      },
      claim_refs: [],
      source_refs: [...theoryRefs, ...sourceRefs],
      evidence_refs: evidence,
      provenance: {
        created_by: 'agent',
        derivation_kind: 'cross_source_synthesis',
        derived_from: [...theoryRefs, ...sourceRefs],
        generation_run_id: null,
        prompt_snapshot_id: null,
        change_reason: 'Phase 4 Lens 候选生成',
      },
      extensions: { phase4: { unresolved_fields: raw.unresolved_fields ?? [] } },
    })
    candidates.push({ candidate_key: `lens_${index + 1}`, lens, errors: candidateErrors, builder_errors: candidateErrors, raw, ok: candidateErrors.length === 0 })
    errors.push(...candidateErrors.map(error => ({ ...error, candidate: `lens_${index + 1}` })))
  }
  return { ok: errors.length === 0, candidates, errors }
}
