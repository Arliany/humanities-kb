/**
 * Background OCR runner for a durable `scope=all` job.
 *
 * The job walks every page of a frozen book snapshot, one page at a time:
 *
 *   claim page → OCR → persist artifact → page state → manifest checkpoint
 *              → (chapter complete) → merge body → sync status → index status
 *
 * Three properties matter and are why this is not a `for` loop in the HTTP handler:
 *
 *   - **bounded**: one page in flight (configurable 1–2), each page's image is
 *     released before the next render, temp files are the pipeline's own;
 *   - **resumable**: the manifest is written after every page, so a crash loses at
 *     most the page in flight;
 *   - **accountable**: chapters longer than 120 pages are split into segments and
 *     continued automatically in the same job, and completion is decided from the
 *     page ledger, not from "the button returned".
 *
 * @module humanities-kb/lib/ocr/runner
 */

import path from 'node:path'
import fs from 'node:fs/promises'

import { ensureDir, exists, readJson } from '../core/fsx.js'
import { layout } from '../core/paths.js'
import { openIndex } from '../search/index.js'
import { loadChapterMap } from '../ingest/import.js'
import { chapterOcrText, ocrPage } from './pipeline.js'
import { CHAPTER_PAGE_CAP, MIN_TEXT_CHARS, chapterPageRange, resolveUnlockDpi, storeChapterText } from './unlock.js'
import { defaultPageState, pageIdOf, readPageStates, writePageStates } from '../pages/state.js'
import { classifyPage } from '../pages/rules.js'
import { bookLedger, coverageLedger, renderLedgerReport } from '../pages/ledger.js'
import { invalidateLearningViews } from '../pages/view.js'
import { createDispatchState, getDispatchState, markProgress, markWaiting, persistDispatchState, updateDispatchState } from '../learn/dispatch.js'
import * as store from './job-store.js'

/** Automatic retries for a transient OCR failure (hard cap; permanent errors never retry). */
export const OCR_MAX_RETRIES = 3

/** Base delay; grows exponentially with jitter. */
const RETRY_BASE_MS = 800

/** Refuse to start a large OCR run below this much free disk space. */
export const OCR_DISK_HEADROOM_BYTES = 512 * 1024 * 1024

/** How often the job record (not the manifest) is refreshed while pages run. */
const JOB_FLUSH_EVERY_PAGES = 5

/** Characters below which a page's OCR result is reported as low quality. */
const PAGE_LOW_QUALITY_CHARS = 50

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * Classify an OCR failure into "retry a bounded number of times" or "stop".
 *
 * The pipeline collapses the PowerShell stage/code into one message, so the
 * classification is text-based but explicit; anything unrecognized is retried a
 * bounded number of times rather than declared permanent.
 *
 * @param {Error & {code?: string}} error failure.
 */
export function classifyOcrFailure(error) {
  const code = String(error?.code ?? error?.cause?.code ?? '')
  const message = String(error?.message ?? error ?? '')
  const text = `${code} ${message}`
  if (/ENOSPC|disk full|磁盘空间不足/i.test(text)) return { kind: 'disk_full', retryable: false, fatal: true, manual: true }
  // Permanent failures the user (or the installer) must resolve: permissions, a
  // missing language pack, an unsupported format. They never retry and are reported
  // as needing attention rather than as a transient error.
  if (/EACCES|EPERM|权限|缺少必要组件|不支持|language pack|语言包/i.test(text)) {
    return { kind: 'permanent_human', retryable: false, fatal: false, manual: true }
  }
  if (/ENOENT|文件损坏|页码超范围|not imported|不在本机/i.test(text)) {
    return { kind: 'permanent', retryable: false, fatal: false, manual: false }
  }
  if (/ETIMEDOUT|OCR_TIMEOUT|timeout|超时|EBUSY|EIO|EAGAIN|ESPAWN|spawn|繁忙|busy/i.test(text)) {
    return { kind: 'transient', retryable: true, fatal: false, manual: false }
  }
  return { kind: 'unknown', retryable: true, fatal: false, manual: false }
}

/** Free bytes on the volume holding `dir`, or null when the platform cannot tell. */
async function freeDiskBytes(dir) {
  try {
    const stats = await fs.statfs(dir)
    return stats.bavail * stats.bsize
  } catch {
    return null
  }
}

/**
 * Start (or resume) a durable OCR job and run it in the background.
 *
 * @param {object} context `{ root, index, config }`.
 * @param {object} options `{ scope, engine, bookIds, lang, dpi, concurrency, run }`.
 * @returns {Promise<{ok: boolean, code?: string, job_id?: string, reused?: boolean, job?: object}>}
 */
export async function startOcrJob(context, options = {}) {
  const { root, index, config } = context
  const engine = options.engine === 'vision' ? 'vision' : 'windows'
  if (engine === 'vision') {
    // The vision branch needs an agent in the loop; it is a plan, not a background
    // local job, and must not be reported as a running OCR task.
    return { ok: false, code: 'vision_plan_required', message: '视觉 OCR 需要会话内逐页转写：先生成转写计划，再由 agent 写回' }
  }
  const bookIds = Array.isArray(options.bookIds) && options.bookIds.length > 0
    ? options.bookIds.filter(id => typeof id === 'string' && id !== '')
    : index.listBooks().map(book => book.book_id)
  const created = await store.createOcrJob(root, {
    kb_id: (await readJson(layout(root).config).catch(() => undefined))?.kb_id ?? null,
    scope: options.scope,
    engine,
    lang: Array.isArray(config?.ocr?.langs) ? config.ocr.langs[0] : null,
    dpi: resolveUnlockDpi(config, options.dpi),
    book_ids: bookIds,
    kb_book_count: bookIds.length,
    privacy_ack: options.privacyAck === true,
  })
  if (!created.ok) {
    return {
      ok: false,
      code: created.code,
      message: created.code === 'duplicate'
        ? '已有相同范围的全量 OCR 任务在跑；先查看或暂停它，避免重复占用磁盘与 CPU'
        : '已有另一个 OCR 任务在跑；一次只允许一个全量任务',
      job: created.existing,
      job_id: created.existing?.ocr_job_id,
    }
  }
  const job = created.job
  if (options.run !== false) {
    // Fire and forget: the HTTP route only persists and returns the job id.
    //
    // The job outlives this call, but the caller's index belongs to the HTTP
    // request and is closed the moment the route returns. Handing that handle to
    // the background run made it fail with "database is not open" on its first
    // write, so the job never reached a terminal state. The run owns its own
    // connection instead, and the handle is released when the run settles.
    const controller = new AbortController()
    RUNNING.set(job.ocr_job_id, controller)
    const owned = await openIndex(root).catch(() => null)
    const jobContext = owned === null ? context : { ...context, index: owned }
    const release = () => {
      try { owned?.close?.() } catch { /* already closed */ }
      RUNNING.delete(job.ocr_job_id)
    }
    void runOcrJob(jobContext, job, options, controller.signal)
      .catch(async error => {
        await store.updateOcrJob(root, job.ocr_job_id, {
          status: 'failed',
          last_error: `OCR 运行异常：${String(error?.message ?? error).slice(0, 500)}`,
          finished_at: new Date().toISOString(),
        }).catch(() => {})
      })
      .finally(release)
  }
  return { ok: true, job_id: job.ocr_job_id, job, reused: false }
}

/** In-process cancel handles. */
const RUNNING = new Map()

/** Pause / resume / cancel a job; resume restarts the background runner. */
export async function controlOcrJob(context, jobId, action) {
  const result = await store.setOcrControl(context.root, jobId, action)
  if (result.ok !== true) return result
  if (action === 'cancel') {
    const controller = RUNNING.get(jobId)
    if (controller !== undefined) {
      controller.abort()
      return result
    }
    // No runner in this process will ever observe the flag: leaving the record
    // in `cancel_requested` is the "stuck forever" state the panel reports as a
    // running job. With nothing left to stop, cancel means "now cancelled".
    const finalized = await store.updateOcrJob(context.root, jobId, {
      status: 'cancelled',
      cancel_requested: true,
      finished_at: new Date().toISOString(),
      note: '任务没有正在运行的执行器，已直接置为已停止',
    })
    return { ok: true, job: finalized ?? result.job }
  }
  if (action === 'resume') {
    // Resume the *existing* job: the manifest already knows which pages succeeded.
    // Registering the controller keeps cancel able to abort a resumed run instead
    // of only flipping a flag the runner may not reach for a whole page.
    const controller = new AbortController()
    RUNNING.set(jobId, controller)
    void runOcrJob(context, result.job, {}, controller.signal)
      .catch(() => {})
      .finally(() => RUNNING.delete(jobId))
  }
  return result
}

/**
 * Summarise one job for the panel: record + page ledger + remaining pages.
 *
 * @param {string} root knowledge base root.
 * @param {object} index opened index.
 * @param {string} jobId job id.
 * @param {object} [options] `{ limit }` pages of unfinished detail to return.
 */
export async function ocrJobDetail(root, index, jobId, options = {}) {
  const job = await store.readOcrJob(root, jobId)
  if (job === undefined) return { ok: false, code: 'not_found' }
  const manifest = await store.readOcrManifest(root, jobId)
  const limit = Number.isSafeInteger(options.limit) ? Math.max(1, Math.min(200, options.limit)) : 50
  const unfinished = []
  const buckets = {}
  for (const entry of manifest.values()) {
    buckets[entry.status] = (buckets[entry.status] ?? 0) + 1
    if (['failed', 'manual_attention', 'low_quality'].includes(entry.status) && unfinished.length < limit) {
      unfinished.push({
        book_id: entry.book_id,
        page_id: entry.page_id,
        pdf_page: entry.page,
        status: entry.status,
        reason: entry.message ?? null,
        attempts: entry.attempt ?? null,
      })
    }
  }
  const snapshotBooks = Array.isArray(job.snapshot?.book_ids) ? job.snapshot.book_ids : []
  const ledger = await coverageLedger(root, index, { bookIds: snapshotBooks }).catch(() => null)
  return {
    ok: true,
    job,
    manifest_pages: manifest.size,
    manifest_buckets: buckets,
    unfinished,
    ledger,
  }
}

/**
 * Run one job to a terminal status.
 *
 * @param {object} context `{ root, index, config }`.
 * @param {object} job job record.
 * @param {object} options `{ concurrency, maxBatches }`.
 * @param {AbortSignal} [signal] cancellation.
 */
export async function runOcrJob(context, job, options = {}, signal) {
  const { root, index, config } = context
  const jobId = job.ocr_job_id
  const startedAt = new Date().toISOString()
  const snapshotBooks = Array.isArray(job.snapshot?.book_ids) && job.snapshot.book_ids.length > 0
    ? job.snapshot.book_ids
    : index.listBooks().map(book => book.book_id)
  const concurrency = Number.isSafeInteger(options.concurrency) ? Math.max(1, Math.min(2, options.concurrency)) : 1

  // Publish OCR progress the same way learning does: page/page progress, current
  // chapter, and the reason this job is idle (paused, blocked on a chapter body lock,
  // or waiting for a session agent). The panel reads this instead of inferring from
  // "running" alone.
  createDispatchState({ jobId, kbId: job.kb_id ?? null, kind: 'ocr', workersConfigured: 1 })
  const publish = (patch, extra = {}) => updateDispatchState(jobId, { current_book_id: bookCursor?.bookId ?? null, ...patch }, { root, ...extra })
  let bookCursor = null
  publish({ phase: 'starting' }, { progress: true })

  // Disk pre-flight: a big scan on a nearly full disk produces hundreds of
  // half-finished pages instead of one clear "not enough space".
  const free = await freeDiskBytes(root)
  if (free !== null && free < OCR_DISK_HEADROOM_BYTES) {
    const next = await store.updateOcrJob(root, jobId, {
      status: 'paused',
      last_error: `可用磁盘空间不足（${Math.round(free / 1024 / 1024)} MB < ${Math.round(OCR_DISK_HEADROOM_BYTES / 1024 / 1024)} MB），任务已暂停`,
      note: '清理磁盘或删除旧临时文件后可从该 job 恢复',
    })
    return { ok: false, status: 'paused', reason: 'disk_space', job: next }
  }

  // A cancel/pause issued between "job created" and this wake-up must not be
  // erased by the start transition; `beginOcrRun` decides under the job lock.
  const begin = await store.beginOcrRun(root, jobId, { started_at: job.started_at ?? startedAt, heartbeat_at: startedAt })
  if (begin.ok !== true) {
    if (begin.code === 'cancelled') {
      const next = await store.updateOcrJob(root, jobId, { status: 'cancelled', finished_at: new Date().toISOString() })
      return { ok: false, status: 'cancelled', reason: 'cancel_requested', job: next ?? begin.job }
    }
    return { ok: false, status: 'paused', reason: begin.code, job: begin.job }
  }
  let current = begin.job
  let pagesThisRun = 0
  const dpi = resolveUnlockDpi(config, job.dpi)
  const issues = { failed_pages: [], sync_failures: [], index_failures: [] }
  const totals = { pages: 0, pages_ocr_succeeded: 0, pages_low_quality: 0, pages_failed: 0, pages_manual: 0, retries: 0 }

  const shouldStop = () => signal?.aborted === true

  for (const bookId of snapshotBooks) {
    if (shouldStop()) break
    const stopped = await checkControl(root, jobId)
    if (stopped !== null) {
      return finalize({ context, jobId, snapshotBooks, totals, issues, status: stopped })
    }
    const meta = await readJson(layout(root).metadata(bookId)).catch(() => undefined)
    if (meta === undefined) {
      issues.failed_pages.push({ book_id: bookId, page: null, status: 'failed', reason: '缺少 metadata.json，无法枚举页数' })
      continue
    }
    const map = await loadChapterMap(root, bookId).catch(() => undefined)
    const chapters = Array.isArray(map?.chapters) ? map.chapters : []
    const totalPages = Number.isSafeInteger(meta.parse?.pages) ? meta.parse.pages : 0
    const emptyPages = new Set((Array.isArray(meta.parse?.ocr_pages) ? meta.parse.ocr_pages : []).map(Number))
    const states = await readPageStates(root, bookId)
    const coveredPages = new Set()

    for (const chapter of chapters) {
      if (shouldStop()) break
      const stop = await checkControl(root, jobId)
      if (stop !== null) return finalize({ context, jobId, snapshotBooks, totals, issues, status: stop })
      const range = chapterPageRange(chapter)
      if (range === null) continue
      const rangePages = []
      for (let page = range.start; page <= range.end; page += 1) rangePages.push(page)
      for (const page of rangePages) coveredPages.add(page)
      const targets = []
      for (const page of rangePages) {
        const state = states.get(pageIdOf(bookId, page)) ?? defaultPageState({ bookId, pdfPage: page })
        if (emptyPages.has(page) !== true) continue // text layer: nothing to OCR
        if (state.content_classification === 'noise_confirmed') continue
        if (state.ocr_status === 'succeeded' || state.ocr_status === 'low_quality') {
          // Already attempted; only a missing artifact makes it work again.
          if (await exists(layout(root).ocrPage(bookId, page))) continue
        }
        targets.push(page)
      }
      // 120-page segments: a chapter of 260 pages is three batches in *this same
      // job*, not three manual button clicks.
      for (let at = 0; at < targets.length; at += CHAPTER_PAGE_CAP) {
        if (shouldStop()) break
        const stop = await checkControl(root, jobId)
        if (stop !== null) return finalize({ context, jobId, snapshotBooks, totals, issues, status: stop })
        const batch = targets.slice(at, at + CHAPTER_PAGE_CAP)
        for (const page of batch) {
          if (shouldStop()) break
          const stopNow = await checkControl(root, jobId)
          if (stopNow !== null) return finalize({ context, jobId, snapshotBooks, totals, issues, status: stopNow })
          const outcome = await processPage({ context, jobId, bookId, page, dpi, chapterId: chapter.chapter_id, chapterTitle: chapter.title, bookTitle: meta.title })
          totals.pages += 1
          if (outcome.status === 'succeeded') totals.pages_ocr_succeeded += 1
          if (outcome.status === 'low_quality') totals.pages_low_quality += 1
          if (outcome.status === 'failed') totals.pages_failed += 1
          if (outcome.status === 'manual_attention') totals.pages_manual += 1
          totals.retries += outcome.retries ?? 0
          if (outcome.status === 'manual_attention' || outcome.status === 'failed') {
            issues.failed_pages.push({ book_id: bookId, page, status: outcome.status, reason: outcome.reason })
          }
          pagesThisRun += 1
          publish({
            phase: 'ocr_pages',
            current_chapter_id: chapter.chapter_id,
            current_page: page,
            pages_completed: totals.pages,
            last_page_completed_at: new Date().toISOString(),
          }, { progress: true })
          markProgress(jobId, { kind: 'page_completed', phase: 'ocr_pages' })
          if (pagesThisRun % JOB_FLUSH_EVERY_PAGES === 0) {
            current = await store.updateOcrJob(root, jobId, {
              heartbeat_at: new Date().toISOString(),
              cursor: { book_id: bookId, chapter_id: chapter.chapter_id, page },
              attempts: totals,
            })
          }
        }
        if (shouldStop()) break
      }
      // Merge whatever this chapter now has. `partial` stays true while some pages
      // have no artifact, so the chapter is never advertised as fully unlocked.
      publish({ phase: 'syncing', current_chapter_id: chapter.chapter_id })
      const sync = await syncChapter({ context, jobId, bookId, chapter, map, rangePages, engine: 'windows-ocr' })
      if (sync !== null) {
        if (sync.source_sync === 'failed') issues.sync_failures.push({ book_id: bookId, chapter_id: chapter.chapter_id, reason: sync.source_error })
        if (sync.index_status === 'failed') issues.index_failures.push({ book_id: bookId, chapter_id: chapter.chapter_id, reason: sync.index_error })
      }
    }

    // Pages outside every chapter (front matter before the detected TOC) are still
    // physical pages: OCR them so the ledger has no unexplained gap.
    const uncovered = []
    for (let page = 1; page <= totalPages; page += 1) {
      if (coveredPages.has(page)) continue
      const state = states.get(pageIdOf(bookId, page)) ?? defaultPageState({ bookId, pdfPage: page })
      if (emptyPages.has(page) !== true) continue
      if (state.content_classification === 'noise_confirmed') continue
      if (state.ocr_status === 'succeeded' || state.ocr_status === 'low_quality') {
        if (await exists(layout(root).ocrPage(bookId, page))) continue
      }
      uncovered.push(page)
    }
    for (const page of uncovered) {
      if (shouldStop()) break
      const outcome = await processPage({ context, jobId, bookId, page, dpi, chapterId: null, chapterTitle: null, bookTitle: meta.title })
      totals.pages += 1
      if (outcome.status === 'succeeded') totals.pages_ocr_succeeded += 1
      if (outcome.status === 'low_quality') totals.pages_low_quality += 1
      if (outcome.status === 'failed') totals.pages_failed += 1
      if (outcome.status === 'manual_attention') totals.pages_manual += 1
      totals.retries += outcome.retries ?? 0
      if (outcome.status === 'manual_attention' || outcome.status === 'failed') {
        issues.failed_pages.push({ book_id: bookId, page, status: outcome.status, reason: outcome.reason })
      }
    }
  }

  return finalize({ context, jobId, snapshotBooks, totals, issues, status: shouldStop() ? 'cancelled' : null })
}

/** Read the control flags; returns 'paused' / 'cancelled' / null. */
async function checkControl(root, jobId) {
  const job = await store.readOcrJob(root, jobId)
  if (job === undefined) return 'cancelled'
  if (job.cancel_requested === true) return 'cancelled'
  if (job.pause_requested === true) return 'paused'
  return null
}

/**
 * OCR one page with bounded retries and persist its state + manifest checkpoint.
 * @returns {Promise<{status: string, retries: number, reason: string|null}>}
 */
async function processPage(input) {
  const { context, jobId, bookId, page, dpi } = input
  const { root, config } = context
  // Seam for tests and for a future engine: the runner only needs "OCR this page
  // and persist its artifact", not a specific implementation.
  const pageOcr = typeof context.ocrPage === 'function' ? context.ocrPage : ocrPage
  const pageId = pageIdOf(bookId, page)
  let attempt = 0
  let retries = 0
  let lastError = null
  while (attempt < OCR_MAX_RETRIES) {
    attempt += 1
    try {
      const artifact = await pageOcr(context, { bookId, page, dpi, force: false })
      const chars = Number.isSafeInteger(artifact.char_count) ? artifact.char_count : String(artifact.original ?? '').length
      const suspect = artifact.suspect === true || chars < PAGE_LOW_QUALITY_CHARS
      const status = suspect ? 'low_quality' : 'succeeded'
      const pageText = String(artifact.corrected !== null && artifact.correction_reviewed === true ? artifact.corrected : artifact.original ?? '')
      await writePageStates(root, bookId, [{
        pdfPage: page,
        ocr_status: status,
        ocr_artifact_ref: `sources/${bookId}/ocr/page-${String(page).padStart(4, '0')}.json`,
        ocr_attempt_count: attempt,
        ocr_last_error: null,
        source_sync_status: 'pending',
      }], { actor: 'ocr-runner', source: 'rule', reason: 'OCR 完成' })
      // Local classification: only strong, explainable evidence confirms noise.
      await classifyAfterOcr({ root, bookId, page, text: pageText, artifact, chapterTitle: input.chapterTitle ?? null })
      await store.appendOcrAttempt(root, jobId, {
        book_id: bookId,
        book_title: input.bookTitle ?? null,
        chapter_id: input.chapterId ?? null,
        page,
        page_id: pageId,
        attempt,
        status,
        chars,
        suspect: suspect,
        engine: artifact.engine ?? 'windows-ocr',
        dpi: artifact.dpi ?? dpi,
        artifact_ref: `sources/${bookId}/ocr/page-${String(page).padStart(4, '0')}.json`,
      })
      return { status, retries, reason: null }
    } catch (error) {
      lastError = error
      const kind = classifyOcrFailure(error)
      if (kind.retryable !== true || attempt >= OCR_MAX_RETRIES) {
        // Permanent errors that need a human (permission, language pack, disk) are
        // reported as `manual_attention`; plain permanent failures (missing file,
        // corrupt page) stay `failed`. Exhausted retries also need a human: retrying
        // forever is how a job never ends.
        const status = kind.manual === true || kind.retryable === true ? 'manual_attention' : 'failed'
        await markFailedPage(root, bookId, pageId, page, attempt, error, status)
        await store.appendOcrAttempt(root, jobId, {
          book_id: bookId,
          page,
          page_id: pageId,
          attempt,
          status,
          stage: kind.kind,
          code: String(error?.code ?? ''),
          message: String(error?.message ?? error).slice(0, 300),
        })
        return { status, retries, reason: String(error?.message ?? error).slice(0, 300) }
      }
      retries += 1
      await sleep(RETRY_BASE_MS * 2 ** (attempt - 1) + Math.floor(Math.random() * 250))
    }
  }
  // Unreachable in normal flow (the catch always returns); kept so a future change
  // to the loop cannot silently swallow a failure.
  const status = 'manual_attention'
  await markFailedPage(root, bookId, pageId, page, attempt, lastError, status)
  await store.appendOcrAttempt(root, jobId, {
    book_id: bookId,
    page,
    page_id: pageId,
    attempt,
    status,
    message: String(lastError?.message ?? lastError ?? '未知错误').slice(0, 300),
    code: String(lastError?.code ?? ''),
  })
  return { status, retries, reason: String(lastError?.message ?? lastError ?? '').slice(0, 300) }
}

async function markFailedPage(root, bookId, pageId, page, attempt, error, status) {
  await writePageStates(root, bookId, [{
    pdfPage: page,
    ocr_status: status === 'manual_attention' ? 'manual_attention' : 'failed',
    ocr_attempt_count: attempt,
    ocr_last_error: String(error?.message ?? error ?? '').slice(0, 300),
  }], { actor: 'ocr-runner', source: 'rule', reason: 'OCR 失败' })
  return pageId
}

/** Classify a page right after its text is obtained (local rules only). */
async function classifyAfterOcr(input) {
  const { root, bookId, page, text, artifact, chapterTitle } = input
  const states = await readPageStates(root, bookId)
  const state = states.get(pageIdOf(bookId, page))
  if (state !== undefined && state.classification_source === 'user') return
  const meta = await readJson(layout(root).metadata(bookId)).catch(() => undefined)
  const decision = classifyPage({
    pdfPage: page,
    totalPages: meta?.parse?.pages ?? 0,
    text,
    hasTextLayer: false,
    ocrStatus: artifact.suspect === true ? 'low_quality' : 'succeeded',
    chapterTitle: chapterTitle ?? null,
  })
  if (decision.classification !== 'noise_confirmed' && decision.classification !== 'noise_candidate') return
  await writePageStates(root, bookId, [{
    pdfPage: page,
    content_classification: decision.classification,
    classification_reason: decision.reason,
    classification_confidence: decision.confidence,
  }], { actor: 'ocr-runner', source: 'rule', reason: decision.reason })
}

/**
 * Merge a chapter's page artifacts into its body, then update sync + index status.
 *
 * Split out because the three stages are independent: OCR success is kept even if
 * the body merge fails, and an index failure never re-runs OCR for the page.
 */
async function syncChapter(input) {
  const { context, bookId, chapter, map, rangePages, engine } = input
  const { root, index } = context
  const chapterId = chapter.chapter_id
  const artifacts = []
  const missing = []
  for (const page of rangePages) {
    const artifact = await readJson(layout(root).ocrPage(bookId, page)).catch(() => undefined)
    if (artifact === undefined) {
      missing.push(page)
      continue
    }
    artifacts.push({ page, artifact })
  }
  if (artifacts.length === 0) return null
  const joined = await chapterOcrText(root, bookId, artifacts.map(entry => entry.page))
  if (joined.text.trim() === '') return null
  const segments = []
  let offset = 0
  const parts = []
  for (const entry of artifacts) {
    const text = String(entry.artifact.correction_reviewed === true && typeof entry.artifact.corrected === 'string' ? entry.artifact.corrected : entry.artifact.original ?? '')
    if (text.trim() === '') continue
    if (parts.length > 0) offset += 2 // the '\n\n' join
    parts.push(text)
    segments.push({ pdf_page: entry.page, start: offset, end: offset + text.length })
    offset += text.length
  }
  const result = await storeChapterText(context, {
    bookId,
    chapterId,
    chapter,
    map,
    text: parts.join('\n\n'),
    pageSegments: segments,
    meta: {
      engine,
      pages: artifacts.length,
      partial: missing.length > 0,
      missing_pages: missing.slice(0, 20),
      suspect_ratio: 0,
    },
  }).catch(error => ({ bodyChars: 0, source_sync: 'failed', index_status: 'failed', source_error: String(error?.message ?? error), index_error: String(error?.message ?? error) }))

  const syncStatus = result.source_sync === 'failed' ? 'failed' : 'succeeded'
  const indexStatus = result.index_status === 'failed' ? 'failed' : 'succeeded'
  const patches = rangePages.map(page => ({
    pdfPage: page,
    source_sync_status: artifacts.some(entry => entry.page === page) ? syncStatus : 'not_required',
    index_status: artifacts.some(entry => entry.page === page) ? indexStatus : 'not_required',
    source_version: result.source_version ?? undefined,
  }))
  await writePageStates(root, bookId, patches, { actor: 'ocr-runner', source: 'rule', reason: '正文写回' })
  // A classification change invalidates the filtered learning view for this chapter.
  await invalidateLearningViews(root, bookId, chapterId).catch(() => {})
  return result
}

/**
 * Compute the final status from the page ledger, persist totals and write the report.
 */
async function finalize(input) {
  const { context, jobId, snapshotBooks, totals, issues, status } = input
  const { root, index } = context
  const job = await store.readOcrJob(root, jobId)
  if (job === undefined) return { ok: false, status: 'failed' }
  const ledger = await coverageLedger(root, index, { bookIds: snapshotBooks })
  const snapshotLedger = ledger
  const targetState = { succeeded: 0, low_quality: 0, failed: 0, pending: 0, running: 0, manual_attention: 0, skipped_reclassified: 0 }
  for (const book of snapshotLedger.per_book) {
    for (const [key, value] of Object.entries(book.target_state ?? {})) {
      if (targetState[key] !== undefined) targetState[key] += value
    }
  }
  const pending = targetState.pending + targetState.running
  const issueCount = targetState.failed + targetState.low_quality + targetState.manual_attention
    + issues.sync_failures.length + issues.index_failures.length
  let nextStatus = status
  if (nextStatus === 'cancelled') {
    nextStatus = 'cancelled'
  } else if (nextStatus === 'paused') {
    nextStatus = 'paused'
  } else if (snapshotLedger.equation_ok !== true) {
    nextStatus = 'coverage_incomplete'
  } else if (pending > 0) {
    // Still work left: the job is resumable, not complete.
    nextStatus = 'interrupted'
  } else if (issueCount > 0) {
    nextStatus = 'completed_with_issues'
  } else {
    nextStatus = 'completed'
  }

  const reportDir = path.join(layout(root).root, 'reports', 'ocr')
  await ensureDir(reportDir)
  const reportFile = path.join(reportDir, `ocr-all-${jobId}.md`)
  const report = renderLedgerReport(
    { ...snapshotLedger, target_pages_by_state: targetState },
    {
      job_id: jobId,
      status: nextStatus,
      reason: nextStatus === 'interrupted'
        ? '仍有未处理页面（可能因暂停/取消/中断），可从该任务恢复继续'
        : nextStatus === 'coverage_incomplete'
          ? '页数账本不相等或扫描快照不完整'
          : null,
      failed_pages: issues.failed_pages,
      sync_failures: issues.sync_failures,
      index_failures: issues.index_failures,
    },
  )
  await fs.writeFile(reportFile, report, 'utf8')

  const finishedAt = store.isTerminalOcrStatus(nextStatus) || ['paused', 'interrupted'].includes(nextStatus)
    ? new Date().toISOString()
    : null
  const next = await store.updateOcrJob(root, jobId, {
    status: nextStatus,
    finished_at: finishedAt,
    heartbeat_at: new Date().toISOString(),
    cursor: null,
    attempts: totals,
    totals: {
      total_pdf_pages: snapshotLedger.total_pdf_pages,
      target_pages: snapshotLedger.target_pages,
      buckets: snapshotLedger.buckets,
      target_state: targetState,
      equation_ok: snapshotLedger.equation_ok,
    },
    issues: {
      failed_pages: issues.failed_pages.slice(0, 500),
      sync_failures: issues.sync_failures.slice(0, 200),
      index_failures: issues.index_failures.slice(0, 200),
    },
    report_path: `reports/ocr/ocr-all-${jobId}.md`,
    last_error: nextStatus === 'coverage_incomplete' ? '覆盖统计不完整：页数账本不相等' : null,
  })
  // Publish the terminal/paused state before returning: an OCR job that stopped must
  // not keep reading as "running OCR" on the panel.
  updateDispatchState(jobId, {
    phase: nextStatus,
    current_page: null,
    current_chapter_id: null,
    waiting_reason: nextStatus === 'paused' ? 'none' : 'none',
    waiting_since: null,
    last_progress_at: new Date().toISOString(),
    last_progress_kind: `ocr_${nextStatus}`,
  }, { root })
  await persistDispatchState(root, getDispatchState(jobId) ?? { job_id: jobId, phase: nextStatus, updated_at: new Date().toISOString() }, { force: true }).catch(() => {})
  return { ok: nextStatus === 'completed' || nextStatus === 'completed_with_issues', status: nextStatus, job: next, ledger: snapshotLedger }
}

/** Read a job's full detail for the panel; thin wrapper for route symmetry. */
export async function ocrJobReport(root, jobId) {
  const file = path.join(layout(root).root, 'reports', 'ocr', `ocr-all-${jobId}.md`)
  return fs.readFile(file, 'utf8').catch(() => undefined)
}

/** Re-export so callers do not need `unlock.js` just for the threshold. */
export { MIN_TEXT_CHARS }
