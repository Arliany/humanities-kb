/**
 * Ollama embedding client and capability probe.
 *
 * The old probe answered "does this machine serve *any* embedding-capable model".
 * That is not the question that matters: the knowledge base needs *the configured
 * model* to actually return a finite vector of the configured dimension. This module
 * therefore separates:
 *
 *  - `probeOllama`      — cheap: is the configured model installed and not obviously
 *                         a chat-only model (used before a search, no embed call);
 *  - `probeEmbedding`   — authoritative: `/api/tags` → `/api/show` → real `/api/embed`,
 *                         validating the bytes and recording model/digest/dimension;
 *  - `embedText`        — every vector is validated (non-empty, finite, dimension and
 *                         model echo) before it can enter the index.
 *
 * All probes return a status instead of throwing, so callers can report
 * "model_missing" / "probe_failed" honestly.
 *
 * @module humanities-kb/lib/infra/ollama
 */

import { CODES, fail } from '../core/errors.js'

/** Statuses required by the task book §4.2. */
export const EMBEDDING_STATUSES = Object.freeze([
  'not_configured',
  'runtime_unavailable',
  'model_missing',
  'capability_unverified',
  'probe_failed',
  'dimension_mismatch',
  'ready',
])

/** Model name as Ollama reports it (`bge-m3` may live as `bge-m3:latest`). */
function matchesModel(entryName, configured) {
  if (typeof entryName !== 'string') return false
  if (entryName === configured) return true
  if (entryName === `${configured}:latest`) return true
  if (entryName.split(':')[0] === configured.split(':')[0] && entryName.endsWith(':latest')) return true
  return false
}

/** A vector is only usable when non-empty and finite; NaN would silently become 0. */
export function validateVector(raw, options = {}) {
  if (!Array.isArray(raw) || raw.length === 0) return { ok: false, reason: '返回空向量' }
  for (const value of raw) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return { ok: false, reason: '向量包含非有限数值（NaN/Infinity）' }
  }
  if (Number.isSafeInteger(options.dim) && options.dim > 0 && raw.length !== options.dim) {
    return { ok: false, reason: `维度不一致：期望 ${options.dim}，实际 ${raw.length}`, dimension: raw.length }
  }
  return { ok: true, dimension: raw.length }
}

/**
 * Cheap probe: is the configured model installed and not chat-only?
 * @param {object} settings `{baseURL, model, timeoutMs}`.
 * @returns {Promise<{available: boolean, models: string[], reason?: string, status: string, detail?: object}>}
 */
export async function probeOllama(settings) {
  const baseURL = String(settings.baseURL ?? '').replace(/\/+$/, '')
  const configured = String(settings.model ?? '')
  if (baseURL === '' || configured === '') return { available: false, models: [], status: 'not_configured', reason: 'embedding is not configured (baseURL/model empty)' }
  try {
    const response = await fetch(`${baseURL}/api/tags`, { signal: AbortSignal.timeout(Math.min(settings.timeoutMs ?? 5000, 8000)) })
    if (!response.ok) return { available: false, models: [], status: 'runtime_unavailable', reason: `HTTP ${response.status}` }
    const payload = await response.json()
    const models = Array.isArray(payload?.models) ? payload.models : []
    const installed = models.map(entry => String(entry?.name ?? entry?.model ?? '')).filter(name => name !== '')
    const target = models.find(entry => matchesModel(String(entry?.name ?? entry?.model ?? ''), configured))
    if (target === undefined) return { available: false, models: installed, status: 'model_missing', reason: `未安装指定嵌入模型 ${configured}` }
    const capabilities = Array.isArray(target.capabilities) ? target.capabilities : null
    if (capabilities !== null && !capabilities.includes('embedding') && !capabilities.includes('embed')) {
      return { available: false, models: installed, status: 'capability_unverified', reason: `模型 ${configured} 声称的能力为 ${capabilities.join(',') || '空'}` }
    }
    return { available: true, models: installed, status: 'ready', reason: undefined, detail: { actual_tag: String(target.name ?? target.model ?? configured), digest: target.digest ?? null } }
  } catch (error) {
    return { available: false, models: [], status: 'runtime_unavailable', reason: String(error?.message ?? error) }
  }
}

/**
 * Authoritative probe: model installation, `/api/show`, and a real embedding call.
 *
 * @param {object} settings `{baseURL, model, dim, timeoutMs}`.
 * @param {object} [options] `{sampleText, expectedDim}`.
 * @returns {Promise<object>} status object (see task §4.2).
 */
export async function probeEmbedding(settings, options = {}) {
  const baseURL = String(settings.baseURL ?? '').replace(/\/+$/, '')
  const configured = String(settings.model ?? '')
  const expectedDim = Number.isSafeInteger(options.expectedDim) ? options.expectedDim : (Number.isSafeInteger(settings.dim) ? settings.dim : null)
  const checkedAt = new Date().toISOString()
  const base = { configured_model: configured || null, base_url: baseURL || null, checked_at: checkedAt, expected_dim: expectedDim }
  if (baseURL === '' || configured === '') return { ...base, status: 'not_configured', reason: '没有配置嵌入模型（baseURL/model 为空）' }

  const timeoutMs = Math.min(Number.isSafeInteger(settings.timeoutMs) ? settings.timeoutMs : 20000, 60000)
  let models
  try {
    const response = await fetch(`${baseURL}/api/tags`, { signal: AbortSignal.timeout(Math.min(timeoutMs, 8000)) })
    if (!response.ok) return { ...base, status: 'runtime_unavailable', reason: `Ollama /api/tags HTTP ${response.status}` }
    const payload = await response.json()
    models = Array.isArray(payload?.models) ? payload.models : []
  } catch (error) {
    return { ...base, status: 'runtime_unavailable', reason: `无法连接 Ollama（${baseURL}）：${String(error?.message ?? error)}` }
  }
  const installed = models.map(entry => String(entry?.name ?? entry?.model ?? '')).filter(name => name !== '')
  const target = models.find(entry => matchesModel(String(entry?.name ?? entry?.model ?? ''), configured))
  if (target === undefined) {
    return { ...base, status: 'model_missing', installed_models: installed, reason: `指定嵌入模型 ${configured} 未安装` }
  }
  const actualTag = String(target.name ?? target.model ?? configured)
  const digest = typeof target.digest === 'string' ? target.digest : null
  const entryCapabilities = Array.isArray(target.capabilities) ? target.capabilities : null

  // /api/show adds capabilities/details that /api/tags may omit.
  let show = null
  try {
    const response = await fetch(`${baseURL}/api/show`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: actualTag, model: actualTag }),
      signal: AbortSignal.timeout(Math.min(timeoutMs, 8000)),
    })
    if (response.ok) show = await response.json()
  } catch {
    // A failed /api/show does not disprove the model; the embed call below decides.
  }
  const capabilities = Array.isArray(show?.capabilities) ? show.capabilities : entryCapabilities
  const details = show?.details ?? target.details ?? null
  if (capabilities !== null && !capabilities.includes('embedding') && !capabilities.includes('embed')) {
    return { ...base, actual_tag: actualTag, digest, capabilities, details, status: 'capability_unverified', reason: `模型 ${actualTag} 的能力为 ${capabilities.join(',') || '空'}，不是嵌入模型` }
  }

  // The only proof that matters: a real embed call with the configured model.
  const sampleText = String(options.sampleText ?? 'humanities knowledge base embedding capability probe')
  const started = Date.now()
  let payload
  try {
    const response = await fetch(`${baseURL}/api/embed`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: actualTag, input: sampleText }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      return { ...base, actual_tag: actualTag, digest, capabilities, details, status: 'probe_failed', latency_ms: Date.now() - started, reason: `嵌入请求 HTTP ${response.status}`, detail: detail.slice(0, 300) }
    }
    payload = await response.json()
  } catch (error) {
    return { ...base, actual_tag: actualTag, digest, capabilities, details, status: 'probe_failed', latency_ms: Date.now() - started, reason: `嵌入请求失败：${String(error?.message ?? error)}` }
  }
  const latency = Date.now() - started
  const raw = Array.isArray(payload?.embeddings) ? payload.embeddings[0] : Array.isArray(payload?.embedding) ? payload.embedding : undefined
  if (typeof payload?.model === 'string' && !matchesModel(payload.model, configured)) {
    return { ...base, actual_tag: actualTag, digest, capabilities, details, status: 'capability_unverified', latency_ms: latency, reason: `返回模型 ${payload.model} 与请求模型 ${configured} 不一致` }
  }
  const validation = validateVector(raw, { dim: expectedDim })
  if (!validation.ok) {
    return { ...base, actual_tag: actualTag, digest, capabilities, details, status: validation.dimension === undefined ? 'probe_failed' : 'dimension_mismatch', dimension: validation.dimension ?? null, latency_ms: latency, reason: validation.reason }
  }
  return {
    ...base,
    status: 'ready',
    actual_tag: actualTag,
    digest,
    capabilities,
    details,
    dimension: validation.dimension,
    latency_ms: latency,
    sample_chars: sampleText.length,
  }
}

/**
 * Embed one text, validating the result before it can be stored.
 * @param {object} settings `{baseURL, model, dim, timeoutMs}`.
 * @param {string} text text to embed.
 * @returns {Promise<Float32Array>}
 */
export async function embedText(settings, text) {
  const baseURL = String(settings.baseURL ?? '').replace(/\/+$/, '')
  const model = String(settings.model ?? '')
  if (baseURL === '' || model === '') {
    fail(CODES.EMBEDDING_UNAVAILABLE, 'embedding is not configured (baseURL/model empty)')
  }
  const body = JSON.stringify({ model, input: String(text).slice(0, 12000) })
  let response
  try {
    response = await fetch(`${baseURL}/api/embed`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      signal: AbortSignal.timeout(settings.timeoutMs ?? 20000),
    })
  } catch (error) {
    fail(CODES.EMBEDDING_UNAVAILABLE, `cannot reach Ollama at ${baseURL}: ${String(error?.message ?? error)}`)
  }
  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    fail(CODES.EMBEDDING_UNAVAILABLE, `Ollama embed request failed with HTTP ${response.status}`, { detail: detail.slice(0, 400) })
  }
  const payload = await response.json()
  if (typeof payload?.model === 'string' && !matchesModel(payload.model, model)) {
    fail(CODES.EMBEDDING_UNAVAILABLE, `Ollama returned vectors for ${payload.model}, requested ${model}`)
  }
  const raw = Array.isArray(payload?.embeddings) ? payload.embeddings[0] : Array.isArray(payload?.embedding) ? payload.embedding : undefined
  const validation = validateVector(raw, { dim: settings.dim })
  if (!validation.ok) {
    fail(CODES.EMBEDDING_UNAVAILABLE, `拒绝写入无效向量：${validation.reason}`, { dimension: validation.dimension ?? null })
  }
  return Float32Array.from(raw)
}

/**
 * Embed many texts with bounded concurrency, skipping failures instead of
 * aborting the whole batch.
 * @returns {Promise<{vectors: (Float32Array|undefined)[], failed: number, errors: string[]}>}
 */
export async function embedBatch(settings, texts, options = {}) {
  const concurrency = Number.isSafeInteger(options.concurrency) ? options.concurrency : 2
  const vectors = new Array(texts.length)
  const errors = []
  let failed = 0
  let cursor = 0
  const workers = Array.from({ length: Math.min(concurrency, Math.max(texts.length, 1)) }, async () => {
    for (;;) {
      const index = cursor
      cursor += 1
      if (index >= texts.length) return
      try {
        vectors[index] = await embedText(settings, texts[index])
      } catch (error) {
        vectors[index] = undefined
        failed += 1
        if (errors.length < 5) errors.push(String(error?.message ?? error).slice(0, 200))
      }
    }
  })
  await Promise.all(workers)
  return { vectors, failed, errors }
}
