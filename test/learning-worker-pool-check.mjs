/**
 * Worker-pool contract checks (Phase 1, Sprint 3).
 *
 * The pool must keep the observed concurrency within `maxWorkers`, isolate a single
 * chapter's failure, stop claiming on cancel, and never leave background promises
 * that keep writing after the job ends.
 *
 *   node --experimental-sqlite test/learning-worker-pool-check.mjs
 */

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { openIndex } from '../lib/search/index.js'
import { rebuildIndex } from '../lib/ingest/rebuild.js'
import { ensureKb, normalizeConfig } from '../lib/core/config.js'
import { layout } from '../lib/core/paths.js'
import { ensureDir, writeJson } from '../lib/core/fsx.js'
import { submitAutoLearn, cancelAutoLearn } from '../lib/learn/job-runner.js'
import * as store from '../lib/learn/job-store.js'
import { readTraceSummary } from '../lib/learn/perf-trace.js'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const root = path.join(os.tmpdir(), `hkb-pool-${Date.now().toString(36)}`)
const bookId = 'bk_pool'
const COUNT = 9
const NOTE = {
  '核心问题': '本章讨论并行学习下的配额、领取与写入边界。',
  '本章功能': '为并发测试提供足够长的章节笔记内容，保证通过最小小节门槛。',
  '关键论点': '同一章节在同一时刻只能有一个有效租约，写入必须经由单一通道。',
  '概念与用法': '此处的「并行」仅指模型推理并发，不指知识库并发写入。',
  '与前后的关系': '承接上一章的调度讨论，并引出下一章的批处理设计。',
  '待复核': '并发测试使用假模型，所有结论仅用于机制验证。',
}
const chapters = Array.from({ length: COUNT }, (_, index) => ({
  chapter_id: `bk_pool_ch${index + 1}`,
  ordinal: index + 1,
  title: `并行第 ${index + 1} 章`,
  level: 1,
  parent_id: null,
  pdf_pages: [index * 4 + 1, index * 4 + 4],
  printed_pages: [null, null],
  status: 'pending',
}))

function replyFor(title) {
  return JSON.stringify({
    chapter_note: NOTE,
    evidence: [{ pdf_page: 1, anchor_snippet: '讨论并行与配额' }],
    confidence: 'low',
    confidence_reason: `假模型 ${title}`,
  })
}

async function main() {
  await ensureKb(root)
  await writeJson(layout(root).metadata(bookId), { book_id: bookId, title: '并发测试书', primary_discipline: 'philosophy', file: { source_path: 'C:/nope.pdf' } })
  await writeJson(layout(root).chapterMap(bookId), { book_id: bookId, chapters })
  await ensureDir(path.join(layout(root).sourceDir(bookId), 'text'))
  for (const chapter of chapters) {
    await fs.writeFile(
      path.join(layout(root).sourceDir(bookId), 'text', `${chapter.chapter_id}.txt`),
      `${chapter.title}正文：` + '讨论并行与配额，单一写入通道必须先于状态推进。'.repeat(30),
      'utf8',
    )
  }
  const config = normalizeConfig({})
  config.embedding = { ...config.embedding, model: '' }
  const index = await openIndex(root)
  await rebuildIndex({ root, index, config }, { embed: false })

  let active = 0
  let peak = 0
  let calls = 0
  let readingCalls = 0
  let nlcfCalls = 0
  const chat = async prompt => {
    active += 1
    calls += 1
    // v2.0: each chapter costs one NLCF call plus one discipline reading call. The
    // budget assertion below is about *reading* calls, which is what "no more calls
    // than claimed chapters" was always protecting.
    const isNlcf = String(prompt).includes('NLCF（自然语言理解基础层）')
    if (isNlcf) nlcfCalls += 1
    else readingCalls += 1
    peak = Math.max(peak, active)
    await sleep(120)
    active -= 1
    if (String(prompt).includes('并行第 4 章')) throw new Error('假模型在这一章故意失败')
    const title = /章节：([^\n]+)/.exec(String(prompt))?.[1] ?? 'unknown'
    return replyFor(title)
  }

  const submitted = await submitAutoLearn({ root, index, config, chat, modelLabel: 'test:pool' }, { count: 6, ocr: false, maxWorkers: 3 })
  check('job submitted with the requested concurrency', submitted.accepted === true && submitted.max_workers === 3, JSON.stringify({ max: submitted.max_workers }))
  const waited = await store.waitForJob(root, submitted.job_id, { timeoutMs: 60000, pollMs: 100 })
  check('job completes', waited.job?.status === 'completed', waited.job?.status)
  check('observed concurrency never exceeds maxWorkers', peak <= 3, `peak=${peak}`)
  check('the pool actually runs in parallel', peak >= 2, `peak=${peak}`)
  check('failed chapter is isolated, others complete',
    waited.job?.failed === 1 && (waited.job?.done ?? 0) === 5,
    JSON.stringify({ done: waited.job?.done, failed: waited.job?.failed }))
  check('no more reading calls than claimed chapters', readingCalls <= 7, `reading=${readingCalls} total=${calls}`)
  check('every attempted chapter also attempted the NLCF layer', nlcfCalls === readingCalls, `nlcf=${nlcfCalls} reading=${readingCalls}`)

  const summary = await readTraceSummary(root, submitted.job_id)
  check('trace records the configured and observed worker counts', summary?.max_workers_configured === 3 && summary?.max_workers_observed <= 3, JSON.stringify({ c: summary?.max_workers_configured, o: summary?.max_workers_observed }))

  // Cancel: slow calls, cancel while running; finished chapters survive.
  const slowChat = async prompt => {
    await sleep(300)
    const title = /章节：([^\n]+)/.exec(String(prompt))?.[1] ?? 'unknown'
    return replyFor(title)
  }
  const cancelJob = await submitAutoLearn({ root, index, config, chat: slowChat, modelLabel: 'test:pool' }, { count: 4, ocr: false, maxWorkers: 2 })
  // v2.0: a chapter needs two model calls, so wait for a real completed chapter instead
  // of a fixed sleep. The intent of the check (cancel after work started, keep finished
  // chapters) is unchanged and no longer depends on call latency.
  const deadline = Date.now() + 20000
  while (Date.now() < deadline) {
    const current = await store.readJob(root, cancelJob.job_id)
    if ((current?.done ?? 0) >= 1) break
    await sleep(100)
  }
  const cancelResult = await cancelAutoLearn(root, cancelJob.job_id)
  check('cancel request is accepted', cancelResult.ok === true, cancelResult.message)
  const afterCancel = await store.waitForJob(root, cancelJob.job_id, { timeoutMs: 30000, pollMs: 100 })
  check('cancel stops the job', afterCancel.job?.status === 'cancelled', afterCancel.job?.status)
  check('cancel keeps finished chapters', (afterCancel.job?.done ?? 0) >= 1, String(afterCancel.job?.done))
  check('cancel does not complete the whole quota', (afterCancel.job?.done ?? 0) < 4, String(afterCancel.job?.done))

  await sleep(200)
  const finalActive = await store.readActive(root)
  check('active writer marker is released after cancel', finalActive === undefined, JSON.stringify(finalActive))

  index.close?.()
  await fs.rm(root, { recursive: true, force: true }).catch(() => {})
}

await main()
  .catch(error => check('worker pool suite completed', false, String(error?.stack ?? error).slice(0, 600)))
  .finally(() => {
    const failed = results.filter(entry => !entry.ok)
    console.log(`\nWORKER-POOL ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
    if (failed.length > 0) process.exitCode = 1
  })
