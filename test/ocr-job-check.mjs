/**
 * Durable full-book OCR job: coverage, 120-page continuation, resume, retries.
 *
 * Uses a fake page OCR (same seam a future engine would use) so the test proves the
 * *bookkeeping* and the traversal, which is what "全部待解锁" got wrong:
 *
 *   - a 260-page chapter is three segments in one job, not three button clicks;
 *   - every physical page ends in exactly one ledger bucket and the equation holds;
 *   - a crash/pause resumes from the manifest instead of re-OCRing finished pages;
 *   - transient errors are retried a bounded number of times, permanent ones are not;
 *   - failed / low-quality / manual pages produce `completed_with_issues`, never
 *     "全部完成".
 *
 *   node test/ocr-job-check.mjs
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

import { normalizeConfig } from '../lib/core/config.js'
import { layout } from '../lib/core/paths.js'
import { ensureDir, readJson, writeJson, exists } from '../lib/core/fsx.js'
import { pageIdOf, readPageStates } from '../lib/pages/state.js'
import { bookLedger, coverageLedger, jobStatusFromLedger } from '../lib/pages/ledger.js'
import * as store from '../lib/ocr/job-store.js'
import { startOcrJob, runOcrJob, controlOcrJob } from '../lib/ocr/runner.js'

const root = path.join(os.tmpdir(), `hkb-ocr-job-${Date.now().toString(36)}`)
const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

const BOOK = 'bk_scan_a'
const CHAPTERS = [
  { chapter_id: 'ch119', title: '第一章', pdf_pages: [1, 119] },
  { chapter_id: 'ch120', title: '第二章', pdf_pages: [120, 239] },
  { chapter_id: 'ch121', title: '第三章', pdf_pages: [240, 360] },
  { chapter_id: 'ch260', title: '第四章', pdf_pages: [361, 620] },
]
const TOTAL = 620

async function seedBook(bookId = BOOK, chapters = CHAPTERS, totalPages = TOTAL) {
  const pages = []
  for (let page = 1; page <= totalPages; page += 1) pages.push(page)
  await ensureDir(path.join(layout(root).root, 'sources', bookId, 'text'))
  await writeJson(layout(root).metadata(bookId), {
    book_id: bookId,
    title: '扫描测试书',
    primary_discipline: 'philosophy',
    file: { source_path: 'C:/nonexistent.pdf' },
    parse: { pages: totalPages, ocr_pages: pages, text_pages: 0 },
  })
  await writeJson(layout(root).chapterMap(bookId), {
    book_id: bookId,
    chapters: chapters.map((chapter, index) => ({ ...chapter, ordinal: index + 1, level: 1, status: 'pending' })),
  })
}

function fakeIndex(books) {
  const chapters = new Map()
  return {
    listBooks: () => books.map(entry => ({ book_id: entry.book_id, title: entry.title })),
    listChapters: bookId => chapters.get(bookId) ?? [],
    upsertBook: () => {},
    upsertChapter: (bookId, chapter) => {
      const list = chapters.get(bookId) ?? []
      const at = list.findIndex(entry => entry.chapter_id === chapter.chapter_id)
      if (at >= 0) list[at] = { ...list[at], ...chapter }
      else list.push(chapter)
      chapters.set(bookId, list)
    },
    replaceChunks: () => {},
    flush: async () => {},
    close: () => {},
  }
}

/** Fake page OCR: persists the artifact exactly like the real pipeline does. */
function makeFakeOcr(options = {}) {
  const calls = new Map()
  let failures = options.failures ?? 0
  const ocr = async (context, request) => {
    const { bookId, page } = request
    const key = `${bookId}:${page}`
    calls.set(key, (calls.get(key) ?? 0) + 1)
    if (typeof options.onCall === 'function') await options.onCall({ bookId, page, calls: calls.get(key) })
    if (options.failPermanently?.(bookId, page) === true) {
      const error = new Error('权限不足，无法读取原始 PDF')
      error.code = 'EACCES'
      throw error
    }
    if (options.throwFor?.(bookId, page) === true && failures > 0) {
      failures -= 1
      const error = new Error('临时 I/O 失败 EBUSY')
      error.code = 'EBUSY'
      throw error
    }
    const text = options.textFor?.(bookId, page) ?? `第${page}页正文`.repeat(20)
    const artifact = {
      book_id: bookId,
      page,
      engine: 'fake-ocr',
      lang: 'zh-Hans-CN',
      dpi: 300,
      image: null,
      lines: [],
      original: text,
      char_count: text.length,
      suspect: options.suspectFor?.(bookId, page) === true,
      suspect_reasons: [],
      corrected: null,
      correction_reviewed: false,
      created_at: new Date().toISOString(),
    }
    await writeJson(layout(root).ocrPage(bookId, page), artifact)
    return artifact
  }
  ocr.calls = calls
  return ocr
}

async function main() {
  await seedBook()
  const books = [{ book_id: BOOK, title: '扫描测试书' }]
  const index = fakeIndex(books)
  const config = normalizeConfig({})
  const context = { root, index, config }

  // ---- duplicate guard -------------------------------------------------
  const first = await startOcrJob(context, { scope: 'all', run: false })
  check('首次提交返回持久化 job id', first.ok === true && typeof first.job_id === 'string', first.job_id)
  const duplicate = await startOcrJob(context, { scope: 'all', run: false })
  check('重复的 scope=all 任务被守卫拒绝并返回现有任务', duplicate.ok === false && duplicate.code === 'duplicate' && duplicate.job_id === first.job_id)

  // ---- full run: 620 pages, 260-page chapter continues automatically ---
  const fake = makeFakeOcr()
  const job = await store.readOcrJob(root, first.job_id)
  const summary = await runOcrJob({ ...context, ocrPage: fake }, job, {})
  check('全量任务完成', summary.status === 'completed', summary.status)
  check('所有目标页都产出了 OCR 产物', (await exists(layout(root).ocrPage(BOOK, 620))) && (await exists(layout(root).ocrPage(BOOK, 361))))
  check('260 页章节的后段页被处理（不是只跑前 120 页）', fake.calls.has(`${BOOK}:620`) && fake.calls.has(`${BOOK}:500`))
  check('121 页章节完全覆盖', [240, 300, 360].every(page => fake.calls.has(`${BOOK}:${page}`)))
  const manifest = await store.readOcrManifest(root, first.job_id)
  check('页级 manifest 覆盖全部 620 页', manifest.size === TOTAL, String(manifest.size))
  check('manifest 每页只有当前状态', [...manifest.values()].every(entry => entry.status === 'succeeded'))

  const meta = await readJson(layout(root).metadata(BOOK))
  const ledger = await bookLedger(root, meta)
  check('全库总页数账本相等', ledger.equation_ok && ledger.total_pdf_pages === TOTAL, JSON.stringify(ledger.buckets))
  check('OCR 成功桶等于全部页数', ledger.buckets.ocr_succeeded === TOTAL, String(ledger.buckets.ocr_succeeded))
  check('目标页账本等于目标页数', ledger.target_pages === TOTAL && ledger.target_ledger_ok)

  const finished = await store.readOcrJob(root, first.job_id)
  check('任务记录写入覆盖统计', finished.totals.total_pdf_pages === TOTAL && finished.totals.equation_ok === true)
  const report = await fs.readFile(path.join(root, 'reports', 'ocr', `ocr-all-${first.job_id}.md`), 'utf8').catch(() => '')
  check('生成全量 OCR 报告', report.includes('全库覆盖账本') && report.includes('相等'))
  const states = await readPageStates(root, BOOK)
  check('页状态记录 source_sync_status=succeeded', states.get(pageIdOf(BOOK, 500))?.source_sync_status === 'succeeded', JSON.stringify(states.get(pageIdOf(BOOK, 500))?.source_sync_status))
  check('页状态记录 index_status=succeeded', states.get(pageIdOf(BOOK, 500))?.index_status === 'succeeded')
  const mapAfter = await readJson(layout(root).chapterMap(BOOK))
  const chapter260 = mapAfter.chapters.find(entry => entry.chapter_id === 'ch260')
  check('章节写入 source_version', typeof chapter260.source_version === 'string' && chapter260.source_version.length === 64)
  check('章节写入页映射（学习视图的锚点基础）', Array.isArray(chapter260.page_text_map) && chapter260.page_text_map.length === 260)
  check('章节正文长度覆盖左右页', (await fs.readFile(path.join(layout(root).sourceDir(BOOK), 'text', 'ch260.txt'), 'utf8')).length > 260 * 20)

  // ---- second run must not re-OCR finished pages -----------------------
  const callsBefore = [...fake.calls.values()].reduce((a, b) => a + b, 0)
  const secondJob = await startOcrJob(context, { scope: 'all', run: false })
  check('全部页已有产物时新任务立刻可判定无工作', secondJob.ok === true, String(secondJob.code))
  const secondSummary = await runOcrJob({ ...context, ocrPage: fake }, secondJob.job, {})
  const callsAfter = [...fake.calls.values()].reduce((a, b) => a + b, 0)
  check('第二次任务不重复 OCR 已完成的页', callsAfter === callsBefore, `${callsBefore} → ${callsAfter}`)
  check('第二次任务无工作即完成', secondSummary.status === 'completed', secondSummary.status)

  // ---- transient retry then success ------------------------------------
  const BOOK2 = 'bk_scan_b'
  await seedBook(BOOK2, [{ chapter_id: 'b1', title: '第一章', pdf_pages: [1, 5] }], 5)
  books.push({ book_id: BOOK2, title: '重试测试书' })
  const flaky = makeFakeOcr()
  // Fail page 3 exactly twice via a counter-backed fake.
  let attemptsOnPage3 = 0
  const flakyOcr = async (ctx, request) => {
    if (request.bookId === BOOK2 && request.page === 3) {
      attemptsOnPage3 += 1
      if (attemptsOnPage3 <= 2) {
        const error = new Error('临时 I/O 失败 EBUSY')
        error.code = 'EBUSY'
        throw error
      }
    }
    return flaky(ctx, request)
  }
  const createdB = await store.createOcrJob(root, { kb_id: null, book_ids: [BOOK2], kb_book_count: 1, scope: 'all', engine: 'windows' })
  const jobB = createdB.job
  const summaryB = await runOcrJob({ ...context, ocrPage: flakyOcr }, jobB, {})
  check('暂时性错误重试后成功', summaryB.status === 'completed', summaryB.status)
  check('重试次数为 2（共 3 次尝试）', attemptsOnPage3 === 3, String(attemptsOnPage3))

  // ---- permanent failure → manual_attention, completed_with_issues ------
  const BOOK3 = 'bk_scan_c'
  await seedBook(BOOK3, [{ chapter_id: 'c1', title: '第一章', pdf_pages: [1, 4] }], 4)
  books.push({ book_id: BOOK3, title: '失败测试书' })
  // Permission denied: permanent, needs a human, never retried.
  const failOcr = makeFakeOcr({ failPermanently: (bookId, page) => bookId === BOOK3 && page === 2 })
  const createdC = await store.createOcrJob(root, { kb_id: null, book_ids: [BOOK3], kb_book_count: 1, scope: 'all', engine: 'windows' })
  const jobC = createdC.job
  const summaryC = await runOcrJob({ ...context, ocrPage: failOcr }, jobC, {})
  check('永久错误不重试', (failOcr.calls.get(`${BOOK3}:2`) ?? 0) === 1, String(failOcr.calls.get(`${BOOK3}:2`)))
  check('需要人工的永久失败页转 manual_attention', (await store.readOcrManifest(root, jobC.ocr_job_id)).get(pageIdOf(BOOK3, 2))?.status === 'manual_attention')
  check('存在失败页时任务为 completed_with_issues', summaryC.status === 'completed_with_issues', summaryC.status)
  const meta3 = await readJson(layout(root).metadata(BOOK3))
  const ledger3 = await bookLedger(root, meta3)
  check('人工处理页单独成桶', ledger3.buckets.manual_attention === 1, JSON.stringify(ledger3.buckets))
  check('其余页仍然成功', ledger3.buckets.ocr_succeeded === 3, JSON.stringify(ledger3.buckets))

  // Missing source file (ENOENT) is a plain failure, not "needs a human".
  const BOOK6 = 'bk_scan_f'
  await seedBook(BOOK6, [{ chapter_id: 'f1', title: '第一章', pdf_pages: [1, 3] }], 3)
  books.push({ book_id: BOOK6, title: '缺文件测试书' })
  const createdF = await store.createOcrJob(root, { kb_id: null, book_ids: [BOOK6], kb_book_count: 1, scope: 'all', engine: 'windows' })
  const jobF = createdF.job
  // Override the failure to be ENOENT for this book only.
  const enoentOcr = async (ctx, request) => {
    const error = new Error('原始文件不在本机')
    error.code = 'ENOENT'
    throw error
  }
  const summaryF = await runOcrJob({ ...context, ocrPage: enoentOcr }, jobF, {})
  const ledgerF = await bookLedger(root, await readJson(layout(root).metadata(BOOK6)))
  check('缺文件页记为 failed 而不是 manual_attention', ledgerF.buckets.ocr_failed === 3, JSON.stringify(ledgerF.buckets))
  check('缺文件任务仍是 completed_with_issues（不是完成）', summaryF.status === 'completed_with_issues', summaryF.status)

  // ---- pause then resume ----------------------------------------------
  const BOOK4 = 'bk_scan_d'
  await seedBook(BOOK4, [{ chapter_id: 'd1', title: '第一章', pdf_pages: [1, 20] }], 20)
  books.push({ book_id: BOOK4, title: '恢复测试书' })
  const created = await store.createOcrJob(root, { kb_id: null, book_ids: [BOOK4], kb_book_count: 1, scope: 'all', engine: 'windows' })
  const jobD = created.job
  let paused = false
  const pauseOcr = makeFakeOcr({
    onCall: async () => {
      if (paused !== true && pauseOcr.calls.size >= 8) {
        paused = true
        await store.setOcrControl(root, jobD.ocr_job_id, 'pause')
      }
    },
  })
  const pausedRun = await runOcrJob({ ...context, ocrPage: pauseOcr }, jobD, {})
  check('暂停任务停在 paused', pausedRun.status === 'paused', pausedRun.status)
  const manifestPaused = await store.readOcrManifest(root, jobD.ocr_job_id)
  const doneBeforePause = manifestPaused.size
  check('暂停时已成功页已持久化', doneBeforePause >= 8, String(doneBeforePause))
  const countsBefore = new Map(pauseOcr.calls)

  const resumed = await controlOcrJob({ ...context, ocrPage: pauseOcr }, jobD.ocr_job_id, 'resume')
  check('恢复请求成功', resumed.ok === true)
  const jobDResumed = await store.readOcrJob(root, jobD.ocr_job_id)
  const summaryD = await runOcrJob({ ...context, ocrPage: pauseOcr }, jobDResumed, {})
  check('恢复后任务完成', summaryD.status === 'completed', summaryD.status)
  const alreadyDoneReprocessed = [...countsBefore.entries()].filter(([key, count]) => (pauseOcr.calls.get(key) ?? 0) > count && manifestPaused.has(key)).length
  check('恢复不重复 OCR 已完成页', alreadyDoneReprocessed === 0, String(alreadyDoneReprocessed))
  check('恢复后 manifest 覆盖全部页', (await store.readOcrManifest(root, jobD.ocr_job_id)).size === 20)

  // ---- noise page is excluded from the coverage numerator -------------
  const BOOK5 = 'bk_scan_e'
  await seedBook(BOOK5, [{ chapter_id: 'e1', title: '封面', pdf_pages: [1, 1] }, { chapter_id: 'e2', title: '正文', pdf_pages: [2, 4] }], 4)
  books.push({ book_id: BOOK5, title: '噪音测试书' })
  const createdE = await store.createOcrJob(root, { kb_id: null, book_ids: [BOOK5], kb_book_count: 1, scope: 'all', engine: 'windows' })
  const jobE = createdE.job
  const coverOcr = makeFakeOcr({ textFor: (bookId, page) => (bookId === BOOK5 && page === 1 ? '' : `正文第${page}页`.repeat(10)) })
  const summaryE = await runOcrJob({ ...context, ocrPage: coverOcr }, jobE, {})
  const statesE = await readPageStates(root, BOOK5)
  check('封面空文本页被规则判为确认噪音', statesE.get(pageIdOf(BOOK5, 1))?.content_classification === 'noise_confirmed', statesE.get(pageIdOf(BOOK5, 1))?.classification_reason)
  const metaE = await readJson(layout(root).metadata(BOOK5))
  const ledgerE = await bookLedger(root, metaE)
  check('确认噪音页进入 noise_excluded 桶', ledgerE.buckets.noise_excluded === 1, JSON.stringify(ledgerE.buckets))
  check('噪音页不再占用 OCR 成功桶', ledgerE.buckets.ocr_succeeded === 3)
  check('噪音任务仍可完成（排除不是失败）', ['completed', 'completed_with_issues'].includes(summaryE.status), summaryE.status)

  // ---- a cancel that arrives before the runner wakes up must win --------
  // The start transition used to clear `cancel_requested`, so pressing 停止 in
  // the window between "job created" and "runner starts" was silently dropped
  // and OCR kept running. The flag now wins against a late start.
  const BOOK_RACE = 'bk_scan_race'
  await seedBook(BOOK_RACE, [{ chapter_id: 'r1', title: '第一章', pdf_pages: [1, 2] }], 2)
  const createdRace = await store.createOcrJob(root, { kb_id: null, book_ids: [BOOK_RACE], kb_book_count: 1, scope: 'all', engine: 'windows' })
  await store.setOcrControl(root, createdRace.job.ocr_job_id, 'cancel')
  let raceCalls = 0
  const raceOcr = makeFakeOcr({ onCall: () => { raceCalls += 1 } })
  const cancelledRun = await runOcrJob({ ...context, ocrPage: raceOcr }, createdRace.job, {})
  check('排队时就取消的任务不会继续 OCR', cancelledRun.status === 'cancelled' && raceCalls === 0, `${cancelledRun.status}/${raceCalls}`)
  check('排队时取消留下终态 cancelled', (await store.readOcrJob(root, createdRace.job.ocr_job_id))?.status === 'cancelled')

  // ---- ledger status decision rules -----------------------------------
  check('账本相等且无问题 → completed', jobStatusFromLedger({ ledger: { equation_ok: true }, pending: 0, running: 0, issues: 0 }) === 'completed')
  check('有失败/低质量 → completed_with_issues', jobStatusFromLedger({ ledger: { equation_ok: true }, pending: 0, running: 0, issues: 2 }) === 'completed_with_issues')
  check('仍有待处理页 → interrupted（不得标完成）', jobStatusFromLedger({ ledger: { equation_ok: true }, pending: 3, running: 0, issues: 0 }) === 'interrupted')
  check('账本不相等 → coverage_incomplete', jobStatusFromLedger({ ledger: { equation_ok: false }, pending: 0, running: 0, issues: 0 }) === 'coverage_incomplete')

  // ---- global ledger ---------------------------------------------------
  const global = await coverageLedger(root, index, { bookIds: books.map(book => book.book_id) })
  check('全库账本等式在混合场景成立', global.equation_ok === true, JSON.stringify(global.buckets))
  check('全库账本逐书明细齐全', global.per_book.length === books.length, String(global.per_book.length))
}

await main()
  .catch(error => check('ocr-job suite completed', false, String(error?.stack ?? error).slice(0, 800)))
  .finally(async () => {
    await fs.rm(root, { recursive: true, force: true }).catch(() => {})
    const failed = results.filter(entry => !entry.ok)
    console.log(`\nOCR-JOB ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
    if (failed.length > 0) process.exitCode = 1
  })
