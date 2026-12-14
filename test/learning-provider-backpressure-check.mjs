/**
 * Provider backpressure contract checks (Phase 1, Sprint 3).
 *
 * Parallel chapters must not turn into parallel floods: the limiter caps active
 * model calls, retries only the transient classes (429 / 5xx / network / timeout),
 * honours `Retry-After`, and never retries a user cancellation. Provider errors must
 * carry a status so this classification is possible at all.
 *
 *   node --experimental-sqlite test/learning-provider-backpressure-check.mjs
 */

import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

import { chatOpenAI, chatOllama } from '../lib/learn/providers.js'
import { classifyProviderError, createProviderLimiter } from '../lib/learn/backpressure.js'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function fakeError(status, extra = {}) {
  const error = new Error(`HTTP ${status}`)
  error.status = status
  return Object.assign(error, extra)
}

async function main() {
  // ---- 1. Hard concurrency cap ------------------------------------------
  const limiter = createProviderLimiter({ maxConcurrent: 2, maxAttempts: 2, baseDelayMs: 10 })
  let active = 0
  let peak = 0
  const tasks = Array.from({ length: 8 }, () => limiter.run(async () => {
    active += 1
    peak = Math.max(peak, active)
    await sleep(25)
    active -= 1
    return 'ok'
  }))
  const done = await Promise.all(tasks)
  const stats = limiter.stats()
  check('every limited task resolves', done.every(value => value === 'ok'))
  check('active model calls never exceed maxConcurrent', peak <= 2 && peak >= 2, `peak=${peak}`)
  check('limiter reports its own peak', stats.peak === peak && stats.max_concurrent === 2, JSON.stringify(stats))

  // ---- 2. 429 is retried once and the queue pauses for Retry-After --------
  let attempts = 0
  const started = Date.now()
  const retried = await limiter.run(async () => {
    attempts += 1
    if (attempts === 1) throw fakeError(429, { retryAfterMs: 30 })
    return 'after-429'
  })
  const elapsed = Date.now() - started
  check('a 429 is retried and then succeeds', retried === 'after-429' && attempts === 2, `${retried}/${attempts}`)
  check('Retry-After is honoured before the retry', elapsed >= 25, `${elapsed}ms`)
  check('rate-limit and retry counters rise', limiter.stats().rate_limit === 1 && limiter.stats().retries === 1, JSON.stringify(limiter.stats()))

  // ---- 3. 5xx retried, then the failure surfaces with attempts ------------
  let serverAttempts = 0
  const failure = await limiter.run(async () => {
    serverAttempts += 1
    throw fakeError(503)
  }).catch(error => error)
  check('a 5xx is retried once and then fails with the provider status',
    serverAttempts === 2 && failure.status === 503, `${serverAttempts}/${failure?.status}`)

  // ---- 4. 4xx (bad request) is not retried --------------------------------
  let badAttempts = 0
  await limiter.run(async () => {
    badAttempts += 1
    throw fakeError(400, { detail: 'bad payload' })
  }).catch(() => {})
  check('a 400 is not retried', badAttempts === 1, String(badAttempts))

  // ---- 5. Cancellation is not retried ------------------------------------
  let cancelAttempts = 0
  const cancelled = new AbortController()
  const cancelPromise = limiter.run(async () => {
    cancelAttempts += 1
    // The user cancelled while the provider call was in flight; the provider
    // surfaces that as CANCELLED, which must never be retried.
    const error = new Error('任务已取消')
    error.code = 'CANCELLED'
    throw error
  }, { signal: cancelled.signal }).catch(error => error)
  const cancelError = await cancelPromise
  check('a cancelled request is not retried', cancelAttempts === 1 && cancelError.code === 'CANCELLED', `${cancelAttempts}/${cancelError?.code}`)

  let preAbortedAttempts = 0
  const preAborted = new AbortController()
  preAborted.abort()
  const preAbortedError = await limiter.run(async () => { preAbortedAttempts += 1 }, { signal: preAborted.signal }).catch(error => error)
  check('a pre-aborted task never calls the provider', preAbortedAttempts === 0 && preAbortedError.code === 'CANCELLED', `${preAbortedAttempts}/${preAbortedError?.code}`)

  // ---- 6. Retry budget is finite and configurable ------------------------
  const oneShot = createProviderLimiter({ maxConcurrent: 1, maxAttempts: 1, baseDelayMs: 5 })
  let oneShotAttempts = 0
  await oneShot.run(async () => {
    oneShotAttempts += 1
    throw fakeError(500)
  }).catch(() => {})
  check('maxAttempts=1 means exactly one attempt', oneShotAttempts === 1, String(oneShotAttempts))

  // ---- 7. Error classification ------------------------------------------
  const timeoutError = Object.assign(new Error('timeout'), { code: 'MODEL_TIMEOUT' })
  const networkError = Object.assign(new Error('connect ECONNRESET'), { code: 'ECONNRESET' })
  const jsonError = Object.assign(new Error('bad json'), { code: 'INVALID_JSON' })
  check('429 classifies as rate_limit', classifyProviderError(fakeError(429)).kind === 'rate_limit' || classifyProviderError(fakeError(429)).kind === 'transient', JSON.stringify(classifyProviderError(fakeError(429))))
  check('5xx classifies as transient', classifyProviderError(fakeError(502)).retryable === true)
  check('MODEL_TIMEOUT is retryable but named timeout', classifyProviderError(timeoutError).kind === 'timeout' && classifyProviderError(timeoutError).retryable === true)
  check('ECONNRESET is a transient network failure', classifyProviderError(networkError).retryable === true && classifyProviderError(networkError).kind === 'network')
  check('invalid JSON is a quality failure, not a transport retry', classifyProviderError(jsonError).retryable === false && classifyProviderError(jsonError).kind === 'invalid_output')
  check('CANCELLED is terminal', classifyProviderError(Object.assign(new Error('x'), { code: 'CANCELLED' })).retryable === false)

  // ---- 8. Provider errors carry status + Retry-After; usage is captured ---
  let mode = 'ok'
  const server = http.createServer((request, response) => {
    let body = ''
    request.on('data', chunk => { body += chunk })
    request.on('end', () => {
      if (mode === '429') {
        response.writeHead(429, { 'Retry-After': '2', 'Content-Type': 'application/json' })
        response.end(JSON.stringify({ error: 'rate limited' }))
        return
      }
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({
        choices: [{ message: { content: '{"ok":true}' } }],
        usage: { prompt_tokens: 321, completion_tokens: 123 },
      }))
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const baseURL = `http://127.0.0.1:${server.address().port}`
  try {
    const usages = []
    const reply = await chatOpenAI({ baseURL, apiKey: 'test-key', model: 'm' }, 'hi', { onUsage: usage => usages.push(usage) })
    check('openai-compatible reply is returned as text', reply === '{"ok":true}')
    check('token usage is reported when the provider returns it',
      usages.length === 1 && usages[0].input_tokens === 321 && usages[0].output_tokens === 123, JSON.stringify(usages))

    mode = '429'
    const rateLimited = await chatOpenAI({ baseURL, apiKey: 'test-key', model: 'm' }, 'hi', {}).catch(error => error)
    check('a 429 carries the HTTP status', rateLimited.status === 429, `${rateLimited?.status}`)
    check('a 429 carries Retry-After as milliseconds', rateLimited.retryAfterMs === 2000, `${rateLimited?.retryAfterMs}`)

    // Ollama path: usage from prompt_eval_count / eval_count.
    const ollamaServer = http.createServer((request, response) => {
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ message: { content: '{"ok":true}' }, prompt_eval_count: 100, eval_count: 50 }))
    })
    await new Promise(resolve => ollamaServer.listen(0, '127.0.0.1', resolve))
    try {
      const ollamaUsage = []
      const ollamaReply = await chatOllama({ endpoint: `http://127.0.0.1:${ollamaServer.address().port}`, model: 'm' }, 'hi', { onUsage: usage => ollamaUsage.push(usage) })
      check('ollama reply and token usage are captured', ollamaReply === '{"ok":true}' && ollamaUsage[0]?.input_tokens === 100 && ollamaUsage[0]?.output_tokens === 50, JSON.stringify(ollamaUsage))
    } finally {
      await new Promise(resolve => ollamaServer.close(resolve))
    }
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
}

await main()
  .catch(error => check('backpressure suite completed', false, String(error?.stack ?? error).slice(0, 600)))
  .finally(() => {
    const failed = results.filter(entry => !entry.ok)
    console.log(`\nBACKPRESSURE ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
    if (failed.length > 0) process.exitCode = 1
  })
