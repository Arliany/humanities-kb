/**
 * Provider concurrency limit + transient-failure backoff.
 *
 * Phase 1 runs several chapters at once, which turns a single provider route into a
 * queue. This module owns that queue:
 *  - a hard cap on concurrent model calls (never "unlimited because it is faster");
 *  - retry only the transient classes (429, 5xx, network, timeout), never a user
 *    cancellation and never a content/JSON quality failure;
 *  - `Retry-After` from the provider pauses the queue instead of hammering it;
 *  - exponential backoff with jitter, bounded by a small attempt budget.
 *
 * Provider errors must carry `status` (and `retryAfterMs` when known) for the
 * classification to work; `lib/learn/providers.js` attaches them.
 *
 * @module humanities-kb/lib/learn/backpressure
 */

const TRANSIENT_NETWORK_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT'])

/**
 * Classify a model-call failure into a retry decision.
 * @param {Error & {status?: number, retryAfterMs?: number, code?: string}} error
 * @returns {{kind: string, retryable: boolean, retryAfterMs: number|null, status: number|null}}
 */
export function classifyProviderError(error) {
  const status = Number.isSafeInteger(error?.status) ? error.status : null
  const code = String(error?.code ?? '')
  const retryAfterMs = Number.isSafeInteger(error?.retryAfterMs) ? error.retryAfterMs : null
  if (code === 'CANCELLED' || error?.name === 'AbortError' || error?.name === 'TimeoutError') {
    // A user/job cancellation is terminal. A raw AbortError from a provider timeout is
    // not the same thing: providers translate their own deadlines to MODEL_TIMEOUT.
    return { kind: 'cancelled', retryable: false, retryAfterMs, status }
  }
  if (status === 429) return { kind: 'rate_limit', retryable: true, retryAfterMs, status }
  if (status !== null && status >= 500) return { kind: 'transient', retryable: true, retryAfterMs, status }
  if (status !== null) return { kind: 'client', retryable: false, retryAfterMs, status }
  if (code === 'MODEL_TIMEOUT') return { kind: 'timeout', retryable: true, retryAfterMs, status }
  if (TRANSIENT_NETWORK_CODES.has(code) || /fetch failed|network|socket hang up|ECONNRESET|ETIMEDOUT/i.test(String(error?.message ?? ''))) {
    return { kind: 'network', retryable: true, retryAfterMs, status }
  }
  if (code === 'INVALID_JSON' || code === 'INVALID_OUTPUT') return { kind: 'invalid_output', retryable: false, retryAfterMs, status }
  return { kind: 'unknown', retryable: false, retryAfterMs, status }
}

function clampInt(value, fallback, min, max) {
  return Number.isSafeInteger(value) ? Math.max(min, Math.min(max, value)) : fallback
}

/** Abort-aware sleep; rejects with a CANCELLED error so callers stop cleanly. */
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(Object.assign(new Error('任务已取消'), { code: 'CANCELLED' }))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve()
    }, Math.max(0, ms))
    const onAbort = () => {
      clearTimeout(timer)
      reject(Object.assign(new Error('任务已取消'), { code: 'CANCELLED' }))
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

function cancelledError() {
  return Object.assign(new Error('任务已取消'), { code: 'CANCELLED' })
}

/**
 * Create one limiter per provider route.
 *
 * @param {object} [options] `{ maxConcurrent, maxAttempts, baseDelayMs, maxDelayMs, jitter, onEvent, sleep }`.
 */
export function createProviderLimiter(options = {}) {
  const maxConcurrent = clampInt(options.maxConcurrent, 1, 1, 16)
  const maxAttempts = clampInt(options.maxAttempts, 2, 1, 4)
  const baseDelayMs = clampInt(options.baseDelayMs, 250, 1, 60000)
  const maxDelayMs = clampInt(options.maxDelayMs, 10000, 1, 120000)
  const jitter = typeof options.jitter === 'number' && options.jitter >= 0 && options.jitter <= 1 ? options.jitter : 0.2
  const wait = typeof options.sleep === 'function' ? options.sleep : sleep
  const onEvent = typeof options.onEvent === 'function' ? options.onEvent : () => {}

  let active = 0
  let peak = 0
  let completed = 0
  let failed = 0
  let retries = 0
  let rateLimit = 0
  let attemptsTotal = 0
  let pausedUntil = 0
  const waiters = []

  function releaseSlot() {
    active = Math.max(0, active - 1)
    const next = waiters.shift()
    if (next !== undefined) next()
  }

  async function acquireSlot(signal) {
    if (active < maxConcurrent) {
      active += 1
      if (active > peak) peak = active
      return
    }
    // Reported so the panel can say "waiting for a model slot" instead of showing an
    // unexplained gap. This wait holds no file lock and needs no cancellation path of
    // its own beyond the signal check below.
    onEvent({ type: 'slot_wait', queued: waiters.length + 1, active, max_concurrent: maxConcurrent })
    await new Promise(resolve => waiters.push(resolve))
    if (signal?.aborted === true) {
      releaseSlot()
      throw cancelledError()
    }
    active += 1
    if (active > peak) peak = active
    onEvent({ type: 'slot_acquired', active, max_concurrent: maxConcurrent })
  }

  function backoffMs(attempt) {
    const base = Math.min(maxDelayMs, baseDelayMs * 2 ** Math.max(0, attempt - 1))
    const spread = base * jitter
    return Math.round(base - spread + Math.random() * spread * 2)
  }

  async function waitForProviderWindow(signal) {
    for (;;) {
      const remaining = pausedUntil - Date.now()
      if (remaining <= 0) return
      await wait(Math.min(remaining, 250), signal)
    }
  }

  function stats() {
    return {
      max_concurrent: maxConcurrent,
      max_attempts: maxAttempts,
      active,
      peak,
      queued: waiters.length,
      completed,
      failed,
      attempts: attemptsTotal,
      retries,
      rate_limit: rateLimit,
      paused_for_ms: Math.max(0, pausedUntil - Date.now()),
    }
  }

  /**
   * Run one model call under the limiter and retry policy.
   * @param {() => Promise<T>} fn the actual call.
   * @param {object} [meta] `{ signal, label }`.
   * @template T
   */
  async function run(fn, meta = {}) {
    const signal = meta.signal
    await acquireSlot(signal)
    try {
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        if (signal?.aborted === true) throw cancelledError()
        await waitForProviderWindow(signal)
        attemptsTotal += 1
        try {
          const value = await fn()
          completed += 1
          return value
        } catch (error) {
          const classified = classifyProviderError(error)
          const isLast = attempt >= maxAttempts
          if (classified.kind === 'rate_limit') {
            rateLimit += 1
            const pause = classified.retryAfterMs ?? backoffMs(attempt)
            pausedUntil = Math.max(pausedUntil, Date.now() + pause)
            onEvent({ type: 'rate_limit', attempt, pause_ms: pause, status: classified.status, label: meta.label ?? null })
          }
          if (classified.retryable !== true || isLast) {
            failed += 1
            onEvent({ type: 'failure', attempt, kind: classified.kind, status: classified.status, label: meta.label ?? null })
            throw error
          }
          retries += 1
          const delay = classified.retryAfterMs ?? backoffMs(attempt)
          onEvent({ type: 'retry', attempt, kind: classified.kind, delay_ms: delay, status: classified.status, label: meta.label ?? null })
          await wait(delay, signal)
        }
      }
      throw Object.assign(new Error('模型调用重试预算耗尽'), { code: 'RETRY_EXHAUSTED' })
    } finally {
      releaseSlot()
    }
  }

  /** Wrap a chat function so every call goes through this limiter. */
  function wrap(chat) {
    if (typeof chat !== 'function') throw new Error('wrap() 需要 chat 函数')
    return (prompt, callOptions = {}) => run(
      () => chat(prompt, callOptions),
      { signal: callOptions.signal, label: callOptions.label ?? null },
    )
  }

  return { run, wrap, stats, classify: classifyProviderError }
}
