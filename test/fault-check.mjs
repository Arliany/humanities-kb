/**
 * Fault injection (task §7): crash a learning job mid-run, recover it, and prove
 * that a chapter whose card was already written is not duplicated on resume.
 *
 * The "crash" is a real process kill: a child runs the job, the parent kills it once
 * a chapter checkpoint is visible, then recovery runs in the parent.
 *
 *   node test/fault-check.mjs
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { spawn } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { openIndex } from '../lib/search/index.js'
import { rebuildIndex } from '../lib/ingest/rebuild.js'
import { ensureKb, normalizeConfig } from '../lib/core/config.js'
import { layout } from '../lib/core/paths.js'
import { ensureDir, writeJson, readJson } from '../lib/core/fsx.js'
import { resumeAutoLearn } from '../lib/learn/job-runner.js'
import { learnChapter } from '../lib/learn/worker.js'
import * as store from '../lib/learn/job-store.js'

const base = path.join(os.tmpdir(), `hkb-fault-${Date.now().toString(36)}`)
const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const bookId = 'bk_fault'
const chapters = Array.from({ length: 7 }, (_, index) => ({
  chapter_id: `bk_fault_ch${index + 1}`,
  ordinal: index + 1,
  title: `第${index + 1}章`,
  level: 1,
  parent_id: null,
  pdf_pages: [index * 5 + 1, index * 5 + 5],
  status: 'pending',
}))
const NOTE = {
  '核心问题': '本章讨论故障注入下的学习检查点，以及恢复后是否重复写入卡片。',
  '本章功能': '为崩溃恢复测试提供足够长的章节笔记，确保通过小节检查。',
  '关键论点': '检查点必须先于状态推进，恢复必须依赖指纹而不是时间。',
  '概念与用法': '这里的指纹指知识库、书、章、正文、协议与模型的组合哈希。',
  '与前后的关系': '承接前一章的任务机制，并引出后一章的恢复策略。',
  '待复核': '本章由故障注入测试的假模型生成，仅用于机制验证。',
}
const fakeReply = () => JSON.stringify({
  chapter_note: NOTE,
  evidence: [{ pdf_page: 1, anchor_snippet: '检查点必须先于状态推进' }],
  confidence: 'low',
  confidence_reason: '故障注入假模型',
})

async function seed() {
  await ensureKb(base)
  await writeJson(layout(base).metadata(bookId), { book_id: bookId, title: '故障测试书', primary_discipline: 'philosophy', file: { source_path: 'C:/nope.pdf' } })
  await writeJson(layout(base).chapterMap(bookId), { book_id: bookId, chapters })
  await ensureDir(path.join(layout(base).sourceDir(bookId), 'text'))
  for (const chapter of chapters) {
    await fs.writeFile(path.join(layout(base).sourceDir(bookId), 'text', `${chapter.chapter_id}.txt`), `${chapter.title}正文：` + '检查点必须先于状态推进，恢复必须依赖指纹。'.repeat(25), 'utf8')
  }
  const config = normalizeConfig({})
  const index = await openIndex(base)
  await rebuildIndex({ root: base, index, config }, { embed: false })
  return { index, config }
}

async function main() {
  const { index, config } = await seed()
  const jobRunnerUrl = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'learn', 'job-runner.js')).href
  const childScript = path.join(base, 'run-job.mjs')
  const marker = path.join(base, 'job-ready.json')
  await fs.writeFile(childScript, [
    `import fs from 'node:fs/promises'`,
    `import { submitAutoLearn } from ${JSON.stringify(jobRunnerUrl)}`,
    `const chat = async () => { await new Promise(r => setTimeout(r, 400)); return JSON.stringify(${JSON.stringify({ chapter_note: NOTE, evidence: [{ pdf_page: 1, anchor_snippet: '检查点必须先于状态推进' }], confidence: 'low', confidence_reason: 'child' })}) }`,
    `const submitted = await submitAutoLearn({ root: process.env.FAULT_ROOT, config: ${JSON.stringify(config)}, chat, modelLabel: 'test:child' }, { count: 5, ocr: false, timeoutMs: 60000 })`,
    `await fs.writeFile(process.env.FAULT_READY, JSON.stringify({ job_id: submitted.job_id, accepted: submitted.accepted }))`,
    `setTimeout(() => {}, 120000)`,
  ].join('\n'), 'utf8')

  const child = spawn(process.execPath, [childScript], { env: { ...process.env, FAULT_ROOT: base, FAULT_READY: marker }, stdio: 'ignore' })
  for (let i = 0; i < 100; i += 1) {
    if (await fs.stat(marker).then(() => true).catch(() => false)) break
    await sleep(100)
  }
  const ready = JSON.parse(await fs.readFile(marker, 'utf8'))
  check('child submits the job', ready.accepted === true, ready.job_id)

  // Wait for at least one completed chapter checkpoint, then kill the writer.
  let beforeCrash = null
  for (let i = 0; i < 100; i += 1) {
    beforeCrash = await store.readJob(base, ready.job_id)
    if ((beforeCrash?.done ?? 0) >= 1) break
    await sleep(100)
  }
  check('at least one chapter checkpoint is durable before the crash', (beforeCrash?.done ?? 0) >= 1, `done=${beforeCrash?.done}`)
  child.kill()
  await new Promise(resolve => child.once('exit', resolve))

  const interrupted = await store.recoverJobs(base)
  const crashed = await store.readJob(base, ready.job_id)
  check('restart marks the job interrupted', crashed?.status === 'interrupted' && crashed?.needs_recovery === true, crashed?.status)
  check('completed chapters survive the crash', (crashed?.done ?? 0) >= 1, `done=${crashed?.done}`)

  const resumed = await resumeAutoLearn({ root: base, config, chat: async () => fakeReply(), modelLabel: 'test:parent' }, ready.job_id)
  check('interrupted job is resumable', resumed.ok === true && resumed.accepted === true)
  const waited = await store.waitForJob(base, ready.job_id, { timeoutMs: 60000, pollMs: 100 })
  check('resumed job completes', waited.job?.status === 'completed', waited.job?.status)
  check('all five chapters are analyzed exactly once', (waited.job?.done ?? 0) === 5 && index.listChapters(bookId).filter(chapter => chapter.status === 'analyzed').length === 5)
  const cardsAfterResume = index.listItems({}).filter(card => card.type === 'chapter_note')
  check('cards are not duplicated by the crash/resume', cardsAfterResume.length === 5, String(cardsAfterResume.length))

  // Crash between "card saved" and "chapter advanced": the fingerprint must prevent
  // a second card when the chapter is retried.
  const chapter6 = index.listChapters(bookId).find(chapter => chapter.chapter_id === chapters[5].chapter_id)
  const direct = await learnChapter({ root: base, index, config, chat: async () => fakeReply(), modelLabel: 'test:parent' }, { book: index.getBook(bookId), chapter: chapter6 })
  check('direct learn writes the sixth card', direct.status === 'ok' && index.listItems({}).filter(card => card.type === 'chapter_note').length === 6, `${direct.status} / ${JSON.stringify(direct.reason ?? direct.log?.reason ?? '')} / cards=${index.listItems({}).filter(card => card.type === 'chapter_note').length}`)
  // Roll the chapter back to pending as if the crash happened after the card write.
  const map = await readJson(layout(base).chapterMap(bookId))
  map.chapters[5].status = 'pending'
  await writeJson(layout(base).chapterMap(bookId), map)
  index.upsertChapter(bookId, { ...map.chapters[5], text_chars: 700 })
  const synthetic = await store.createJob(base, { kb_id: 'kb_fault', request: { count: 1, modelLabel: 'test:parent', ocr: false }, total: 1, planned: [], timeout_ms: 30000 })
  await store.updateJob(base, synthetic.job.job_id, { status: 'interrupted', needs_recovery: true, finished_at: new Date().toISOString() })
  const retry = await resumeAutoLearn({ root: base, config, chat: async () => fakeReply(), modelLabel: 'test:parent' }, synthetic.job.job_id)
  check('retry job is accepted', retry.ok === true)
  const retried = await store.waitForJob(base, synthetic.job.job_id, { timeoutMs: 30000, pollMs: 100 })
  const cardsAfterRetry = index.listItems({}).filter(card => card.type === 'chapter_note')
  check('fingerprint prevents a duplicate card after a card-saved/status-lost crash', cardsAfterRetry.length === 6 && retried.job?.status === 'completed', `${cardsAfterRetry.length}/${retried.job?.status}`)
  check('chapter is advanced after the idempotent retry', index.listChapters(bookId).find(chapter => chapter.chapter_id === chapters[5].chapter_id)?.status === 'analyzed')

  index.close?.()
}

await main()
  .catch(error => check('fault suite completed', false, String(error?.stack ?? error).slice(0, 500)))
  .finally(async () => {
    await store.recoverJobs(base).catch(() => {})
    await fs.rm(base, { recursive: true, force: true }).catch(() => {})
    const failed = results.filter(entry => !entry.ok)
    console.log(`\nFAULT ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
    if (failed.length > 0) process.exitCode = 1
  })
