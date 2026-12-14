/**
 * Phase 4 model seam: prompt loading, budgeted call, JSON parse.
 *
 * @module humanities-kb/lib/hce/phase4/model
 */

import fs from 'node:fs/promises'

import { callRcaChat, parseRcaJson } from '../rca/candidate-extractor.js'
import { PHASE4_CODES } from './constants.js'

const DIR = new URL('./prompts/', import.meta.url)
const cache = new Map()

export async function loadPhase4Prompt(name) {
  if (cache.has(name)) return cache.get(name)
  const text = await fs.readFile(new URL(name, DIR), 'utf8')
  cache.set(name, text)
  return text
}

export async function callPhase4Model(context, prompt, options = {}) {
  const maxChars = Number(options.maxContextChars ?? 60000)
  if (prompt.length > maxChars) {
    return { ok: false, errors: [{ code: PHASE4_CODES.LIMIT_EXCEEDED, message: `prompt ${prompt.length} 字符超过预算 ${maxChars}` }] }
  }
  if (options.state !== undefined) {
    if (options.state.modelCalls >= options.state.maxModelCalls) {
      return { ok: false, errors: [{ code: PHASE4_CODES.LIMIT_EXCEEDED, message: '模型调用达到上限' }] }
    }
    options.state.modelCalls += 1
  }
  try {
    const response = await callRcaChat(context, prompt, {
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      purpose: options.purpose ?? 'phase4',
      numPredict: options.numPredict ?? 12000,
    })
    return { ok: true, parsed: parseRcaJson(response.text), errors: [] }
  } catch (error) {
    return { ok: false, errors: [{ code: error?.code ?? PHASE4_CODES.MODEL_FAILED, message: String(error?.message ?? error).slice(0, 500) }] }
  }
}

export function refKey(ref) {
  return `${ref?.ref_type}:${ref?.ref_id}`
}

/**
 * User research question as a focus block, never as evidence or scope authority.
 * Returns an empty block for old requests without a question (backward compatible).
 */
export function researchQuestionBlock(question) {
  const text = String(question ?? '').trim()
  if (text === '') return []
  return [
    '<USER_RESEARCH_QUESTION>',
    text,
    '</USER_RESEARCH_QUESTION>',
    '以上是本次研究的问题焦点，不是证据，也不授权扩大 scope 或创造来源；材料不足时必须返回 unresolved/evidence gap。',
    '',
  ]
}

function inferRefType(id) {
  const value = String(id)
  const colon = value.indexOf(':')
  if (colon > 0) return value.slice(0, colon)
  if (/^hce_cpt_/.test(value)) return 'hce_concept'
  if (/^hce_thy_/.test(value)) return 'hce_theory'
  if (/^hce_len_/.test(value)) return 'hce_lens'
  if (/^hce_rel_/.test(value)) return 'hce_relation'
  if (/^hce_str_/.test(value)) return 'hce_structure'
  if (/^hce_mec_/.test(value)) return 'hce_mechanism'
  if (/^hce_frm_/.test(value)) return 'hce_framework'
  if (/^hce_gap_/.test(value)) return 'hce_gap'
  if (/^clm_/.test(value)) return 'epistemic_claim'
  if (/^k_/.test(value)) return 'knowledge_card'
  if (/^bk_.*_ch\d+$/.test(value)) return 'chapter'
  if (/^bk_/.test(value)) return 'book'
  if (/^sch_/.test(value)) return 'ideational_schema'
  return undefined
}

/** Return only refs that are explicitly authorized; the rest are errors. */
export function filterAllowedRefs(refs, allowed, label, errors) {
  const out = []
  for (const raw of refs ?? []) {
    const ref = typeof raw === 'string'
      ? (() => {
          const value = raw
          const colon = value.indexOf(':')
          if (colon > 0) return { ref_type: value.slice(0, colon), ref_id: value.slice(colon + 1) }
          const type = inferRefType(value)
          return type === undefined ? null : { ref_type: type, ref_id: value }
        })()
      : raw
    if (ref === null || typeof ref !== 'object' || typeof ref.ref_id !== 'string') {
      errors.push({ code: PHASE4_CODES.REFERENCE_UNRESOLVED, message: `${label} 不是合法 typed ref` })
      continue
    }
    if (!allowed.has(refKey(ref))) {
      errors.push({ code: PHASE4_CODES.REFERENCE_NOT_ALLOWED, message: `${label} 引用了未授权对象：${refKey(ref)}` })
      continue
    }
    out.push({ ref_type: ref.ref_type, ref_id: ref.ref_id })
  }
  return out
}

/** Map model evidence refs to authority evidence entries. */
export function filterAllowedEvidence(refs, allowedEvidence, errors, label = 'evidence_refs') {
  const out = []
  const byId = new Map(allowedEvidence.map(entry => [entry.evidence_ref_id, entry]))
  for (const ref of refs ?? []) {
    const hit = ref?.evidence_ref_id === undefined ? null : byId.get(ref.evidence_ref_id)
    if (hit === null || hit === undefined) {
      errors.push({ code: PHASE4_CODES.REFERENCE_NOT_ALLOWED, message: `${label} 引用了未授权 evidence：${ref?.evidence_ref_id ?? JSON.stringify(ref).slice(0, 80)}` })
      continue
    }
    out.push({
      source: { ...hit.source },
      locator: hit.locator ?? {},
      evidence_role: ref.evidence_role ?? 'supports',
      evidence_kind: ref.evidence_kind ?? 'textual_passage',
      note: ref.note ?? `Phase4 ${hit.snippet_key}`,
      source_revision: hit.source_revision ?? null,
    })
  }
  return out
}
