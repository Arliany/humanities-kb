/**
 * Learning-job checks (task §3.4), all against a throwaway library.
 *
 * The model is a fake chat function, so these tests exercise the job machinery,
 * timeout/cancel handling, fingerprint idempotency and restart recovery — not model
 * quality. Every assertion reads the durable job file or the index afterwards.
 *
 *   node test/job-check.mjs
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

import { openIndex } from '../lib/search/index.js'
import { rebuildIndex } from '../lib/ingest/rebuild.js'
import { ensureKb, normalizeConfig } from '../lib/core/config.js'
import { layout } from '../lib/core/paths.js'
import { ensureDir, readJson, writeJson, writeAtomic } from '../lib/core/fsx.js'
import { submitAutoLearn, cancelAutoLearn, resumeAutoLearn, autoLearnStatus } from '../lib/learn/job-runner.js'
import * as store from '../lib/learn/job-store.js'
import { learnChapter } from '../lib/learn/worker.js'

const root = path.join(os.tmpdir(), `hkb-job-${Date.now().toString(36)}`)
const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const bookId = 'bk_job'
const chapters = ['ch1', 'ch2', 'ch3', 'ch4'].map((id, index) => ({
  chapter_id: `bk_job_${id}`,
  ordinal: index + 1,
  title: `第${['一', '二', '三', '四'][index]}章`,
  level: 1,
  parent_id: null,
  pdf_pages: [index * 10 + 1, index * 10 + 10],
  printed_pages: [null, null],
  status: 'pending',
}))

const NOTE = {
  '核心问题': '本章讨论知识边界如何被划定，以及边界变化带来的理论后果。',
  '本章功能': '为后续章节提供概念框架，并交代与前一章论证的衔接关系。',
  '关键论点': '知识边界不是自然事实，而是由制度与语言实践共同维持的产物。',
  '概念与用法': '「知识边界」在此指可被共同体承认的陈述范围，不等于逻辑边界。',
  '与前后的关系': '承接前章对分类的讨论，并引出后章对越界实践的分析。',
  '待复核': '本次测试使用假模型，所有结论仅用于验证任务机制。',
}

/** Fake chat: valid JSON, with hooks for failure and slowness. */
function makeChat(options = {}) {
  return async (prompt, callOptions = {}) => {
    if (options.delay !== undefined) await sleep(options.delay)
    if (options.hang === true) {
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 5000)
        timer.unref?.()
      })
    }
    if (options.failOn !== undefined && String(prompt).includes(options.failOn)) return '这不是 JSON'
    if (callOptions.signal?.aborted === true) {
      const error = new Error('已取消')
      error.code = 'CANCELLED'
      throw error
    }
    return JSON.stringify({
      chapter_note: NOTE,
      evidence: [{ pdf_page: 1, anchor_snippet: '讨论知识边界与制度实践' }],
      confidence: 'low',
      confidence_reason: '测试假模型',
    })
  }
}

async function seed() {
  await ensureKb(root)
  await writeJson(layout(root).metadata(bookId), { book_id: bookId, title: '任务测试书', primary_discipline: 'philosophy', file: { source_path: 'C:/nope.pdf' } })
  await writeJson(layout(root).chapterMap(bookId), { book_id: bookId, chapters })
  await ensureDir(path.join(layout(root).sourceDir(bookId), 'text'))
  for (const chapter of chapters) {
    const body = `${chapter.title}正文：` + '人文社科测试文本，讨论知识边界与制度实践。'.repeat(40)
    await fs.writeFile(path.join(layout(root).sourceDir(bookId), 'text', `${chapter.chapter_id}.txt`), body, 'utf8')
  }
  const config = normalizeConfig({})
  const index = await openIndex(root)
  await rebuildIndex({ root, index, config }, { embed: false })
  return { index, config }
}

async function waitDone(jobId, timeoutMs = 30000) {
  const waited = await store.waitForJob(root, jobId, { timeoutMs, pollMs: 100 })
  return waited.job
}

async function main() {
  const { index, config } = await seed()
  await store.recoverJobs(root)
  const context = (chat, modelLabel = 'test:fake') => ({ root, index, config, chat, modelLabel })

  // 1. Submit returns immediately with a job id; the work happens in the background.
  const first = await submitAutoLearn(context(makeChat({ delay: 20 })), { count: 2, ocr: false })
  check('submit returns accepted + job_id', first.ok === true && first.accepted === true && typeof first.job_id === 'string', first.job_id)
  check('submit reports kb_id and planned chapters', first.kb_id === (await readJson(layout(root).config)).kb_id && first.total === 2 && first.planned.length === 2)

  // 2. A second submission while one runs is refused, not queued.
  const second = await submitAutoLearn(context(makeChat()), { count: 1, ocr: false })
  check('concurrent submit returns the existing job', second.accepted === false && second.existing?.job_id === first.job_id)

  const done = await waitDone(first.job_id)
  check('job completes', done?.status === 'completed', done?.status)
  check('job counts completed chapters', done?.done === 2 && done?.failed === 0, JSON.stringify({ done: done?.done, failed: done?.failed }))
  check('active marker is released', (await store.readActive(root)) === undefined)
  const analyzed = index.listBooks().length > 0
  check('chapters advance to analyzed', analyzed && index.listChapters(bookId).filter(chapter => chapter.status === 'analyzed').length === 2)
  const cards = index.listItems({}).filter(card => card.type === 'chapter_note')
  check('cards carry the fingerprint tag', cards.length === 2 && cards.every(card => (card.tags ?? []).some(tag => String(tag).startsWith('fingerprint:'))), String(cards.length))

  // 3. Idempotency: re-learning the same chapter does not create a duplicate.
  const target = { book: index.getBook(bookId), chapter: index.listChapters(bookId)[0] }
  const again = await learnChapter(context(makeChat()), target, { ocr: false })
  check('repeat learning is idempotent', again.status === 'already_learned' && index.listItems({}).filter(card => card.type === 'chapter_note').length === 2, again.status)

  // 4. Per-chapter failure does not advance that chapter and does not fail the job.
  //    ch1/ch2 are already analyzed, so the next pending chapter is 第三章.
  const failing = await submitAutoLearn(context(makeChat({ failOn: '第三章' })), { count: 2, ocr: false })
  check('failing job is accepted', failing.accepted === true, JSON.stringify(failing).slice(0, 120))
  const failedJob = await waitDone(failing.job_id)
  const failedChapter = failedJob?.chapters?.find(entry => entry.chapter_id === chapters[2].chapter_id)
  check('failed chapter is recorded, not marked complete', failedJob?.status === 'completed' && failedJob.failed === 1 && failedChapter?.status === 'failed', `${failedJob?.status}/${failedJob?.failed}/${failedChapter?.status}`)
  check('failed chapter stays pending in the index', index.listChapters(bookId).find(chapter => chapter.chapter_id === chapters[2].chapter_id)?.status === 'pending')

  // 5. Timeout: a hanging model call fails the chapter with the risk recorded.
  const timeoutJob = await submitAutoLearn(context(makeChat({ hang: true })), { count: 1, ocr: false, timeoutMs: 200 })
  check('timeout job is accepted', timeoutJob.accepted === true)
  const timedOut = await waitDone(timeoutJob.job_id, 20000)
  const timeoutChapter = timedOut?.chapters?.find(entry => entry.status === 'failed')
  check('model timeout fails the chapter', timedOut?.status === 'completed' && timeoutChapter !== undefined, JSON.stringify(timedOut?.chapters?.map(entry => entry.status)))
  check('timeout records that the request may still run', /超时/.test(String(timeoutChapter?.error ?? '')), String(timeoutChapter?.error ?? '').slice(0, 80))

  // 6. Cancellation keeps finished chapters and stops before the next one.
  // Six chapters (not three) keep the cancel window open under the Phase-1 worker
  // pool: four chapters finish in the first wave, the remaining two are still in
  // flight when the cancel arrives.
  const cancelJob = await submitAutoLearn(context(makeChat({ delay: 500 })), { count: 6, ocr: false })
  check('cancel job is accepted', cancelJob.accepted === true, JSON.stringify(cancelJob).slice(0, 120))
  // v2.0: one chapter costs an NLCF call plus a reading call, so wait for a finished
  // chapter rather than guessing a fixed delay. The assertion below still requires that
  // finished chapters survive and the rest stop.
  const cancelDeadline = Date.now() + 25000
  while (Date.now() < cancelDeadline) {
    const current = await store.readJob(root, cancelJob.job_id)
    if ((current?.done ?? 0) >= 1) break
    await sleep(100)
  }
  const cancelled = await cancelAutoLearn(root, cancelJob.job_id)
  check('cancel request is accepted', cancelled.ok === true, cancelled.message)
  const afterCancel = await waitDone(cancelJob.job_id, 20000)
  check('cancelled job stops', afterCancel?.status === 'cancelled', afterCancel?.status)
  check('cancelled job keeps completed chapters', (afterCancel?.done ?? 0) >= 1, String(afterCancel?.done))

  // 7. Restart recovery: a job whose writer is gone becomes interrupted and resumable.
  const syntheticId = 'job_recovery_test'
  await store.createJob(root, { kb_id: 'kb_job_test', request: { count: 1, modelLabel: 'test:fake', ocr: false }, total: 1, planned: [], timeout_ms: 5000, deadline_at: new Date(Date.now() + 60000).toISOString() })
  const currentActive = await store.readActive(root)
  const jobId = currentActive.job_id
  await store.updateJob(root, jobId, { status: 'running', pid: 999999, host: 'dead-host', heartbeat_at: new Date(Date.now() - 600000).toISOString(), chapters: [] })
  const interrupted = await store.recoverJobs(root)
  const recovered = interrupted.find(job => job.job_id === jobId)
  check('restart marks unfinished job interrupted', recovered?.status === 'interrupted' && recovered.needs_recovery === true)
  const resumed = await resumeAutoLearn(context(makeChat()), jobId)
  check('interrupted job can be resumed', resumed.ok === true && resumed.accepted === true)
  const resumedDone = await waitDone(jobId, 30000)
  check('resumed job completes', resumedDone?.status === 'completed', resumedDone?.status)

  // 8. Status view is the durable record, not memory.
  const status = await autoLearnStatus(root, jobId)
  check('status reads the durable job', status.job?.job_id === jobId && status.job?.status === 'completed')

  // 9. List survives a fresh read (no process cache).
  const listed = await store.listJobs(root)
  check('jobs are listed from disk', listed.some(job => job.job_id === jobId))

  index.close?.()
}

await main()
  .catch(error => check('job suite completed', false, String(error?.stack ?? error).slice(0, 500)))
  .finally(async () => {
    await store.recoverJobs(root).catch(() => {})
    await fs.rm(root, { recursive: true, force: true }).catch(() => {})
    const failed = results.filter(entry => !entry.ok)
    console.log(`\nJOB ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
    if (failed.length > 0) process.exitCode = 1
  })
