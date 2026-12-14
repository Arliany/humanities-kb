/**
 * PCD Stage B: gap adjudication (not user approval).
 *
 * @module humanities-kb/lib/hce/pcd/gap-adjudicator
 */

import { callPcdModel as callPhase4Model, loadPcdPrompt as loadPhase4Prompt, refKey } from './model.js'
import { PCD_CODES, PCD_GAP_TYPES } from './constants.js'

export async function adjudicateGapCandidates(context, resolved, sourceData, clues, state = {}) {
  const template = await loadPhase4Prompt('adjudicate-gap.md')
  const allowedRefs = new Set(sourceData.sources.map(source => refKey(source.ref)))
  for (const key of ['concepts','claims','cards','schemas','theories','lenses','mechanisms','structures','frameworks']) {
    for (const ref of resolved?.scope?.[key] ?? []) allowedRefs.add(refKey(ref))
  }
  for (const source of sourceData.sources) for (const claim of source.claims ?? []) allowedRefs.add(`epistemic_claim:${claim}`)
  const allowedEvidence = new Set(sourceData.sources.flatMap(source => (source.evidence_refs ?? []).map(entry => entry.evidence_ref_id)).filter(Boolean))
  const prompt = [
    template, '',
    '<ALLOWED_REFS>', JSON.stringify([...allowedRefs], null, 2), '</ALLOWED_REFS>', '',
    '<ALLOWED_EVIDENCE>', JSON.stringify([...allowedEvidence], null, 2), '</ALLOWED_EVIDENCE>', '',
    '<DATA>', JSON.stringify({ scope: resolved.scope, coverage: sourceData.coverage, clues }, null, 2), '</DATA>',
  ].join('\n')
  const response = await callPhase4Model(context, prompt, {
    timeoutMs: resolved.limits.model_timeout_ms, signal: state.signal, state,
    maxContextChars: resolved.limits.max_context_chars, purpose: 'pcd.adjudicate',
  })
  if (response.ok !== true) return { ok: false, drafts: [], coverage_requests: [], errors: response.errors }
  const raw = Array.isArray(response.parsed?.candidates) ? response.parsed.candidates : []
  const drafts = []
  const coverageRequests = []
  const errors = []
  for (const [index, candidate] of raw.slice(0, resolved.limits.max_candidates).entries()) {
    const draftErrors = []
    const detected = (candidate.detected_in_refs ?? []).filter(ref => allowedRefs.has(refKey(ref)))
    const evidence = (candidate.supporting_evidence_refs ?? []).filter(ref => allowedEvidence.has(ref.evidence_ref_id))
    if (!PCD_GAP_TYPES.includes(candidate.gap_type)) draftErrors.push({ code: PCD_CODES.GAP_INVALID, message: `gap_type 不合法：${candidate.gap_type}` })
    if (String(candidate.description ?? '').trim() === '') draftErrors.push({ code: PCD_CODES.GAP_INVALID, message: '缺少 description' })
    if (String(candidate.why_it_matters ?? '').trim() === '') draftErrors.push({ code: PCD_CODES.GAP_INVALID, message: '缺少 why_it_matters' })
    if (detected.length === 0) draftErrors.push({ code: PCD_CODES.GAP_INVALID, message: 'detected_in_refs 没有授权来源' })
    if (detected.length !== (candidate.detected_in_refs ?? []).length) draftErrors.push({ code: PCD_CODES.REFERENCE_NOT_ALLOWED, message: 'detected_in_refs 含未授权来源' })
    if (candidate.gap_type === 'evidence_gap') {
      if ((candidate.supporting_evidence_refs ?? []).length === 0) draftErrors.push({ code: PCD_CODES.GAP_INVALID, message: 'evidence_gap 必须引用覆盖报告/证据边界' })
      if (!candidate.coverage_boundary) draftErrors.push({ code: PCD_CODES.GAP_INVALID, message: 'evidence_gap 必须说明覆盖边界，不能声称“没有证据”' })
    }
    if ((candidate.candidate_questions ?? []).length < 2 && !candidate.single_question_reason) {
      draftErrors.push({ code: PCD_CODES.GAP_INVALID, message: '至少两个 candidate_questions，或说明唯一问题原因' })
    }
    if (String(candidate.risk_and_uncertainty ?? '').trim() === '') draftErrors.push({ code: PCD_CODES.GAP_INVALID, message: '缺少 risk_and_uncertainty' })
    if (candidate.source_type === 'coverage_unknown') {
      coverageRequests.push({ ...candidate, detected_in_refs: detected, reason: 'coverage_unknown 只能请求补材料/验证覆盖，不能成为正式 Gap' })
      continue
    }
    drafts.push({
      candidate_key: `gap_${index + 1}`,
      ...candidate,
      detected_in_refs: detected,
      supporting_evidence_refs: evidence,
      candidate_lens_refs: [],
      coverage_manifest: sourceData.coverage,
      errors: draftErrors,
      raw: candidate,
    })
    errors.push(...draftErrors.map(error => ({ ...error, draft: `gap_${index + 1}` })))
  }
  return { ok: errors.length === 0, drafts, coverage_requests: coverageRequests, errors }
}
