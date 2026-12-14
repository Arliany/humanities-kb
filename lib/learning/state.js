/**
 * Learning state: queue, progress, checkpoints.
 *
 * Completion is computed from chapter states, never from how many summaries
 * exist. A book is "done" only when every chapter is `qa_passed`; anything
 * `unparsable` is reported as a gap instead of being averaged away.
 *
 * @module humanities-kb/lib/learning/state
 */

import path from 'node:path'
import { readJson, writeJson, ensureDir } from '../core/fsx.js'
import { layout } from '../core/paths.js'
import { withFileLock } from '../core/lock.js'

/** Chapter states and how each counts toward completion. */
export const CHAPTER_STATES = Object.freeze({
  pending: { label: '待阅读', credit: 0, terminal: false },
  reading: { label: '阅读中', credit: 0.25, terminal: false },
  analyzed: { label: '初步分析完成', credit: 0.75, terminal: false },
  qa_passed: { label: '质量检查通过', credit: 1, terminal: true },
  needs_review: { label: '需复核', credit: 0.5, terminal: false },
  unparsable: { label: '无法解析', credit: 0, terminal: true },
})

/**
 * Body text a chapter needs before learning can produce a citable card.
 *
 * The same threshold gates the OCR unlocker and the learning worker, so "valid"
 * here means "the pipeline can read it", not "a human would find it interesting".
 * A cover, a copyright page, a blank page or a page whose text layer is missing
 * all fall below it.
 */
export const MIN_CHAPTER_TEXT_CHARS = 200

/**
 * Front-matter titles. These only name the *reason* a chapter is invalid; the
 * decision itself is always driven by the text threshold below, so a 目录 chapter
 * that already produced cards is never retroactively called invalid.
 */
const FRONT_MATTER_TITLE = [
  /^(cover|front cover|back cover|title page|half ?title( page)?|copyright( page)?|imprint|table of ?contents|contents|blank( page)?)$/i,
  /^(封面|封底|书名页|题名页|扉页|版权页|版权信息|版权声明|空白页|目录|目次)$/,
]

/**
 * Decide whether a chapter can be learned at all, and why not.
 *
 * The order matters: `unparsable` is a recorded verdict from the parser, the text
 * threshold is a measurement, and the title only refines the label.
 *
 * @param {object} chapter chapter row (status + payload fields).
 * @returns {{learnable: boolean, reason: string|null, label: string}}
 */
export function classifyChapter(chapter) {
  const status = chapter?.status ?? 'pending'
  if (status === 'unparsable') {
    return { learnable: false, reason: 'unparsable', label: '无法解析' }
  }
  const chars = chapter?.text_chars
  // A missing measurement is not evidence of an empty chapter: chapters seeded by
  // hand or by an older index may carry no text_chars, and calling those invalid
  // would silently drop real work from the queue.
  if (typeof chars === 'number' && Number.isFinite(chars) && chars < MIN_CHAPTER_TEXT_CHARS) {
    const title = String(chapter?.title ?? '').trim()
    const frontMatter = FRONT_MATTER_TITLE.some(pattern => pattern.test(title))
    return frontMatter
      ? { learnable: false, reason: 'front_matter', label: '封面/版权页/空白页' }
      : { learnable: false, reason: 'no_text', label: '正文缺失（空白页或扫描页）' }
  }
  return { learnable: true, reason: null, label: '可学习' }
}

/** States that mean "a draft or a reviewed card exists for this chapter". */
const LEARNED_STATES = new Set(['analyzed', 'needs_review', 'qa_passed'])

/**
 * Split a chapter list into learned / unlearned / invalid.
 *
 * `learnable === learned + pending` and `total === learnable + invalid` always
 * hold, so a panel can show the three numbers without them contradicting.
 *
 * @param {Array} chapters chapter rows.
 */
export function auditChapters(chapters) {
  const audit = {
    total: chapters.length,
    learnable: 0,
    learned: 0,
    pending: 0,
    invalid: 0,
    invalid_reasons: {},
    by_state: {},
  }
  for (const chapter of chapters) {
    const status = chapter.status ?? 'pending'
    const verdict = classifyChapter(chapter)
    if (!verdict.learnable) {
      audit.invalid += 1
      audit.invalid_reasons[verdict.reason] = (audit.invalid_reasons[verdict.reason] ?? 0) + 1
      continue
    }
    audit.learnable += 1
    audit.by_state[status] = (audit.by_state[status] ?? 0) + 1
    if (LEARNED_STATES.has(status)) audit.learned += 1
    else audit.pending += 1
  }
  return audit
}

/** Read the persisted progress document. */
export async function readProgress(root) {
  const data = await readJson(layout(root).progress)
  return data ?? { updated_at: null, books: {} }
}

/** Write the progress document. */
export async function writeProgress(root, progress) {
  const next = { ...progress, updated_at: new Date().toISOString() }
  await writeJson(layout(root).progress, next)
  return next
}

/** Read one book's checkpoint. */
export async function readCheckpoint(root, bookId) {
  return readJson(layout(root).checkpoint(bookId))
}

/**
 * Record the last reliable point in a book.
 * @param {string} root knowledge-base root.
 * @param {string} bookId book id.
 * @param {object} checkpoint `{ chapter_id, chapter_ordinal, chapters_done, note }`.
 */
export async function writeCheckpoint(root, bookId, checkpoint) {
  await ensureDir(path.join(layout(root).root, 'learning-state', 'checkpoints'))
  const file = layout(root).checkpoint(bookId)
  return withFileLock(file, async () => {
    const previous = (await readCheckpoint(root, bookId)) ?? { book_id: bookId, history: [] }
    const history = Array.isArray(previous.history) ? previous.history.slice(-20) : []
    history.push({ ...checkpoint, at: new Date().toISOString() })
    const next = {
      book_id: bookId,
      updated_at: new Date().toISOString(),
      last_chapter_id: checkpoint.chapter_id ?? previous.last_chapter_id ?? null,
      last_chapter_ordinal: checkpoint.chapter_ordinal ?? previous.last_chapter_ordinal ?? null,
      chapters_done: checkpoint.chapters_done ?? previous.chapters_done ?? 0,
      history,
    }
    await writeJson(layout(root).checkpoint(bookId), next)
    return next
  })
}

/**
 * Compute coverage from chapter states.
 * @param {object} index open index.
 * @param {string} [bookId] restrict to one book.
 */
export function coverage(index, bookId) {
  const books = bookId === undefined ? index.listBooks() : [index.getBook(bookId)].filter(Boolean)
  const perBook = []
  let totalChapters = 0
  let totalLearnable = 0
  let credit = 0
  let done = 0
  const stateCounts = {}
  for (const book of books) {
    const chapters = index.listChapters(book.book_id)
    const audit = auditChapters(chapters)
    let bookCredit = 0
    let bookDone = 0
    for (const chapter of chapters) {
      const verdict = classifyChapter(chapter)
      if (!verdict.learnable) continue
      const state = CHAPTER_STATES[chapter.status] ?? CHAPTER_STATES.pending
      bookCredit += state.credit
      if (chapter.status === 'qa_passed') bookDone += 1
      stateCounts[chapter.status ?? 'pending'] = (stateCounts[chapter.status ?? 'pending'] ?? 0) + 1
    }
    totalChapters += chapters.length
    totalLearnable += audit.learnable
    credit += bookCredit
    done += bookDone
    perBook.push({
      book_id: book.book_id,
      title: book.title,
      chapters: chapters.length,
      learnable: audit.learnable,
      learned: audit.learned,
      pending: audit.pending,
      invalid: audit.invalid,
      qa_passed: bookDone,
      unparsable: chapters.filter(chapter => chapter.status === 'unparsable').length,
      // Cover pages and textless scans are not learnable content, so they must not
      // hold a book below 100% forever; the credit still keeps review work visible.
      completion: audit.learnable === 0 ? 0 : round(bookCredit / audit.learnable),
    })
  }
  return {
    books: perBook,
    total_chapters: totalChapters,
    total_learnable: totalLearnable,
    total_invalid: totalChapters - totalLearnable,
    fully_checked_chapters: done,
    completion: totalLearnable === 0 ? 0 : round(credit / totalLearnable),
    chapter_states: stateCounts,
  }
}

function round(value) {
  return Math.round(value * 1000) / 1000
}

/**
 * Mirror every chapter state into `learning-state/progress.json`.
 *
 * The index is derived data, so reading progress must also live in a file — that
 * is what a migration package carries and what survives a rebuilt index.
 *
 * @param {string} root knowledge-base root.
 * @param {object} index open index.
 */
export async function persistProgress(root, index) {
  const books = {}
  for (const book of index.listBooks()) {
    const chapters = {}
    for (const chapter of index.listChapters(book.book_id)) {
      chapters[chapter.chapter_id] = {
        ordinal: chapter.ordinal,
        title: chapter.title,
        status: chapter.status ?? 'pending',
        pdf_pages: chapter.pdf_pages,
        printed_pages: chapter.printed_pages,
      }
    }
    books[book.book_id] = { title: book.title, chapters }
  }
  const file = layout(root).progress
  // Two writers (a note save and a quality check, or a reindex restoring state)
  // would otherwise overwrite each other with stale snapshots.
  return withFileLock(file, () => writeProgress(root, { books }))
}

/**
 * Re-apply stored chapter states onto a freshly built index.
 *
 * Called after an import or reparse so that a rebuilt index does not silently
 * reset a book to "nothing read". Unknown chapter ids are ignored; a terminal
 * state stored for a chapter that no longer exists is simply dropped.
 *
 * @returns {Promise<number>} number of chapters whose state was restored.
 */
export async function restoreProgress(root, index) {
  const progress = await readProgress(root)
  let restored = 0
  for (const [bookId, bookEntry] of Object.entries(progress.books ?? {})) {
    if (index.getBook(bookId) === undefined) continue
    const store = bookEntry?.chapters ?? {}
    const existing = index.listChapters(bookId)
    for (const chapter of existing) {
      const stored = store[chapter.chapter_id]
      if (stored === undefined || CHAPTER_STATES[stored.status] === undefined) continue
      if ((chapter.status ?? 'pending') !== 'pending') continue
      index.setChapterStatus(bookId, chapter.chapter_id, stored.status)
      restored += 1
    }
  }
  return restored
}

/**
 * Pick the next unit of work.
 *
 * Order: a book that already has a checkpoint and unfinished chapters first
 * (continue what was started), then the oldest imported book. Within a book the
 * lowest unfinished chapter ordinal wins, except that `needs_review` chapters come
 * before untouched ones so gaps are closed before new ground is opened.
 */
export function nextTask(index) {
  const books = index.listBooks()
  const ranked = books
    .map(book => {
      const chapters = index.listChapters(book.book_id)
      const unfinished = chapters.filter(chapter =>
        classifyChapter(chapter).learnable && chapter.status !== 'qa_passed')
      return { book, chapters, unfinished }
    })
    .filter(entry => entry.unfinished.length > 0)
    .sort((a, b) => {
      const aStarted = a.chapters.some(chapter => chapter.status !== 'pending') ? 0 : 1
      const bStarted = b.chapters.some(chapter => chapter.status !== 'pending') ? 0 : 1
      if (aStarted !== bStarted) return aStarted - bStarted
      return String(a.book.created_at ?? '').localeCompare(String(b.book.created_at ?? ''))
    })
  if (ranked.length === 0) return undefined
  const entry = ranked[0]
  const review = entry.unfinished.find(chapter => chapter.status === 'needs_review')
  const chapter = review ?? entry.unfinished.sort((a, b) => (a.ordinal ?? 0) - (b.ordinal ?? 0))[0]
  return { book: entry.book, chapter, remainingInBook: entry.unfinished.length }
}

/**
 * Move a chapter to a new state, validating the transition.
 * @returns {{ok: boolean, from: string, to: string, reason?: string}}
 */
export function transitionChapter(index, bookId, chapterId, nextState) {
  const chapters = index.listChapters(bookId)
  const chapter = chapters.find(entry => entry.chapter_id === chapterId)
  if (chapter === undefined) return { ok: false, from: undefined, to: nextState, reason: 'chapter not found' }
  if (CHAPTER_STATES[nextState] === undefined) return { ok: false, from: chapter.status, to: nextState, reason: 'unknown state' }
  const from = chapter.status ?? 'pending'
  const allowed = {
    pending: ['reading', 'unparsable', 'needs_review'],
    reading: ['analyzed', 'needs_review', 'pending', 'unparsable'],
    analyzed: ['qa_passed', 'needs_review'],
    needs_review: ['analyzed', 'qa_passed', 'reading'],
    qa_passed: ['needs_review'],
    unparsable: ['pending', 'reading'],
  }
  if (!(allowed[from] ?? []).includes(nextState)) {
    return { ok: false, from, to: nextState, reason: `transition ${from} → ${nextState} is not allowed` }
  }
  index.setChapterStatus(bookId, chapterId, nextState)
  return { ok: true, from, to: nextState }
}
