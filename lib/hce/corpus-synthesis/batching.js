/**
 * Card batching: turn the inventory into model-sized, traceable units.
 *
 * Why this exists rather than "send the corpus to the model": a real library has
 * far more text than one context window, and a truncated request that does not say
 * so is worse than a slow job. Batches are packed by character budget *and* card
 * count, keep one book/chapter together when possible, and split an over-long card
 * into numbered parts that all point back at the same `card_id`.
 *
 * The batch key is content-derived: re-running the same corpus produces the same
 * keys, so a resume can skip finished work without a separate ledger.
 *
 * Nothing here writes or calls a model.
 *
 * @module humanities-kb/lib/hce/corpus-synthesis/batching
 */

import { ACE_UNASSIGNED, ACE_UNKNOWN_DISCIPLINE } from './constants.js'
import { batchKey } from './ids.js'

/** Render one card (or one part of a long card) as the model input block. */
export function renderCardUnit(unit) {
  const card = unit.card
  const part = unit.part_total > 1 ? ` p${unit.part_index}/${unit.part_total}` : ''
  const books = card.book_ids.length > 0 ? card.book_ids.join(', ') : ACE_UNASSIGNED
  const chapters = card.chapter_ids.length > 0 ? card.chapter_ids.join(', ') : '无'
  return [
    `[CARD:${card.card_id}${part}]`,
    `类型：${card.type}｜标题：${card.title}｜状态：${card.review_status}｜书籍：${books}｜章节：${chapters}｜字符：${unit.chars}`,
    unit.text,
  ].join('\n')
}

/** Split one card into parts no longer than `partChars`. */
export function splitCard(card, partChars) {
  const body = String(card.body ?? '')
  const limit = Math.max(200, partChars)
  if (body.length <= limit) {
    return [{ card, part_index: 1, part_total: 1, chars: body.length, text: body }]
  }
  const total = Math.ceil(body.length / limit)
  const units = []
  for (let index = 0; index < total; index += 1) {
    const slice = body.slice(index * limit, (index + 1) * limit)
    units.push({ card, part_index: index + 1, part_total: total, chars: slice.length, text: slice })
  }
  return units
}

/** Chapter bucket key: cards of one chapter stay adjacent when packing. */
function chapterKeyOf(card) {
  return card.chapter_ids.length > 0 ? card.chapter_ids[0] : ''
}

/**
 * Plan batches for the inventory.
 *
 * @param {object} inventory from `buildInventory`.
 * @param {object} options resolved synthesis options.
 * @param {object} [filters] `{ cardIds?: Set<string> }` (incremental subset).
 * @returns {{batches: Array<object>, stats: object, warnings: string[]}}
 */
export function planBatches(inventory, options, filters = {}) {
  const cardFilter = filters.cardIds instanceof Set ? filters.cardIds : null
  const countSkipped = filters.countSkipped !== false
  const warnings = []
  const batches = []
  let skippedCards = 0
  let splitCards = 0
  let parts = 0

  // Batch grouping uses the primary book only: a multi-book card is analysed once
  // and its result is reused by every book dossier it belongs to.
  const groups = new Map()
  for (const card of inventory.cards) {
    if (cardFilter !== null && !cardFilter.has(card.card_id)) {
      // Incremental: an unchanged card is carried over by the previous version, not
      // "skipped". Counting it as skipped would make coverage look worse than it is.
      if (countSkipped) skippedCards += 1
      continue
    }
    if (card.has_body !== true) {
      skippedCards += 1
      warnings.push(`卡片 ${card.card_id} 正文为空，已跳过分析`)
      continue
    }
    const bookId = card.book_ids[0] ?? ACE_UNASSIGNED
    const key = `${bookId}\u0000${chapterKeyOf(card)}`
    if (!groups.has(key)) groups.set(key, { bookId, chapterId: chapterKeyOf(card) || null, cards: [] })
    groups.get(key).cards.push(card)
  }

  const ordered = [...groups.values()].sort((a, b) => {
    const bookCompare = String(a.bookId).localeCompare(String(b.bookId))
    if (bookCompare !== 0) return bookCompare
    return String(a.chapterId ?? '').localeCompare(String(b.chapterId ?? ''))
  })

  for (const group of ordered) {
    const chapterTitle = group.chapterId === null
      ? null
      : inventory.chapters.find(chapter => chapter.chapter_id === group.chapterId)?.title ?? null
    const bookTitle = group.bookId === ACE_UNASSIGNED
      ? '未归属书籍的卡片'
      : inventory.books.find(book => book.book_id === group.bookId)?.title ?? group.bookId
    const discipline = group.bookId === ACE_UNASSIGNED
      ? ACE_UNKNOWN_DISCIPLINE
      : inventory.books.find(book => book.book_id === group.bookId)?.discipline ?? ACE_UNKNOWN_DISCIPLINE

    const units = []
    for (const card of group.cards.sort((a, b) => a.card_id.localeCompare(b.card_id))) {
      const partsHere = splitCard(card, options.long_card_part_chars)
      if (partsHere.length > 1) {
        splitCards += 1
        warnings.push(`卡片 ${card.card_id} 超过单段上限，已分成 ${partsHere.length} 段`)
      }
      units.push(...partsHere)
    }
    parts += units.length

    let current = []
    let currentChars = 0
    const flush = () => {
      if (current.length === 0) return
      const cardSlots = new Set(current.map(unit => unit.card.card_id)).size
      const body = current.map(renderCardUnit).join('\n\n')
      const cards = current.map(unit => ({
        card_id: unit.card.card_id,
        part_index: unit.part_index,
        part_total: unit.part_total,
        chars: unit.chars,
        fingerprint: unit.card.fingerprint,
      }))
      batches.push({
        batch_key: batchKey(group.bookId, group.chapterId, cards),
        book_id: group.bookId,
        book_title: bookTitle,
        discipline,
        chapter_id: group.chapterId,
        chapter_title: chapterTitle,
        cards,
        card_count: cardSlots,
        parts_count: cards.length,
        text_chars: body.length,
        prompt_text: body,
      })
      current = []
      currentChars = 0
    }

    for (const unit of units) {
      const unitChars = unit.chars + 220
      const wouldOverflowChars = currentChars + unitChars > options.batch_max_chars
      const cardSlots = new Set(current.map(entry => entry.card.card_id)).size
      const addingNewCard = !current.some(entry => entry.card.card_id === unit.card.card_id)
      const wouldOverflowCards = addingNewCard && cardSlots >= options.batch_max_cards
      if (current.length > 0 && (wouldOverflowChars || wouldOverflowCards)) flush()
      current.push(unit)
      currentChars += unitChars
    }
    flush()
  }

  batches.sort((a, b) => a.batch_key.localeCompare(b.batch_key))
  const plannedCardIds = new Set(batches.flatMap(batch => batch.cards.map(card => card.card_id)))
  return {
    batches,
    stats: {
      batches_total: batches.length,
      cards_planned: plannedCardIds.size,
      cards_skipped: skippedCards,
      cards_split: splitCards,
      parts_total: parts,
      batches_by_book: batches.reduce((acc, batch) => {
        acc[batch.book_id] = (acc[batch.book_id] ?? 0) + 1
        return acc
      }, {}),
    },
    warnings,
  }
}

/** Render a batch as JSON-safe metadata for reports (no body text). */
export function batchSummary(batch) {
  return {
    batch_key: batch.batch_key,
    book_id: batch.book_id,
    book_title: batch.book_title,
    chapter_id: batch.chapter_id,
    chapter_title: batch.chapter_title,
    card_count: batch.card_count,
    parts_count: batch.parts_count,
    text_chars: batch.text_chars,
    cards: batch.cards,
  }
}
