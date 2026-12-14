/**
 * Model providers for automatic learning.
 *
 * Three routes, one contract: `chat(prompt, options) -> reply text`.
 *  - `ollama`  : local models via /api/chat (works offline, no key);
 *  - `openai`  : any OpenAI-compatible endpoint (DeepSeek API, LM Studio, vLLM …);
 *  - `dsh`     : the DeepSeek account route the Harness itself provides (inside DSH only).
 *
 * Embedding-only models (bge-m3, nomic-embed-text) are reported but flagged
 * `chat: false`: sending a learning prompt to them returns vectors, not JSON.
 *
 * @module humanities-kb/lib/learn/providers
 */

/** Providers the worker can address. */
export const PROVIDERS = Object.freeze(['ollama', 'openai', 'dsh'])

/** Pull the first JSON object out of a reply that may contain prose or fences. */
export function extractJson(text) {
  const raw = String(text ?? '').replace(/```(?:json)?/gi, '').trim()
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start < 0 || end <= start) return undefined
  try {
    return JSON.parse(raw.slice(start, end + 1))
  } catch {
    return undefined
  }
}

/** Heuristic: models whose names say "embed" are embedding-only. */
function looksEmbedding(name) {
  return /embed|bge|gte|e5[-_:]|nomic-embed/i.test(String(name ?? ''))
}

/**
 * List installed Ollama models with a chat/embedding split.
 * @param {string} endpoint e.g. http://127.0.0.1:11434
 */
export async function listOllamaModels(endpoint = 'http://127.0.0.1:11434') {
  const response = await fetch(`${endpoint}/api/tags`)
  if (!response.ok) throw new Error(`ollama /api/tags HTTP ${response.status}`)
  const payload = await response.json()
  const models = []
  for (const entry of payload.models ?? []) {
    const name = String(entry.name ?? '')
    if (name === '') continue
    let chat = !looksEmbedding(name)
    // Newer Ollama exposes capabilities; trust it when present.
    try {
      const show = await fetch(`${endpoint}/api/show`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: name }) })
      if (show.ok) {
        const detail = await show.json()
        if (Array.isArray(detail.capabilities)) chat = detail.capabilities.includes('completion')
      }
    } catch {
      // Keep the name heuristic.
    }
    models.push({ id: name, provider: 'ollama', chat, size: entry.size ?? null, family: entry.details?.family ?? null })
  }
  return models.sort((a, b) => Number(b.chat) - Number(a.chat) || a.id.localeCompare(b.id))
}

/** Pull `Retry-After` from a response as milliseconds (seconds or HTTP-date). */
function retryAfterMs(response) {
  const raw = response?.headers?.get?.('retry-after')
  if (raw === null || raw === undefined || String(raw).trim() === '') return null
  const text = String(raw).trim()
  const seconds = Number(text)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000)
  const at = Date.parse(text)
  if (Number.isFinite(at)) return Math.max(0, at - Date.now())
  return null
}

/**
 * Build a provider HTTP error that carries the status and Retry-After, so
 * `lib/learn/backpressure.js` can classify it instead of guessing from the message.
 */
function httpError(prefix, response, detail) {
  const error = new Error(`${prefix} HTTP ${response.status}${detail ? `: ${String(detail).slice(0, 200)}` : ''}`)
  error.status = response.status
  const retry = retryAfterMs(response)
  if (retry !== null) error.retryAfterMs = retry
  return error
}

/** Report provider usage when the provider actually returns it (never estimated). */
function reportUsage(callOptions, input, output) {
  if (typeof callOptions?.onUsage !== 'function') return
  const usage = {
    input_tokens: Number.isSafeInteger(input) ? input : null,
    output_tokens: Number.isSafeInteger(output) ? output : null,
  }
  if (usage.input_tokens === null && usage.output_tokens === null) return
  try {
    callOptions.onUsage(usage)
  } catch {
    // Telemetry callback failures must never fail the model call.
  }
}

/** One Ollama chat call. `think:false` keeps reasoning models from returning empty content. */
export async function chatOllama({ endpoint = 'http://127.0.0.1:11434', model }, prompt, options = {}) {
  const send = async body => {
    const controller = new AbortController()
    const onAbort = () => controller.abort()
    options.signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => controller.abort(), Number.isSafeInteger(options.timeoutMs) ? options.timeoutMs : 300000)
    try {
      return await fetch(`${endpoint}/api/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: controller.signal })
    } finally {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
    }
  }
  const base = {
    model,
    stream: false,
    format: 'json',
    options: { temperature: options.temperature ?? 0.15, num_ctx: 16384, num_predict: Number.isSafeInteger(options.numPredict) ? options.numPredict : 3000 },
    messages: [{ role: 'user', content: prompt }],
  }
  let response = await send({ ...base, think: false })
  if (response.status === 400) response = await send(base)
  if (!response.ok) throw httpError('ollama', response)
  const payload = await response.json()
  reportUsage(options, payload?.prompt_eval_count, payload?.eval_count)
  return String(payload?.message?.content ?? '')
}

/**
 * One OpenAI-compatible chat call (DeepSeek API, LM Studio, vLLM …).
 * @param {object} options `{ baseURL, apiKey, model, timeoutMs, jsonMode }`.
 */
export async function chatOpenAI(options, prompt, callOptions = {}) {
  const baseURL = String(options.baseURL ?? '').replace(/\/+$/, '')
  if (baseURL === '') throw new Error('云端模型缺少 baseURL')
  if (String(options.apiKey ?? '') === '') throw new Error('云端模型缺少 API key')
  const controller = new AbortController()
  const onAbort = () => controller.abort()
  callOptions.signal?.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => controller.abort(), Number.isSafeInteger(callOptions.timeoutMs) ? callOptions.timeoutMs : 300000)
  try {
    const body = {
      model: options.model,
      messages: [{ role: 'user', content: prompt }],
      temperature: callOptions.temperature ?? 0.1,
      // Reasoning models (deepseek-flash) spend part of the completion budget on
      // hidden reasoning tokens; 3000 truncated the JSON mid-object. Keep a floor
      // so a chapter's structured read always fits. (Local patch, 2026-11-26.)
      max_tokens: Math.max(Number.isSafeInteger(callOptions.numPredict) ? callOptions.numPredict : 3000, 12000),
    }
    // DeepSeek and most compatible servers accept this; a 400 retries without it.
    //
    // `jsonMode:false` omits the field entirely, and that is not cosmetic: some
    // OpenAI-compatible proxies (observed 2026-12-08: an apaiai endpoint serving
    // `gpt-5.6-sol`) answer HTTP 502 for every request that carries
    // `response_format:{type:'json_object'}` on a prompt that does not ask for JSON,
    // while the same request without the field returns 200. Learning/HCE/corpus
    // synthesis do want JSON; `hkb_ask` wants prose and passes `jsonMode:false`.
    const jsonMode = callOptions.jsonMode !== false
    const withJson = jsonMode ? { ...body, response_format: { type: 'json_object' } } : body
    const send = payload => fetch(`${baseURL}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${options.apiKey}` },
      body: JSON.stringify(payload),
      signal: controller.signal,
    })
    let response = await send(withJson)
    if (jsonMode && response.status === 400) response = await send(body)
    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      throw httpError('云端模型', response, detail)
    }
    const payload = await response.json()
    reportUsage(callOptions, payload?.usage?.prompt_tokens, payload?.usage?.completion_tokens)
    return String(payload?.choices?.[0]?.message?.content ?? '')
  } finally {
    clearTimeout(timer)
    // Providers can run for hours; a listener left behind is a leak.
    callOptions.signal?.removeEventListener?.('abort', onAbort)
  }
}

/**
 * Wrap the DSH LLM service (DeepSeek account route) as a chat function.
 * @param {object} deps `{ llm }` from `ctx.get('llm')`.
 * @param {object} route `{ provider, model }` e.g. deepseek-account / deepseek-flash.
 */
export function dshChat(deps, route) {
  const llm = deps?.llm
  if (llm === undefined || llm === null || typeof llm.stream !== 'function') {
    throw new Error('当前宿主没有可用的 LLM 服务（ctx.llm），无法使用 DSH 账号模型')
  }
  return async (prompt, options = {}) => {
    if (options.signal?.aborted === true) {
      const error = new Error('任务已取消')
      error.code = 'CANCELLED'
      throw error
    }
    const timeoutMs = Number.isSafeInteger(options.timeoutMs) ? options.timeoutMs : 300000
    let text = ''
    const stream = llm.stream({
      provider: String(route?.provider ?? ''),
      model: String(route?.model ?? ''),
      system: options.system ?? '你只输出一个 JSON 对象，不要任何解释。',
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      // Same floor as the OpenAI-compatible route above: a chapter's structured read
      // (six note sections + up to three concepts + argument + close readings + evidence)
      // does not fit in 3000/4000 tokens, and a truncated reply is not parseable JSON.
      // Without the floor every chapter failed with "模型连续两次没有返回可解析的 JSON"
      // on this route while the same chapters succeeded on the cloud route.
      maxTokens: Math.max(Number.isSafeInteger(options.numPredict) ? options.numPredict : 3000, 12000),
      temperature: options.temperature ?? 0.1,
    })
    const iterator = typeof stream?.[Symbol.asyncIterator] === 'function' ? stream[Symbol.asyncIterator]() : null
    if (iterator === null) throw new Error('DSH 模型流不可迭代')
    const closeStream = () => {
      try {
        iterator.return?.()
      } catch {
        // The host may not support cancellation; the timeout error records that.
      }
    }
    const onAbort = () => closeStream()
    options.signal?.addEventListener('abort', onAbort, { once: true })
    const consume = (async () => {
      for (;;) {
        const step = await iterator.next()
        if (step.done === true) break
        const chunk = step.value
        if (chunk?.type === 'text-delta') text += chunk.text
        else if (chunk?.type === 'finish' && chunk.reason?.kind === 'error') {
          throw new Error(`DSH 模型调用失败：${chunk.reason.failure?.message ?? 'unknown'}`)
        }
      }
      return text
    })()
    consume.catch(() => {})
    let timer
    const deadline = new Promise((resolve, reject) => {
      timer = setTimeout(() => {
        closeStream()
        const error = new Error(`DSH 模型请求超时（${timeoutMs}ms）；已请求关闭流，若宿主不支持取消则请求可能仍在运行`)
        error.code = 'MODEL_TIMEOUT'
        error.request_may_still_run = true
        reject(error)
      }, timeoutMs)
    })
    const cancelled = new Promise((resolve, reject) => {
      if (options.signal === undefined) return
      options.signal.addEventListener('abort', () => {
        const error = new Error('任务已取消')
        error.code = 'CANCELLED'
        reject(error)
      }, { once: true })
    })
    try {
      return await Promise.race([consume, deadline, cancelled])
    } finally {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
    }
  }
}

/**
 * Build a chat function from a provider spec.
 * @param {object} spec `{ provider, model, endpoint?, baseURL?, apiKey?, llm? }`.
 */
export function buildChat(spec, deps = {}) {
  const base = spec ?? {}
  const provider = String(base.provider ?? 'ollama')
  // The caller (worker) passes per-call options such as `timeoutMs` as the second
  // argument. Dropping them here was why the 300 s chapter budget never reached the
  // provider. Merge them over the build-time spec.
  if (provider === 'ollama') return (prompt, callOptions = {}) => chatOllama({ endpoint: base.endpoint, model: base.model }, prompt, { ...base, ...callOptions })
  if (provider === 'openai') return (prompt, callOptions = {}) => chatOpenAI(base, prompt, { ...base, ...callOptions })
  if (provider === 'dsh') return dshChat(deps, { provider: base.routeProvider ?? 'deepseek-account', model: base.model })
  throw new Error(`未知模型提供方：${provider}（允许 ${PROVIDERS.join(' / ')}）`)
}
