/**
 * Model access for corpus synthesis.
 *
 * One route (the existing DSH/`correction` route), one contract: send a prompt,
 * require a JSON object back, retry a bounded number of times, and never let a
 * single unusable reply take down the run. The caller receives a structured
 * result instead of an exception so a failed batch can be recorded and skipped.
 *
 * The chat function is injectable (`context.chat`) purely so tests can run the
 * whole pipeline without a network. Production always goes through
 * `lib/learn/providers.js buildChat()`.
 *
 * @module humanities-kb/lib/hce/corpus-synthesis/model
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { buildChat, extractJson } from '../../learn/providers.js'

const PROMPT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'prompts')
const PROMPT_CACHE = new Map()

/** Appended when a stage must answer immediately instead of deliberating. */
const DIRECT_INSTRUCTION = '【重要】直接以 { 开头输出 JSON 对象，不要任何分析过程、解释或前后缀。'

/** Load one prompt template (cached; prompts are static files). */
export async function loadPromptTemplate(name) {
  if (PROMPT_CACHE.has(name)) return PROMPT_CACHE.get(name)
  const text = await fs.readFile(path.join(PROMPT_DIR, name), 'utf8')
  PROMPT_CACHE.set(name, text)
  return text
}

/**
 * Render a prompt: stage marker (for diagnostics and test routing), the template,
 * and the JSON input. The allowed-reference list is appended by the builders.
 *
 * @param {string} stage stage id, e.g. `batch`.
 * @param {string} templateFile prompt file name.
 * @param {object} variables `{ input, allowed }`.
 * @returns {Promise<string>}
 */
export async function renderPrompt(stage, templateFile, variables = {}) {
  const template = await loadPromptTemplate(templateFile)
  const input = typeof variables.input === 'string' ? variables.input : JSON.stringify(variables.input ?? {}, null, 2)
  const allowed = typeof variables.allowed === 'string' ? variables.allowed : JSON.stringify(variables.allowed ?? {}, null, 2)
  return `ACE_STAGE:${stage}\n${template}`
    .replaceAll('{{ALLOWED_REFS}}', allowed)
    .replaceAll('{{INPUT_JSON}}', input)
}

/**
 * Build the chat function and its route label.
 *
 * `context.chat` wins (tests, panel); otherwise the host LLM service is wrapped
 * with the same provider/model the rest of the plugin reads from
 * `config.correction`. Missing LLM is reported, not faked.
 *
 * @param {object} context `{ llm, config, chat, modelLabel }`.
 * @returns {{available: boolean, chat: Function|null, label: string, reason: string|null}}
 */
export function createSynthesisChat(context = {}) {
  if (typeof context.chat === 'function') {
    return { available: true, chat: context.chat, label: String(context.modelLabel ?? 'injected-chat'), reason: null }
  }
  const route = context.config?.correction ?? {}
  const provider = String(route.provider ?? 'deepseek-account')
  const model = String(route.model ?? 'deepseek-flash')
  try {
    const chat = buildChat({ provider: 'dsh', routeProvider: provider, model }, { llm: context.llm })
    return { available: true, chat, label: `${provider}:${model}`, reason: null }
  } catch (error) {
    return { available: false, chat: null, label: `${provider}:${model}`, reason: String(error?.message ?? error) }
  }
}

/** A bounded budget for one run. */
export class ModelBudget {
  constructor(limit) {
    this.limit = Number.isSafeInteger(limit) ? Math.max(1, limit) : 1
    this.used = 0
  }

  get exhausted() {
    return this.used >= this.limit
  }

  /** Reserve one call; false means the budget is gone. */
  consume() {
    if (this.exhausted) return false
    this.used += 1
    return true
  }
}

/**
 * Call the model and require a JSON object.
 *
 * @param {Function} chat `(prompt, options) => Promise<string>`.
 * @param {string} prompt rendered prompt.
 * @param {object} [options] `{ maxRetries, timeoutMs, signal, maxTokens, direct }`.
 *   `direct: true` asks for the JSON without any preamble on the *first* attempt
 *   too; use it for stages whose answer is long, where hidden reasoning would
 *   otherwise eat the whole output budget.
 * @returns {Promise<{ok: boolean, value: object|null, error: object|null, attempts: number, elapsed_ms: number}>}
 */
export async function callJson(chat, prompt, options = {}) {
  const maxRetries = Number.isSafeInteger(options.maxRetries) ? Math.max(0, Math.min(5, options.maxRetries)) : 2
  const started = Date.now()
  let lastError = null
  let attemptsMade = 0
  const baseTokens = Number.isSafeInteger(options.maxTokens) ? options.maxTokens : 4000
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    attemptsMade = attempt + 1
    if (options.signal?.aborted === true) {
      return { ok: false, value: null, attempts: attemptsMade, elapsed_ms: Date.now() - started, error: { code: 'CANCELLED', message: '任务已取消' } }
    }
    // The account route spends part of the budget on hidden reasoning before the
    // first text delta, so a stage that needs heavy synthesis can return *no text
    // at all* at a small budget, or a JSON cut off mid-object when the reasoning
    // leaves too little room. Re-sending the identical request would fail
    // identically, so a retry raises the budget and asks for a direct answer
    // (same remedy the learning engine applies in lib/learn/worker.js).
    const numPredict = attempt === 0 ? baseTokens : Math.min(baseTokens * 2 ** attempt, 32000)
    const attemptPrompt = attempt === 0 && options.direct !== true ? prompt : `${prompt}\n\n${DIRECT_INSTRUCTION}`
    try {
      const reply = await chat(attemptPrompt, {
        timeoutMs: Number.isSafeInteger(options.timeoutMs) ? options.timeoutMs : 120000,
        signal: options.signal,
        numPredict,
        temperature: 0.15,
      })
      const value = extractJson(reply)
      if (value === undefined || value === null || typeof value !== 'object' || Array.isArray(value)) {
        lastError = { code: 'MODEL_INVALID_JSON', message: `模型返回不是 JSON 对象：${String(reply ?? '').slice(0, 160)}` }
        continue
      }
      return { ok: true, value, error: null, attempts: attempt + 1, elapsed_ms: Date.now() - started }
    } catch (error) {
      const code = String(error?.code ?? '')
      const mapped = code === 'CANCELLED' ? 'CANCELLED'
        : code === 'MODEL_TIMEOUT' || /timeout|超时/i.test(String(error?.message ?? '')) ? 'MODEL_TIMEOUT'
          : 'MODEL_FAILED'
      lastError = { code: mapped, message: String(error?.message ?? error).slice(0, 400) }
      if (mapped === 'CANCELLED') break
    }
  }
  return { ok: false, value: null, error: lastError ?? { code: 'MODEL_FAILED', message: '模型调用失败' }, attempts: attemptsMade, elapsed_ms: Date.now() - started }
}
