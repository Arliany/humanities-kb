/**
 * RCA candidate extraction and optional adjudication.
 *
 * The model only proposes JSON. Parsing, budget accounting, deadline and abort
 * handling are deterministic. A malformed reply gets exactly one repair call;
 * after that the run records `RCA_MODEL_INVALID_JSON` instead of guessing.
 *
 * @module humanities-kb/lib/hce/rca/candidate-extractor
 */

import fs from 'node:fs/promises'

import { HkbError } from '../../core/errors.js'
import { RELATION_TYPES } from '../constants.js'
import {
  DEFAULT_LIMITS,
  HARD_LIMITS,
  RCA_CODES,
} from './constants.js'

const PROMPT_DIR = new URL('./prompts/', import.meta.url)
const promptCache = new Map()

async function loadPrompt(name) {
  if (promptCache.has(name)) return promptCache.get(name)
  const text = await fs.readFile(new URL(name, PROMPT_DIR), 'utf8')
  promptCache.set(name, text)
  return text
}

/** Pull the first complete JSON object out of a model reply. */
export function parseRcaJson(text) {
  if (text !== null && typeof text === 'object') return text
  const raw = String(text ?? '').trim()
  if (raw === '') throw new Error('空响应')
  const fenced = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim()
  const start = fenced.indexOf('{')
  const end = fenced.lastIndexOf('}')
  if (start === -1 || end === -1 || end <= start) throw new Error('未找到 JSON 对象')
  return JSON.parse(fenced.slice(start, end + 1))
}

/**
 * Call the caller-supplied model function with a hard deadline and abort support.
 * @param {object} context `{ chat | rcaChat }`.
 * @param {string} prompt prompt text.
 * @param {object} options `{ timeoutMs, signal, purpose }`.
 */
export async function callRcaChat(context, prompt, options = {}) {
  const chat = typeof context.rcaChat === 'function' ? context.rcaChat : context.chat
  if (typeof chat !== 'function') {
    throw new HkbError(RCA_CODES.MODEL_UNAVAILABLE, 'RCA 需要 context.chat 或 context.rcaChat 提供模型调用', {
      how_to: '由 Harness 或测试注入 chat(prompt, { timeoutMs, signal })',
    })
  }
  const requested = Number(options.timeoutMs ?? DEFAULT_LIMITS.model_timeout_ms)
  const timeoutMs = Number.isFinite(requested) && requested > 0
    ? Math.min(requested, HARD_LIMITS.model_timeout_ms)
    : DEFAULT_LIMITS.model_timeout_ms
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => { timedOut = true; controller.abort() }, timeoutMs)
  const external = options.signal
  if (external !== undefined && external !== null && external.aborted === true) {
    throw new HkbError(RCA_CODES.CANCELLED, 'RCA 运行已取消')
  }
  const onAbort = () => controller.abort()
  if (external !== undefined && external !== null) external.addEventListener('abort', onAbort, { once: true })
  try {
    const value = await Promise.race([
      Promise.resolve().then(() => chat(prompt, { timeoutMs, signal: controller.signal, purpose: options.purpose ?? 'rca', ...(Number.isSafeInteger(options.numPredict) ? { numPredict: options.numPredict } : {}) })),
      new Promise((resolve, reject) => {
        controller.signal.addEventListener('abort', () => {
          const error = new Error(timedOut ? 'RCA 模型调用超时' : 'RCA 模型调用被取消')
          error.code = timedOut ? RCA_CODES.MODEL_TIMEOUT : RCA_CODES.CANCELLED
          reject(error)
        }, { once: true })
      }),
    ])
    const text = typeof value === 'string' ? value : JSON.stringify(value)
    return { ok: true, text, timeout_ms: timeoutMs }
  } catch (error) {
    if (error instanceof HkbError) throw error
    if (timedOut) {
      throw new HkbError(RCA_CODES.MODEL_TIMEOUT, `RCA 模型调用超过 ${timeoutMs}ms`, { timeout_ms: timeoutMs })
    }
    if (external?.aborted === true) throw new HkbError(RCA_CODES.CANCELLED, 'RCA 运行已取消')
    const code = typeof error?.code === 'string' ? error.code : RCA_CODES.MODEL_UNAVAILABLE
    throw new HkbError(code === 'MODEL_TIMEOUT' ? RCA_CODES.MODEL_TIMEOUT : RCA_CODES.MODEL_UNAVAILABLE, `RCA 模型调用失败：${String(error?.message ?? error)}`, { cause: String(error?.message ?? error).slice(0, 500) })
  } finally {
    clearTimeout(timer)
    if (external !== undefined && external !== null) external.removeEventListener?.('abort', onAbort)
  }
}

function consumeModelCall(state) {
  if (state.modelCalls >= state.maxModelCalls) {
    throw new HkbError(RCA_CODES.LIMIT_EXCEEDED, `模型调用达到上限 ${state.maxModelCalls}`, { max_model_calls: state.maxModelCalls })
  }
  state.modelCalls += 1
}

function relationTypeCatalogue() {
  return Object.fromEntries(Object.entries(RELATION_TYPES).map(([type, definition]) => [type, {
    family: definition.family,
    directionality: definition.directionality,
  }]))
}

function focusSummary(resolved) {
  const focus = resolved.focus_snapshot?.data?.resolved_focus ?? null
  return focus === null ? null : {
    primary_focus: focus.primary_focus ?? null,
    attention_priorities: focus.attention_priorities ?? [],
    research_questions: focus.research_questions ?? [],
    epistemic_constraints: focus.epistemic_constraints ?? [],
    excluded_focus: focus.excluded_focus ?? [],
  }
}

/** Render the extraction prompt with evidence and allowed endpoints. */
export async function renderExtractionPrompt(resolved, rcaContext) {
  const template = await loadPrompt('extract-relations.md')
  const payload = {
    generation_basis_allowed: ['explicit_textual', 'contextual_inference', 'cross_source_synthesis', 'exploratory_hypothesis'],
    query: resolved.scope.query,
    focus: focusSummary(resolved),
    endpoints: rcaContext.endpoints,
    snippets: rcaContext.snippets.map(snippet => ({
      snippet_key: snippet.snippet_key,
      source_ref: snippet.source_ref,
      locator: snippet.locator,
      text: snippet.excerpt,
    })),
  }
  return [
    template,
    '',
    '<RELATION_TYPES>',
    JSON.stringify(relationTypeCatalogue(), null, 2),
    '</RELATION_TYPES>',
    '',
    '<ENDPOINTS>',
    JSON.stringify(rcaContext.endpoints, null, 2),
    '</ENDPOINTS>',
    '',
    '<SNIPPETS>',
    JSON.stringify(payload.snippets, null, 2),
    '</SNIPPETS>',
    '',
    '<DATA>',
    JSON.stringify(payload, null, 2),
    '</DATA>',
  ].join('\n')
}

function repairPrompt(previous, reason) {
  return [
    '你上一条回复不是合法 JSON。请只输出一个合法 JSON 对象，结构必须与下面说明一致。',
    '不要输出 Markdown 围栏、解释或任何额外文字。',
    `解析错误：${reason}`,
    '上一条回复的前 4000 字：',
    String(previous ?? '').slice(0, 4000),
  ].join('\n')
}

/**
 * Extract candidate relations.
 * @param {object} context `{ root, chat }`.
 * @param {object} rcaContext result of `buildRcaContext`.
 * @param {object} resolved result of `resolveRcaScope`.
 * @param {object} state mutable `{ modelCalls, maxModelCalls, signal }`.
 */
export async function extractRcaCandidates(context, rcaContext, resolved, state) {
  const warnings = []
  const prompt = await renderExtractionPrompt(resolved, rcaContext)
  consumeModelCall(state)
  const first = await callRcaChat(context, prompt, {
    timeoutMs: resolved.limits.model_timeout_ms,
    signal: state.signal,
    purpose: 'rca.extract',
  })
  let parsed
  let repairUsed = false
  try {
    parsed = parseRcaJson(first.text)
  } catch (error) {
    consumeModelCall(state)
    repairUsed = true
    const repaired = await callRcaChat(context, repairPrompt(first.text, String(error?.message ?? error)), {
      timeoutMs: resolved.limits.model_timeout_ms,
      signal: state.signal,
      purpose: 'rca.extract.repair',
    })
    try {
      parsed = parseRcaJson(repaired.text)
    } catch (secondError) {
      throw new HkbError(RCA_CODES.MODEL_INVALID_JSON, '模型连续两次未输出合法 JSON，已终止该候选批次', {
        first_error: String(error?.message ?? error).slice(0, 200),
        second_error: String(secondError?.message ?? secondError).slice(0, 200),
      })
    }
  }
  if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.candidates)) {
    throw new HkbError(RCA_CODES.MODEL_INVALID_JSON, '模型输出缺少 candidates 数组')
  }
  let candidates = parsed.candidates
  if (candidates.length > resolved.limits.max_relation_candidates) {
    warnings.push(`模型提出 ${candidates.length} 个候选，按 max_relation_candidates=${resolved.limits.max_relation_candidates} 截断`)
    candidates = candidates.slice(0, resolved.limits.max_relation_candidates)
  }
  return {
    candidates,
    unresolved_endpoint_candidates: Array.isArray(parsed.unresolved_endpoint_candidates) ? parsed.unresolved_endpoint_candidates : [],
    extraction_notes: Array.isArray(parsed.extraction_notes) ? parsed.extraction_notes : [],
    repair_used: repairUsed,
    model_calls: state.modelCalls,
    warnings,
  }
}

/**
 * Optional second model step: adjudicate one candidate. Deterministic checks
 * still run afterwards; this only supplies an adversarial reading.
 */
export async function adjudicateRcaCandidate(context, candidate, resolved, state) {
  const template = await loadPrompt('adjudicate-relation.md')
  const prompt = [
    template,
    '',
    '<DATA>',
    JSON.stringify({
      relation_type: candidate.relation_type,
      participants: candidate.participants,
      mechanism_explanation: candidate.mechanism_explanation,
      conditions: candidate.conditions,
      boundary_conditions: candidate.boundary_conditions,
      claim_draft: candidate.claim_draft,
      evidence_keys: (candidate.evidence_refs ?? []).map(entry => entry.snippet_key),
    }, null, 2),
    '</DATA>',
  ].join('\n')
  consumeModelCall(state)
  const response = await callRcaChat(context, prompt, {
    timeoutMs: resolved.limits.model_timeout_ms,
    signal: state.signal,
    purpose: 'rca.adjudicate',
  })
  try {
    return parseRcaJson(response.text)
  } catch {
    return { verdict: 'revise', issues: [{ code: 'other', message: '裁决输出不是合法 JSON', severity: 'error' }], notes: [] }
  }
}
