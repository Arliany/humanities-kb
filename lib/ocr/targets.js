/**
 * What still needs OCR, decided per page instead of per chapter length.
 *
 * The old selector was `chapter.text_chars < 200`. That is wrong in both
 * directions:
 *
 *   - a 260-page chapter whose first 120 pages produced 300 characters is
 *     "long enough" and silently drops off the list, so pages 121-260 are never
 *     OCRed;
 *   - a chapter that has text but whose scans are still missing pages is treated as
 *     finished.
 *
 * Here the unit is the page: a chapter is an OCR target when at least one of its
 * pages has no text layer and no OCR artifact and is not confirmed noise. Books
 * whose front matter falls outside every chapter range are reported too, so no
 * physical page can go missing from the ledger.
 *
 * @module humanities-kb/lib/ocr/targets
 */

import { exists, readJson } from '../core/fsx.js'
import { layout } from '../core/paths.js'
import { loadChapterMap } from '../ingest/import.js'
import { pageIdOf, readPageStates } from '../pages/state.js'

/** Same threshold the learning worker uses to decide a chapter has body text. */
const MIN_TEXT_CHARS = 200

/** `pdf_pages: [start, end]` (1-based, inclusive) as a validated range. */
function rangeOf(chapter) {
  const pages = Array.isArray(chapter?.pdf_pages) ? chapter.pdf_pages : null
  if (pages === null) return null
  const start = Number.isSafeInteger(pages[0]) && pages[0] > 0 ? pages[0] : null
  if (start === null) return null
  const end = Number.isSafeInteger(pages[1]) && pages[1] >= start ? pages[1] : start
  return { start, end }
}

/** Small cache so a 2-second panel poll does not stat thousands of pages. */
const CACHE_TTL_MS = 8000
const cache = new Map()

/** Drop the cached scan (call after OCR writes). */
export function invalidateOcrTargetCache(root) {
  for (const key of [...cache.keys()]) {
    if (key.startsWith(`${root}|`)) cache.delete(key)
  }
}

/**
 * Scan the whole knowledge base for OCR work.
 *
 * @param {object} context `{ root, index }`.
 * @param {object} [options] `{ force }` bypass the cache.
 * @returns {Promise<object>} `{ books, chapters, pages, uncovered_pages, scanned_at }`
 */
export async function scanOcrTargets(context, options = {}) {
  const { root, index } = context
  const key = `${root}|targets`
  const cached = cache.get(key)
  if (options.force !== true && cached !== undefined && Date.now() - cached.at < CACHE_TTL_MS) return cached.value
  const books = []
  let chapterCount = 0
  let pageCount = 0
  let uncoveredPages = 0
  for (const book of index.listBooks()) {
    const meta = await readJson(layout(root).metadata(book.book_id)).catch(() => undefined)
    const chapters = index.listChapters(book.book_id)
    // Without import-time page metadata we cannot count pages at all, so fall back to
    // "chapters whose body is still too short" and label the weaker evidence. This is
    // not used to claim coverage — the ledger always requires page metadata.
    const hasPageInfo = meta !== undefined && Number.isSafeInteger(meta.parse?.pages) && meta.parse.pages > 0
    if (!hasPageInfo) {
      // No import metadata: fall back to "chapters whose body is still too short".
      // That is weaker evidence than per-page coverage, so the entry says so and
      // reports pages as unknown instead of inventing a number.
      const short = chapters.filter(chapter => (chapter.text_chars ?? 0) < MIN_TEXT_CHARS && chapter.status !== 'unparsable' && chapter.status !== 'qa_passed' && chapter.status !== 'analyzed')
      if (short.length > 0) {
        books.push({
          book_id: book.book_id,
          title: book.title ?? book.book_id,
          total_pdf_pages: 0,
          chapters: short.map(chapter => ({
            chapter_id: chapter.chapter_id,
            title: chapter.title ?? chapter.chapter_id,
            range: Array.isArray(chapter.pdf_pages) ? chapter.pdf_pages : null,
            missing_pages: null,
            first_missing_page: null,
            last_missing_page: null,
            evidence: 'metadata_missing',
          })),
          uncovered_pages: 0,
          uncovered_sample: [],
          evidence: 'metadata_missing',
        })
        chapterCount += short.length
      }
      continue
    }
    const total = Number.isSafeInteger(meta.parse?.pages) ? meta.parse.pages : 0
    const emptyPages = new Set((Array.isArray(meta.parse?.ocr_pages) ? meta.parse.ocr_pages : []).map(Number))
    if (emptyPages.size === 0) continue
    const states = await readPageStates(root, book.book_id)
    const map = await loadChapterMap(root, book.book_id).catch(() => undefined)
    const mapped = []
    const covered = new Set()
    for (const chapter of Array.isArray(map?.chapters) ? map.chapters : []) {
      const range = rangeOf(chapter)
      if (range === null) continue
      const missing = []
      for (let page = range.start; page <= range.end; page += 1) {
        covered.add(page)
        if (emptyPages.has(page) !== true) continue
        const state = states.get(pageIdOf(book.book_id, page))
        if (state?.content_classification === 'noise_confirmed') continue
        if (await exists(layout(root).ocrPage(book.book_id, page))) continue
        missing.push(page)
      }
      if (missing.length > 0) {
        mapped.push({
          chapter_id: chapter.chapter_id,
          title: chapter.title ?? chapter.chapter_id,
          range: [range.start, range.end],
          missing_pages: missing.length,
          first_missing_page: missing[0],
          last_missing_page: missing[missing.length - 1],
          // The exact pages, so a caller can render/transcribe precisely those instead
          // of re-reading the chapter's whole span. Bounded: a caller that needs more
          // can page through the chapter itself.
          missing_page_list: missing.slice(0, 500),
        })
      }
    }
    // Chapters the chapter-map does not cover still exist in the index; if their body
    // is short they are OCR targets too, reported with unknown page counts.
    const mappedIds = new Set(mapped.map(entry => entry.chapter_id))
    for (const chapter of chapters) {
      if (mappedIds.has(chapter.chapter_id)) continue
      if ((chapter.text_chars ?? 0) >= MIN_TEXT_CHARS) continue
      if (['unparsable', 'qa_passed', 'analyzed'].includes(chapter.status)) continue
      mapped.push({
        chapter_id: chapter.chapter_id,
        title: chapter.title ?? chapter.chapter_id,
        range: Array.isArray(chapter.pdf_pages) ? chapter.pdf_pages : null,
        missing_pages: null,
        first_missing_page: null,
        last_missing_page: null,
        evidence: 'no_chapter_map',
      })
    }
    chapterCount += mapped.length
    // Physical pages outside every chapter range still need OCR to make the ledger
    // add up (front matter before the detected TOC is the common case).
    const uncovered = []
    for (let page = 1; page <= total; page += 1) {
      if (covered.has(page)) continue
      if (emptyPages.has(page) !== true) continue
      const state = states.get(pageIdOf(book.book_id, page))
      if (state?.content_classification === 'noise_confirmed') continue
      if (await exists(layout(root).ocrPage(book.book_id, page))) continue
      uncovered.push(page)
    }
    if (mapped.length > 0 || uncovered.length > 0) {
      uncoveredPages += uncovered.length
      pageCount += uncovered.length + mapped.reduce((sum, entry) => sum + (entry.missing_pages ?? 0), 0)
      books.push({
        book_id: book.book_id,
        title: book.title ?? book.book_id,
        total_pdf_pages: total,
        chapters: mapped,
        uncovered_pages: uncovered.length,
        uncovered_sample: uncovered.slice(0, 20),
      })
    }
  }
  const value = {
    scanned_at: new Date().toISOString(),
    books,
    book_count: books.length,
    chapters: chapterCount,
    pages: pageCount,
    uncovered_pages: uncoveredPages,
  }
  cache.set(key, { at: Date.now(), value })
  return value
}

/**
 * A compact summary for the panel counter: "N books / M chapters / P pages left".
 * @param {object} context `{ root, index }`.
 * @param {object} [options] `{ force }`.
 */
export async function ocrTargetSummary(context, options = {}) {
  const scan = await scanOcrTargets(context, options)
  return {
    books: scan.book_count,
    chapters: scan.chapters,
    pages: scan.pages,
    uncovered_pages: scan.uncovered_pages,
    scanned_at: scan.scanned_at,
  }
}

