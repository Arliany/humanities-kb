/**
 * Chapter-level OCR unlock.
 *
 * A scanned book imports fine but its chapters carry no text, so the learning
 * worker skips them forever. This module turns a chapter into readable text first:
 * render the chapter's PDF pages, run Windows OCR, join the pages, write the text
 * file, and re-index that chapter (chunks + embeddings).
 *
 * Two engines share the same bookkeeping:
 *   - local: Windows OCR (the default; no network);
 *   - vision: the caller supplies per-page transcriptions (the agent session uses
 *     dsh-vision-router's `vision_ocr`), and this module writes them exactly as if
 *     they had come from the local engine.
 *
 * Quality is recorded rather than assumed: the artifact score of every page is
 * summarised into `suspect_ratio`, and a chapter that still yields too little text
 * is reported as low-quality instead of being handed to the learner as if it were
 * clean.
 *
 * @module humanities-kb/lib/ocr/unlock
 */

import path from 'node:path'

import { ensureDir, exists, readJson, writeJson } from '../core/fsx.js'
import { layout } from '../core/paths.js'
import { chunkText, loadBook, loadChapterMap, readChapterText } from '../ingest/import.js'
import { chapterOcrText, ocrPage, scoreOcrPage } from './pipeline.js'
import { specFingerprint } from '../search/embedding-profile.js'
import { withChapterSourceLock, writeChapterBody } from '../learn/source-version.js'
import { recheckBookStructure } from '../ingest/structure-recheck.js'
import { pageIdOf, readPageStates, writePageStates } from '../pages/state.js'
import { invalidateLearningViews } from '../pages/view.js'
import { invalidateOcrTargetCache, scanOcrTargets } from './targets.js'

/** Same threshold the learning worker uses to decide a chapter has body text. */
export const MIN_TEXT_CHARS = 200

/** Per-call page cap for one chapter (a very long chapter can be resumed). */
export const CHAPTER_PAGE_CAP = 120

/** Where the vision branch keeps rendered page images and its plan file. */
export function visionImageDir(root, bookId) {
  return path.join(layout(root).sourceDir(bookId), 'ocr', 'vision')
}

export function visionPlanFile(root) {
  return path.join(layout(root).root, 'ocr', 'vision-plan.json')
}

/**
 * Effective chapter-OCR dpi: per-call override, then normalized config, then 300.
 * Exported so tests can prove `ocr.unlockDpi` reaches the renderer.
 * @param {object} config normalized plugin config.
 * @param {number} [override] explicit request value.
 */
export function resolveUnlockDpi(config, override) {
  if (Number.isSafeInteger(override)) return override
  const configured = config?.ocr?.unlockDpi
  return Number.isSafeInteger(configured) ? configured : 300
}

/**
 * Number of pages in a chapter, from its `pdf_pages: [start, end]` range.
 * @param {object} chapter chapter-map entry.
 * @returns {{start: number, end: number} | null}
 */
export function chapterPageRange(chapter) {
  const pages = Array.isArray(chapter?.pdf_pages) ? chapter.pdf_pages : null
  if (pages === null) return null
  const start = Number.isSafeInteger(pages[0]) && pages[0] > 0 ? pages[0] : null
  const end = Number.isSafeInteger(pages[1]) && pages[1] >= (start ?? 1) ? pages[1] : start
  if (start === null) return null
  return { start, end: end ?? start }
}

/** Every page number of a range, clamped to `cap` pages. */
export function chapterPages(range, cap = CHAPTER_PAGE_CAP) {
  if (range === null) return []
  const limit = Number.isSafeInteger(cap) ? Math.max(1, Math.min(CHAPTER_PAGE_CAP, cap)) : CHAPTER_PAGE_CAP
  const pages = []
  for (let page = range.start; page <= range.end && pages.length < limit; page += 1) pages.push(page)
  return pages
}

/**
 * Read a chapter from disk, returning its text and chapter-map entry.
 * @param {string} root knowledge base root.
 * @param {string} bookId book id.
 * @param {string} chapterId chapter id.
 */
export async function chapterState(root, bookId, chapterId) {
  const map = await loadChapterMap(root, bookId)
  const chapter = map?.chapters?.find(entry => entry.chapter_id === chapterId)
  const text = await readChapterText(root, bookId, chapterId)
  return { map, chapter, text: typeof text === 'string' ? text : '', textChars: (text ?? '').trim().length }
}

/**
 * Persist chapter text: txt file, chapter-map metadata, page map, index chunks.
 *
 * Both engines (local OCR and vision transcription) go through this one function,
 * so a vision unlock cannot leave a chapter in a state the learner cannot read.
 *
 * Three stages are recorded separately, because they fail separately:
 *
 *   1. the page text is already on disk (the caller OCRed it) —?`ocr_status=succeeded`;
 *   2. the body/page map is written here — `source_sync_status`;
 *   3. chunks + vectors are updated here — `index_status`.
 *
 * A failure in stage 2 or 3 never rewrites stage 1: an index problem must not make
 * the system OCR the page again. The write happens while holding the chapter's
 * source lock, so a learning worker that read the old body cannot commit a card
 * against the new one (see `lib/learn/source-version.js`).
 *
 * @param {object} context `{ root, index, config }`.
 * @param {object} input `{ bookId, chapterId, chapter, map, text, meta, pageSegments }`.
 */
export async function storeChapterText(context, input) {
  const { root, index, config } = context
  const { bookId, chapterId } = input
  const body = String(input.text ?? '')
  const bodyChars = body.trim().length
  const meta = input.meta ?? {}
  if (bodyChars === 0) return { bodyChars: 0, partial: false, source_sync: 'skipped', index_status: 'not_required' }

  // ---- short critical section: authoritative body + chapter map only ----------
  // OCR inference, chunking, SQLite writes and embeddings all happen *outside* this
  // lock. Holding it across `embedOwner` was the longest hold in the system (hundreds
  // of chunks through the embedding provider) and it is the same key a learning commit
  // needs to verify `source_hash`, so a slow embedding stalled commits on the very
  // same chapter. Nothing about correctness needs the lock beyond the atomic body write.
  let written
  let preparedChapter
  try {
    written = await withChapterSourceLock(root, bookId, chapterId, async () => {
      // Re-read the map inside the lock: a concurrent writer (another chapter's
      // merge, a reparse) may have replaced it since the caller loaded it.
      const map = input.map ?? await loadChapterMap(root, bookId)
      const chapter = map?.chapters?.find(entry => entry.chapter_id === chapterId) ?? input.chapter
      if (chapter === undefined || chapter === null) {
        return { missing: true }
      }
      chapter.text_source = meta.engine === 'vision-router' ? 'vision-router' : 'ocr'
      chapter.ocr = {
        engine: meta.engine ?? 'windows-ocr',
        pages: meta.pages ?? 0,
        partial: meta.partial === true,
        chars: bodyChars,
        suspect_ratio: Number.isFinite(meta.suspect_ratio) ? Math.round(meta.suspect_ratio * 1000) / 1000 : 0,
        missing_pages: Array.isArray(meta.missing_pages) ? meta.missing_pages : [],
        at: new Date().toISOString(),
      }
      // Chapters created from a scanned book may have no status yet; without one the
      // learning worker's state machine refuses to advance them.
      chapter.status = chapter.status ?? 'pending'
      const result = await writeChapterBody({
        root,
        bookId,
        chapterId,
        chapter,
        map,
        text: body,
        pageSegments: input.pageSegments,
      })
      return { ...result, chapter }
    }, { owner: { type: 'ocr', id: input.jobId ?? null }, label: `chapter-body:${chapterId}` })
  } catch (error) {
    return { bodyChars, partial: meta.partial === true, source_sync: 'failed', index_status: 'not_required', source_error: String(error?.message ?? error) }
  }
  if (written?.missing === true) {
    return { bodyChars: 0, partial: false, source_sync: 'failed', index_status: 'not_required', source_error: '章节不在 chapter-map 中' }
  }
  preparedChapter = written.chapter

  // Stage 2 done: page text is merged into the chapter body. Record it per page so
  // the recycle bin / OCR panel can tell "text saved" from "body written".
  if (Array.isArray(input.pageSegments) && input.pageSegments.length > 0) {
    await writePageStates(root, bookId, input.pageSegments.map(segment => ({
      pdfPage: segment.pdf_page,
      source_sync_status: 'succeeded',
      learning_status: 'pending',
      source_version: written.version,
    })), { actor: 'ocr', source: 'rule', reason: '正文已合并' }).catch(() => {})
  }
  await invalidateLearningViews(root, bookId, chapterId).catch(() => {})

  if (index === undefined || index === null) {
    return { bodyChars, partial: meta.partial === true, source_sync: 'succeeded', index_status: 'not_required', source_version: written.version }
  }

  // ---- stage 3: derived index, outside the chapter lock -----------------------
  // A failure here is reported as an index problem and retried on its own; it never
  // marks OCR failed and never re-OCRs a page.
  try {
    // Merge into the *current* chapter record instead of the one we loaded: a learning
    // commit may have advanced `status` between our body write and this upsert, and
    // writing a stale status back would silently undo it.
    const live = index.listChapters(bookId).find(entry => entry.chapter_id === chapterId)
    const merged = {
      ...(live ?? {}),
      ...preparedChapter,
      // The body we just wrote is the authority for text fields.
      text_chars: bodyChars,
      source_version: written.version,
      text_source: preparedChapter.text_source,
      ocr: preparedChapter.ocr,
      // Never regress a learner-set state.
      status: live?.status ?? preparedChapter.status ?? 'pending',
    }
    index.upsertChapter(bookId, merged)
    const chunks = chunkText(body, config?.retrieval).map(chunk => ({
      ...chunk,
      book_id: bookId,
      chapter_id: chapterId,
      title: merged.title,
      meta: { pdf_pages: merged.pdf_pages, text_source: meta.engine === 'vision-router' ? 'vision-router' : 'ocr' },
    }))
    index.replaceChunks('chapter', chapterId, chunks)
    try {
      const { embedOwner } = await import('../search/vectors.js')
      // Embedding is a provider call: deliberately outside every file/chapter lock.
      await embedOwner(index, config?.embedding, 'chapter', chapterId, chunks, { maxChunks: 400, fingerprint: specFingerprint(config) })
    } catch {
      // Vectors are best effort; the text itself is already authoritative.
    }
    if (Array.isArray(input.pageSegments) && input.pageSegments.length > 0) {
      await writePageStates(root, bookId, input.pageSegments.map(segment => ({
        pdfPage: segment.pdf_page,
        index_status: 'succeeded',
      })), { actor: 'ocr', source: 'rule', reason: '索引已更新' }).catch(() => {})
    }
    return { bodyChars, partial: meta.partial === true, source_sync: 'succeeded', index_status: 'succeeded', source_version: written.version }
  } catch (error) {
    if (Array.isArray(input.pageSegments) && input.pageSegments.length > 0) {
      await writePageStates(root, bookId, input.pageSegments.map(segment => ({
        pdfPage: segment.pdf_page,
        index_status: 'failed',
      })), { actor: 'ocr', source: 'rule', reason: '索引更新失败' }).catch(() => {})
    }
    return {
      bodyChars,
      partial: meta.partial === true,
      source_sync: 'succeeded',
      index_status: 'failed',
      source_version: written.version,
      index_error: String(error?.message ?? error),
    }
  }
}

/**
 * OCR one chapter and, when it yields enough text, store it and re-index.
 *
 * @param {object} context `{ root, index, config }`.
 * @param {object} options
 * @param {string} options.bookId book id.
 * @param {string} options.chapterId chapter id.
 * @param {number} [options.maxPages] pages to OCR in this call (default: whole chapter, cap 120).
 * @param {number} [options.minChars] minimum body text (default 200).
 * @param {number} [options.dpi] render dpi (default: config.ocr.dpi).
 * @param {boolean} [options.force] redo pages that already have an artifact.
 * @param {(event: object) => void} [options.onProgress] progress callback.
 * @returns {Promise<object>} unlock report.
 */
export async function unlockChapter(context, options = {}) {
  const { root, index } = context
  const bookId = String(options.bookId ?? options.book_id ?? '')
  const chapterId = String(options.chapterId ?? options.chapter_id ?? '')
  const minChars = Number.isSafeInteger(options.minChars) ? Math.max(1, options.minChars) : MIN_TEXT_CHARS
  const { map, chapter, textChars } = await chapterState(root, bookId, chapterId)
  if (chapter === undefined) throw new Error(`没有这个章节：${chapterId}`)
  const range = chapterPageRange(chapter)
  if (range === null) {
    if (textChars >= minChars) return { ok: true, book_id: bookId, chapter_id: chapterId, status: 'already_text', text_chars: textChars }
    return { ok: false, book_id: bookId, chapter_id: chapterId, status: 'no_page_range', message: '章节没有页范围，无法定位 PDF 页' }
  }

  // Which pages actually need OCR is decided by the import-time text layer, not by
  // "the chapter body is short". A page that already has a text layer must never be
  // replaced by a worse OCR reading of the same page.
  const meta = await readJson(layout(root).metadata(bookId)).catch(() => undefined)
  const emptyPages = new Set((Array.isArray(meta?.parse?.ocr_pages) ? meta.parse.ocr_pages : []).map(Number))
  const allPages = []
  for (let page = range.start; page <= range.end; page += 1) allPages.push(page)
  const candidates = []
  for (const page of allPages) {
    if (emptyPages.has(page) !== true) continue
    if (options.force !== true && await exists(layout(root).ocrPage(bookId, page))) continue
    candidates.push(page)
  }
  if (candidates.length === 0) {
    // No page is missing an artifact: re-merge the body if it is still empty/stale,
    // but never treat "there is some text" as proof the chapter is fully covered.
    const coverage = await mergeChapterArtifacts(context, { bookId, chapterId, chapter, map, engine: 'windows-ocr' })
    return {
      ok: textChars >= minChars,
      book_id: bookId,
      chapter_id: chapterId,
      title: chapter.title,
      status: 'already_text',
      text_chars: coverage?.bodyChars ?? textChars,
      pages_missing: 0,
      message: '该章所有无文字层页都已有 OCR 产物，无需重复识别',
    }
  }
  const cap = Number.isSafeInteger(options.maxPages) ? Math.max(1, Math.min(CHAPTER_PAGE_CAP, options.maxPages)) : CHAPTER_PAGE_CAP
  const pages = candidates.slice(0, cap)

  // Scanned humanities books are mostly 300 dpi prints; 200 dpi produced far more
  // character errors in the live test, so unlock defaults higher than the single-page
  // tool (configurable through `ocr.unlockDpi`).
  const dpi = resolveUnlockDpi(context.config, options.dpi)
  const progress = typeof options.onProgress === 'function' ? options.onProgress : () => {}
  let ocred = 0
  let failed = 0
  const failedPages = []
  let suspect = 0
  for (const page of pages) {
    try {
      const artifact = await ocrPage(context, { bookId, page, dpi, force: options.force === true })
      if (artifact.cached !== true) ocred += 1
      let pageSuspect = artifact.suspect === true
      try {
        const score = scoreOcrPage(artifact, context.config.ocr)
        pageSuspect = score.suspect === true
        if (pageSuspect) suspect += 1
      } catch {
        // A scoring problem must not block text extraction.
      }
      const pageText = String(artifact.corrected !== null && artifact.correction_reviewed === true ? artifact.corrected : artifact.original ?? '')
      await writePageStates(root, bookId, [{
        pdfPage: page,
        ocr_status: pageSuspect ? 'low_quality' : 'succeeded',
        ocr_artifact_ref: `sources/${bookId}/ocr/page-${String(page).padStart(4, '0')}.json`,
        ocr_attempt_count: 1,
        ocr_last_error: null,
        source_sync_status: 'pending',
      }], { actor: 'ocr-unlock', source: 'rule', reason: 'OCR 完成' }).catch(() => {})
      progress({ phase: 'ocr', book_id: bookId, chapter_id: chapterId, page, total: pages.length, text_chars: pageText.length })
    } catch (error) {
      failed += 1
      failedPages.push({ page, reason: String(error?.message ?? error).slice(0, 160) })
      await writePageStates(root, bookId, [{
        pdfPage: page,
        ocr_status: 'failed',
        ocr_attempt_count: 1,
        ocr_last_error: String(error?.message ?? error).slice(0, 300),
      }], { actor: 'ocr-unlock', source: 'rule', reason: 'OCR 失败' }).catch(() => {})
    }
  }

  const merged = await mergeChapterArtifacts(context, { bookId, chapterId, chapter, map, engine: 'windows-ocr' })
  const bodyChars = merged?.bodyChars ?? 0
  const remaining = candidates.length - pages.length
  const rangeSize = range.end - range.start + 1
  const covered = merged?.pagesCovered ?? pages.length
  // Partial now means "the chapter still has pages without an artifact", not
  // "this call happened to pass a small maxPages". That is what makes a second
  // call continue instead of declaring success over the first 120 pages.
  const partial = covered < rangeSize
  const status = bodyChars < minChars ? 'low_quality' : (partial ? 'unlocked_partial' : 'unlocked')
  return {
    ok: bodyChars >= minChars,
    book_id: bookId,
    chapter_id: chapterId,
    title: chapter.title,
    status,
    pages_ocred: ocred,
    pages_reused: pages.length - ocred,
    pages_failed: failed,
    failed_pages: failedPages.slice(0, 5),
    pages_remaining: remaining + failed,
    partial,
    text_chars: bodyChars,
    suspect_ratio: pages.length === 0 ? 0 : Math.round((suspect / pages.length) * 1000) / 1000,
    message: bodyChars >= minChars
      ? (partial
        ? `已解锁 ${covered}/${rangeSize} 页；再跑一次会接着处理剩余 ${Math.max(0, remaining)} 个无文字层页`
        : '已解锁整章')
      : 'OCR 出来的文本仍不足，可能是竖排/繁体/低分辨率扫描；可提高 dpi 或人工补文本',
  }
}

/**
 * Merge every available page artifact of a chapter into its body.
 *
 * Guard rail: if the chapter already has body text that came from a text layer
 * (mixed chapter) and there is no reliable page→text map, we must not overwrite it
 * with "OCR text only", because that would delete readable text the user already
 * had. In that case the artifacts stay on disk, the pages are marked, and the merge
 * is reported as needing manual attention instead of silently dropping text.
 *
 * @param {object} context `{ root, index, config }`.
 * @param {object} input `{ bookId, chapterId, chapter, map, engine }`.
 */
export async function mergeChapterArtifacts(context, input) {
  const { root, index } = context
  const { bookId, chapterId } = input
  const map = input.map ?? await loadChapterMap(root, bookId)
  const chapter = map?.chapters?.find(entry => entry.chapter_id === chapterId) ?? input.chapter
  const range = chapterPageRange(chapter)
  if (range === null) return null
  const artifacts = []
  const missing = []
  for (let page = range.start; page <= range.end; page += 1) {
    const artifact = await readJson(layout(root).ocrPage(bookId, page)).catch(() => undefined)
    if (artifact === undefined) {
      missing.push(page)
      continue
    }
    artifacts.push({ page, artifact })
  }
  if (artifacts.length === 0) return null
  const segments = []
  const parts = []
  let offset = 0
  for (const entry of artifacts) {
    const text = String(entry.artifact.correction_reviewed === true && typeof entry.artifact.corrected === 'string'
      ? entry.artifact.corrected
      : entry.artifact.original ?? '')
    if (text.trim() === '') continue
    if (parts.length > 0) offset += 2
    parts.push(text)
    segments.push({ pdf_page: entry.page, start: offset, end: offset + text.length })
    offset += text.length
  }
  const body = parts.join('\n\n')
  if (body.trim() === '') return { bodyChars: 0, pagesCovered: artifacts.length, missing: missing.length }
  const previous = await readChapterText(root, bookId, chapterId)
  const previousBody = typeof previous === 'string' ? previous.trim() : ''
  const meta = await readJson(layout(root).metadata(bookId)).catch(() => undefined)
  const emptyPages = new Set((Array.isArray(meta?.parse?.ocr_pages) ? meta.parse.ocr_pages : []).map(Number))
  const hasTextLayerPage = []
  for (let page = range.start; page <= range.end; page += 1) if (!emptyPages.has(page)) hasTextLayerPage.push(page)
  const declaredMap = Array.isArray(chapter?.page_text_map) ? chapter.page_text_map : null
  if (previousBody !== '' && hasTextLayerPage.length > 0 && declaredMap === null) {
    // Mixed chapter without an anchor map: keep the existing body, record why.
    await writePageStates(root, bookId, artifacts.map(entry => ({
      pdfPage: entry.page,
      source_sync_status: 'failed',
    })), { actor: 'ocr', source: 'rule', reason: '混合文字层章节缺少页映射，未覆盖原正文' }).catch(() => {})
    return {
      bodyChars: previousBody.length,
      pagesCovered: artifacts.length,
      missing: missing.length,
      source_sync: 'failed',
      source_error: '章节同时含文字层页与扫描页，缺少可靠页映射：保留原正文，避免丢失已有文本',
      needs_manual_merge: true,
    }
  }
  const result = await storeChapterText(context, {
    bookId,
    chapterId,
    chapter,
    map,
    text: body,
    pageSegments: segments,
    meta: {
      engine: input.engine ?? 'windows-ocr',
      pages: artifacts.length,
      partial: missing.length > 0,
      missing_pages: missing.slice(0, 20),
      suspect_ratio: 0,
    },
  })
  return { ...result, pagesCovered: artifacts.length, missing: missing.length }
}

/**
 * Write agent-supplied transcriptions (the dsh-vision-router branch) into a chapter.
 *
 * Each page is stored as a normal OCR artifact with `engine: vision-router`, so a
 * later local OCR pass reuses it and `chapterOcrText` joins it like any other page.
 *
 * @param {object} context `{ root, index, config }`.
 * @param {object} options `{ bookId, chapterId, pages: [{page, text}], minChars, dpi }`.
 */
export async function unlockChapterFromPages(context, options = {}) {
  const { root, index } = context
  const bookId = String(options.bookId ?? options.book_id ?? '')
  const chapterId = String(options.chapterId ?? options.chapter_id ?? '')
  const minChars = Number.isSafeInteger(options.minChars) ? Math.max(1, options.minChars) : MIN_TEXT_CHARS
  const { map, chapter } = await chapterState(root, bookId, chapterId)
  if (chapter === undefined) throw new Error(`没有这个章节：${chapterId}`)
  const range = chapterPageRange(chapter)
  if (range === null) {
    return { ok: false, book_id: bookId, chapter_id: chapterId, status: 'no_page_range', message: '章节没有页范围，无法定位 PDF 页' }
  }
  const supplied = Array.isArray(options.pages) ? options.pages : []
  const pages = supplied
    .map(entry => ({ page: Number(entry?.page), text: String(entry?.text ?? '') }))
    .filter(entry => Number.isSafeInteger(entry.page) && entry.page >= range.start && entry.page <= range.end)
    .sort((a, b) => a.page - b.page)
  if (pages.length === 0) {
    return { ok: false, book_id: bookId, chapter_id: chapterId, status: 'no_pages', message: '没有可写入的页码（须在章节页范围内）' }
  }
  const ocrDir = layout(root).ocrDir(bookId)
  await ensureDir(ocrDir)
  for (const entry of pages) {
    const body = entry.text.trim()
    const artifact = {
      book_id: bookId,
      page: entry.page,
      engine: 'vision-router',
      lang: Array.isArray(context.config?.ocr?.langs) ? context.config.ocr.langs[0] : 'zh-Hans-CN',
      dpi: Number.isSafeInteger(options.dpi) ? options.dpi : null,
      image: null,
      lines: [],
      original: entry.text,
      char_count: body.length,
      suspect: false,
      suspect_reasons: [],
      corrected: null,
      corrected_model: null,
      correction_reviewed: false,
      created_at: new Date().toISOString(),
    }
    await writeJson(layout(root).ocrPage(bookId, entry.page), artifact)
  }
  const joined = await chapterOcrText(root, bookId, pages.map(entry => entry.page))
  const text = joined.text
  const bodyChars = text.trim().length
  const partial = pages.length < range.end - range.start + 1
  if (bodyChars > 0) {
    await storeChapterText(context, {
      bookId,
      chapterId,
      chapter,
      map,
      text,
      meta: { engine: 'vision-router', pages: pages.length, partial, suspect_ratio: 0 },
    })
  }
  const status = bodyChars < minChars ? 'low_quality' : (partial ? 'unlocked_partial' : 'unlocked')
  return {
    ok: bodyChars >= minChars,
    book_id: bookId,
    chapter_id: chapterId,
    title: chapter.title,
    status,
    pages_written: pages.length,
    pages_skipped: supplied.length - pages.length,
    partial,
    text_chars: bodyChars,
    suspect_ratio: 0,
    message: bodyChars >= minChars ? (partial ? '已写入部分页面；其余页可继续转写' : '已按视觉转写解锁整章') : '转写文本仍不足 200 字，未当作可学习正文',
  }
}

/**
 * Unlock one book's remaining OCR pages, within a page budget.
 *
 * Selection is by page coverage (a chapter with 300 characters of text but 140
 * unOCRed pages is still a target), so a budget stop never means "the rest is
 * considered done".
 *
 * @param {object} context `{ root, index, config }`.
 * @param {object} options `{ bookId, maxPages, minChars, dpi, force, onProgress }`.
 */
export async function unlockBook(context, options = {}) {
  const { root, index } = context
  const bookId = String(options.bookId ?? options.book_id ?? '')
  const book = await loadBook(root, bookId, index)
  if (book === undefined || book === null) throw new Error(`没有这本书：${bookId}`)
  const map = await loadChapterMap(root, bookId)
  if (map?.chapters === undefined) throw new Error(`这本书没有章节映射：${bookId}`)
  const minChars = Number.isSafeInteger(options.minChars) ? options.minChars : MIN_TEXT_CHARS
  const budget = Number.isSafeInteger(options.maxPages) ? Math.max(1, options.maxPages) : 60
  const results = []
  let pagesUsed = 0
  const scan = await scanOcrTargets(context, { force: options.force === true })
  const targets = new Map((scan.books.find(entry => entry.book_id === bookId)?.chapters ?? []).map(entry => [entry.chapter_id, entry]))
  for (const chapter of map.chapters) {
    if (pagesUsed >= budget) break
    if (!targets.has(chapter.chapter_id)) continue
    const remaining = Math.min(budget - pagesUsed, targets.get(chapter.chapter_id).missing_pages)
    const result = await unlockChapter(context, {
      bookId,
      chapterId: chapter.chapter_id,
      maxPages: remaining,
      minChars,
      dpi: options.dpi,
      force: options.force,
      onProgress: options.onProgress,
    })
    results.push(result)
    pagesUsed += (result.pages_ocred ?? 0) + (result.pages_reused ?? 0)
    if (typeof options.onProgress === 'function') {
      options.onProgress({ phase: 'chapter_done', book_id: bookId, book_title: book.title ?? bookId, chapter_id: chapter.chapter_id, status: result.status, text_chars: result.text_chars })
    }
  }
  invalidateOcrTargetCache(root)
  // Now that text exists, re-check the structure the import could not see. This only
  // relabels and marks provenance; it never renumbers chapters.
  const structure = await recheckBookStructure(context, bookId).catch(error => ({ ok: false, message: String(error?.message ?? error) }))
  return {
    ok: true,
    book_id: bookId,
    title: book.title ?? bookId,
    pages_used: pagesUsed,
    chapters: results,
    unlocked: results.filter(entry => entry.ok).length,
    low_quality: results.filter(entry => entry.status === 'low_quality').length,
    structure,
  }
}

/**
 * Books/chapters selected by *text length*.
 *
 * @deprecated Page coverage is the authority now — use `scanOcrTargets`
 * (`lib/ocr/targets.js`). This helper stays for callers that only want a rough
 * "chapters with almost no text" count, and must not decide what to OCR.
 *
 * @param {object} index open index.
 * @param {number} [minChars] text threshold (default 200).
 * @returns {Array<{book: object, chapters: Array<object>}>}
 */
export function listShortChapterBooks(index, minChars = MIN_TEXT_CHARS) {
  const books = []
  for (const book of index.listBooks()) {
    const chapters = index.listChapters(book.book_id)
    const empty = chapters.filter(chapter => (chapter.text_chars ?? 0) < minChars && chapter.status !== 'unparsable' && chapter.status !== 'qa_passed' && chapter.status !== 'analyzed')
    if (empty.length > 0) books.push({ book, chapters: empty })
  }
  return books
}

/**
 * Count chapters whose text is too short to learn, without touching the index.
 * @deprecated see {@link scanOcrTargets} for the page-accurate count.
 * @param {string} root knowledge base root (accepted for API symmetry).
 * @param {object} index open index.
 * @param {number} [minChars] text threshold.
 */
export async function countShortChapters(root, index, minChars = MIN_TEXT_CHARS) {
  const books = listShortChapterBooks(index, minChars)
  return { chapters: books.reduce((sum, entry) => sum + entry.chapters.length, 0), books: books.length }
}

/**
 * Take a bounded batch: unlock up to `maxBooks` books' OCR targets.
 *
 * @param {object} context `{ root, index, config }`.
 * @param {object} options `{ maxBooks, maxPagesPerBook, minChars, dpi, onProgress }`.
 */
export async function unlockPending(context, options = {}) {
  const { index } = context
  const minChars = Number.isSafeInteger(options.minChars) ? options.minChars : MIN_TEXT_CHARS
  const maxBooks = Number.isSafeInteger(options.maxBooks) ? Math.max(1, Math.min(10, options.maxBooks)) : 3
  const scan = await scanOcrTargets({ root: context.root, index })
  const scanned = scan.books.slice(0, maxBooks)
  const results = []
  for (const entry of scanned) {
    const result = await unlockBook(context, {
      bookId: entry.book_id,
      maxPages: options.maxPagesPerBook,
      minChars,
      dpi: options.dpi,
      onProgress: options.onProgress,
    })
    results.push(result)
  }
  return {
    ok: true,
    books: results,
    scanned_books: scanned.length,
    scan: { books: scan.book_count, chapters: scan.chapters, pages: scan.pages },
  }
}

/**
 * Unlock *every* pending chapter in one continuous run (no 40-page restarts).
 *
 * The old panel button submitted 40 pages × 2 books per click, so a scanned shelf
 * needed a click per batch. This walks every short chapter of every book once;
 * each chapter still keeps its own 120-page cap (and can be resumed), but there is
 * no per-book budget that stops midway.
 *
 * @param {object} context `{ root, index, config }`.
 * @param {object} options `{ minChars, dpi, force, onProgress, maxChapters, maxPagesPerChapter }`.
 */
/**
 * Decide which chapters a bulk unlock should touch.
 *
 * Selection is by page coverage (`scanOcrTargets`), not by "the chapter body looks
 * short": a chapter whose only text-layer page was a scan-noise page still has real
 * scanned pages, and the length heuristic would drop it forever. `bookIds` narrows
 * the book set, which is what the tool's `book_id` argument promises.
 *
 * @param {object} context `{ root, index }`.
 * @param {object} [options] `{ bookIds, force }`.
 * @returns {Promise<{ scan: object, targets: Array<object> }>}
 */
export async function planBulkUnlock(context, options = {}) {
  const wanted = Array.isArray(options.bookIds) && options.bookIds.length > 0
    ? new Set(options.bookIds.map(id => String(id ?? '')).filter(id => id !== ''))
    : null
  const scan = await scanOcrTargets(context, { force: options.force === true })
  return {
    scan,
    targets: scan.books.filter(entry => wanted === null || wanted.has(entry.book_id)),
  }
}

export async function unlockAllPending(context, options = {}) {
  const minChars = Number.isSafeInteger(options.minChars) ? options.minChars : MIN_TEXT_CHARS
  const maxChapters = Number.isSafeInteger(options.maxChapters) ? Math.max(1, options.maxChapters) : Number.POSITIVE_INFINITY
  const perChapter = Number.isSafeInteger(options.maxPagesPerChapter) ? options.maxPagesPerChapter : CHAPTER_PAGE_CAP
  const progress = typeof options.onProgress === 'function' ? options.onProgress : () => {}
  const { scan, targets } = await planBulkUnlock(context, { bookIds: options.bookIds, force: options.force })
  // A book whose PDF moved reports every page as "原始文件不在本机" one chapter at a
  // time, which reads like ten unrelated failures. Name the books once, with the path
  // that no longer resolves, so the operator knows to run `hkb_maintenance relink`.
  const originMissing = []
  for (const entry of targets) {
    const meta = await readJson(layout(context.root).metadata(entry.book_id)).catch(() => undefined)
    const pdfPath = meta?.file?.source_path
    if (typeof pdfPath !== 'string' || pdfPath === '') continue
    if (await exists(pdfPath)) continue
    originMissing.push({ book_id: entry.book_id, title: entry.title ?? entry.book_id, source_path: pdfPath, pending_chapters: entry.chapters.length })
  }
  const books = []
  let chapterCount = 0
  let unlocked = 0
  let lowQuality = 0
  let pagesUsed = 0
  for (const entry of targets) {
    if (chapterCount >= maxChapters) break
    const book = { book_id: entry.book_id, title: entry.title ?? entry.book_id, chapters: [], unlocked: 0, low_quality: 0, uncovered_pages: entry.uncovered_pages ?? 0 }
    for (const target of entry.chapters) {
      if (chapterCount >= maxChapters) break
      chapterCount += 1
      let result
      try {
        // A chapter longer than the per-call page cap is continued *inside this
        // run*: "全部待解锁" must not need one click per 120 pages. The loop is
        // bounded by the chapter's own page count, so a stuck page cannot spin.
        let guard = 0
        do {
          result = await unlockChapter(context, {
            bookId: entry.book_id,
            chapterId: target.chapter_id,
            maxPages: perChapter,
            minChars,
            dpi: options.dpi,
            force: options.force && guard === 0,
            onProgress: progress,
          })
          pagesUsed += (result.pages_ocred ?? 0) + (result.pages_reused ?? 0)
          guard += 1
          if (result.status === 'already_text' || (result.pages_remaining ?? 0) <= 0) break
          // No progress made (every attempt failed): stop instead of looping.
          if ((result.pages_ocred ?? 0) + (result.pages_reused ?? 0) === 0) break
        } while (guard < 200)
      } catch (error) {
        result = { ok: false, book_id: entry.book_id, chapter_id: target.chapter_id, title: target.title, status: 'failed', pages_ocred: 0, pages_reused: 0, text_chars: 0, message: String(error?.message ?? error) }
      }
      book.chapters.push(result)
      if (result.ok) { book.unlocked += 1; unlocked += 1 }
      if (result.status === 'low_quality') { book.low_quality += 1; lowQuality += 1 }
      progress({ phase: 'chapter_done', book_id: entry.book_id, book_title: book.title, chapter_id: target.chapter_id, status: result.status, text_chars: result.text_chars })
    }
    book.structure = await recheckBookStructure(context, entry.book_id).catch(error => ({ ok: false, message: String(error?.message ?? error) }))
    if (book.structure?.relabeled?.length > 0) book.relabeled = book.structure.relabeled.length
    books.push(book)
  }
  invalidateOcrTargetCache(context.root)
  return {
    ok: true,
    mode: 'all',
    books,
    scanned_books: targets.length,
    chapters: chapterCount,
    unlocked,
    low_quality: lowQuality,
    pages_used: pagesUsed,
    unscoped_pages: scan.uncovered_pages ?? 0,
    origin_missing: originMissing,
    note: [
      chapterCount >= maxChapters ? `已到本次章数上限 ${maxChapters}，再跑一次会接着处理` : '已处理全部待解锁章节',
      originMissing.length > 0 ? `另有 ${originMissing.length} 本书的原始 PDF 不在本机，先跑 hkb_maintenance relink 重新关联` : null,
    ].filter(Boolean).join('；'),
  }
}

/**
 * Build (and persist) the vision-transcription plan for the dsh-vision-router branch.
 *
 * Rendering only: no OCR runs here. The returned plan names an image per page and
 * the exact `hkb_ocr_book action=write_pages` payload the agent should send back
 * after calling `vision_ocr` on each image.
 *
 * @param {object} context `{ root, index, config }`.
 * @param {object} options `{ bookId, maxBooks, pagesPerChapter, dpi, onProgress }`.
 */
export async function buildVisionPlan(context, options = {}) {
  const { root, index, config } = context
  const dpi = resolveUnlockDpi(config, options.dpi)
  const perChapter = Number.isSafeInteger(options.pagesPerChapter) ? Math.max(1, Math.min(CHAPTER_PAGE_CAP, options.pagesPerChapter)) : 20
  const progress = typeof options.onProgress === 'function' ? options.onProgress : () => {}
  // Vision is the higher-quality branch, so it must be able to run on exactly the
  // pages local OCR missed — including a chapter that already has *some* text. The
  // old selector (chapters whose body is shorter than 200 chars) could not see those
  // pages at all, so a scan whose tail pages were skipped stayed skipped forever.
  const scan = await scanOcrTargets(context, { force: true })
  const targets = []
  if (typeof options.bookId === 'string' && options.bookId.trim() !== '') {
    const book = index.getBook(options.bookId.trim())
    if (book === undefined) throw new Error(`没有这本书：${options.bookId}`)
    targets.push({ book, chapters: scan.books.find(entry => entry.book_id === book.book_id)?.chapters ?? [] })
  } else {
    const maxBooks = Number.isSafeInteger(options.maxBooks) ? Math.max(1, Math.min(10, options.maxBooks)) : 5
    for (const entry of scan.books.slice(0, maxBooks)) {
      const book = index.getBook(entry.book_id)
      if (book === undefined) continue
      targets.push({ book, chapters: entry.chapters })
    }
  }

  const tasks = []
  const skipped = []
  let rendered = 0
  for (const entry of targets) {
    const bookId = entry.book.book_id
    const book = await loadBook(root, bookId, index)
    const pdfPath = book?.file?.source_path
    if (typeof pdfPath !== 'string' || pdfPath === '' || !(await exists(pdfPath))) {
      skipped.push({ book_id: bookId, title: entry.book.title ?? bookId, reason: '原始 PDF 不在本机，无法渲染页面' })
      continue
    }
    for (const chapter of entry.chapters) {
      // Prefer the exact missing pages the scan found; fall back to the chapter's
      // first pages when the scan only knows "some pages are missing".
      const exact = Array.isArray(chapter.missing_page_list) ? chapter.missing_page_list : []
      const pages = exact.length > 0
        ? exact.slice(0, perChapter)
        : chapterPages(chapterPageRange(chapter) ?? { start: 0, end: -1 }, perChapter)
      for (const page of pages) {
        const image = path.join(visionImageDir(root, bookId), `page-${String(page).padStart(4, '0')}.png`)
        try {
          const { ocrPdfPage } = await import('./ocr.mjs')
          const renderedPage = await ocrPdfPage({ pdfPath, page, dpi, imageOut: image, skipOcr: true })
          rendered += 1
          tasks.push({
            book_id: bookId,
            book_title: entry.book.title ?? bookId,
            chapter_id: chapter.chapter_id,
            chapter_title: chapter.title ?? chapter.chapter_id,
            page,
            image,
            width: renderedPage?.image?.width ?? null,
            height: renderedPage?.image?.height ?? null,
          })
          progress({ phase: 'render', book_id: bookId, chapter_id: chapter.chapter_id, page, total: pages.length })
        } catch (error) {
          skipped.push({ book_id: bookId, chapter_id: chapter.chapter_id, page, reason: String(error?.message ?? error).slice(0, 200) })
        }
      }
    }
  }

  const plan = {
    generated_at: new Date().toISOString(),
    engine: 'vision-router',
    dpi,
    pages: tasks,
    skipped,
    write_back: {
      tool: 'hkb_ocr_book',
      args: { action: 'write_pages', pages: [{ book_id: '<book_id>', chapter_id: '<chapter_id>', page: 0, text: '<vision_ocr 的转写文本>' }] },
    },
  }
  const file = visionPlanFile(root)
  await ensureDir(path.dirname(file))
  await writeJson(file, plan)
  return {
    ok: true,
    plan_path: file,
    pages: tasks,
    skipped,
    pages_rendered: rendered,
    books: targets.length,
    instructions: [
      '对 pages 里每一页调用 vision_ocr(image=<image>)，逐页取回纯文本。',
      '把结果按 {book_id, chapter_id, page, text} 汇总，调用 hkb_ocr_book { action: "write_pages", pages: [...] } 写回并重建索引。',
      '写入后这些页就是正常 OCR 产物，后续本地 OCR 会复用，不会重复识别。',
    ],
  }
}

/** Read the most recent vision plan (written by the panel or the tool). */
export async function readVisionPlan(root) {
  return readJson(visionPlanFile(root)).catch(() => undefined)
}

