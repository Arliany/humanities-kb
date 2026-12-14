/**
 * Stable identifier helpers.
 *
 * Identifiers are content-derived so the same book keeps the same `book_id`
 * after being copied to another machine, and so a knowledge item keeps its id
 * when re-saved. That is what makes merge/conflict detection possible later.
 *
 * @module humanities-kb/lib/core/ids
 */

import { createHash } from 'node:crypto'

/** Short, lowercase, filesystem-safe digest. */
export function shortHash(input, length = 12) {
  return createHash('sha256').update(String(input)).digest('hex').slice(0, length)
}

/** Book id derived from the file's SHA-256. */
export function bookIdFromHash(sha256) {
  return `bk_${String(sha256).slice(0, 12)}`
}

/** Chapter id scoped to its book and ordinal (stable across re-parses). */
export function chapterId(bookId, ordinal) {
  return `${bookId}_ch${String(ordinal).padStart(4, '0')}`
}

/**
 * Knowledge item id. Derived from type + normalized title + book, so saving the
 * same concept twice updates one item instead of creating a duplicate.
 */
export function itemId(type, title, bookId) {
  const normalized = String(title).normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ')
  return `k_${shortHash(`${type}::${normalized}::${bookId ?? '-'}`)}`
}

/** Relation id derived from both ends and the relation type. */
export function relationId(from, to, type) {
  return `r_${shortHash(`${from}>${to}:${type}`)}`
}

/** Filesystem-safe slug for a human-readable file name. */
export function slug(text, fallback = 'item') {
  const cleaned = String(text ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .trim()
    .replace(/\s+/g, '-')
    .slice(0, 80)
  return cleaned === '' ? fallback : cleaned
}
