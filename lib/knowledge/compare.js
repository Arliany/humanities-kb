/**
 * Cross-book concept comparison.
 *
 * The module does **not** decide that two same-named terms are the same concept.
 * It gathers what each book actually says around the term — concept cards first,
 * raw passages second — with page anchors, and lays the results side by side
 * together with the comparison dimensions the specification requires
 * (original context, definition, relation type, what must not be swapped).
 *
 * The judgement stays with the reader or the model: the tool refuses to emit a
 * merged definition, because 「术语相同」 is not evidence of 「概念相同」.
 *
 * @module humanities-kb/lib/knowledge/compare
 */

import { readJson } from '../core/fsx.js'
import { layout } from '../core/paths.js'
import { readChapterText } from '../ingest/import.js'

/** Pull the card fields that matter for a comparison. */
function cardSummary(card) {
  return {
    item_id: card.meta.id,
    title: card.meta.title,
    aliases: card.meta.aliases ?? [],
    type: card.meta.type,
    definition_contextual: sectionOf(card.body, ['语境定义', '文本定位', '核心问题']),
    boundaries: sectionOf(card.body, ['概念边界', '与前后的关系']),
    function_in_theory: sectionOf(card.body, ['理论功能', '本章功能']),
    scope: sectionOf(card.body, ['适用范围', '待复核']) ?? card.meta.scope_and_limits ?? null,
    confidence: card.meta.confidence ?? null,
    review_status: card.meta.review_status ?? null,
    evidence: (card.meta.evidence ?? []).map(entry => ({
      chapter_id: entry.chapter_id,
      pdf_page: entry.pdf_page ?? null,
      printed_page: entry.printed_page ?? null,
      snippet: entry.anchor_snippet ?? null,
    })),
  }
}

/** First non-empty section among the given names. */
function sectionOf(body, names) {
  for (const name of names) {
    const match = String(body ?? '').match(new RegExp(`^##\\s+${name}\\s*$\\r?\\n([\\s\\S]*?)(?=\\r?\\n##\\s|$)`, 'm'))
    if (match !== null && match[1].trim() !== '') return match[1].trim().slice(0, 1200)
  }
  return null
}

/**
 * Compare one term across books.
 * @param {object} context `{ root, index, config }`.
 * @param {object} request `{ term, bookIds?, limit?, passagesPerBook? }`.
 * @returns {Promise<object>}
 */
export async function compareConcept(context, request) {
  const { root, index } = context
  const term = String(request.term ?? '').trim()
  if (term === '') throw Object.assign(new Error('term 不能为空'), { code: 'BAD_ARGUMENT' })
  const books = index.listBooks().filter(book => (Array.isArray(request.bookIds) && request.bookIds.length > 0 ? request.bookIds.includes(book.book_id) : true))
  const passagesPerBook = Number.isSafeInteger(request.passagesPerBook) ? request.passagesPerBook : 3

  const entries = []
  for (const book of books) {
    const cards = []
    for (const item of index.listItems({ bookId: book.book_id }).filter(candidate => matchesTerm(candidate, term)).slice(0, 6)) {
      // The index only carries a preview; the card file is the authority.
      try {
        const { getCard } = await import('./store.js')
        const card = await getCard(context, item.id)
        cards.push(cardSummary(card))
      } catch {
        cards.push(cardSummary({ meta: item, body: item.body_preview ?? '' }))
      }
    }

    const hits = index.searchFts(term, { limit: passagesPerBook * 3, bookId: book.book_id, ownerKinds: ['chapter'] })
    const passages = []
    for (const hit of hits) {
      if (passages.length >= passagesPerBook) break
      const chunk = index.getChunk(hit.owner_kind, hit.owner_id, hit.ordinal)
      if (chunk === undefined) continue
      const chapterMap = await readJson(layout(root).chapterMap(book.book_id))
      const chapter = (chapterMap?.chapters ?? []).find(candidate => candidate.chapter_id === hit.owner_id)
      passages.push({
        chapter_id: hit.owner_id,
        chapter_title: chapter?.title ?? null,
        pdf_pages: chapter?.pdf_pages ?? null,
        printed_pages: chapter?.printed_pages ?? null,
        snippet: String(chunk.text ?? '').slice(0, 500),
      })
    }

    entries.push({
      book_id: book.book_id,
      title: book.title,
      authors: book.authors ?? [],
      year: book.year ?? null,
      discipline: book.primary_discipline ?? null,
      language: book.language ?? null,
      cards,
      passages,
      has_card: cards.length > 0,
      text_available: passages.length > 0,
    })
  }

  const withCards = entries.filter(entry => entry.has_card)
  const notes = []
  if (withCards.length === 0) {
    notes.push('没有任何一本书存在该术语的知识卡：下面只有原文片段，不能据此断言概念等价。')
  } else if (withCards.length < entries.length) {
    const missing = entries.filter(entry => !entry.has_card).map(entry => entry.title ?? entry.book_id)
    notes.push(`以下书的该术语只有原文片段、没有概念卡：${missing.join('；')}。先为它们建卡，比较才有可比性。`)
  }
  if (entries.some(entry => !entry.text_available)) {
    notes.push('有的书在本术语上检索不到正文（可能是扫描页未 OCR，或译名不同）；请换用原文术语或别名再查。')
  }

  return {
    ok: true,
    term,
    books_compared: entries.length,
    entries,
    comparison_guide: {
      dimensions: [
        '原文术语与语种：同一个中文词可能对应不同原文词',
        '语境定义：各自的作者在各自理论里怎么用',
        '关联性质：相似 / 互补 / 借用 / 转化 / 批判 / 竞争 / 仅词语相同',
        '不可互换之处：把 A 的定义套到 B 上会在哪里出错',
      ],
      warning: '本结果不对概念作同一性判定，也不生成合并后的定义：术语相同不等于概念相同。',
    },
    notes,
    next_steps: [
      '为缺卡的书补一张 concept 卡，或改写检索词为原文术语/别名',
      '用 hkb_relation_save 记录 compares_with / distinction，并在 note 里写明比较维度与不可互换之处',
    ],
  }
}

/** Does this item match the term by title or alias? */
function matchesTerm(item, term) {
  const needle = term.toLowerCase()
  const title = String(item.title ?? '').toLowerCase()
  // `needle.includes('')` is always true, so an empty or one-character title would
  // otherwise make every item match every query.
  const titleMatches = title.length >= 2 && (title.includes(needle) || needle.includes(title))
  if (titleMatches || title === needle) return true
  const aliases = Array.isArray(item.aliases) ? item.aliases : []
  return aliases.some(alias => {
    const value = String(alias).toLowerCase()
    return value.length >= 2 && (value.includes(needle) || needle.includes(value))
  })
}

/** Re-exported for callers that need the raw chapter text around a page. */
export async function chapterContext(root, bookId, chapterId) {
  return readChapterText(root, bookId, chapterId)
}
