/**
 * Corpus inventory: read every book and every knowledge card the index knows.
 *
 * Enumeration is deliberately index-driven, not vector-driven: a similarity search
 * returns "relevant" material, not "all" material, and a synthesis that silently
 * analysed 60 of 900 cards would look complete while being wrong. The index is
 * the enumerator; each card file is then read in full because the digest of its
 * content is what makes incremental updates and resume safe.
 *
 * A card that cannot be read is recorded as a failure and the walk continues. A
 * card with no book or chapter goes to `__unassigned__`; it is never dropped.
 *
 * Nothing in this module writes.
 *
 * @module humanities-kb/lib/hce/corpus-synthesis/inventory
 */

import { layout } from '../../core/paths.js'
import { sha256 } from '../../core/fsx.js'
import { getCard } from '../../knowledge/store.js'
import { listClaims } from '../../epistemic/store.js'
import { listHceObjectsPage } from '../../hce/store.js'
import { loadKb } from '../../core/config.js'
import { ACE_INVENTORY_SCHEMA, ACE_UNASSIGNED, ACE_UNKNOWN_DISCIPLINE } from './constants.js'

/** Run `fn` over `items` with at most `limit` concurrent calls. */
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length)
  let cursor = 0
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      const index = cursor
      cursor += 1
      if (index >= items.length) return
      out[index] = await fn(items[index], index)
    }
  })
  await Promise.all(workers)
  return out
}

/** Discipline of a book/card as a plain string (never a hard-coded fixed list). */
export function disciplineOf(record) {
  const primary = record?.primary_discipline ?? record?.discipline?.primary ?? record?.discipline
  if (typeof primary === 'string' && primary.trim() !== '') return primary.trim()
  return ACE_UNKNOWN_DISCIPLINE
}

/** All discipline labels attached to a card (primary + secondary). */
function disciplinesOfCard(meta) {
  const out = []
  const primary = meta?.discipline?.primary
  if (typeof primary === 'string' && primary.trim() !== '') out.push(primary.trim())
  for (const value of Array.isArray(meta?.discipline?.secondary) ? meta.discipline.secondary : []) {
    if (typeof value === 'string' && value.trim() !== '') out.push(value.trim())
  }
  return [...new Set(out)]
}

/**
 * Build a full inventory of the bound knowledge base.
 *
 * @param {object} context `{ root, index, config }`.
 * @param {object} [options] `{ concurrency }`.
 * @returns {Promise<object>} inventory (cards carry their body; use `inventorySnapshot` to persist).
 */
export async function buildInventory(context, options = {}) {
  const { root, index } = context
  const kb = await loadKb(root).catch(() => undefined)
  const books = index.listBooks()
  const items = index.listItems({})
  const concurrency = Number.isSafeInteger(options.concurrency) ? Math.max(1, Math.min(16, options.concurrency)) : 6

  const chaptersByBook = new Map()
  for (const book of books) {
    chaptersByBook.set(book.book_id, index.listChapters(book.book_id))
  }

  const failures = []
  const cards = []
  await mapLimit(items, concurrency, async item => {
    const cardId = String(item?.id ?? '')
    if (cardId === '') {
      failures.push({ card_id: null, code: 'BAD_INDEX_ITEM', message: '索引条目没有 id' })
      return
    }
    let card
    try {
      card = await getCard(context, cardId)
    } catch (error) {
      failures.push({ card_id: cardId, code: String(error?.code ?? 'CARD_READ_FAILED'), message: String(error?.message ?? error).slice(0, 400) })
      return
    }
    const meta = card?.meta ?? {}
    const body = String(card?.body ?? '')
    const type = String(meta.type ?? item.type ?? 'unknown')
    const title = String(meta.title ?? item.title ?? cardId)
    const bookIds = (Array.isArray(meta.book_ids) ? meta.book_ids : Array.isArray(item.book_ids) ? item.book_ids : []).map(String)
    const chapterIds = (Array.isArray(meta.chapter_ids) ? meta.chapter_ids : Array.isArray(item.chapter_ids) ? item.chapter_ids : []).map(String)
    const fingerprint = sha256(JSON.stringify({
      type,
      title,
      body,
      book_ids: [...bookIds].sort(),
      chapter_ids: [...chapterIds].sort(),
      review_status: meta.review_status ?? item.review_status ?? null,
    }))
    cards.push({
      card_id: cardId,
      type,
      title,
      book_ids: bookIds,
      chapter_ids: chapterIds,
      disciplines: disciplinesOfCard(meta),
      review_status: String(meta.review_status ?? item.review_status ?? 'unknown'),
      confidence: meta.confidence ?? null,
      chars: body.length,
      content_hash: sha256(body),
      fingerprint,
      body,
      has_body: body.trim() !== '',
      version: Number.isSafeInteger(meta.version) ? meta.version : null,
    })
  })

  cards.sort((a, b) => a.card_id.localeCompare(b.card_id))

  // Group per book, keeping multi-book cards as references in each book.
  const cardsByBook = new Map(books.map(book => [book.book_id, []]))
  const unassigned = []
  for (const card of cards) {
    if (card.book_ids.length === 0) {
      unassigned.push(card.card_id)
      continue
    }
    for (const bookId of card.book_ids) {
      if (!cardsByBook.has(bookId)) cardsByBook.set(bookId, [])
      cardsByBook.get(bookId).push(card.card_id)
    }
  }

  const statusDistribution = {}
  for (const card of cards) statusDistribution[card.review_status] = (statusDistribution[card.review_status] ?? 0) + 1

  const bookRecords = books.map(book => {
    const discipline = disciplineOf(book)
    return {
      book_id: book.book_id,
      title: String(book.title ?? book.book_id),
      discipline,
      status: book.parse?.status ?? book.status ?? null,
      chapter_count: (chaptersByBook.get(book.book_id) ?? []).length,
      card_count: (cardsByBook.get(book.book_id) ?? []).length,
    }
  })

  const chapterRecords = []
  for (const book of books) {
    for (const chapter of chaptersByBook.get(book.book_id) ?? []) {
      chapterRecords.push({
        book_id: book.book_id,
        chapter_id: chapter.chapter_id,
        title: String(chapter.title ?? ''),
        ordinal: chapter.ordinal ?? null,
        status: chapter.status ?? null,
      })
    }
  }

  const disciplines = [...new Set(bookRecords.map(book => book.discipline))].sort()
  const supplementary = await collectSupplementary(context, { limit: 50 })

  return {
    schema_version: ACE_INVENTORY_SCHEMA,
    kb_id: kb?.kb_id ?? null,
    built_at: new Date().toISOString(),
    books: bookRecords,
    chapters: chapterRecords,
    cards,
    unassigned,
    counts: {
      books_total: bookRecords.length,
      chapters_total: chapterRecords.length,
      cards_total: cards.length,
      cards_readable: cards.length,
      cards_failed: failures.length,
      cards_unassigned: unassigned.length,
      disciplines,
      status_distribution: statusDistribution,
      cards_by_book: Object.fromEntries([...cardsByBook.entries()].map(([bookId, ids]) => [bookId, ids.length]).sort((a, b) => a[0].localeCompare(b[0]))),
    },
    failures,
    supplementary,
    source_manifest: buildSourceManifest({ kb_id: kb?.kb_id ?? null, books: bookRecords, cards }),
  }
}

/**
 * Existing HCE objects and epistemic claims as *supplementary* context only.
 * Bounded: the inventory records counts and a bounded id sample, never the whole
 * store, and never treats them as a replacement for original cards.
 */
async function collectSupplementary(context, options = {}) {
  const limit = Number.isSafeInteger(options.limit) ? Math.max(1, Math.min(200, options.limit)) : 50
  const claims = await listClaims(context.root, {}).catch(() => [])
  const out = {
    epistemic_claims: {
      total: claims.length,
      sample: claims.slice(0, limit).map(claim => ({
        claim_id: claim.claim_id ?? null,
        claim_type: claim.claim_type ?? null,
        epistemic_status: claim.epistemic_status ?? null,
      })),
      truncated: claims.length > limit,
    },
    hce_objects: {},
  }
  for (const type of ['concept', 'relation', 'mechanism', 'theory', 'lens', 'structure', 'framework']) {
    const page = await listHceObjectsPage(context.root, type, { limit: 20 }).catch(() => null)
    out.hce_objects[type] = page === null
      ? { total: 0, sample_ids: [], truncated: false, unavailable: true }
      : {
          total: page.total,
          sample_ids: page.items.slice(0, 20).map(item => item.object_id).filter(Boolean),
          truncated: page.next_offset !== null,
        }
  }
  return out
}

/** Persistable inventory snapshot: metadata and digests only, no card bodies. */
export function inventorySnapshot(inventory) {
  return {
    schema_version: inventory.schema_version,
    kb_id: inventory.kb_id,
    built_at: inventory.built_at,
    books: inventory.books,
    chapters: inventory.chapters,
    counts: inventory.counts,
    failures: inventory.failures,
    unassigned: inventory.unassigned,
    supplementary: inventory.supplementary,
    cards: inventory.cards.map(card => ({
      card_id: card.card_id,
      type: card.type,
      title: card.title,
      book_ids: card.book_ids,
      chapter_ids: card.chapter_ids,
      disciplines: card.disciplines,
      review_status: card.review_status,
      confidence: card.confidence,
      chars: card.chars,
      content_hash: card.content_hash,
      fingerprint: card.fingerprint,
      version: card.version,
    })),
  }
}

/** Source manifest: what this run read, with stable content fingerprints. */
export function buildSourceManifest({ kb_id, books, cards }) {
  const cardMap = {}
  for (const card of [...cards].sort((a, b) => a.card_id.localeCompare(b.card_id))) {
    cardMap[card.card_id] = {
      fingerprint: card.fingerprint,
      content_hash: card.content_hash,
      chars: card.chars,
      type: card.type,
      title: card.title,
      book_ids: card.book_ids,
      chapter_ids: card.chapter_ids,
      review_status: card.review_status,
    }
  }
  const bookMap = {}
  for (const book of books) {
    bookMap[book.book_id] = { title: book.title, discipline: book.discipline, card_count: book.card_count }
  }
  return {
    schema_version: ACE_INVENTORY_SCHEMA,
    kb_id,
    generated_at: new Date().toISOString(),
    cards: cardMap,
    books: bookMap,
  }
}

/** Where the inventory artefact for one run lives. */
export function inventoryPath(root, runId) {
  return layout(root).aceInventory(runId)
}

/** Cards grouped by book for batching; unassigned cards are their own group. */
export function groupCardsForBatching(inventory) {
  const byId = new Map(inventory.cards.map(card => [card.card_id, card]))
  const groups = []
  const assigned = new Map()
  for (const book of inventory.books) {
    const cards = inventory.cards.filter(card => card.book_ids.includes(book.book_id))
    assigned.set(book.book_id, new Set(cards.map(card => card.card_id)))
    groups.push({ book_id: book.book_id, book_title: book.title, discipline: book.discipline, cards })
  }
  const unassignedCards = inventory.cards.filter(card => card.book_ids.length === 0)
  if (unassignedCards.length > 0) {
    groups.push({ book_id: ACE_UNASSIGNED, book_title: '未归属书籍的卡片', discipline: ACE_UNKNOWN_DISCIPLINE, cards: unassignedCards })
  }
  // Cards that reference a book id the index does not list are neither assigned nor
  // unassigned by the loop above; put them in the unassigned group instead of losing them.
  for (const card of byId.values()) {
    const known = card.book_ids.some(bookId => assigned.has(bookId))
    if (!known && card.book_ids.length > 0) {
      let group = groups.find(entry => entry.book_id === ACE_UNASSIGNED)
      if (group === undefined) {
        group = { book_id: ACE_UNASSIGNED, book_title: '未归属书籍的卡片', discipline: ACE_UNKNOWN_DISCIPLINE, cards: [] }
        groups.push(group)
      }
      group.cards.push(card)
    }
  }
  return groups
}
