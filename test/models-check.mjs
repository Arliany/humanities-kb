/**
 * Model-provider checks: the multi-model contract, without waiting on a real model.
 *
 * A mock Ollama and a mock OpenAI-compatible server stand in for the real ones, so
 * the assertions are about *our* logic: chat/embedding split, request shape, JSON
 * extraction, and what the worker does with a reply it cannot trust.
 *
 *   node test/models-check.mjs [bookPath]
 */

import http from 'node:http'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

import { listOllamaModels, chatOllama, chatOpenAI, buildChat, extractJson } from '../lib/learn/providers.js'
import { openIndex } from '../lib/search/index.js'
import { importBooks } from '../lib/ingest/import.js'
import { learnChapter, pickPendingChapters } from '../lib/learn/worker.js'
import { normalizeConfig } from '../lib/core/config.js'

const bookPath = process.argv[2] ?? 'E:\\KnowledgeHub\\Culture and philosophy\\韩炳哲 倦怠社会.pdf'
const root = path.join(os.tmpdir(), `hkb-models-${Date.now().toString(36)}`)
const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

/** Start a throwaway HTTP server and return {url, close}. */
async function serve(handler) {
  const server = http.createServer(handler)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise(resolve => server.close(resolve)) }
}

async function main() {
  // 1. Ollama listing: chat vs embedding split comes from /api/show capabilities.
  const ollama = await serve((request, response) => {
    if (request.url === '/api/tags') {
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ models: [{ name: 'qwen3:8b' }, { name: 'bge-m3:latest' }, { name: 'chatty:latest' }] }))
      return
    }
    if (request.url === '/api/show') {
      let body = ''
      request.on('data', chunk => { body += chunk })
      request.on('end', () => {
        const model = JSON.parse(body).model
        // qwen3 simulates an older Ollama without `/api/show` capabilities, so the
        // name heuristic must decide; the other two expose capabilities explicitly.
        if (model === 'qwen3:8b') { response.writeHead(404).end(); return }
        const capabilities = model === 'chatty:latest' ? ['completion'] : ['embedding']
        response.writeHead(200, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({ capabilities }))
      })
      return
    }
    response.writeHead(404).end()
  })
  const models = await listOllamaModels(ollama.url)
  const byId = Object.fromEntries(models.map(model => [model.id, model]))
  check('ollama lists all models', models.length === 3, models.map(model => model.id).join(','))
  check('completion model is chat', byId['chatty:latest']?.chat === true)
  check('embedding model is not chat', byId['bge-m3:latest']?.chat === false)
  check('unknown model falls back to name heuristic', byId['qwen3:8b']?.chat === true)
  await ollama.close()

  // 2. Ollama chat request shape: format=json and think:false reach the server.
  let seen = null
  const ollamaChat = await serve((request, response) => {
    let body = ''
    request.on('data', chunk => { body += chunk })
    request.on('end', () => {
      seen = JSON.parse(body)
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ message: { content: '{"ok":true}' } }))
    })
  })
  const reply = await chatOllama({ endpoint: ollamaChat.url, model: 'qwen3:8b' }, 'hi')
  check('ollama chat returns content', extractJson(reply)?.ok === true)
  check('ollama sends format=json + think=false', seen?.format === 'json' && seen?.think === false)
  await ollamaChat.close()

  // 3. OpenAI-compatible call: bearer auth, model, and JSON mode retry on 400.
  let openaiSeen = null
  let openaiCalls = 0
  const openai = await serve((request, response) => {
    openaiCalls += 1
    let body = ''
    request.on('data', chunk => { body += chunk })
    request.on('end', () => {
      openaiSeen = { headers: request.headers, body: JSON.parse(body) }
      if (openaiCalls === 1) {
        response.writeHead(400, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({ error: 'response_format unsupported' }))
        return
      }
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ choices: [{ message: { content: '{"chapter_note":{}}' } }] }))
    })
  })
  const cloudReply = await chatOpenAI({ baseURL: openai.url, apiKey: 'test-key', model: 'deepseek-chat' }, 'hi')
  check('openai returns content', extractJson(cloudReply)?.chapter_note !== undefined)
  check('openai retries without response_format on 400', openaiCalls === 2, `${openaiCalls} calls`)
  check('openai sends bearer token', openaiSeen?.headers?.authorization === 'Bearer test-key')
  check('openai retry body has no response_format', openaiSeen?.body?.response_format === undefined && openaiSeen?.body?.model === 'deepseek-chat')
  await openai.close()

  // 3b. `jsonMode:false` must omit response_format on the FIRST request: a proxy that
  // rejects the field on a prose prompt (observed: 502 from an apaiai endpoint) must
  // not be able to break `hkb_ask`.
  let proseSeen = null
  let proseCalls = 0
  const prose = await serve((request, response) => {
    proseCalls += 1
    let body = ''
    request.on('data', chunk => { body += chunk })
    request.on('end', () => {
      proseSeen = JSON.parse(body)
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ choices: [{ message: { content: '知识边界不是自然事实。[E1]' } }] }))
    })
  })
  const proseReply = await chatOpenAI({ baseURL: prose.url, apiKey: 'test-key', model: 'gpt-5.6-sol' }, '用一句话回答', { jsonMode: false })
  check('jsonMode:false returns content', /知识边界/.test(proseReply))
  check('jsonMode:false omits response_format on the first call', proseCalls === 1 && proseSeen?.response_format === undefined, `${proseCalls} calls`)
  await prose.close()

  // 4. buildChat routes by provider and refuses unknown ones.
  check('buildChat routes ollama', typeof buildChat({ provider: 'ollama', model: 'x', endpoint: 'http://127.0.0.1:1' }) === 'function')
  let unknownRefused = false
  try {
    buildChat({ provider: 'nope' })
  } catch (error) {
    unknownRefused = /未知模型提供方/.test(String(error?.message ?? error))
  }
  check('buildChat refuses unknown provider', unknownRefused)

  // 5. Worker with a fake model: saves the note, drops the fabricated quote, tags the model.
  const index = await openIndex(root)
  const config = normalizeConfig({})
  const report = await importBooks({ root, config, index, options: { path: bookPath, discipline: 'philosophy' } })
  const bookId = (report.results ?? [])[0]?.book_id ?? index.listBooks()[0]?.book_id
  const { readChapterText } = await import('../lib/ingest/import.js')
  // Cover pages have no usable text; pick the first chapter that actually has body.
  let target
  let text
  for (const candidate of pickPendingChapters(index, 40).filter(entry => entry.book.book_id === bookId)) {
    const body = await readChapterText(root, candidate.book.book_id, candidate.chapter.chapter_id)
    if (typeof body === 'string' && body.trim().length >= 400) {
      target = candidate
      text = body
      break
    }
  }
  check('a chapter with text is available', target !== undefined, String(bookId))

  const realSnippet = String(text ?? '').split('\n').map(line => line.trim()).find(line => line.length >= 14 && line.length <= 60 && !/[，。；：、]/.test(line)) ?? String(text ?? '').trim().slice(0, 20)
  const fakeSnippet = '这句话绝不可能出现在正文里用于验证丢弃逻辑'
  const fakeChat = async () => JSON.stringify({
    chapter_note: {
      核心问题: '这一章追问虚假引文是否会被拒绝，以及保存流程是否只信任可核对的内容。',
      本章功能: '验证 worker 的引文核验、卡片落盘与模型标签三件事，不涉及真实学术内容。',
      关键论点: '只有能在正文中逐字命中的引文才会进入证据链；其余一律丢弃并记录原因。',
      概念与用法: '测试概念：用于验证拒绝逻辑的占位概念，不代表本书任何真实术语。',
      与前后的关系: '与上一章的对比在本测试中不重要，仅占位以满足六个必填小节。',
      待复核: '本卡由测试夹具生成，复核时应整卡删除，不应进入正式知识库。',
    },
    concepts: [{ title: '测试概念', 语境定义: '这是一个长度足够但内容为测试构造的概念定义，用于验证四节门槛是否生效。', 概念边界: '它与真实概念的边界在于：它只存在于测试夹具中，不应被引用到任何研究写作里。', 理论功能: '功能是检查概念卡的保存路径与长度门槛，不代表任何理论主张或学术判断。', 适用范围: '仅适用于本地回归测试环境，不适用于真实阅读流程或任何对外交付场景。' }],
    evidence: [
      { pdf_page: 4, anchor_snippet: realSnippet.slice(0, 40) },
      { pdf_page: 4, anchor_snippet: fakeSnippet },
    ],
    confidence: 'low',
    confidence_reason: '测试夹具，不代表模型判断',
  })
  const learned = await learnChapter({ root, index, config, chat: fakeChat, modelLabel: 'test:fake-model' }, target, {})
  check('worker saves chapter note', learned.status === 'ok', `${learned.status} ${(learned.errors ?? []).join(';').slice(0, 80)}`)
  check('worker drops fabricated snippet', (learned.rejected_evidence ?? []).length >= 1, JSON.stringify(learned.rejected_evidence?.[0] ?? null))
  check('worker records model label', learned.model === 'test:fake-model')
  const card = learned.cards?.find(entry => entry.type === 'chapter_note' && entry.ok)
  if (card?.item_id) {
    const stored = index.getItem(card.item_id)
    check('card tagged with model', (stored?.tags ?? []).includes('model:test:fake-model'), JSON.stringify(stored?.tags ?? []))
    const evidenceCount = (stored?.evidence ?? []).length
    check('only verified evidence kept', evidenceCount === 1, `${evidenceCount} evidence entries`)
  } else {
    check('card tagged with model', false, 'no saved card')
    check('only verified evidence kept', false, 'no saved card')
  }
  index.close?.()
}

await main()
  .catch(error => check('models suite completed', false, String(error?.stack ?? error).slice(0, 300)))
  .finally(async () => {
    await fs.rm(root, { recursive: true, force: true }).catch(() => {})
    const failed = results.filter(entry => !entry.ok)
    console.log(`\nMODELS ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
    if (failed.length > 0) process.exitCode = 1
  })
