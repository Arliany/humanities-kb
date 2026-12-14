/**
 * Read-only adapter for existing knowledge cards and their books/chapters.
 *
 * Nothing here writes. The HCE layer may cite a card, but it never edits one:
 * the card stays authoritative for what the author said, and HCE supplies the
 * cognitive interpretation on top.
 *
 * @module humanities-kb/lib/hce/adapters/knowledge
 */

import path from 'node:path'

import { exists, readJson, readJsonl, readText, sha256, walkFiles } from '../../core/fsx.js'
import { readCardFile } from '../../knowledge/store.js'

const CARD_DIRS = ['concepts', 'arguments', 'close-readings', 'chapter-notes', 'book-overviews']

/** Locate a card file by id, including book overviews stored per book. */
export async function findCardFile(root, id) {
  for (const dir of CARD_DIRS) {
    const file = path.join(root, 'knowledge', dir, `${id}.md`)
    if (await exists(file)) return file
  }
  const booksDir = path.join(root, 'knowledge', 'books')
  if (!(await exists(booksDir))) return undefined
  const files = await walkFiles(booksDir, { extensions: ['.md'], maxFiles: 20000 })
  for (const file of files) {
    if (path.basename(file) !== 'overview.md') continue
    const card = await readCardFile(file).catch(() => undefined)
    if (card?.meta?.id === id) return file
  }
  return undefined
}

/** Resolve one `knowledge_card` reference. */
export async function resolveCard(context, id) {
  const file = await findCardFile(context.root, id)
  if (file === undefined) return { status: 'missing', target: null, revision: null }
  const text = await readText(file)
  const card = await readCardFile(file)
  if (card === undefined) return { status: 'missing', target: null, revision: null }
  return {
    status: 'resolved',
    target: { card_id: id, type: card.meta?.type ?? null, title: card.meta?.title ?? null },
    revision: text === undefined ? null : sha256(text),
  }
}

/** Resolve one card version (`knowledge/versions/<id>/v0001.md`). */
export async function cardVersionExists(root, id, version) {
  const match = /^v?(\d+)$/.exec(String(version ?? ''))
  const ordinal = match === null ? null : Number(match[1])
  if (ordinal === null) return false
  return exists(path.join(root, 'knowledge', 'versions', id, `v${String(ordinal).padStart(4, '0')}.md`))
}

/** Resolve one `book` reference from the catalog. */
export async function resolveBook(context, id) {
  const records = await readJsonl(path.join(context.root, 'catalog', 'books.jsonl'))
  const book = records.find(record => record.book_id === id)
  if (book === undefined) return { status: 'missing', target: null, revision: null }
  return {
    status: 'resolved',
    target: { book_id: book.book_id, title: book.title ?? null },
    revision: sha256(JSON.stringify(book)),
  }
}

/** Resolve one `chapter` reference through the book's chapter map. */
export async function resolveChapter(context, id) {
  const match = /^(bk_[A-Za-z0-9]{6,32})_ch\d{4}$/.exec(id)
  if (match === null) return { status: 'missing', target: null, revision: null }
  const bookId = match[1]
  const map = await readJson(path.join(context.root, 'sources', bookId, 'chapter-map.json'))
  const chapter = (map?.chapters ?? []).find(entry => entry.chapter_id === id)
  if (chapter === undefined) return { status: 'missing', target: null, revision: null }
  return {
    status: 'resolved',
    target: { chapter_id: chapter.chapter_id, book_id: bookId, title: chapter.title ?? null },
    revision: sha256(JSON.stringify(chapter)),
  }
}
