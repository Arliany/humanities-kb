/**
 * Provider timeout checks (task §3.4).
 *
 * These use a real local HTTP server that accepts the request and never answers, so
 * the abort path is exercised for real (no mock timers). The DSH provider is tested
 * with an async-iterable stream that never yields; its `return()` must be called and
 * the error must say the request may still be running.
 *
 *   node test/model-timeout-check.mjs
 */

import http from 'node:http'

import { buildChat, dshChat } from '../lib/learn/providers.js'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

/** Server that accepts any request and never responds. */
async function hangingServer() {
  const server = http.createServer((request, response) => {
    // Hold the socket open: never call response.end().
    request.on('data', () => {})
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return { server, endpoint: `http://127.0.0.1:${port}` }
}

async function main() {
  const { server, endpoint } = await hangingServer()
  try {
    // 1. Ollama: request must abort after timeoutMs, not hang for minutes.
    const ollama = buildChat({ provider: 'ollama', endpoint, model: 'fake-embed' })
    const startedOllama = Date.now()
    let ollamaError = null
    try {
      await ollama('ping', { timeoutMs: 300 })
    } catch (error) {
      ollamaError = error
    }
    const ollamaElapsed = Date.now() - startedOllama
    check('ollama request times out', ollamaError !== null && ollamaElapsed < 3000, `${ollamaElapsed}ms`)
    check('ollama timeout is an abort, not a network error', /abort/i.test(String(ollamaError?.name ?? ollamaError?.message ?? '')), String(ollamaError?.name ?? ''))

    // 2. OpenAI-compatible: same abort path.
    const openai = buildChat({ provider: 'openai', baseURL: endpoint, apiKey: 'test-key', model: 'fake-chat' })
    const startedOpenai = Date.now()
    let openaiError = null
    try {
      await openai('ping', { timeoutMs: 300 })
    } catch (error) {
      openaiError = error
    }
    const openaiElapsed = Date.now() - startedOpenai
    check('openai-compatible request times out', openaiError !== null && openaiElapsed < 3000, `${openaiElapsed}ms`)

    // 3. DSH stream: never yields; timeout must reject and ask the iterator to close.
    let closed = false
    const hangingLlm = {
      stream: () => ({
        [Symbol.asyncIterator]() {
          return {
            next: () => new Promise(() => {}),
            return: () => {
              closed = true
              return Promise.resolve({ done: true, value: undefined })
            },
          }
        },
      }),
    }
    const dsh = dshChat({ llm: hangingLlm }, { provider: 'deepseek-account', model: 'deepseek-flash' })
    const startedDsh = Date.now()
    let dshError = null
    try {
      await dsh('ping', { timeoutMs: 300 })
    } catch (error) {
      dshError = error
    }
    const dshElapsed = Date.now() - startedDsh
    check('DSH stream times out', dshError !== null && dshElapsed < 3000, `${dshElapsed}ms`)
    check('DSH timeout closes the iterator', closed === true)
    check('DSH timeout records the hanging-request risk', dshError?.code === 'MODEL_TIMEOUT' && dshError?.request_may_still_run === true, String(dshError?.code))

    // 4. DSH honours an outer cancel signal.
    const cancelLlm = { stream: () => ({ [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}), return: () => Promise.resolve({ done: true }) }) }) }
    const dshCancel = dshChat({ llm: cancelLlm }, { provider: 'deepseek-account', model: 'deepseek-flash' })
    const controller = new AbortController()
    const pending = dshCancel('ping', { timeoutMs: 5000, signal: controller.signal })
    setTimeout(() => controller.abort(), 100).unref?.()
    let cancelError = null
    try {
      await pending
    } catch (error) {
      cancelError = error
    }
    check('DSH cancel rejects with CANCELLED', cancelError?.code === 'CANCELLED', String(cancelError?.code))
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
}

await main()
  .catch(error => check('timeout suite completed', false, String(error?.stack ?? error).slice(0, 300)))
  .finally(() => {
    const failed = results.filter(entry => !entry.ok)
    console.log(`\nMODEL-TIMEOUT ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
    if (failed.length > 0) process.exitCode = 1
  })
