/**
 * Chapter source versioning and the single-writer source guard.
 *
 * OCR rewrites chapter text; the learner reads it. Without a version, a worker can
 * prepare a result from text V1 while OCR commits V2, and the card is written as if
 * it quoted V2 — a silent source mismatch. This module makes the mismatch
 * detectable and gives both sides one lock to coordinate on:
 *
 *   - the chapter text file is the lock key (`sources/<book>/text/<chapter>.txt`);
 *   - `source_version` on the chapter map is the SHA-256 of the text, so any writer
 *     that changes the body necessarily changes the version;
 *   - the worker records the hash it read and, **inside the same critical section
 *     that writes the knowledge card**, re-reads and compares it.
 *
 * Cheap by construction: comparing hashes of a chapter body is O(size of one
 * chapter), and it happens once per commit, not per token.
 *
 * @module humanities-kb/lib/learn/source-version
 */

import path from 'node:path'

import { readText, sha256, writeAtomic, writeJson } from '../core/fsx.js'
import { layout } from '../core/paths.js'
import { withFileLock, withFileLocks } from '../core/lock.js'

/** Path of the chapter body; also the coordination lock key. */
export function chapterTextPath(root, bookId, chapterId) {
  return path.join(layout(root).sourceDir(bookId), 'text', `${chapterId}.txt`)
}

/**
 * Read a chapter body and its content hash.
 * @returns {Promise<{text: string, hash: string, exists: boolean}>}
 */
export async function readChapterSource(root, bookId, chapterId) {
  const text = await readText(chapterTextPath(root, bookId, chapterId))
  const body = typeof text === 'string' ? text : ''
  return { text: body, hash: sha256(body), exists: text !== undefined }
}

/**
 * The version a chapter should advertise: its recorded version, or the hash of the
 * text when the record predates this field (old knowledge bases stay valid).
 */
export function sourceVersionOf(chapter, text) {
  if (typeof chapter?.source_version === 'string' && chapter.source_version !== '') return chapter.source_version
  return sha256(String(text ?? ''))
}

/**
 * Run `fn` while holding the chapter's source lock.
 * @template T
 * @param {string} root knowledge base root.
 * @param {string} bookId book id.
 * @param {string} chapterId chapter id.
 * @param {() => Promise<T>} fn critical section.
 * @param {object} [options] `{ owner, signal, timeoutMs, label }` forwarded to the lock
 *   manager so a wait can be attributed to a task.
 */
export function withChapterSourceLock(root, bookId, chapterId, fn, options = {}) {
  return withFileLock(chapterTextPath(root, bookId, chapterId), fn, options)
}

/**
 * Acquire several chapter source locks at once.
 *
 * Keys are sorted before acquisition (and released in reverse order), so two batches
 * that touch overlapping chapters cannot deadlock each other. Individual
 * single-chapter commits still wait their turn on the same key.
 *
 * @param {string} root knowledge base root.
 * @param {Array<{bookId: string, chapterId: string}>} chapters chapters to lock.
 * @param {() => Promise<T>} fn critical section.
 * @param {object} [options] `{ owner, signal }` forwarded to the lock manager.
 * @template T
 */
export function withChapterSourceLocks(root, chapters, fn, options = {}) {
  const keys = [...new Set((Array.isArray(chapters) ? chapters : [])
    .map(entry => chapterTextPath(root, entry.bookId, entry.chapterId)))].sort()
  if (keys.length === 0) return fn()
  return withFileLocks(keys, fn, options)
}

/**
 * Compare the hash a worker read with the hash on disk right now.
 *
 * Must be called inside the source critical section, together with the write it
 * guards — otherwise the check and the write are two steps with a race in between.
 *
 * @returns {Promise<{ok: boolean, code?: string, expected: string|null, actual: string}>}
 */
export async function assertSourceUnchanged(root, bookId, chapterId, expectedHash) {
  const current = await readChapterSource(root, bookId, chapterId)
  if (typeof expectedHash !== 'string' || expectedHash === '') {
    return { ok: false, code: 'missing_expected_hash', expected: null, actual: current.hash }
  }
  if (current.hash !== expectedHash) {
    return { ok: false, code: 'source_changed_during_learning', expected: expectedHash, actual: current.hash }
  }
  return { ok: true, expected: expectedHash, actual: current.hash }
}

/**
 * Write a chapter body and stamp its version.
 *
 * `page_text_map` records where each physical page starts in the joined body, which
 * is what lets the derived learning view drop a noise page without guessing
 * character offsets. Callers must already hold the chapter source lock (or call
 * {@link writeChapterBodyLocked}).
 *
 * @param {object} input `{ root, bookId, chapterId, chapter, map, text, pageSegments }`.
 */
export async function writeChapterBody(input) {
  const { root, bookId, chapterId, chapter, map, text } = input
  const body = String(text ?? '')
  await writeAtomic(chapterTextPath(root, bookId, chapterId), body)
  const version = sha256(body)
  if (chapter !== undefined && chapter !== null) {
    chapter.source_version = version
    chapter.source_updated_at = new Date().toISOString()
    chapter.text_chars = body.trim().length
    if (Array.isArray(input.pageSegments)) {
      chapter.page_text_map = input.pageSegments.map(segment => ({
        pdf_page: segment.pdf_page,
        start: segment.start,
        end: segment.end,
      }))
    }
  }
  if (map !== undefined && map !== null) {
    await writeJson(layout(root).chapterMap(bookId), map)
  }
  return { version, chars: body.trim().length }
}

/** Convenience: take the chapter lock, then write. */
export function writeChapterBodyLocked(input) {
  return withChapterSourceLock(input.root, input.bookId, input.chapterId, () => writeChapterBody(input))
}
