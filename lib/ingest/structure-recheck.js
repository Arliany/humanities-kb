/**
 * Post-OCR structure re-check for books that fell back to page blocks.
 *
 * The import splits chapters *before* any OCR runs, so a scanned book whose table of
 * contents has no text layer is cut into "PDF 1-10 页", "PDF 11-20 页", … . Those
 * blocks then become the unit of learning: chapter titles are meaningless and a
 * boundary can fall in the middle of an argument. Once OCR has produced a text layer
 * the evidence exists, but nothing ever looked at it again.
 *
 * This module does the re-check that is safe without touching chapter ids:
 *
 *   1. try the PDF outline again (cheap, and independent of OCR — if the file always
 *      had one, the first extraction failed for another reason);
 *   2. record which physical pages look like a printed table of contents;
 *   3. when a block's first body line really is a heading, use it as the title;
 *   4. label the book `page-blocks-provisional` so nothing downstream mistakes the
 *      block boundaries for the book's own structure.
 *
 * It never re-splits chapters: that renumbers ids and orphans the cards already
 * written against them. Re-splitting stays a deliberate, human-confirmed `reparse`.
 *
 * @module humanities-kb/lib/ingest/structure-recheck
 */

import path from 'node:path'

import { layout } from '../core/paths.js'
import { readJson, readText, writeJson } from '../core/fsx.js'
import { extractOutline } from './outline.js'

/** A chapter title that is really just the block's page range. */
const PLACEHOLDER = /^未识别章节结构[:：]/

/** Lines that read like a heading even inside OCR noise. */
const HEADING = /^(第\s*[一二三四五六七八九十百零〇0-9]{1,4}\s*[章节篇部卷]|[一二三四五六七八九十]{1,3}[、.．]|（[一二三四五六七八九十]{1,3}）)/

/** Where a printed table of contents is likely to live. */
const TOC_LINE = /(目\s*录|总\s*目|contents)/i

/** Longest first line we are willing to use as a chapter title. */
const MAX_TITLE = 40

/** First non-empty line of a derived chapter body. */
function firstLineOf(text) {
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim()
    if (line !== '') return line
  }
  return ''
}

/**
 * Re-check one book after its OCR pages exist.
 *
 * @param {object} context `{ root, index }`.
 * @param {string} bookId
 * @param {object} [options] `{ relabel }` — `relabel: false` only reports.
 * @returns {Promise<object>} what was found and what was changed.
 */
export async function recheckBookStructure(context, bookId, options = {}) {
  const { root, index } = context
  const paths = layout(root)
  const metadata = await readJson(paths.metadata(bookId)).catch(() => undefined)
  if (metadata === undefined) return { ok: false, book_id: bookId, skipped: 'no metadata' }
  const source = metadata.parse?.structure_source ?? null
  if (source !== 'page-blocks' && source !== 'page-blocks-provisional') {
    return { ok: true, book_id: bookId, skipped: `structure_source=${source}`, changed: false }
  }
  const map = await readJson(paths.chapterMap(bookId)).catch(() => undefined)
  const chapters = Array.isArray(map?.chapters) ? map.chapters : []
  if (chapters.length === 0) return { ok: false, book_id: bookId, skipped: 'no chapter map' }

  const textPath = chapterId => path.join(paths.sourceDir(bookId), 'text', `${chapterId}.txt`)
  const result = {
    ok: true,
    book_id: bookId,
    previous_source: source,
    outline_available: false,
    toc_page_candidates: [],
    relabeled: [],
    changed: false,
  }

  // 1. Outline: record availability, never apply it implicitly (it renumbers chapters).
  const pdfPath = metadata.file?.source_path
  if (typeof pdfPath === 'string' && pdfPath !== '') {
    const outline = await extractOutline(pdfPath).catch(() => undefined)
    if (outline !== undefined && Array.isArray(outline.outline) && outline.outline.length > 0) {
      result.outline_available = true
      result.outline_entries = outline.outline.length
      result.note = 'PDF 大纲可用：用 hkb_book_import 的 reparse 重切章节（会重编号，旧卡按 chapter-map 的迁移表重新锚定）'
    }
  }

  // 2. Printed table of contents: name the pages so a later, deliberate rebuild does
  //    not have to search for them again. The TOC lives in whichever block contains
  //    it, usually the first.
  for (const chapter of chapters.slice(0, 3)) {
    const text = await readText(textPath(chapter.chapter_id)).catch(() => '')
    if (text === '') continue
    for (const entry of Array.isArray(chapter.page_text_map) ? chapter.page_text_map : []) {
      const slice = String(text).slice(entry.start, entry.end)
      if (TOC_LINE.test(slice) && !result.toc_page_candidates.includes(entry.pdf_page)) {
        result.toc_page_candidates.push(entry.pdf_page)
      }
    }
  }

  // 3. Titles: a block whose first body line is a heading gets that heading, with the
  //    page range kept so the address stays honest.
  if (options.relabel !== false) {
    for (const chapter of chapters) {
      if (!PLACEHOLDER.test(String(chapter.title ?? ''))) continue
      const line = firstLineOf(await readText(textPath(chapter.chapter_id)).catch(() => ''))
      if (line === '' || line.length > MAX_TITLE || !HEADING.test(line)) continue
      const [start, end] = Array.isArray(chapter.pdf_pages) ? chapter.pdf_pages : [null, null]
      const next = `${line.replace(/[\s·…]+$/g, '')}（PDF ${start}-${end} 页）`.slice(0, 80)
      if (next === chapter.title) continue
      result.relabeled.push({ chapter_id: chapter.chapter_id, from: chapter.title, to: next })
      chapter.title = next
      if (typeof index.upsertChapter === 'function') index.upsertChapter(bookId, chapter)
    }
  }

  // 4. Honest label: block boundaries are not the book's structure.
  const nextSource = 'page-blocks-provisional'
  if (source !== nextSource) {
    const perBlock = chapters.length > 1 && Number.isSafeInteger(metadata.parse?.pages)
      ? Math.round(metadata.parse.pages / chapters.length)
      : 10
    const warnings = Array.isArray(metadata.parse?.warnings) ? metadata.parse.warnings : []
    const line = `章节边界来自分页分块（PDF 约每 ${perBlock} 页一块），不是原书章节；OCR 后未自动重切，标题为分块占位或正文首行。`
    if (!warnings.some(entry => String(entry).includes('章节边界来自分页分块'))) warnings.push(line)
    metadata.parse = { ...(metadata.parse ?? {}), structure_source: nextSource, warnings }
    metadata.updated_at = new Date().toISOString()
    await writeJson(paths.metadata(bookId), metadata)
    result.changed = true
  }
  if (result.relabeled.length > 0) result.changed = true

  if (result.changed) {
    await writeJson(paths.chapterMap(bookId), { ...map, chapters })
    const toc = await readJson(paths.toc(bookId)).catch(() => undefined)
    if (toc !== undefined) {
      toc.structure_source = nextSource
      toc.relabeled = result.relabeled.length
      toc.toc_page_candidates = result.toc_page_candidates
      toc.rechecked_at = new Date().toISOString()
      if (result.outline_available) toc.outline_available = true
      await writeJson(paths.toc(bookId), toc)
    }
  }
  return result
}
