/**
 * Noise sweep: decide, per page, whether it is book framing rather than body text.
 *
 * The sweep is deliberately narrow. It looks at:
 *
 *   - the first `front_pages` pages of the PDF (where covers, title pages and
 *     copyright blocks live), using the real text layer when it exists;
 *   - the last page (colophon / blank end leaves);
 *   - every page that already has an OCR artifact (its text is on disk already).
 *
 * It never classifies a page whose text it could not obtain, and it never overwrites
 * a classification the user made. Confirmation requires at least two agreeing
 * signals (see `lib/pages/rules.js`), so a single short poem is not "noise".
 *
 * @module humanities-kb/lib/pages/sweep
 */

import path from 'node:path'

import { exists, readJson, readText } from '../core/fsx.js'
import { layout } from '../core/paths.js'
import { loadChapterMap } from '../ingest/import.js'
import { classifyPage, classifyPageFromChapter } from './rules.js'
import { pageIdOf, readPageStates, writePageStates } from './state.js'
import { invalidateLearningViews } from './view.js'

/** Pages at the front of a book that can carry framing material. */
const FRONT_PAGES = 6

/** How many pages one sweep may examine per book (bounds a big shelf). */
const MAX_PAGES_PER_BOOK = 48

/** Find the chapter that owns a page (ranges are inclusive, 1-based). */
function chapterAt(chapters, page) {
  for (const chapter of chapters) {
    const range = Array.isArray(chapter.pdf_pages) ? chapter.pdf_pages : null
    if (range === null) continue
    const start = Number(range[0])
    const end = Number.isSafeInteger(range[1]) ? range[1] : start
    if (Number.isSafeInteger(start) && page >= start && page <= end) return chapter
  }
  return null
}

/** Read one page's real text layer from the PDF, when the file is available. */
async function extractFrontPages(pdfPath, pagesNeeded) {
  if (typeof pdfPath !== 'string' || pdfPath === '' || !(await exists(pdfPath))) return null
  const maxPage = Math.max(...pagesNeeded)
  try {
    const { extractPdfText } = await import('../pdf-text.mjs')
    const result = await extractPdfText(pdfPath, { firstPage: 1, maxPages: maxPage })
    if (result?.ok !== true) return null
    const byPage = new Map()
    for (const page of result.pages ?? []) byPage.set(page.pdfPage, String(page.text ?? ''))
    return byPage
  } catch {
    return null
  }
}

/**
 * Sweep one book.
 *
 * @param {object} context `{ root, book }`.
 * @param {object} [options] `{ maxPages, frontPages, dryRun }`.
 * @returns {Promise<object>} per-book summary with the pages it classified.
 */
export async function sweepBook(context, options = {}) {
  const { root, book } = context
  const bookId = book.book_id
  const total = Number.isSafeInteger(book?.parse?.pages) ? book.parse.pages : 0
  if (total === 0) return { book_id: bookId, title: book.title, examined: 0, classified: 0, confirmed: 0, candidates: 0, skipped: '缺少页数信息' }
  const emptyPages = new Set((Array.isArray(book?.parse?.ocr_pages) ? book.parse.ocr_pages : []).map(Number))
  const map = await loadChapterMap(root, bookId).catch(() => undefined)
  const chapters = Array.isArray(map?.chapters) ? map.chapters : []
  const states = await readPageStates(root, bookId)

  const front = Math.max(1, Math.min(FRONT_PAGES, options.frontPages ?? FRONT_PAGES))
  const candidates = new Set()
  for (let page = 1; page <= Math.min(front, total); page += 1) candidates.add(page)
  if (total > front) candidates.add(total)
  if (total > 1) candidates.add(total - 1)
  const maxPages = Number.isSafeInteger(options.maxPages) ? Math.max(1, options.maxPages) : MAX_PAGES_PER_BOOK
  // Pages with an OCR artifact already have text: include them, bounded.
  for (let page = 1; page <= total && candidates.size < maxPages; page += 1) {
    if (candidates.has(page)) continue
    if (await exists(layout(root).ocrPage(bookId, page))) candidates.add(page)
  }

  const pdfPath = book?.file?.source_path
  const frontText = await extractFrontPages(pdfPath, [...candidates].filter(page => page <= front + 1))
  const updates = []
  const examined = []
  let confirmed = 0
  let candidateCount = 0
  for (const page of [...candidates].sort((a, b) => a - b)) {
    const state = states.get(pageIdOf(bookId, page))
    if (state?.classification_source === 'user') continue
    const chapter = chapterAt(chapters, page)
    const artifact = await readJson(layout(root).ocrPage(bookId, page)).catch(() => undefined)
    const hasTextLayer = emptyPages.has(page) !== true
    let text = ''
    if (artifact !== undefined) {
      text = String(artifact.correction_reviewed === true && typeof artifact.corrected === 'string' ? artifact.corrected : artifact.original ?? '')
    } else if (frontText?.has(page) === true) {
      text = frontText.get(page) ?? ''
    } else {
      // No per-page text: only chapter-level evidence is available, and that can
      // produce a candidate, never a confirmation. A page whose text we could not
      // obtain is never called noise on that basis.
      const chapterText = chapter === null ? '' : await readText(path.join(layout(root).sourceDir(bookId), 'text', `${chapter.chapter_id}.txt`)).catch(() => '')
      const chapterDecision = classifyPageFromChapter({
        pdfPage: page,
        chapterTitle: chapter?.title ?? '',
        chapterChars: String(chapterText ?? '').trim().length,
      })
      if (chapterDecision.classification === 'unknown') continue
      updates.push({
        pdfPage: page,
        content_classification: chapterDecision.classification,
        classification_reason: chapterDecision.reason,
        classification_confidence: chapterDecision.confidence,
      })
      if (chapterDecision.classification === 'noise_candidate') candidateCount += 1
      examined.push({ pdf_page: page, classification: chapterDecision.classification })
      continue
    }
    const decision = classifyPage({
      pdfPage: page,
      totalPages: total,
      text,
      hasTextLayer,
      ocrStatus: artifact === undefined ? (hasTextLayer ? 'not_required' : 'pending') : (artifact.suspect === true ? 'low_quality' : 'succeeded'),
      chapterTitle: chapter?.title ?? '',
    })
    if (decision.classification === 'unknown') continue
    updates.push({
      pdfPage: page,
      content_classification: decision.classification,
      classification_reason: decision.reason,
      classification_confidence: decision.confidence,
    })
    if (decision.classification === 'noise_confirmed') confirmed += 1
    if (decision.classification === 'noise_candidate') candidateCount += 1
    examined.push({ pdf_page: page, classification: decision.classification })
  }

  if (options.dryRun !== true && updates.length > 0) {
    await writePageStates(root, bookId, updates, {
      actor: options.actor ?? 'noise-sweep',
      source: 'rule',
      reason: '规则识别书籍框架页（封面/版权页/空白页等）',
    })
    await invalidateLearningViews(root, bookId)
  }
  return {
    book_id: bookId,
    title: book.title ?? bookId,
    total_pdf_pages: total,
    examined: examined.length,
    classified: updates.length,
    confirmed,
    candidates: candidateCount,
    pages: examined.slice(0, 40),
  }
}

/**
 * Sweep every book (bounded per book, sequential so a sweep never spawns a lot of
 * PDF extraction at once).
 *
 * @param {object} context `{ root, index }`.
 * @param {object} [options] `{ maxBooks, maxPages, dryRun }`.
 */
export async function sweepAll(context, options = {}) {
  const { root, index } = context
  const books = index.listBooks().slice(0, Number.isSafeInteger(options.maxBooks) ? Math.max(1, options.maxBooks) : 100)
  const results = []
  for (const entry of books) {
    const meta = await readJson(layout(root).metadata(entry.book_id)).catch(() => undefined)
    if (meta === undefined) continue
    results.push(await sweepBook({ root, book: meta }, options))
  }
  return {
    ok: true,
    books: results.length,
    classified: results.reduce((sum, entry) => sum + (entry.classified ?? 0), 0),
    confirmed: results.reduce((sum, entry) => sum + (entry.confirmed ?? 0), 0),
    candidates: results.reduce((sum, entry) => sum + (entry.candidates ?? 0), 0),
    details: results,
  }
}
