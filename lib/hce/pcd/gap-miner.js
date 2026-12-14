/**
 * PCD Stage A: candidate mining.
 *
 * @module humanities-kb/lib/hce/pcd/gap-miner
 */

import { callPcdModel as callPhase4Model, loadPcdPrompt as loadPhase4Prompt, refKey } from './model.js'
import { PCD_CODES } from './constants.js'

function allowed(sourceData, resolved) {
  const refs = new Set()
  const evidence = new Set()
  for (const source of sourceData.sources) {
    refs.add(refKey(source.ref))
    for (const claim of source.claims ?? []) refs.add(`epistemic_claim:${claim}`)
    for (const entry of source.evidence_refs ?? []) if (entry.evidence_ref_id) evidence.add(entry.evidence_ref_id)
    for (const entry of source.evidence_refs ?? []) if (entry.source) refs.add(refKey(entry.source))
  }
  for (const key of ['concepts', 'claims', 'cards', 'schemas', 'theories', 'lenses', 'mechanisms', 'structures', 'frameworks']) {
    for (const ref of resolved?.scope?.[key] ?? []) refs.add(refKey(ref))
  }
  return { refs, evidence }
}

export async function mineGapCandidates(context, resolved, sourceData, state = {}) {
  const template = await loadPhase4Prompt('mine-gap.md')
  const prompt = [
    template, '',
    '<ALLOWED_REFS>', JSON.stringify([...allowed(sourceData, resolved).refs], null, 2), '</ALLOWED_REFS>', '',
    '<ALLOWED_EVIDENCE>', JSON.stringify([...allowed(sourceData, resolved).evidence], null, 2), '</ALLOWED_EVIDENCE>', '',
    '<DATA>', JSON.stringify({
      scope: resolved.scope,
      coverage: sourceData.coverage,
      sources: sourceData.sources.map(source => ({
        ref: source.ref, title: source.title, type: source.object_type,
        claims: source.claims, gap_fields: source.gap_fields,
      })),
    }, null, 2), '</DATA>',
  ].join('\n')
  const response = await callPhase4Model(context, prompt, {
    timeoutMs: resolved.limits.model_timeout_ms, signal: state.signal, state,
    maxContextChars: resolved.limits.max_context_chars, purpose: 'pcd.mine',
  })
  if (response.ok !== true) return { ok: false, candidates: [], errors: response.errors }
  const raw = Array.isArray(response.parsed?.candidates) ? response.parsed.candidates : []
  const refs = allowed(sourceData, resolved)
  const errors = []
  const candidates = []
  for (const [index, candidate] of raw.slice(0, resolved.limits.max_candidates).entries()) {
    const candidateErrors = []
    if (!['explicit_source_gap', 'cross_source_conflict', 'scope_boundary', 'counterevidence', 'method_limit', 'coverage_unknown'].includes(candidate.source_type)) {
      candidateErrors.push({ code: PCD_CODES.GAP_INVALID, message: `source_type 不合法：${candidate.source_type}` })
    }
    const detected = (candidate.detected_in_refs ?? []).filter(ref => refs.refs.has(refKey(ref)))
    if (detected.length !== (candidate.detected_in_refs ?? []).length) candidateErrors.push({ code: PCD_CODES.REFERENCE_NOT_ALLOWED, message: 'detected_in_refs 含未授权来源' })
    if (detected.length === 0) candidateErrors.push({ code: PCD_CODES.GAP_INVALID, message: '候选线索没有可解析来源' })
    const evidence = (candidate.supporting_evidence_refs ?? []).filter(ref => refs.evidence.has(ref.evidence_ref_id))
    if (evidence.length !== (candidate.supporting_evidence_refs ?? []).length) candidateErrors.push({ code: PCD_CODES.REFERENCE_NOT_ALLOWED, message: 'supporting_evidence_refs 含未授权证据' })
    candidates.push({ candidate_key: `clue_${index + 1}`, ...candidate, detected_in_refs: detected, supporting_evidence_refs: evidence, errors: candidateErrors, raw: candidate })
    errors.push(...candidateErrors.map(error => ({ ...error, clue: `clue_${index + 1}` })))
  }
  return { ok: errors.length === 0, candidates, errors, coverage: sourceData.coverage }
}
