/**
 * Theory profile candidate builder (Phase 4.1).
 *
 * @module humanities-kb/lib/hce/phase4/theory-builder
 */

import { normalizeHceObject } from '../model.js'
import { PHASE4_CODES, THEORY_COMMITMENT_FIELDS, THEORY_REQUIRED_FIELDS } from './constants.js'
import { callPhase4Model, filterAllowedEvidence, filterAllowedRefs, loadPhase4Prompt, refKey, researchQuestionBlock } from './model.js'

function promptData(candidates) {
  return { candidates }
}

export async function proposeTheoryCandidates(context, contextData, resolved, state = {}) {
  const template = await loadPhase4Prompt('profile-theory.md')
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
    purpose: 'phase4.theory',
  })
  if (response.ok !== true) return { ok: false, candidates: [], errors: response.errors }
  const rawCandidates = Array.isArray(response.parsed?.candidates) ? response.parsed.candidates : []
  const allowed = new Set(contextData.allowed_refs)
  const candidates = []
  const errors = []
  for (const [index, raw] of rawCandidates.slice(0, resolved.limits.max_theories).entries()) {
    const candidateErrors = []
    const refGroups = {
      core_concept_refs: raw.core_concept_refs,
      core_claim_refs: raw.core_claim_refs,
      mechanism_refs: raw.mechanism_refs,
      schema_refs: raw.schema_refs,
      source_card_refs: raw.source_card_refs,
    }
    const refs = {}
    for (const [field, list] of Object.entries(refGroups)) {
      refs[field] = filterAllowedRefs(list, allowed, field, candidateErrors)
    }
    const evidence = filterAllowedEvidence(raw.evidence_refs, contextData.allowed_evidence, candidateErrors)
    // The model may put a chapter/book into source_card_refs; keep the field's
    // declared type strict and move authorized non-card sources to source_refs.
    const sourceCards = refs.source_card_refs.filter(ref => ref.ref_type === 'knowledge_card')
    const extraSources = refs.source_card_refs.filter(ref => ref.ref_type !== 'knowledge_card')
    refs.source_card_refs = sourceCards
    const coreConcepts = refs.core_concept_refs.filter(ref => ref.ref_type === 'hce_concept')
    const coreClaims = refs.core_claim_refs.filter(ref => ref.ref_type === 'epistemic_claim')
    extraSources.push(...refs.core_concept_refs.filter(ref => ref.ref_type !== 'hce_concept'))
    extraSources.push(...refs.core_claim_refs.filter(ref => ref.ref_type !== 'epistemic_claim'))
    refs.core_concept_refs = coreConcepts
    refs.core_claim_refs = coreClaims
    for (const field of THEORY_REQUIRED_FIELDS) {
      const value = raw[field]
      const empty = Array.isArray(value) ? value.length === 0 : String(value ?? '').trim() === ''
      if (empty) candidateErrors.push({ code: PHASE4_CODES.THEORY_INCOMPLETE, message: `Theory 缺少 ${field}` })
    }
    if (!THEORY_COMMITMENT_FIELDS.some(field => (raw[field] ?? []).length > 0)) {
      candidateErrors.push({ code: PHASE4_CODES.THEORY_INCOMPLETE, message: 'Theory 必须至少有 ontological_commitments 或 epistemological_commitments 之一' })
    }
    const theoryKey = raw.theory_key ?? `theory:${raw.theory_label ?? ''}:${raw.central_problem ?? ''}`
    const theory = normalizeHceObject({
      object_type: 'theory',
      lifecycle_status: 'candidate',
      title: String(raw.theory_label ?? `理论候选 ${index + 1}`).slice(0, 200),
      scope: { disciplines: raw.discipline_contexts ?? resolved.scope.discipline_filter },
      data: {
        theory_key: theoryKey,
        theory_label: raw.theory_label ?? '',
        alternative_names: raw.alternative_names ?? [],
        author_refs: [],
        tradition_refs: raw.tradition_refs ?? [],
        discipline_contexts: raw.discipline_contexts ?? [],
        central_problem: raw.central_problem ?? '',
        ontological_commitments: raw.ontological_commitments ?? [],
        epistemological_commitments: raw.epistemological_commitments ?? [],
        value_commitments: raw.value_commitments ?? [],
        core_concept_refs: refs.core_concept_refs,
        core_claim_refs: refs.core_claim_refs,
        mechanism_refs: refs.mechanism_refs,
        explanatory_targets: raw.explanatory_targets ?? [],
        methods_and_evidence_standards: raw.methods_and_evidence_standards ?? [],
        scope_conditions: raw.scope_conditions ?? [],
        known_limits: raw.known_limits ?? [],
        internal_debates: raw.internal_debates ?? [],
        external_criticisms: raw.external_criticisms ?? [],
        source_card_refs: refs.source_card_refs,
        schema_refs: refs.schema_refs,
      },
      claim_refs: refs.core_claim_refs,
      source_refs: [...refs.source_card_refs, ...extraSources, ...refs.schema_refs],
      evidence_refs: evidence,
      provenance: {
        created_by: 'agent',
        derivation_kind: 'cross_source_synthesis',
        derived_from: [...refs.core_claim_refs, ...refs.source_card_refs, ...extraSources, ...refs.schema_refs],
        generation_run_id: null,
        prompt_snapshot_id: null,
        change_reason: 'Phase 4 Theory 候选生成',
      },
      extensions: { phase4: { generation_basis: raw.generation_basis ?? 'cross_source_synthesis', unresolved_fields: raw.unresolved_fields ?? [] } },
    })
    candidates.push({ candidate_key: `theory_${index + 1}`, theory, errors: candidateErrors, builder_errors: candidateErrors, raw, ok: candidateErrors.length === 0 })
    errors.push(...candidateErrors.map(error => ({ ...error, candidate: `theory_${index + 1}` })))
  }
  return { ok: errors.length === 0, candidates, errors }
}

export { promptData }
