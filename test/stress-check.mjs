/**
 * Stress checks (task §7, 10+ chapters / concurrency).
 *
 * Twelve chapters through one background job; then a second concurrent submission,
 * an idempotent re-run and a duplicate-card audit. Fake chat keeps it deterministic
 * and fast; this measures the job machinery, not model quality.
 *
 *   node test/stress-check.mjs
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

import { openIndex } from '../lib/search/index.js'
import { rebuildIndex } from '../lib/ingest/rebuild.js'
import { ensureKb, normalizeConfig } from '../lib/core/config.js'
import { layout } from '../lib/core/paths.js'
import { ensureDir, writeJson } from '../lib/core/fsx.js'
import { submitAutoLearn, autoLearnStatus } from '../lib/learn/job-runner.js'
import { learnChapter } from '../lib/learn/worker.js'
import * as store from '../lib/learn/job-store.js'

const root = path.join(os.tmpdir(), `hkb-stress-${Date.now().toString(36)}`)
const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const bookId = 'bk_stress'
const chapters = Array.from({ length: 12 }, (_, index) => ({
  chapter_id: `bk_stress_ch${String(index + 1).padStart(2, '0')}`,
  ordinal: index + 1,
  title: `第${index + 1}章`,
  level: 1,
  parent_id: null,
  pdf_pages: [index * 5 + 1, index * 5 + 5],
  status: 'pending',
}))

const NOTE = {
  '核心问题': '本章讨论压力测试下的知识边界问题，以及制度实践如何影响边界划定。',
  '本章功能': '为压力测试提供足够长的章节笔记，确保通过自动学习的小节检查。',
  '关键论点': '知识边界不是自然事实，而是由制度与语言实践共同维持的产物。',
  '概念与用法': '这里的知识边界指可被共同体承认的陈述范围，不等于逻辑边界。',
  '与前后的关系': '承接前章的分类讨论，并引出后章对越界实践的分析。',
  '待复核': '本章由测试假模型生成，仅用于验证任务机制与资源表现。',
}

/** Fast fake chat; `delay` simulates model latency. */
function makeChat(options = {}) {
  return async prompt => {
    if (options.delay !== undefined) await sleep(options.delay)
    if (options.before !== undefined) await options.before(prompt)
    return JSON.stringify({
      chapter_note: NOTE,
      evidence: [{ pdf_page: 1, anchor_snippet: '知识边界不是自然事实' }],
      confidence: 'low',
      confidence_reason: '压力测试假模型',
    })
  }
}

async function seed() {
  await ensureKb(root)
  await writeJson(layout(root).metadata(bookId), { book_id: bookId, title: '压力测试书', primary_discipline: 'philosophy', file: { source_path: 'C:/nope.pdf' } })
  await writeJson(layout(root).chapterMap(bookId), { book_id: bookId, chapters })
  await ensureDir(path.join(layout(root).sourceDir(bookId), 'text'))
  for (const chapter of chapters) {
    const body = `${chapter.title}正文：` + '知识边界不是自然事实，而是由制度与语言实践共同维持的产物。'.repeat(20)
    await fs.writeFile(path.join(layout(root).sourceDir(bookId), 'text', `${chapter.chapter_id}.txt`), body, 'utf8')
  }
  const config = normalizeConfig({})
  const index = await openIndex(root)
  await rebuildIndex({ root, index, config }, { embed: false })
  return { index, config }
}

async function main() {
  const { index, config } = await seed()
  const context = (chat, label = 'test:stress') => ({ root, index, config, chat, modelLabel: label })
  const heapBefore = process.memoryUsage().heapUsed

  const submitted = await submitAutoLearn(context(makeChat({ delay: 15 })), { count: 12, ocr: false, timeoutMs: 20000 })
  check('12-chapter job is accepted', submitted.accepted === true && submitted.total === 12, submitted.job_id)

  const concurrent = await submitAutoLearn(context(makeChat()), { count: 1, ocr: false })
  check('concurrent submission is refused', concurrent.accepted === false && concurrent.existing?.job_id === submitted.job_id)

  const waited = await store.waitForJob(root, submitted.job_id, { timeoutMs: 120000, pollMs: 100 })
  const job = waited.job
  check('12-chapter job completes', job?.status === 'completed', job?.status)
  check('all 12 chapters recorded as completed', job?.done === 12 && job?.failed === 0 && job?.skipped === 0, `done=${job?.done} failed=${job?.failed} skipped=${job?.skipped}`)
  check('active writer marker is released', (await store.readActive(root)) === undefined)
  check('all 12 chapters advance to analyzed', index.listChapters(bookId).filter(chapter => chapter.status === 'analyzed').length === 12)

  const cards = index.listItems({}).filter(card => card.type === 'chapter_note')
  check('exactly 12 chapter-note cards exist', cards.length === 12, String(cards.length))
  const fingerprints = cards.map(card => (card.tags ?? []).find(tag => String(tag).startsWith('fingerprint:'))).filter(Boolean)
  check('cards carry distinct fingerprints', new Set(fingerprints).size === 12, String(new Set(fingerprints).size))

  // Re-learning one finished chapter must be idempotent.
  const again = await learnChapter(context(makeChat()), { book: index.getBook(bookId), chapter: index.listChapters(bookId)[0] })
  check('re-learning a finished chapter is idempotent', again.status === 'already_learned' && index.listItems({}).filter(card => card.type === 'chapter_note').length === 12, again.status)

  // A second run over an exhausted queue must not duplicate or crash.
  const emptyRun = await submitAutoLearn(context(makeChat()), { count: 5, ocr: false })
  const emptyJob = emptyRun.accepted ? (await store.waitForJob(root, emptyRun.job_id, { timeoutMs: 30000 })).job : null
  check('run over finished queue completes without new cards', emptyJob?.status === 'completed' && index.listItems({}).filter(card => card.type === 'chapter_note').length === 12, `${emptyJob?.status}/${emptyJob?.done}`)

  // Sanity: job file stays small and the process did not balloon.
  const jobFile = path.join(root, 'learning-state', 'jobs', `${submitted.job_id}.json`)
  const jobBytes = (await fs.stat(jobFile)).size
  check('job file stays bounded', jobBytes < 256 * 1024, `${jobBytes} bytes`)
  const heapAfter = process.memoryUsage().heapUsed
  check('heap growth stays bounded', heapAfter - heapBefore < 300 * 1024 * 1024, `${Math.round((heapAfter - heapBefore) / 1024 / 1024)} MB`)

  check('status view reads the durable job', (await autoLearnStatus(root, submitted.job_id)).job?.done === 12)
  index.close?.()
}

await main()
  .catch(error => check('stress suite completed', false, String(error?.stack ?? error).slice(0, 500)))
  .finally(async () => {
    await store.recoverJobs(root).catch(() => {})
    await fs.rm(root, { recursive: true, force: true }).catch(() => {})
    const failed = results.filter(entry => !entry.ok)
    console.log(`\nSTRESS ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
    if (failed.length > 0) process.exitCode = 1
  })
