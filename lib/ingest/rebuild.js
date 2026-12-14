/**
 * Rebuild the search index from authoritative files.
 *
 * After a migration-package restore the original PDFs are usually absent, so the
 * index cannot be rebuilt by re-parsing books. It is rebuilt from what the
 * package does carry: `sources/<book>/metadata.json`, `chapter-map.json`, the
 * derived `text/*.txt`, `knowledge/**.md`, `relations.jsonl` and
 * `learning-state/progress.json`.
 *
 * Vectors are skipped by default — they cost Ollama time per chunk, and a caller
 * that wants them can ask for them explicitly.
 *
 * @module humanities-kb/lib/ingest/rebuild
 */

import path from 'node:path'
import fs from 'node:fs/promises'
import { readJson, readJsonl, listDir, walkFiles } from '../core/fsx.js'
import { layout } from '../core/paths.js'
import { CARD_TYPES } from '../knowledge/schema.js'
import { parseFrontmatter } from '../knowledge/frontmatter.js'
import { chunkText } from './import.js'
import { restoreProgress, persistProgress } from '../learning/state.js'
import { specFingerprint } from '../search/embedding-profile.js'

/**
 * Rebuild index entries from the knowledge-base file tree.
 * @param {object} context `{ root, index, config }`.
 * @param {object} [options] `{ embed }`.
 * @returns {Promise<object>} rebuild summary.
 */
export async function rebuildIndex(context, options = {}) {
  const { root, index, config } = context
  const paths = layout(root)
  const summary = { books: 0, chapters: 0, chapterChunks: 0, items: 0, itemChunks: 0, relations: 0, embedded: 0, warnings: [], pruned: { books: 0, chapters: 0, items: 0 } }
  // A rebuild must converge on what is on disk, so track what still exists and
  // drop whatever disappeared instead of leaving ghost entries in the index.
  const seenBooks = new Set()
  const seenChapters = new Map()
  const seenItems = new Set()

  const sourcesDir = path.join(root, 'sources')
  for (const entry of await listDir(sourcesDir)) {
    if (!entry.isDirectory()) continue
    const bookId = entry.name
    const meta = await readJson(paths.metadata(bookId))
    if (meta === undefined) {
      summary.warnings.push(`sources/${bookId} 缺少 metadata.json，跳过`)
      continue
    }
    index.upsertBook(meta)
    summary.books += 1
    seenBooks.add(bookId)
    const keepChapters = new Set()

    const map = await readJson(paths.chapterMap(bookId))
    for (const chapter of map?.chapters ?? []) {
      const textFile = path.join(paths.sourceDir(bookId), 'text', `${chapter.chapter_id}.txt`)
      const text = await fs.readFile(textFile, 'utf8').catch(() => '')
      index.upsertChapter(bookId, { ...chapter, text_chars: text.length })
      summary.chapters += 1
      keepChapters.add(chapter.chapter_id)

      const chunks = chunkText(text, config.retrieval).map(chunk => ({
        ...chunk,
        book_id: bookId,
        chapter_id: chapter.chapter_id,
        title: chapter.title,
        meta: { pdf_pages: chapter.pdf_pages },
      }))
      index.replaceChunks('chapter', chapter.chapter_id, chunks)
      summary.chapterChunks += chunks.length
      if (options.embed === true) {
        const { embedOwner } = await import('../search/vectors.js')
        const result = await embedOwner(index, config.embedding, 'chapter', chapter.chapter_id, chunks, { maxChunks: 400, fingerprint: specFingerprint(config) })
        summary.embedded += result.embedded
      }
    }
    seenChapters.set(bookId, keepChapters)
  }

  const knowledgeDir = path.join(root, 'knowledge')
  for (const type of Object.values(CARD_TYPES)) {
    for (const file of await walkFiles(path.join(knowledgeDir, type.dir), { maxFiles: 20000 })) {
      if (!file.endsWith('.md')) continue
      const text = await fs.readFile(file, 'utf8').catch(() => '')
      if (text === '') continue
      const { meta, body, errors } = parseFrontmatter(text)
      if (errors.length > 0) summary.warnings.push(`${path.basename(file)}: ${errors[0]}`)
      if (meta.id === undefined) {
        summary.warnings.push(`${path.basename(file)}: 缺少 id，跳过索引`)
        continue
      }
      index.upsertItem({ ...meta, body_preview: String(body).slice(0, 400) })
      const chunks = chunkText(`${meta.title ?? ''}\n\n${body}`, config.retrieval).map(chunk => ({
        ...chunk,
        book_id: Array.isArray(meta.book_ids) ? meta.book_ids[0] ?? null : null,
        chapter_id: Array.isArray(meta.chapter_ids) ? meta.chapter_ids[0] ?? null : null,
        title: meta.title,
        meta: { item_id: meta.id, type: meta.type },
      }))
      index.replaceChunks('item', meta.id, chunks)
      summary.itemChunks += chunks.length
      summary.items += 1
      seenItems.add(meta.id)
      if (options.embed === true) {
        const { embedOwner } = await import('../search/vectors.js')
        const result = await embedOwner(index, config.embedding, 'item', meta.id, chunks, { maxChunks: 200, fingerprint: specFingerprint(config) })
        summary.embedded += result.embedded
      }
    }
  }

  for (const relation of await readJsonl(paths.relations)) {
    if (relation?.relation_id === undefined) continue
    index.upsertRelation(relation)
    summary.relations += 1
  }

  // Prune ghosts: books, chapters and items whose files no longer exist.
  for (const book of index.listBooks()) {
    if (seenBooks.has(book.book_id)) continue
    index.deleteBook(book.book_id)
    summary.pruned.books += 1
  }
  for (const bookId of seenBooks) {
    const removed = index.deleteChaptersExcept(bookId, seenChapters.get(bookId) ?? [])
    summary.pruned.chapters += removed
  }
  for (const item of index.listItems({})) {
    const id = item.id ?? item.item_id
    if (typeof id !== 'string' || seenItems.has(id)) continue
    if (typeof index.deleteItem === 'function') {
      index.deleteItem(id)
      summary.pruned.items += 1
    }
  }

  const restored = await restoreProgress(root, index)
  await persistProgress(root, index)
  summary.chapterStatesRestored = restored
  return summary
}
