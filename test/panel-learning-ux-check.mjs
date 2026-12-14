/**
 * Panel learning-UX contract checks (2026-11 optimisations).
 *
 * Each check pins one user-visible promise:
 *  1. §3 has a manual stop for auto-learning (and a backend cancel route).
 *  2. "扫描待解锁" names which books the pending chapters belong to.
 *  3. OCR can run every pending chapter in one continuous pass, and the
 *     dsh-vision-router branch resolves to a plan (or an explicit local fallback).
 *  4. §3 shows a weighted completion percentage for the whole library.
 *  5. The panel says which chapters are being learned and which books are waiting.
 *  6. §1 highlights only the number of successfully uploaded books.
 *  7. §8 "任务" is natural language, not a raw job id.
 *
 *   node test/panel-learning-ux-check.mjs
 */

import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

import { ensureKb, normalizeConfig } from '../lib/core/config.js'
import { layout } from '../lib/core/paths.js'
import { writeJson } from '../lib/core/fsx.js'
import { openIndex } from '../lib/search/index.js'
import { loadChapterMap, readChapterText } from '../lib/ingest/import.js'
import { startPanelServer } from '../panel/server.mjs'
import * as store from '../lib/learn/job-store.js'
import { detectVisionRouter, resolveOcrEngine } from '../lib/ocr/engine.js'
import { buildVisionPlan, listShortChapterBooks, unlockChapterFromPages } from '../lib/ocr/unlock.js'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

async function freePort() {
  const server = http.createServer()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  await new Promise(resolve => server.close(resolve))
  return port
}

const BOOK = 'bk_ux'
const CHAPTERS = [
  { chapter_id: 'bk_ux_ch1', ordinal: 1, title: '第一章 已分析', status: 'analyzed', text_chars: 5200, pdf_pages: [2, 9] },
  { chapter_id: 'bk_ux_ch2', ordinal: 2, title: '第二章 待学', status: 'pending', text_chars: 4300, pdf_pages: [10, 18] },
  { chapter_id: 'bk_ux_ch3', ordinal: 3, title: '第三章 扫描页', status: 'pending', text_chars: 0, pdf_pages: [19, 24] },
]

async function seed(root) {
  const index = await openIndex(root)
  try {
    index.upsertBook({ book_id: BOOK, title: 'UX 校验书', primary_discipline: 'philosophy' })
    for (const chapter of CHAPTERS) index.upsertChapter(BOOK, chapter)
  } finally {
    index.close?.()
  }
}

async function main() {
  const root = path.join(os.tmpdir(), `hkb-panel-ux-${Date.now().toString(36)}`)
  await fs.rm(root, { recursive: true, force: true })
  const kb = await ensureKb(root)
  await seed(root)

  // Engine resolution is pure: drive every branch without depending on this host.
  const missing = { available: false, version: null }
  const present = { available: true, version: '3.4.0' }
  const auto = resolveOcrEngine('auto', missing)
  check('auto keeps the default local OCR', auto.engine === 'windows' && auto.mode === 'execute', JSON.stringify(auto))
  const visionMissing = resolveOcrEngine('vision', missing)
  check('vision without the plugin falls back to local OCR with a reason', visionMissing.engine === 'windows' && visionMissing.fallback === true && /未检测到/.test(visionMissing.reason), JSON.stringify(visionMissing))
  const visionPresent = resolveOcrEngine('vision', present)
  check('vision with dsh-vision-router resolves to a transcription plan', visionPresent.engine === 'vision' && visionPresent.mode === 'plan' && visionPresent.fallback === false, JSON.stringify(visionPresent))

  const detection = await detectVisionRouter({ fresh: true })
  check('detection reports a boolean and never throws without profiles', typeof detection.available === 'boolean', JSON.stringify({ available: detection.available, version: detection.version }))

  // Pending-chapter scan carries the owning book.
  const index = await openIndex(root)
  let shortBooks = []
  try {
    shortBooks = listShortChapterBooks(index, 200)
  } finally {
    index.close?.()
  }
  check('the pending scan names the book that owns the chapters', shortBooks.length === 1 && shortBooks[0].book.book_id === BOOK && shortBooks[0].chapters.length === 1 && shortBooks[0].chapters[0].chapter_id === 'bk_ux_ch3', JSON.stringify(shortBooks.map(entry => ({ book: entry.book.book_id, chapters: entry.chapters.length }))))

  // Vision plan without a local PDF must degrade to a skipped entry, not a crash.
  const planContext = await openIndex(root)
  let plan
  try {
    await writeJson(layout(root).metadata(BOOK), { book_id: BOOK, title: 'UX 校验书', file: { source_path: path.join(root, 'missing.pdf') } })
    plan = await buildVisionPlan({ root, index: planContext, config: { ocr: { unlockDpi: 300 } } }, { bookId: BOOK })
  } finally {
    planContext.close?.()
  }
  check('vision plan skips books whose PDF is not on this machine', plan.ok === true && plan.pages.length === 0 && plan.skipped.length === 1 && /PDF 不在本机/.test(plan.skipped[0].reason), JSON.stringify(plan.skipped))

  // Active job with one running chapter, so the panel can describe the queue.
  const job = (await store.createJob(root, {
    kb_id: kb.kb_id,
    request: { count: 2, modelLabel: 'test:ux', ocr: false, max_workers: 2 },
    total: 2,
    planned: [
      { book_id: BOOK, book_title: 'UX 校验书', chapter_id: 'bk_ux_ch2', chapter_title: '第二章 待学' },
      { book_id: BOOK, book_title: 'UX 校验书', chapter_id: 'bk_ux_ch3', chapter_title: '第三章 扫描页' },
    ],
    timeout_ms: 30000,
    deadline_at: new Date(Date.now() + 60000).toISOString(),
  })).job
  await store.patchChapter(root, job.job_id, 'bk_ux_ch2', {
    chapter_id: 'bk_ux_ch2', book_id: BOOK, book_title: 'UX 校验书', chapter_title: '第二章 待学', status: 'running',
  })

  const port = await freePort()
  const started = await startPanelServer({ kb: root, port, skipProcessLock: true })
  const base = `http://127.0.0.1:${started.server.address().port}`
  try {
    const status = await fetch(`${base}/api/status`).then(response => response.json())
    const counts = status.counts ?? {}
    const learning = status.learning ?? {}
    check('status lists scanned chapters with their book', Array.isArray(counts.scanned_list) && counts.scanned_list.length === 1 && counts.scanned_list[0].title === 'UX 校验书' && counts.scanned_list[0].chapters === 1, JSON.stringify(counts.scanned_list))
    check('status reports a weighted whole-library completion', learning.completion === 38, JSON.stringify({ completion: learning.completion, counts: learning.completion_counts }))
    check('status names the books waiting to be learned', (learning.waiting_books ?? []).some(book => book.title === 'UX 校验书' && book.pending === 1), JSON.stringify(learning.waiting_books))
    check('status names the chapter currently being learned', (learning.running_chapters ?? []).some(entry => entry.chapter_title === '第二章 待学'), JSON.stringify(learning.running_chapters))
    check('status names the chapters queued for this run', (learning.queued_chapters ?? []).some(entry => entry.chapter_title === '第三章 扫描页'), JSON.stringify(learning.queued_chapters))
    check('job carries per-chapter progress for the activity block', (status.job?.chapters ?? []).some(entry => entry.status === 'running'), JSON.stringify(status.job?.chapters))

    const html = await fetch(`${base}/`).then(response => response.text())
    check('§3 has a manual stop button', html.includes('id="learnStop"') && html.includes('停止学习'), 'stop button')
    check('§3 shows a completion box and the activity queue', html.includes('id="completionBox"') && html.includes('id="waitingLearn"') && html.includes('id="queuedLearn"'), 'learning blocks')
    check('OCR offers a continuous all-chapters scope', html.includes('id="ocrScope"') && html.includes('value="all"') && html.includes('一次连续跑完'), 'ocr scope')
    check('OCR offers the dsh-vision-router engine branch', html.includes('id="ocrEngine"') && html.includes('value="vision"') && html.includes('dsh-vision-router'), 'ocr engine')
    check('scan line renders the owning books', html.includes('id="scannedBooks"'), 'scanned books')
    check('upload result is a highlighted count-only banner', html.includes('id="uploadMsg" class="banner"') && html.includes('成功上传') && !html.includes("map(r => (r.title ?? r.file)"), 'upload banner')
    check('§8 任务 card is natural language', html.includes('taskText(job)') && html.includes('自动学习 · ') && html.includes('id="perfTaskNote"'), 'perf task label')
    check('§8 chapter table uses book/chapter titles and readable outcomes', html.includes('row.book_title') && html.includes('outcomeText(row.outcome)'), 'perf rows')

    // Cancel route: active job gets a durable cancel request.
    const cancelled = await fetch(`${base}/api/learn/cancel`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).then(async response => ({ status: response.status, body: await response.json() }))
    const afterCancel = await store.readJob(root, job.job_id)
    check('the stop route records a cancel request on the active job', cancelled.status === 200 && cancelled.body.ok === true && afterCancel?.cancel_requested === true, JSON.stringify({ status: cancelled.status, job: afterCancel?.status, cancel: afterCancel?.cancel_requested }))

    // A job that already ended must be reported, not silently "stopped".
    await store.updateJob(root, job.job_id, { status: 'completed', finished_at: new Date().toISOString() })
    await store.releaseActive(root, job.job_id)
    const ended = await fetch(`${base}/api/learn/cancel`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).then(async response => ({ status: response.status, body: await response.json() }))
    check('the stop route refuses an already finished job', ended.status === 409 && ended.body.ok === false, JSON.stringify({ status: ended.status, message: ended.body.message }))

    // Vision write-back: transcriptions become ordinary page artifacts + chapter text.
    const vbook = 'bk_vision'
    const vch = 'bk_vision_ch1'
    await writeJson(layout(root).metadata(vbook), { book_id: vbook, title: '视觉分支书', file: { source_path: path.join(root, 'missing.pdf') } })
    await writeJson(layout(root).chapterMap(vbook), { book_id: vbook, chapters: [{ chapter_id: vch, ordinal: 1, title: '视觉章', pdf_pages: [3, 4], status: 'pending' }] })
    const seedIndex = await openIndex(root)
    seedIndex.upsertBook({ book_id: vbook, title: '视觉分支书' })
    seedIndex.upsertChapter(vbook, { chapter_id: vch, ordinal: 1, title: '视觉章', pdf_pages: [3, 4], status: 'pending', text_chars: 0 })
    seedIndex.close?.()
    const writeIndex = await openIndex(root)
    let written
    let readBack
    let visionMap
    try {
      written = await unlockChapterFromPages(
        { root, index: writeIndex, config: normalizeConfig({}) },
        { bookId: vbook, chapterId: vch, pages: [{ page: 3, text: '字'.repeat(260) }, { page: 4, text: '句'.repeat(60) }] },
      )
      readBack = await readChapterText(root, vbook, vch)
      visionMap = await loadChapterMap(root, vbook)
    } finally {
      writeIndex.close?.()
    }
    check('vision write-back unlocks a textless chapter', written.ok === true && written.status === 'unlocked' && written.text_chars >= 200, JSON.stringify({ status: written.status, chars: written.text_chars }))
    check('vision write-back writes the chapter text file', typeof readBack === 'string' && readBack.includes('字'.repeat(50)), String(readBack ?? '').slice(0, 40))
    check('vision write-back records its engine in the chapter map', visionMap?.chapters?.[0]?.text_source === 'vision-router' && visionMap?.chapters?.[0]?.ocr?.engine === 'vision-router', JSON.stringify(visionMap?.chapters?.[0]?.ocr))
  } finally {
    await new Promise(resolve => started.server.close(resolve))
    await fs.rm(root, { recursive: true, force: true }).catch(() => {})
  }
}

await main()
  .catch(error => check('panel learning UX suite completed', false, String(error?.stack ?? error).slice(0, 700)))
  .finally(() => {
    const failed = results.filter(entry => !entry.ok)
    console.log(`\nPANEL-UX ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
    if (failed.length > 0) process.exitCode = 1
  })
