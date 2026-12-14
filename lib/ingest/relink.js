/**
 * Re-linking original books after a migration.
 *
 * A restored knowledge base knows every book's size and SHA-256 but not where the
 * file lives on this machine. Re-linking scans candidate folders for a file whose
 * **hash** matches, so the book id — and every anchor pointing at it — stays valid.
 *
 * Matching by file name would be faster and wrong: two editions of the same book
 * share a name. Near misses are reported, never applied.
 *
 * @module humanities-kb/lib/ingest/relink
 */

import path from 'node:path'
import fs from 'node:fs/promises'
import { readJson, writeJson, walkFiles, exists, sha256File, sizeOf } from '../core/fsx.js'
import { layout } from '../core/paths.js'
import { loadBook } from './import.js'

/**
 * Re-link every book whose original file is missing on this device.
 * @param {object} context `{ root, index, config }`.
 * @param {object} options `{ roots: string[], dryRun: boolean, maxCandidates: number }`.
 */
export async function relinkBooks(context, options = {}) {
  const { root, index, config } = context
  const kb = (await readJson(layout(root).config)) ?? {}
  const configuredRoots = Array.isArray(kb.library_roots) ? kb.library_roots.filter(entry => typeof entry === 'string' && entry !== '' && !entry.startsWith('（')) : []
  const roots = [...new Set([...(Array.isArray(options.roots) ? options.roots : []), ...configuredRoots].map(entry => path.resolve(entry)))]
  const maxCandidates = Number.isSafeInteger(options.maxCandidates) ? options.maxCandidates : 4000

  const books = index.listBooks()
  const missing = []
  for (const book of books) {
    const sourcePath = book.file?.source_path
    if (typeof sourcePath === 'string' && sourcePath !== '' && (await exists(sourcePath))) continue
    missing.push(book)
  }
  if (missing.length === 0) {
    return { ok: true, checked: books.length, missing: 0, relinked: [], unmatched: [], near_misses: [], note: '所有书的原始文件都在本机，无需重关联' }
  }
  if (roots.length === 0) {
    return {
      ok: false,
      code: 'NO_ROOTS',
      checked: books.length,
      missing: missing.length,
      message: '有书找不到原始文件，但没有可搜索的目录',
      how_to: '在参数 roots 里给出书所在目录（或先 hkb_init 时传 library_roots）',
      unmatched: missing.map(book => ({ book_id: book.book_id, title: book.title })),
    }
  }

  // One walk per root, filtered to PDFs; sizes are taken once and reused.
  const candidates = []
  for (const searchRoot of roots) {
    for (const file of await walkFiles(searchRoot, { extensions: ['.pdf'], maxFiles: maxCandidates })) {
      candidates.push({ path: file, size: await sizeOf(file), name: path.basename(file) })
    }
  }

  const relinked = []
  const unmatched = []
  const nearMisses = []
  for (const book of missing) {
    const expectedSize = book.file?.size_bytes ?? 0
    const expectedHash = book.file?.sha256 ?? ''
    const sameSize = candidates.filter(candidate => candidate.size === expectedSize)
    let matched = null
    for (const candidate of sameSize) {
      if (expectedHash === '') continue
      const hash = await sha256File(candidate.path).catch(() => undefined)
      if (hash === expectedHash) {
        matched = candidate
        break
      }
    }
    if (matched !== null) {
      if (options.dryRun === true) {
        relinked.push({ book_id: book.book_id, title: book.title, new_path: matched.path, dry_run: true })
        continue
      }
      const metadata = await readJson(layout(root).metadata(book.book_id))
      if (metadata === undefined) {
        unmatched.push({ book_id: book.book_id, title: book.title, reason: 'metadata.json 缺失，无法改写' })
        continue
      }
      const previousPath = metadata.file?.source_path ?? null
      metadata.file = { ...metadata.file, source_path: matched.path, relinked_at: new Date().toISOString(), previous_path: previousPath }
      metadata.updated_at = new Date().toISOString()
      await writeJson(layout(root).metadata(book.book_id), metadata)
      index.upsertBook(metadata)
      relinked.push({ book_id: book.book_id, title: book.title, new_path: matched.path, previous_path: previousPath })
      continue
    }
    // Report plausible-but-unproven candidates instead of guessing.
    const byName = candidates.filter(candidate => String(book.file?.name ?? '') !== '' && candidate.name === book.file.name)
    if (byName.length > 0) {
      nearMisses.push({
        book_id: book.book_id,
        title: book.title,
        reason: '同名文件存在但哈希不符（可能是另一版本）',
        candidates: byName.slice(0, 5).map(candidate => ({ path: candidate.path, size: candidate.size, expected_size: expectedSize })),
      })
    }
    unmatched.push({ book_id: book.book_id, title: book.title, expected_size: expectedSize, expected_sha256: String(expectedHash).slice(0, 12) })
  }

  const touchedFiles = relinked.length > 0
  return {
    ok: relinked.length > 0 || missing.length === 0,
    checked: books.length,
    missing: missing.length,
    searched_roots: roots,
    candidates_scanned: candidates.length,
    relinked,
    unmatched,
    near_misses: nearMisses,
    note: touchedFiles ? '重关联只改写 file.source_path；book_id 与所有锚点保持不变' : '没有找到哈希匹配的文件；near_misses 里的候选需要人工确认，不会自动采用',
  }
}

/** Check which books currently cannot reach their original file. */
export async function linkStatus(context) {
  const { index } = context
  const books = index.listBooks()
  const rows = []
  for (const book of books) {
    const sourcePath = book.file?.source_path
    const reachable = typeof sourcePath === 'string' && sourcePath !== '' && (await exists(sourcePath))
    rows.push({ book_id: book.book_id, title: book.title, source_path: sourcePath ?? null, reachable })
  }
  const broken = rows.filter(row => !row.reachable)
  return { ok: broken.length === 0, total: rows.length, reachable: rows.length - broken.length, broken, rows }
}

/** Re-read one book from disk (helper for callers that need fresh metadata). */
export async function freshBook(context, bookId) {
  return loadBook(context.root, bookId, context.index)
}
