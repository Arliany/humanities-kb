/**
 * Model interpretation and adversarial review for fixed ETSD subgraphs.
 *
 * The model never decides which relations exist. Its output is accepted only if
 * every referenced id exists in the fixed subgraph and no id/version/locator is
 * invented.
 *
 * @module humanities-kb/lib/hce/etsd/interpretation
 */

import fs from 'node:fs/promises'

import { callRcaChat, parseRcaJson } from '../rca/candidate-extractor.js'
import { ETSD_CODES } from './constants.js'

const PROMPT_DIR = new URL('./prompts/', import.meta.url)
const cache = new Map()

async function load(name) {
  if (cache.has(name)) return cache.get(name)
  const text = await fs.readFile(new URL(name, PROMPT_DIR), 'utf8')
  cache.set(name, text)
  return text
}

function allowedRefs(pattern) {
  const set = new Set()
  for (const edge of pattern.directed_edges ?? []) {
    if (edge.relation_ref) set.add(`${edge.relation_ref.ref_type}:${edge.relation_ref.ref_id}`)
    if (edge.from_ref) set.add(`${edge.from_ref.ref_type}:${edge.from_ref.ref_id}`)
    if (edge.to_ref) set.add(`${edge.to_ref.ref_type}:${edge.to_ref.ref_id}`)
    for (const claim of edge.claim_refs ?? []) set.add(`${claim.ref_type}:${claim.ref_id}`)
  }
  return set
}

function allowedEvidence(pattern) {
  const ids = new Set()
  const sources = new Set()
  const entries = []
  for (const edge of pattern.directed_edges ?? []) {
    for (const entry of edge.evidence_refs ?? []) {
      if (entry?.evidence_ref_id) ids.add(entry.evidence_ref_id)
      if (entry?.source) sources.add(`${entry.source.ref_type}:${entry.source.ref_id}`)
      entries.push({
        evidence_ref_id: entry?.evidence_ref_id ?? null,
        source: entry?.source ?? null,
        locator: entry?.locator ?? null,
        evidence_role: entry?.evidence_role ?? null,
      })
    }
  }
  return { ids, sources, entries }
}

function checkUsedEvidence(used, whitelist, label) {
  const errors = []
  for (const ref of used ?? []) {
    if (ref === null || typeof ref !== 'object') continue
    const idOk = typeof ref.evidence_ref_id === 'string' && whitelist.ids.has(ref.evidence_ref_id)
    const sourceOk = ref.source !== undefined && ref.source !== null
      && whitelist.sources.has(`${ref.source.ref_type}:${ref.source.ref_id}`)
    if (!idOk && !sourceOk) {
      errors.push({ code: ETSD_CODES.REFERENCE_UNRESOLVED, message: `${label} 引用了未授权 evidence：${ref.evidence_ref_id ?? `${ref.source?.ref_type}:${ref.source?.ref_id}`}` })
    }
  }
  return errors
}

function checkUsedRefs(used, allowed, label) {
  const errors = []
  for (const ref of used ?? []) {
    if (ref === null || typeof ref !== 'object') continue
    const key = `${ref.ref_type}:${ref.ref_id}`
    if (!allowed.has(key)) errors.push({ code: ETSD_CODES.REFERENCE_UNRESOLVED, message: `${label} 引用了子图外/不存在的 ref：${key}` })
  }
  return errors
}

/**
 * Ask the model to interpret one fixed pattern.
 * @param {object} context `{ chat }`.
 * @param {object} candidate structure candidate (has `.pattern`).
 * @param {object} options `{ timeoutMs, signal, state }`.
 */
export async function interpretFixedPattern(context, candidate, options = {}) {
  const template = await load('interpret-pattern.md')
  const allowed = allowedRefs(candidate.pattern)
  const evidence = allowedEvidence(candidate.pattern)
  const prompt = [
    template,
    '',
    '<ALLOWED_REFS>',
    JSON.stringify([...allowed], null, 2),
    '</ALLOWED_REFS>',
    '',
    '<ALLOWED_EVIDENCE>',
    JSON.stringify(evidence.entries, null, 2),
    '</ALLOWED_EVIDENCE>',
    '',
    '<DATA>',
    JSON.stringify({
      pattern_type: candidate.pattern.pattern_type,
      directed_edges: candidate.pattern.directed_edges,
      gaps: candidate.pattern.gaps ?? [],
      focus: candidate.focus ?? null,
    }, null, 2),
    '</DATA>',
  ].join('\n')
  const maxContextChars = Number(options.maxContextChars ?? 40000)
  if (prompt.length > maxContextChars) {
    return { ok: false, errors: [{ code: ETSD_CODES.LIMIT_EXCEEDED, message: `解释上下文 ${prompt.length} 字符超过预算 ${maxContextChars}；请拆分子图` }], interpretation: null }
  }
  if (options.state !== undefined) {
    if (options.state.modelCalls >= options.state.maxModelCalls) {
      return { ok: false, errors: [{ code: ETSD_CODES.LIMIT_EXCEEDED, message: '模型调用达到上限' }], interpretation: null }
    }
    options.state.modelCalls += 1
  }
  try {
    const response = await callRcaChat(context, prompt, { timeoutMs: options.timeoutMs, signal: options.signal, purpose: 'etsd.interpret' })
    const parsed = parseRcaJson(response.text)
    const errors = [
      ...checkUsedRefs(parsed.used_relation_refs, allowed, 'used_relation_refs'),
      ...checkUsedRefs(parsed.used_claim_refs, allowed, 'used_claim_refs'),
      ...checkUsedEvidence(parsed.used_evidence_refs, evidence, 'used_evidence_refs'),
    ]
    return { ok: errors.length === 0, errors, interpretation: parsed, prompt_ref: 'lib/hce/etsd/prompts/interpret-pattern.md' }
  } catch (error) {
    return { ok: false, errors: [{ code: error?.code ?? ETSD_CODES.MODEL_INVALID_JSON, message: String(error?.message ?? error).slice(0, 400) }], interpretation: null }
  }
}

/** Adversarial review; the reviewer is allowed to reject the candidate. */
export async function adversarialReview(context, candidate, options = {}) {
  const template = await load('adversarial-review.md')
  const allowed = allowedRefs(candidate.pattern)
  const evidence = allowedEvidence(candidate.pattern)
  const prompt = [
    template,
    '',
    '<ALLOWED_REFS>',
    JSON.stringify([...allowed], null, 2),
    '</ALLOWED_REFS>',
    '',
    '<ALLOWED_EVIDENCE>',
    JSON.stringify(evidence.entries, null, 2),
    '</ALLOWED_EVIDENCE>',
    '',
    '<DATA>',
    JSON.stringify({
      pattern_type: candidate.pattern.pattern_type,
      directed_edges: candidate.pattern.directed_edges,
      topology: candidate.topology,
      interpretation: candidate.interpretation ?? null,
    }, null, 2),
    '</DATA>',
  ].join('\n')
  const maxContextChars = Number(options.maxContextChars ?? 40000)
  if (prompt.length > maxContextChars) {
    return { ok: false, status: 'failed', verdict: 'revise', errors: [{ code: ETSD_CODES.LIMIT_EXCEEDED, message: `对抗复核上下文超过 ${maxContextChars} 字符` }] }
  }
  if (options.state !== undefined) {
    if (options.state.modelCalls >= options.state.maxModelCalls) {
      return { ok: false, status: 'failed', verdict: 'revise', errors: [{ code: ETSD_CODES.LIMIT_EXCEEDED, message: '模型调用达到上限' }] }
    }
    options.state.modelCalls += 1
  }
  try {
    const response = await callRcaChat(context, prompt, { timeoutMs: options.timeoutMs, signal: options.signal, purpose: 'etsd.adversarial' })
    const parsed = parseRcaJson(response.text)
    const errors = checkUsedEvidence(parsed.counterexample_refs ?? parsed.counterexample_snippet_keys ?? [], evidence, 'counterexample_refs')
    const issues = Array.isArray(parsed.issues) ? parsed.issues : []
    const hasErrorIssue = issues.some(issue => issue?.severity === 'error')
    const status = errors.length > 0
      ? 'failed'
      : parsed.verdict === 'reject' || hasErrorIssue
        ? 'rejected'
        : parsed.verdict === 'revise'
          ? 'passed_with_warnings'
          : 'passed'
    return {
      ok: status === 'passed' || status === 'passed_with_warnings',
      status,
      verdict: parsed.verdict ?? 'revise',
      review: { ...parsed, issues },
      errors,
      warnings: status === 'passed_with_warnings' ? issues.filter(issue => issue.severity !== 'error') : [],
    }
  } catch (error) {
    return { ok: false, status: 'failed', verdict: 'revise', errors: [{ code: error?.code ?? ETSD_CODES.MODEL_INVALID_JSON, message: String(error?.message ?? error).slice(0, 400) }] }
  }
}
