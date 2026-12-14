/**
 * Shared RCA/ETSD scope filter.
 *
 * `generation_mode` and `allow_cross_book` are not advisory labels: every card,
 * chapter, claim and search hit must pass this filter before it can become model
 * context or counterevidence. A source whose book lineage cannot be resolved is
 * excluded (`scope_unresolved`), never silently included.
 *
 * @module humanities-kb/lib/hce/rca/scope-filter
 */

import { readJson } from '../../core/fsx.js'
import { layout } from '../../core/paths.js'
import { readCardFile } from '../../knowledge/store.js'
import { findCardFile } from '../adapters/knowledge.js'

/** Book id encoded in a chapter id. */
export function bookOfChapter(chapterId) {
  return String(chapterId ?? '').replace(/_ch\d{4}$/, '')
}

/** Read the book lineage of a knowledge card. */
export async function lineageOfCard(root, cardId) {
  const file = await findCardFile(root, cardId)
  if (file === undefined) return { book_ids: [], chapter_ids: [], resolved: false }
  const card = await readCardFile(file)
  if (card === undefined) return { book_ids: [], chapter_ids: [], resolved: false }
  return {
    book_ids: (card.meta?.book_ids ?? []).map(String),
    chapter_ids: (card.meta?.chapter_ids ?? []).map(String),
    resolved: (card.meta?.book_ids ?? []).length > 0 || (card.meta?.chapter_ids ?? []).length > 0,
  }
}

/** Read chapter lineage from a claim's evidence links. */
export async function lineageOfClaim(context, claimId) {
  const claim = await readJson(layout(context.root).epistemicClaim(claimId)).catch(() => undefined)
  if (claim === undefined) return { book_ids: [], chapter_ids: [], resolved: false }
  const links = [...(claim.evidence_links ?? []), ...(claim.counterevidence_links ?? [])]
  const books = new Set()
  const chapters = new Set()
  for (const link of links) {
    if (typeof link?.book_id === 'string') books.add(link.book_id)
    if (typeof link?.chapter_id === 'string') chapters.add(link.chapter_id)
  }
  return { book_ids: [...books], chapter_ids: [...chapters], resolved: books.size > 0 || chapters.size > 0 }
}

/** Read chapter lineage from a schema or relation ref if it encodes none: unresolved. */
export function lineageOfChapter(chapterId) {
  const book = bookOfChapter(chapterId)
  return { book_ids: book === '' ? [] : [book], chapter_ids: [String(chapterId)], resolved: book !== '' }
}

/**
 * Build the immutable scope filter used by context building and search.
 * @param {object} resolved resolved scope from `resolveRcaScope`.
 */
export function createScopeFilter(resolved) {
  const mode = resolved?.generation_mode ?? 'within_scope'
  const allowedBooks = new Set((resolved?.scope?.books ?? []).map(String))
  const chapterIds = mode === 'within_chapter'
    ? new Set((resolved?.scope?.chapter_refs ?? []).map(ref => String(ref.ref_id)))
    : null
  const allowCross = resolved?.scope?.allow_cross_book === true
  const conceptKeys = new Set((resolved?.scope?.concept_refs ?? []).map(ref => `${ref.ref_type}:${ref.ref_id}`))
  const claimKeys = new Set((resolved?.scope?.claim_refs ?? []).map(ref => `${ref.ref_type}:${ref.ref_id}`))
  const cardKeys = new Set((resolved?.scope?.card_refs ?? []).map(ref => `${ref.ref_type}:${ref.ref_id}`))
  const schemaKeys = new Set((resolved?.scope?.schema_refs ?? []).map(ref => `${ref.ref_type}:${ref.ref_id}`))
  const neighborhoodDepth = Math.max(0, Math.min(3, Number(resolved?.scope?.neighborhood_depth ?? 0) || 0))
  return {
    mode,
    allowedBooks,
    chapterIds,
    allowCross,
    conceptKeys,
    claimKeys,
    cardKeys,
    schemaKeys,
    neighborhoodDepth,
    /** True when a book may contribute material. */
    allowsBook(bookId) {
      if (allowCross || allowedBooks.size === 0) return true
      return bookId !== undefined && bookId !== null && allowedBooks.has(String(bookId))
    },
    /** True when a chapter may contribute material. */
    allowsChapter(chapterId) {
      if (chapterIds !== null && !chapterIds.has(String(chapterId))) return false
      return this.allowsBook(bookOfChapter(chapterId))
    },
    /** True when a card's lineage is inside the scope. */
    allowsCard(lineage) {
      if (lineage === null || lineage === undefined || lineage.resolved !== true) return false
      if (chapterIds !== null) {
        // Conservative: mixed lineage is not allowed to smuggle an out-of-scope
        // chapter in; every referenced chapter must be authorized.
        const chapters = lineage.chapter_ids ?? []
        if (chapters.length === 0 || !chapters.every(chapter => chapterIds.has(String(chapter)))) return false
      }
      if (allowCross) return true
      if (allowedBooks.size === 0) return true
      return (lineage.book_ids ?? []).every(book => allowedBooks.has(String(book)))
    },
    /** True when a claim's evidence lineage is inside the scope. */
    allowsClaim(lineage) {
      if (lineage === null || lineage === undefined || lineage.resolved !== true) return false
      if (chapterIds !== null) {
        const chapters = lineage.chapter_ids ?? []
        if (chapters.length === 0 || !chapters.every(chapter => chapterIds.has(String(chapter)))) return false
      }
      if (allowCross) return true
      if (allowedBooks.size === 0) return true
      return (lineage.book_ids ?? []).every(book => allowedBooks.has(String(book)))
    },
    /** Explicit locator groups that must all be satisfied when present. */
    locatorGroups() {
      return {
        concepts: conceptKeys,
        claims: claimKeys,
        cards: cardKeys,
        schemas: schemaKeys,
        books: allowedBooks,
        chapters: chapterIds,
      }
    },
    /** True when the scope has a hard single-book boundary to enforce on queries. */
    get enforcesBookBoundary() {
      return allowCross !== true && allowedBooks.size > 0
    },
    get constrainedByChapter() {
      return chapterIds !== null
    },
  }
}

/** Resolve a search hit to its book/chapter lineage. */
export async function lineageOfSearchHit(context, hit) {
  if (hit?.owner_kind === 'chapter') return lineageOfChapter(hit.owner_id)
  if (hit?.owner_kind === 'item') return lineageOfCard(context.root, hit.owner_id)
  return { book_ids: [], chapter_ids: [], resolved: false }
}

/** Filter one search hit; returns `{allowed, reason, lineage}`. */
export async function filterSearchHit(context, hit, filter) {
  const lineage = await lineageOfSearchHit(context, hit)
  if (lineage.resolved !== true) return { allowed: false, reason: 'scope_unresolved', lineage }
  const allowed = hit.owner_kind === 'chapter'
    ? filter.allowsChapter(hit.owner_id)
    : filter.allowsCard(lineage)
  return { allowed, reason: allowed ? null : 'scope_excluded', lineage }
}
