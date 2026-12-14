/**
 * Integrative framework assembly (Phase 4.6).
 *
 * @module humanities-kb/lib/hce/phase4/framework-builder
 */

import { normalizeHceObject } from '../model.js'
import { PHASE4_CODES } from './constants.js'
import { callPhase4Model, filterAllowedEvidence, filterAllowedRefs, loadPhase4Prompt, researchQuestionBlock } from './model.js'

function normalizeBridges(bridges) {
  return (bridges ?? []).map(bridge => ({
    bridge_id: bridge.bridge_id,
    source_concept_ref: bridge.source_concept_ref,
    target_concept_ref: bridge.target_concept_ref,
    bridge_type: bridge.bridge_type,
    bridge_rule: bridge.bridge_rule,
    additional_assumptions: bridge.additional_assumptions ?? [],
    non_equivalences: bridge.non_equivalences ?? [],
    evidence_refs: bridge.evidence_refs ?? [],
    claim_id: bridge.claim_id ?? null,
  }))
}

export function buildFrameworkCandidate(raw, bridges, contextData, resolved) {
  const errors = []
  const allowed = new Set(contextData.allowed_refs)
  const groups = {
    theory_refs: raw.theory_refs,
    lens_refs: raw.lens_refs,
    structure_refs: raw.structure_refs,
    mechanism_refs: raw.mechanism_refs,
    concept_refs: raw.concept_refs,
    constituent_schema_refs: raw.constituent_schema_refs,
    claim_refs: raw.claim_refs,
    competing_framework_refs: raw.competing_framework_refs,
  }
  const refs = {}
  for (const [field, list] of Object.entries(groups)) refs[field] = filterAllowedRefs(list, allowed, field, errors)
  const evidence = filterAllowedEvidence(raw.evidence_refs, contextData.allowed_evidence, errors)
  const validBridges = (bridges ?? []).filter(bridge => (bridge.errors ?? []).length === 0)
  const bridgeEvidence = validBridges.flatMap(bridge => bridge.evidence_refs ?? [])
  if (validBridges.length !== (bridges ?? []).length) errors.push({ code: PHASE4_CODES.BRIDGE_INVALID, message: '存在未通过校验的 Bridge，Framework 不能按桥接成立提交' })
  if (String(raw.central_problem ?? '').trim() === '') errors.push({ code: PHASE4_CODES.FRAMEWORK_INVALID, message: 'Framework 缺少 central_problem' })
  if ((raw.framework_scope?.disciplines ?? []).length === 0) errors.push({ code: PHASE4_CODES.FRAMEWORK_INVALID, message: 'Framework 缺少 framework_scope.disciplines' })
  const constituentCount = ['theory_refs', 'lens_refs', 'structure_refs', 'mechanism_refs', 'concept_refs', 'constituent_schema_refs'].reduce((sum, field) => sum + refs[field].length, 0)
  if (constituentCount === 0) errors.push({ code: PHASE4_CODES.FRAMEWORK_INVALID, message: 'Framework 没有任何组成对象' })
  if ((raw.unresolved_disagreements ?? []).length === 0) errors.push({ code: PHASE4_CODES.FRAMEWORK_INVALID, message: 'Framework 必须保留 unresolved_disagreements；不能把差异删除' })
  if ((raw.explanatory_limits ?? []).length === 0) errors.push({ code: PHASE4_CODES.FRAMEWORK_INVALID, message: 'Framework 必须写出 explanatory_limits' })
  if (raw.claims_unified_theory === true) errors.push({ code: PHASE4_CODES.FRAMEWORK_INVALID, message: '未经统一理论证据不得 claims_unified_theory=true' })
  const frameworkKey = raw.framework_key ?? `framework:${raw.central_problem}:${(raw.framework_scope?.disciplines ?? []).join(',')}:${raw.title ?? ''}`
  const framework = normalizeHceObject({
    object_type: 'framework',
    lifecycle_status: 'candidate',
    title: String(raw.title ?? raw.central_problem ?? 'Phase 4 Framework 候选').slice(0, 200),
    scope: {
      disciplines: raw.framework_scope?.disciplines ?? resolved.scope.discipline_filter,
      ...raw.framework_scope,
    },
    data: {
      framework_key: frameworkKey,
      central_problem: raw.central_problem ?? '',
      framework_scope: raw.framework_scope ?? {},
      constituent_schema_refs: refs.constituent_schema_refs,
      concept_refs: refs.concept_refs,
      theory_refs: refs.theory_refs,
      mechanism_refs: refs.mechanism_refs,
      structure_refs: refs.structure_refs,
      lens_refs: refs.lens_refs,
      claim_refs: refs.claim_refs,
      framework_relations: raw.framework_relations ?? [],
      disciplinary_bridges: normalizeBridges(validBridges),
      competing_framework_refs: refs.competing_framework_refs,
      shared_commitments: raw.shared_commitments ?? [],
      unresolved_disagreements: raw.unresolved_disagreements ?? [],
      open_questions: raw.open_questions ?? [],
      coverage_gaps: raw.coverage_gaps ?? [],
      explanatory_limits: raw.explanatory_limits ?? [],
      evolution_notes: raw.evolution_notes ?? [],
    },
    claim_refs: refs.claim_refs,
    source_refs: [...refs.theory_refs, ...refs.lens_refs, ...refs.structure_refs, ...refs.mechanism_refs, ...refs.concept_refs, ...refs.constituent_schema_refs],
    evidence_refs: [...evidence, ...bridgeEvidence],
    provenance: {
      created_by: 'agent',
      derivation_kind: 'cross_source_synthesis',
      derived_from: [...refs.theory_refs, ...refs.lens_refs, ...refs.claim_refs],
      generation_run_id: null,
      prompt_snapshot_id: null,
      change_reason: 'Phase 4 Framework 候选组装',
    },
    extensions: { phase4: { bridge_ids: validBridges.map(bridge => bridge.bridge_id), unresolved_fields: raw.unresolved_fields ?? [] } },
  })
  return { ok: errors.length === 0, framework, errors, bridges: validBridges }
}

export async function proposeFramework(context, contextData, bridges, resolved, state = {}) {
  const template = await loadPhase4Prompt('assemble-framework.md')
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
      theories: contextData.objects.theories.map(theory => ({ ref: { ref_type: 'hce_theory', ref_id: theory.object_id }, label: theory.data?.theory_label })),
      lenses: contextData.objects.lenses.map(lens => ({ ref: { ref_type: 'hce_lens', ref_id: lens.object_id }, name: lens.data?.lens_name })),
      bridges: bridges.filter(bridge => (bridge.errors ?? []).length === 0),
      snippets: contextData.snippets.map(snippet => ({ key: snippet.snippet_key, source: snippet.source_ref, text: snippet.excerpt })),
    }, null, 2),
    '</DATA>',
  ].join('\n')
  const response = await callPhase4Model(context, prompt, {
    timeoutMs: resolved.limits.model_timeout_ms,
    signal: state.signal,
    state,
    maxContextChars: resolved.limits.max_context_chars,
    purpose: 'phase4.framework',
  })
  if (response.ok !== true) return { ok: false, candidates: [], errors: response.errors }
  const rawCandidates = Array.isArray(response.parsed?.candidates) ? response.parsed.candidates : [response.parsed]
  const candidates = []
  const errors = []
  for (const [index, raw] of rawCandidates.slice(0, resolved.limits.max_framework_candidates).entries()) {
    const built = buildFrameworkCandidate(raw, bridges, contextData, resolved)
    candidates.push({ candidate_key: `framework_${index + 1}`, ...built })
    errors.push(...built.errors.map(error => ({ ...error, candidate: `framework_${index + 1}` })))
  }
  return { ok: errors.length === 0, candidates, errors }
}
