/**
 * Chapter-id remapping support.
 *
 * A reparse can merge or split chapters, which changes the ids derived from their
 * ordinals. Old evidence then points at chapters that no longer exist. The module
 * does **not** rewrite citations on its own — guessing which chapter a quotation
 * now belongs to could silently move a claim. It reports the successors recorded
 * at reparse time and leaves the decision to a human.
 *
 * @module humanities-kb/lib/ingest/remap
 */

import { readJson } from '../core/fsx.js'
import { layout } from '../core/paths.js'

/**
 * Look up what became of a retired chapter id.
 * @param {string} root knowledge-base root.
 * @param {string} bookId book id.
 * @param {string} oldChapterId the id a card or schema still references.
 * @returns {Promise<{found: boolean, suggestions: Array<{at: string, new_ids: string[], title: string|null}>}>}
 */
export async function resolveChapterRemap(root, bookId, oldChapterId) {
  if (typeof oldChapterId !== 'string' || oldChapterId === '') return { found: false, suggestions: [] }
  const map = await readJson(layout(root).chapterMap(bookId))
  const migrations = Array.isArray(map?.id_migrations) ? map.id_migrations : []
  const suggestions = []
  // Newest migration first: the most recent reparse is the relevant one.
  for (let index = migrations.length - 1; index >= 0; index -= 1) {
    const entry = migrations[index]
    const record = entry?.mapping?.[oldChapterId]
    if (record === undefined) continue
    suggestions.push({
      at: entry.at ?? null,
      reason: entry.reason ?? null,
      new_ids: Array.isArray(record) ? record : (record.new_ids ?? []),
      title: Array.isArray(record) ? null : (record.title ?? null),
    })
  }
  return { found: suggestions.length > 0, suggestions }
}

/** True when this book records any id migration at all. */
export async function hasMigrations(root, bookId) {
  const map = await readJson(layout(root).chapterMap(bookId))
  return Array.isArray(map?.id_migrations) && map.id_migrations.length > 0
}

/** List every retired id with its successors, newest migration only. */
export async function listMigrations(root, bookId) {
  const map = await readJson(layout(root).chapterMap(bookId))
  const migrations = Array.isArray(map?.id_migrations) ? map.id_migrations : []
  if (migrations.length === 0) return { book_id: bookId, migrations: 0, mapping: {} }
  const latest = migrations[migrations.length - 1]
  const merged = {}
  for (const entry of migrations) {
    for (const [oldId, record] of Object.entries(entry.mapping ?? {})) {
      merged[oldId] = Array.isArray(record) ? record : (record.new_ids ?? [])
    }
  }
  return { book_id: bookId, migrations: migrations.length, latest_at: latest.at ?? null, mapping: merged }
}
