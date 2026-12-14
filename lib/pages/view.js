/**
 * Derived learning view: the chapter text with confirmed noise pages removed.
 *
 * Hiding a page from a to-do list is not the same as keeping its text out of the
 * model's input. Chapter text is a joined blob, so if a cover page's OCR text is
 * still inside `sources/<book>/text/<chapter>.txt`, the learner reads it. This
 * module builds the second view:
 *
 *   1. **original source** — untouched, still the only authority, still what
 *      evidence is checked against;
 *   2. **derived learning view** — the same text minus `noise_confirmed` pages,
 *      with every kept span anchored to its physical PDF page.
 *
 * The derived view is rebuildable at any time from the original plus the page
 * classification, and it is never the only copy of any text. When page boundaries
 * are not trustworthy, the view is declared *unsafe* and the caller must fall back
 * to the original text: guessing which characters belong to page N would corrupt
 * citations, which is worse than teaching a cover page by accident.
 *
 * @module humanities-kb/lib/pages/view
 */

import path from 'node:path'
import { createHash } from 'node:crypto'

import { ensureDir, readJson, readText, writeJson } from '../core/fsx.js'
import { layout } from '../core/paths.js'
import { withFileLock } from '../core/lock.js'
import { readPageStates, classificationVersion, pageIdOf } from './state.js'

/** Bump when the view layout changes; cached views with an older version are rebuilt. */
export const LEARNING_VIEW_VERSION = 1

/** Where derived views live (runtime data: safe to delete, rebuildable). */
export function learningViewFile(root, bookId, chapterId) {
  return path.join(layout(root).root, 'learning-state', 'derived', bookId, `${chapterId}.json`)
}

/**
 * Rebuild a chapter's page→text map from its OCR artifacts.
 *
 * The result must reproduce the exact joined text the OCR writer produced:
 * pages in ascending order, empty pages dropped, joined with a blank line. If the
 * joined text does not match the chapter body, the map is not trustworthy.
 *
 * @param {string} root knowledge base root.
 * @param {string} bookId book id.
 * @param {object} chapter chapter-map entry (`pdf_pages`).
 * @param {string} body current chapter text.
 */
export async function pageMapFromArtifacts(root, bookId, chapter, body) {
  const range = Array.isArray(chapter?.pdf_pages) ? chapter.pdf_pages : null
  if (range === null) return null
  const start = Number(range[0])
  const end = Number(range[1])
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) return null
  const segments = []
  let text = ''
  for (let page = start; page <= end; page += 1) {
    const artifact = await readJson(layout(root).ocrPage(bookId, page)).catch(() => undefined)
    if (artifact === undefined) continue
    const pageText = String(artifact.correction_reviewed === true && typeof artifact.corrected === 'string' ? artifact.corrected : artifact.original ?? '')
    if (pageText.trim() === '') continue
    if (text !== '') text += '\n\n'
    const offset = text.length
    text += pageText
    segments.push({ pdf_page: page, start: offset, end: text.length })
  }
  if (segments.length === 0) return null
  // Allow trailing whitespace differences only; anything else means the body was
  // edited or re-joined differently and the offsets would be wrong.
  if (text.replace(/\s+$/g, '') !== String(body ?? '').replace(/\s+$/g, '')) return null
  return { segments, text }
}

/**
 * Compute (or load) the derived learning view for one chapter.
 *
 * @param {object} context `{ root }`.
 * @param {object} input `{ bookId, chapterId, chapter, body }`.
 * @returns {Promise<object>} `{ ok, safe, text, anchors, excluded_pages, reason, source_hash, classification_version }`
 */
export async function buildLearningView(context, input) {
  const root = context.root
  const bookId = String(input?.bookId ?? '')
  const chapterId = String(input?.chapterId ?? '')
  const body = String(input?.body ?? '')
  const chapter = input?.chapter ?? {}
  const sourceHash = createHash('sha256').update(body).digest('hex')
  const cacheFile = learningViewFile(root, bookId, chapterId)
  const version = await classificationVersion(root, bookId)
  const states = await readPageStates(root, bookId)

  const cached = await readJson(cacheFile).catch(() => undefined)
  if (
    cached !== undefined &&
    cached.view_version === LEARNING_VIEW_VERSION &&
    cached.source_hash === sourceHash &&
    cached.classification_version === version
  ) {
    return cached
  }

  // Repair a missing page map from artifacts when the body still matches it.
  let pageMap = Array.isArray(chapter?.page_text_map) && chapter.page_text_map.length > 0
    ? { segments: chapter.page_text_map, text: body }
    : null
  if (pageMap !== null) {
    const declared = pageMap.segments.map(segment => body.slice(segment.start, segment.end)).join('\n\n')
    if (declared.replace(/\s+$/g, '') !== body.replace(/\s+$/g, '')) pageMap = null
  }
  if (pageMap === null) pageMap = await pageMapFromArtifacts(root, bookId, chapter, body)

  if (pageMap === null) {
    const unsafe = {
      view_version: LEARNING_VIEW_VERSION,
      ok: false,
      safe: false,
      book_id: bookId,
      chapter_id: chapterId,
      source_hash: sourceHash,
      classification_version: version,
      text: body,
      anchors: [],
      excluded_pages: [],
      reason: '没有可靠的页级 offset：保留原文，不做自动过滤（避免引文错位）',
      needs_manual_review: true,
      built_at: new Date().toISOString(),
    }
    await persist(cacheFile, unsafe)
    return unsafe
  }

  const excluded = []
  const anchors = []
  const kept = []
  for (const segment of pageMap.segments) {
    const state = states.get(pageIdOf(bookId, segment.pdf_page))
    if (state?.content_classification === 'noise_confirmed') {
      excluded.push(segment.pdf_page)
      continue
    }
    kept.push(segment)
  }
  let text = ''
  for (const segment of kept) {
    if (text !== '') text += '\n\n'
    const start = text.length
    text += body.slice(segment.start, segment.end)
    anchors.push({ pdf_page: segment.pdf_page, start, end: text.length })
  }
  const view = {
    view_version: LEARNING_VIEW_VERSION,
    ok: true,
    safe: true,
    book_id: bookId,
    chapter_id: chapterId,
    source_hash: sourceHash,
    classification_version: version,
    text,
    anchors,
    excluded_pages: excluded,
    kept_pages: kept.length,
    reason: excluded.length === 0 ? '没有已确认噪音页，视图等于原文' : `已排除 ${excluded.length} 个已确认噪音页`,
    needs_manual_review: false,
    built_at: new Date().toISOString(),
  }
  await persist(cacheFile, view)
  return view
}

async function persist(file, value) {
  await ensureDir(path.dirname(file))
  await withFileLock(file, () => writeJson(file, value))
}

/**
 * Text the learning worker should send to the model.
 *
 * Falls back to the original body whenever a safe derived view is unavailable, so
 * this function can never make a chapter unlearnable by itself.
 *
 * @returns {Promise<{text: string, view: object|null, used_derived: boolean}>}
 */
export async function learningTextForChapter(context, input) {
  const body = String(input?.body ?? '')
  let view = null
  try {
    view = await buildLearningView(context, { ...input, body })
  } catch {
    view = null
  }
  if (view === null || view.safe !== true) return { text: body, view, used_derived: false }
  if (view.excluded_pages.length === 0) return { text: body, view, used_derived: false }
  return { text: view.text, view, used_derived: true }
}

/**
 * Map a character offset in the derived view back to a physical PDF page.
 * @param {object} view derived view.
 * @param {number} offset character offset in `view.text`.
 */
export function pageAtOffset(view, offset) {
  if (view === null || Array.isArray(view.anchors) !== true) return null
  for (const anchor of view.anchors) {
    if (offset >= anchor.start && offset <= anchor.end) return anchor.pdf_page
  }
  return null
}

/**
 * Invalidate one chapter's derived view (called when classification changes).
 * @param {string} root knowledge base root.
 * @param {string} bookId book id.
 * @param {string} [chapterId] specific chapter, or every chapter of the book.
 */
export async function invalidateLearningViews(root, bookId, chapterId) {
  const fs = await import('node:fs/promises')
  const dir = path.join(layout(root).root, 'learning-state', 'derived', bookId)
  if (chapterId !== undefined) {
    const file = learningViewFile(root, bookId, chapterId)
    await fs.rm(file, { force: true }).catch(() => {})
    return 1
  }
  const entries = await fs.readdir(dir).catch(() => [])
  let removed = 0
  for (const entry of entries) {
    if (!entry.endsWith('.json')) continue
    await fs.rm(path.join(dir, entry), { force: true }).catch(() => {})
    removed += 1
  }
  return removed
}

/**
 * Read the derived view without rebuilding it (diagnostics / panel).
 */
export async function readLearningView(root, bookId, chapterId) {
  return readTextSeen(learningViewFile(root, bookId, chapterId))
}

async function readTextSeen(file) {
  return readJson(file).catch(() => undefined)
}
