/**
 * Real-model check (task §7 / §8.6).
 *
 * Uses the cloud model whose key is in the Windows credential store (the panel's
 * migrated provider) to learn one chapter and answer one grounded question. This is
 * a REAL network/model call, not the fake chat used by the other machine tests.
 *
 * The DSH account route (`ctx.llm`) cannot be exercised from a standalone process;
 * that is printed as NOT RUN rather than substituted with the cloud route.
 *
 *   node test/real-model-check.mjs
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

import { openIndex } from '../lib/search/index.js'
import { rebuildIndex } from '../lib/ingest/rebuild.js'
import { ensureKb, normalizeConfig } from '../lib/core/config.js'
import { layout } from '../lib/core/paths.js'
import { ensureDir, writeJson } from '../lib/core/fsx.js'
import { submitAutoLearn } from '../lib/learn/job-runner.js'
import * as store from '../lib/learn/job-store.js'
import { askKnowledge } from '../lib/knowledge/ask.js'
import { loadSecret } from '../lib/security/credentials.js'
import { buildChat } from '../lib/learn/providers.js'

const live = 'C:/Users/lenovo/Documents/deepseek-harness/default-workspace/humanities-kb-live'
const root = path.join(os.tmpdir(), `hkb-real-${Date.now().toString(36)}`)
const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

async function main() {
  console.log('NOT RUN [DSH] ctx.llm account route (standalone process has no humanities-preset tool context)')
  let panel = {}
  try {
    panel = JSON.parse(await fs.readFile(path.join(live, 'config', 'panel.json'), 'utf8'))
  } catch {
    panel = {}
  }
  const credential = await loadSecret(live, 'cloud')
  if (credential.ok !== true || String(credential.secret).trim() === '') {
    console.log('NOT RUN [REAL] cloud model (no credential in the Windows store)')
    return
  }
  const baseURL = String(panel.cloud?.baseURL ?? 'https://api.deepseek.com')
  const model = String(panel.cloud?.model ?? 'deepseek-chat')
  console.log(`REAL provider: ${model} @ ${baseURL}`)

  const bookId = 'bk_real'
  const chapterId = 'bk_real_ch1'
  await ensureKb(root)
  await writeJson(layout(root).metadata(bookId), { book_id: bookId, title: '真实模型测试书', primary_discipline: 'philosophy', file: { source_path: 'C:/nope.pdf' } })
  await writeJson(layout(root).chapterMap(bookId), { book_id: bookId, chapters: [{ chapter_id: chapterId, ordinal: 1, title: '第一章 知识边界', level: 1, pdf_pages: [1, 3], status: 'pending' }] })
  await ensureDir(path.join(layout(root).sourceDir(bookId), 'text'))
  const body = [
    '知识边界不是自然事实，而是由制度实践与语言实践共同维持的产物。',
    '一个共同体承认哪些陈述可以被当作知识，取决于它的分类制度、教育训练与论证规范。',
    '这并不意味着知识是任意的；边界会随实践变化，但变化需要给出理由，并接受共同体的检验。',
    '当越界陈述被接纳时，通常伴随新的证据标准与新的制度安排。',
  ].join('')
  await fs.writeFile(path.join(layout(root).sourceDir(bookId), 'text', `${chapterId}.txt`), body.repeat(4), 'utf8')

  const config = normalizeConfig({})
  const index = await openIndex(root)
  await rebuildIndex({ root, index, config }, { embed: false })
  const chat = buildChat({ provider: 'openai', model, baseURL, apiKey: credential.secret, timeoutMs: 120000 })

  try {
    const started = await submitAutoLearn({ root, index, config, chat, modelLabel: `openai:${model}` }, { count: 1, ocr: false, timeoutMs: 120000 })
    check('real model job is accepted', started.accepted === true, started.job_id)
    const waited = await store.waitForJob(root, started.job_id, { timeoutMs: 180000, pollMs: 250 })
    const job = waited.job
    check('real model completes the chapter', job?.status === 'completed' && job?.done === 1, `${job?.status}/${job?.done}/${job?.failed}`)
    const cards = index.listItems({}).filter(card => card.type === 'chapter_note')
    check('real model writes a chapter card', cards.length === 1, String(cards.length))
    check('card is tagged with the real model label', (cards[0]?.tags ?? []).some(tag => String(tag).includes(`openai:${model}`)), JSON.stringify(cards[0]?.tags ?? []))
    const card = cards[0]
    const full = await (await import('../lib/knowledge/store.js')).getCard({ root, index }, card.id)
    check('card has evidence and confidence from the model', (full?.meta?.evidence?.length ?? 0) >= 1 && typeof full?.meta?.confidence === 'string', JSON.stringify(full?.meta ?? {}).slice(0, 160))

    if (cards.length === 1) {
      const asked = await askKnowledge({ root, index, config }, { question: '知识边界为什么不是自然事实？', synthesize: true, useVector: false, chat })
      check('grounded answer is produced by the real model', typeof asked.answer === 'string' && asked.answer.trim() !== '', String(asked.answer ?? '').slice(0, 120))
      check('answer cites retrieved evidence', /\[E\d+\]/.test(String(asked.answer ?? '')), String(asked.answer ?? '').slice(0, 160))
    }
  } finally {
    index.close?.()
  }
}

await main()
  .catch(error => check('real-model suite completed', false, String(error?.stack ?? error).slice(0, 500)))
  .finally(async () => {
    await fs.rm(root, { recursive: true, force: true }).catch(() => {})
    const failed = results.filter(entry => !entry.ok)
    console.log(`\nREAL-MODEL ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
    if (failed.length > 0) process.exitCode = 1
  })
