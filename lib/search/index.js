/**
 * Rebuildable search index.
 *
 * The authoritative data is Markdown/JSON under the knowledge-base root. This
 * index is derived data: deleting `indexes/hkb.sqlite` loses nothing that a
 * rebuild cannot restore. Two backends implement the same interface:
 *
 *   - `sqlite`: SQLite FTS5 through `node:sqlite` (the normal path);
 *   - `json`:   a dependency-free term-overlap index, used only when the host
 *               runtime has no `node:sqlite`, so the module still works.
 *
 * @module humanities-kb/lib/search/index
 */

import path from 'node:path'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { readJson, writeJson, ensureDir } from '../core/fsx.js'
import { layout } from '../core/paths.js'
import { matchExpression, termBag, tokenStream as termStream } from './tokenize.js'

export { termStream }

/**
 * Vendored SQLite vector extension (`vec0`, Windows x64). Vectors are derived
 * data: if the extension or DLL is missing, the index falls back to the exact
 * JS scan and nothing else changes.
 */
const VEC_DLL_PATH = fileURLToPath(new URL('../../vendor/sqlite-vec/vec0.dll', import.meta.url))
const VEC_TABLE = 'vec_data'
const VEC_MAP_TABLE = 'vec_map'
const VEC_META_DIM = 'vec_schema_dim'

/** Cosine similarity between two equal-length float arrays. */
export function cosine(a, b) {
  let dot = 0
  let na = 0
  let nb = 0
  const length = Math.min(a.length, b.length)
  for (let i = 0; i < length; i += 1) {
    dot += a[i] * b[i]
    na += a[i] * a[i]
    nb += b[i] * b[i]
  }
  if (na === 0 || nb === 0) return 0
  return dot / (Math.sqrt(na) * Math.sqrt(nb))
}

/** Float32Array <-> Buffer helpers (SQLite stores BLOBs). */
function toBlob(vector) {
  return new Uint8Array(Float32Array.from(vector).buffer)
}

function fromBlob(blob) {
  if (blob === null || blob === undefined) return new Float32Array(0)
  const bytes = blob instanceof Uint8Array ? blob : new Uint8Array(blob)
  return new Float32Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 4))
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS books (
  book_id TEXT PRIMARY KEY,
  title TEXT,
  status TEXT,
  primary_discipline TEXT,
  pages INTEGER,
  text_pages INTEGER,
  payload TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS chapters (
  book_id TEXT NOT NULL,
  chapter_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  title TEXT,
  status TEXT NOT NULL,
  payload TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (book_id, chapter_id)
);
CREATE TABLE IF NOT EXISTS chunks (
  owner_kind TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  book_id TEXT,
  chapter_id TEXT,
  text TEXT NOT NULL,
  meta TEXT,
  PRIMARY KEY (owner_kind, owner_id, ordinal)
);
CREATE VIRTUAL TABLE IF NOT EXISTS fts USING fts5(
  idx,
  owner_kind UNINDEXED,
  owner_id UNINDEXED,
  ordinal UNINDEXED,
  book_id UNINDEXED,
  chapter_id UNINDEXED
);
CREATE TABLE IF NOT EXISTS embeddings (
  owner_kind TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  model TEXT NOT NULL,
  dim INTEGER NOT NULL,
  vec BLOB NOT NULL,
  profile_fingerprint TEXT,
  text_hash TEXT,
  PRIMARY KEY (owner_kind, owner_id, ordinal, model)
);
CREATE TABLE IF NOT EXISTS items (
  item_id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  title TEXT,
  book_id TEXT,
  status TEXT,
  payload TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS relations (
  relation_id TEXT PRIMARY KEY,
  from_id TEXT NOT NULL,
  to_id TEXT NOT NULL,
  type TEXT NOT NULL,
  payload TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS chunks_book ON chunks(book_id);
CREATE INDEX IF NOT EXISTS items_type ON items(type);
CREATE INDEX IF NOT EXISTS items_book ON items(book_id);
CREATE INDEX IF NOT EXISTS chapters_book ON chapters(book_id, ordinal);
`

/** SQLite-backed index. */
class SqliteIndex {
  constructor(database, filePath) {
    this.database = database
    this.filePath = filePath
    this.backend = 'sqlite'
    this.available = true
    this.transactionDepth = 0
    this.vecAvailable = false
    this.vecReady = false
    this.vecDim = null
    this.vecTotal = 0
    this.vecError = null
  }

  close() {
    try {
      this.database.close()
    } catch {
      // Already closed.
    }
  }

  setMeta(key, value) {
    this.database.prepare('INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value))
  }

  getMeta(key) {
    const row = this.database.prepare('SELECT value FROM meta WHERE key = ?').get(key)
    return row === undefined ? undefined : row.value
  }

  upsertBook(book) {
    this.database
      .prepare(
        `INSERT INTO books(book_id, title, status, primary_discipline, pages, text_pages, payload, updated_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(book_id) DO UPDATE SET title=excluded.title, status=excluded.status,
           primary_discipline=excluded.primary_discipline, pages=excluded.pages,
           text_pages=excluded.text_pages, payload=excluded.payload, updated_at=excluded.updated_at`,
      )
      .run(
        book.book_id,
        book.title ?? null,
        book.parse?.status ?? null,
        book.primary_discipline ?? null,
        book.parse?.pages ?? null,
        book.parse?.text_pages ?? null,
        JSON.stringify(book),
        book.updated_at ?? new Date().toISOString(),
      )
  }

  getBook(bookId) {
    const row = this.database.prepare('SELECT payload FROM books WHERE book_id = ?').get(bookId)
    return row === undefined ? undefined : JSON.parse(row.payload)
  }

  listBooks() {
    return this.database.prepare('SELECT payload FROM books ORDER BY updated_at DESC').all().map(row => JSON.parse(row.payload))
  }

  deleteBook(bookId) {
    this.database.prepare('DELETE FROM fts WHERE book_id = ?').run(bookId)
    this.database.prepare('DELETE FROM chunks WHERE book_id = ?').run(bookId)
    this.database.prepare('DELETE FROM chapters WHERE book_id = ?').run(bookId)
    this.database.prepare('DELETE FROM books WHERE book_id = ?').run(bookId)
  }

  upsertChapter(bookId, chapter) {
    this.database
      .prepare(
        `INSERT INTO chapters(book_id, chapter_id, ordinal, title, status, payload, updated_at)
         VALUES(?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(book_id, chapter_id) DO UPDATE SET ordinal=excluded.ordinal, title=excluded.title,
           status=excluded.status, payload=excluded.payload, updated_at=excluded.updated_at`,
      )
      .run(bookId, chapter.chapter_id, chapter.ordinal ?? 0, chapter.title ?? null, chapter.status ?? 'pending', JSON.stringify(chapter), new Date().toISOString())
  }

  listChapters(bookId) {
    return this.database.prepare('SELECT payload FROM chapters WHERE book_id = ? ORDER BY ordinal').all(bookId).map(row => JSON.parse(row.payload))
  }

  setChapterStatus(bookId, chapterId, status) {
    const row = this.database.prepare('SELECT payload FROM chapters WHERE book_id = ? AND chapter_id = ?').get(bookId, chapterId)
    if (row === undefined) return false
    const chapter = JSON.parse(row.payload)
    chapter.status = status
    chapter.updated_at = new Date().toISOString()
    this.upsertChapter(bookId, chapter)
    return true
  }

  /**
   * Drop chapter rows that no longer exist after a reparse.
   *
   * Merging or splitting chapters changes the id set. Without this, dropped
   * chapters linger in the index and inflate progress counts.
   */
  deleteChaptersExcept(bookId, keepIds) {
    const keep = new Set(keepIds)
    const rows = this.database.prepare('SELECT chapter_id FROM chapters WHERE book_id = ?').all(bookId)
    let removed = 0
    for (const row of rows) {
      if (keep.has(row.chapter_id)) continue
      this.database.prepare('DELETE FROM chapters WHERE book_id = ? AND chapter_id = ?').run(bookId, row.chapter_id)
      removed += 1
    }
    return removed
  }

  replaceChunks(ownerKind, ownerId, chunks) {
    this.database.prepare('DELETE FROM fts WHERE owner_kind = ? AND owner_id = ?').run(ownerKind, ownerId)
    this.database.prepare('DELETE FROM chunks WHERE owner_kind = ? AND owner_id = ?').run(ownerKind, ownerId)
    const insertChunk = this.database.prepare(
      'INSERT INTO chunks(owner_kind, owner_id, ordinal, book_id, chapter_id, text, meta) VALUES(?, ?, ?, ?, ?, ?, ?)',
    )
    const insertFts = this.database.prepare(
      'INSERT INTO fts(idx, owner_kind, owner_id, ordinal, book_id, chapter_id) VALUES(?, ?, ?, ?, ?, ?)',
    )
    for (const chunk of chunks) {
      insertChunk.run(ownerKind, ownerId, chunk.ordinal, chunk.book_id ?? null, chunk.chapter_id ?? null, chunk.text, JSON.stringify(chunk.meta ?? {}))
      insertFts.run(termStream(`${chunk.text} ${chunk.title ?? ''}`), ownerKind, ownerId, chunk.ordinal, chunk.book_id ?? null, chunk.chapter_id ?? null)
    }
  }

  /**
   * Run `fn` in one SQLite transaction.
   *
   * A batch of cards must not leave a half-replaced chunk set behind if one card's
   * insert fails: the delete and the inserts of a batch become visible together.
   * Nested calls run inside the outer transaction (SQLite has no nested BEGIN).
   */
  transaction(fn) {
    if (this.transactionDepth > 0) return fn()
    this.transactionDepth = 1
    this.database.exec('BEGIN IMMEDIATE')
    try {
      const value = fn()
      this.database.exec('COMMIT')
      return value
    } catch (error) {
      try {
        this.database.exec('ROLLBACK')
      } catch {
        // Rollback is best effort; the original error is what matters.
      }
      throw error
    } finally {
      this.transactionDepth = 0
    }
  }

  /** Batch variant: replace the chunks of several owners in the caller's transaction. */
  replaceChunksMany(entries) {
    for (const entry of entries) {
      this.replaceChunks(entry.owner_kind, entry.owner_id, entry.chunks ?? [])
    }
  }

  /** Batch variant: upsert several items (same semantics as repeated `upsertItem`). */
  upsertItemsMany(items) {
    for (const item of items) this.upsertItem(item)
  }

  deleteChunks(ownerKind, ownerId) {
    this.database.prepare('DELETE FROM fts WHERE owner_kind = ? AND owner_id = ?').run(ownerKind, ownerId)
    this.database.prepare('DELETE FROM chunks WHERE owner_kind = ? AND owner_id = ?').run(ownerKind, ownerId)
  }

  /**
   * Drop one knowledge item, its chunks and its vectors.
   *
   * A rebuild must converge on what is on disk; without this a deleted card keeps
   * appearing in counts and (for items still indexed) in retrieval.
   */
  deleteItem(itemId) {
    this.database.prepare('DELETE FROM items WHERE item_id = ?').run(itemId)
    this.deleteChunks('item', itemId)
    this.database.prepare("DELETE FROM embeddings WHERE owner_kind = 'item' AND owner_id = ?").run(itemId)
    this.deleteVecRows('item', itemId)
  }

  /** Drop the vectors of one owner (books have no direct embeddings row). */
  deleteEmbeddings(ownerKind, ownerId) {
    this.database.prepare('DELETE FROM embeddings WHERE owner_kind = ? AND owner_id = ?').run(ownerKind, ownerId)
    this.deleteVecRows(ownerKind, ownerId)
  }

  /**
   * Drop every chunk belonging to one book.
   *
   * A reparse can merge or split chapters, so chapter ids from the previous parse
   * no longer exist. Without this, their chunks stay searchable and hits point at
   * chapters that are gone.
   */
  deleteChunksByBook(bookId) {
    this.database.prepare('DELETE FROM fts WHERE book_id = ?').run(bookId)
    this.database.prepare('DELETE FROM chunks WHERE book_id = ?').run(bookId)
    // Chapter embeddings are keyed by chapter id, so they carry the same staleness.
    this.database.prepare("DELETE FROM embeddings WHERE owner_kind = 'chapter' AND owner_id LIKE ?").run(`${bookId}_ch%`)
    this.deleteVecRowsByBook(bookId)
  }

  getChunk(ownerKind, ownerId, ordinal) {
    const row = this.database
      .prepare('SELECT text, book_id, chapter_id, meta FROM chunks WHERE owner_kind = ? AND owner_id = ? AND ordinal = ?')
      .get(ownerKind, ownerId, ordinal)
    if (row === undefined) return undefined
    return { text: row.text, book_id: row.book_id, chapter_id: row.chapter_id, meta: JSON.parse(row.meta ?? '{}') }
  }

  searchFts(query, options = {}) {
    const expression = matchExpression(query)
    if (expression === undefined) return []
    const limit = Number.isSafeInteger(options.limit) ? options.limit : 20
    const conditions = ['fts MATCH ?']
    const params = [expression]
    if (typeof options.bookId === 'string') {
      conditions.push('book_id = ?')
      params.push(options.bookId)
    }
    if (Array.isArray(options.ownerKinds) && options.ownerKinds.length > 0) {
      conditions.push(`owner_kind IN (${options.ownerKinds.map(() => '?').join(',')})`)
      params.push(...options.ownerKinds)
    }
    const sql = `SELECT owner_kind, owner_id, ordinal, book_id, chapter_id, bm25(fts) AS score
                 FROM fts WHERE ${conditions.join(' AND ')} ORDER BY score LIMIT ?`
    params.push(limit)
    let rows
    try {
      rows = this.database.prepare(sql).all(...params)
    } catch {
      return []
    }
    return rows.map(row => ({
      owner_kind: row.owner_kind,
      owner_id: row.owner_id,
      ordinal: row.ordinal,
      book_id: row.book_id,
      chapter_id: row.chapter_id,
      score: -Number(row.score ?? 0),
    }))
  }

  upsertItem(item) {
    this.database
      .prepare(
        `INSERT INTO items(item_id, type, title, book_id, status, payload, updated_at)
         VALUES(?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(item_id) DO UPDATE SET type=excluded.type, title=excluded.title, book_id=excluded.book_id,
           status=excluded.status, payload=excluded.payload, updated_at=excluded.updated_at`,
      )
      .run(item.id, item.type, item.title ?? null, item.book_ids?.[0] ?? null, item.review_status ?? null, JSON.stringify(item), item.updated_at ?? new Date().toISOString())
  }

  getItem(itemId) {
    const row = this.database.prepare('SELECT payload FROM items WHERE item_id = ?').get(itemId)
    return row === undefined ? undefined : JSON.parse(row.payload)
  }

  listItems(options = {}) {
    const conditions = []
    const params = []
    if (typeof options.type === 'string') {
      conditions.push('type = ?')
      params.push(options.type)
    }
    if (typeof options.bookId === 'string') {
      conditions.push('book_id = ?')
      params.push(options.bookId)
    }
    if (typeof options.status === 'string') {
      conditions.push('status = ?')
      params.push(options.status)
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
    return this.database
      .prepare(`SELECT payload FROM items ${where} ORDER BY updated_at DESC`)
      .all(...params)
      .map(row => JSON.parse(row.payload))
  }

  upsertRelation(relation) {
    this.database
      .prepare(
        `INSERT INTO relations(relation_id, from_id, to_id, type, payload, created_at) VALUES(?, ?, ?, ?, ?, ?)
         ON CONFLICT(relation_id) DO UPDATE SET type=excluded.type, payload=excluded.payload`,
      )
      .run(relation.relation_id, relation.from, relation.to, relation.type, JSON.stringify(relation), relation.created_at ?? new Date().toISOString())
  }

  listRelations(options = {}) {
    const conditions = []
    const params = []
    if (typeof options.from === 'string') {
      conditions.push('from_id = ?')
      params.push(options.from)
    }
    if (typeof options.to === 'string') {
      conditions.push('to_id = ?')
      params.push(options.to)
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
    return this.database.prepare(`SELECT payload FROM relations ${where}`).all(...params).map(row => JSON.parse(row.payload))
  }

  upsertEmbedding({ owner_kind, owner_id, ordinal = 0, model, dim, vector, profile_fingerprint = null, text_hash = null }) {
    // G3: the vector and its index row land in the same transaction, so a crash
    // can never leave "embeddings has the row, vec_data does not" behind.
    this.transaction(() => {
      this.database
        .prepare(
          `INSERT INTO embeddings(owner_kind, owner_id, ordinal, model, dim, vec, profile_fingerprint, text_hash) VALUES(?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(owner_kind, owner_id, ordinal, model) DO UPDATE SET dim=excluded.dim, vec=excluded.vec,
             profile_fingerprint=excluded.profile_fingerprint, text_hash=excluded.text_hash`,
        )
        .run(owner_kind, owner_id, ordinal, model, dim, toBlob(vector), profile_fingerprint, text_hash ?? null)
      if (this.vecAvailable) {
        this.upsertVecRow({
          owner_kind,
          owner_id,
          ordinal,
          model,
          profile_fingerprint,
          book_id: this.lookupBookId(owner_kind, owner_id),
          vector,
        })
      }
    })
  }

  /**
   * Reuse an existing vector for identical text under the same model/profile.
   * The cache key is (model, profile fingerprint, text hash): a different model or
   * a different chunking profile must never return the old vector.
   */
  findEmbeddingByTextHash({ model, profile_fingerprint = null, text_hash }) {
    if (typeof text_hash !== 'string' || text_hash === '') return undefined
    const conditions = ['model = ?', 'text_hash = ?']
    const params = [model, text_hash]
    if (typeof profile_fingerprint === 'string' && profile_fingerprint !== '') {
      conditions.push('profile_fingerprint = ?')
      params.push(profile_fingerprint)
    }
    const row = this.database.prepare(`SELECT vec FROM embeddings WHERE ${conditions.join(' AND ')} LIMIT 1`).get(...params)
    return row === undefined ? undefined : fromBlob(row.vec)
  }

  /** Vector identity and coverage statistics for status/UI. */
  embeddingStats() {
    const total = Number(this.database.prepare('SELECT COUNT(*) AS n FROM embeddings').get()?.n ?? 0)
    const chunks = Number(this.database.prepare('SELECT COUNT(*) AS n FROM chunks').get()?.n ?? 0)
    const byModel = {}
    for (const row of this.database.prepare('SELECT model, COUNT(*) AS n FROM embeddings GROUP BY model').all()) {
      byModel[String(row.model)] = Number(row.n ?? 0)
    }
    const byFingerprint = {}
    let legacy = 0
    for (const row of this.database.prepare("SELECT COALESCE(profile_fingerprint, '') AS fp, COUNT(*) AS n FROM embeddings GROUP BY fp").all()) {
      if (row.fp === '') legacy = Number(row.n ?? 0)
      else byFingerprint[String(row.fp)] = Number(row.n ?? 0)
    }
    return { total, chunks, by_model: byModel, by_fingerprint: byFingerprint, legacy }
  }

  hasEmbedding(ownerKind, ownerId, ordinal, model, fingerprint = undefined) {
    const conditions = ['owner_kind = ?', 'owner_id = ?', 'ordinal = ?', 'model = ?']
    const params = [ownerKind, ownerId, ordinal, model]
    if (typeof fingerprint === 'string' && fingerprint !== '') {
      conditions.push('profile_fingerprint = ?')
      params.push(fingerprint)
    }
    return (
      this.database
        .prepare(`SELECT 1 AS ok FROM embeddings WHERE ${conditions.join(' AND ')}`)
        .get(...params) !== undefined
    )
  }

  countEmbeddings(model) {
    const row = this.database.prepare('SELECT COUNT(*) AS n FROM embeddings WHERE model = ?').get(model)
    return row === undefined ? 0 : Number(row.n ?? 0)
  }

  /** True when the embeddings table predates the per-chunk `ordinal` column. */
  needsEmbeddingMigration() {
    const columns = this.database.prepare('PRAGMA table_info(embeddings)').all()
    return !columns.some(column => column.name === 'ordinal')
  }

  /** Embeddings are derived data: dropping them costs a rebuild, never content. */
  resetEmbeddings() {
    this.database.exec('DELETE FROM embeddings')
    this.clearVectors()
  }

  /** Try to load the vendored `vec0` extension on this connection. */
  enableVectors() {
    try {
      if (!existsSync(VEC_DLL_PATH)) {
        this.vecError = `sqlite-vec 扩展文件不存在：${VEC_DLL_PATH}`
        return false
      }
      this.database.enableLoadExtension(true)
      this.database.loadExtension(VEC_DLL_PATH)
      this.vecAvailable = true
      this.vecError = null
      return true
    } catch (error) {
      this.vecAvailable = false
      this.vecError = String(error?.message ?? error)
      return false
    }
  }

  vecTableDim() {
    const raw = this.getMeta(VEC_META_DIM)
    if (raw === undefined) return null
    const value = Number(raw)
    return Number.isSafeInteger(value) && value > 0 ? value : null
  }

  hasVecTables() {
    const rows = this.database.prepare('SELECT name FROM sqlite_master WHERE name IN (?, ?)').all(VEC_TABLE, VEC_MAP_TABLE)
    return rows.length === 2
  }

  /** Drop the derived vector tables; a later sync rebuilds them from `embeddings`. */
  dropVecTables() {
    try {
      this.database.exec(`DROP TABLE IF EXISTS ${VEC_TABLE}`)
    } catch (error) {
      this.vecError = String(error?.message ?? error)
    }
    try {
      this.database.exec(`DROP TABLE IF EXISTS ${VEC_MAP_TABLE}`)
    } catch {
      // Already gone.
    }
    try {
      this.database.prepare('DELETE FROM meta WHERE key = ?').run(VEC_META_DIM)
    } catch {
      // Meta table not created yet.
    }
    this.vecDim = null
    this.vecTotal = 0
    this.vecReady = false
  }

  /**
   * Create the vector tables for one embedding dimension.
   *
   * `vec_map` is the rowid dictionary (owner key → vec0 rowid); `vec_data` is the
   * vec0 virtual table with `model` / `fingerprint` / `owner_kind` / `book_id`
   * metadata so the filters stay pushdown instead of post-filtering the top-k.
   */
  ensureVecTables(dim) {
    if (!this.vecAvailable) return false
    if (!Number.isSafeInteger(dim) || dim <= 0) return false
    const known = this.vecTableDim()
    if (known !== null && known !== dim) this.dropVecTables()
    if (!this.hasVecTables()) {
      try {
        this.database.exec(`CREATE TABLE IF NOT EXISTS ${VEC_MAP_TABLE} (
          vec_rowid INTEGER PRIMARY KEY,
          owner_kind TEXT NOT NULL,
          owner_id TEXT NOT NULL,
          ordinal INTEGER NOT NULL,
          model TEXT NOT NULL,
          profile_fingerprint TEXT,
          book_id TEXT
        )`)
        this.database.exec(`CREATE UNIQUE INDEX IF NOT EXISTS vec_map_key ON ${VEC_MAP_TABLE}(owner_kind, owner_id, ordinal, model)`)
        this.database.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS ${VEC_TABLE} USING vec0(
          embedding float[${dim}] distance_metric=cosine,
          model text,
          fingerprint text,
          owner_kind text,
          book_id text
        )`)
        this.setMeta(VEC_META_DIM, String(dim))
        this.vecDim = dim
      } catch (error) {
        this.vecError = String(error?.message ?? error)
        if (!this.hasVecTables()) return false
      }
    }
    this.vecDim = this.vecTableDim()
    return this.hasVecTables()
  }

  /** Recompute whether the vector tables cover every embedding of the active dim. */
  refreshVecReady() {
    if (!this.vecAvailable) {
      this.vecReady = false
      this.vecTotal = 0
      return
    }
    const dim = this.vecDim ?? this.vecTableDim()
    if (dim === null || !this.hasVecTables()) {
      this.vecReady = false
      this.vecTotal = 0
      return
    }
    try {
      const total = Number(this.database.prepare('SELECT COUNT(*) AS n FROM embeddings WHERE dim = ?').get(dim)?.n ?? 0)
      const mapped = Number(this.database.prepare(`SELECT COUNT(*) AS n FROM ${VEC_MAP_TABLE}`).get()?.n ?? 0)
      this.vecTotal = total
      this.vecReady = total === mapped
    } catch (error) {
      this.vecError = String(error?.message ?? error)
      this.vecReady = false
    }
  }

  /** The book a chunk owner belongs to (items and chapters both have chunk rows). */
  lookupBookId(ownerKind, ownerId) {
    try {
      const row = this.database.prepare('SELECT book_id FROM chunks WHERE owner_kind = ? AND owner_id = ? LIMIT 1').get(ownerKind, ownerId)
      return row?.book_id ?? null
    } catch {
      return null
    }
  }

  /**
   * Insert (or replace) one vector row. Runs inside the caller's transaction.
   * A failure records `vecError` and degrades; it never throws into the caller.
   */
  upsertVecRow({ owner_kind, owner_id, ordinal = 0, model, profile_fingerprint = null, book_id = null, vector }, options = {}) {
    if (!this.vecAvailable) return false
    try {
      if (this.ensureVecTables(vector.length) === false) return false
      if (options.replace !== false) {
        this.database
          .prepare(`DELETE FROM ${VEC_TABLE} WHERE rowid IN (SELECT vec_rowid FROM ${VEC_MAP_TABLE} WHERE owner_kind = ? AND owner_id = ? AND ordinal = ? AND model = ?)`)
          .run(owner_kind, owner_id, ordinal, model)
        this.database
          .prepare(`DELETE FROM ${VEC_MAP_TABLE} WHERE owner_kind = ? AND owner_id = ? AND ordinal = ? AND model = ?`)
          .run(owner_kind, owner_id, ordinal, model)
      }
      const mapped = this.database
        .prepare(`INSERT INTO ${VEC_MAP_TABLE}(owner_kind, owner_id, ordinal, model, profile_fingerprint, book_id) VALUES(?, ?, ?, ?, ?, ?) RETURNING vec_rowid`)
        .get(owner_kind, owner_id, ordinal, model, profile_fingerprint ?? null, book_id ?? null)
      this.database
        .prepare(`INSERT INTO ${VEC_TABLE}(rowid, embedding, model, fingerprint, owner_kind, book_id) VALUES(?, ?, ?, ?, ?, ?)`)
        .run(BigInt(mapped.vec_rowid), toBlob(vector), model, profile_fingerprint ?? '', owner_kind, book_id ?? '')
      this.vecTotal = 0
      return true
    } catch (error) {
      this.vecError = String(error?.message ?? error)
      this.vecReady = false
      return false
    }
  }

  /**
   * Backfill `vec_data` from `embeddings` (the authoritative vector table).
   *
   * The fast path is two COUNTs; only a real mismatch walks the batches. Called on
   * every open, so it must stay cheap when everything is already in sync.
   *
   * @param {{maxRows?: number}} [options] cap how many rows one call may write.
   */
  syncVectorIndex(options = {}) {
    const maxRows = Number.isSafeInteger(options.maxRows) && options.maxRows > 0 ? options.maxRows : 2000
    if (!this.vecAvailable) return { available: false, synced: 0, ready: false, error: this.vecError }
    try {
      const dimRow = this.database.prepare('SELECT dim FROM embeddings LIMIT 1').get()
      if (dimRow === undefined) {
        this.vecTotal = 0
        this.vecReady = true
        return { available: true, synced: 0, ready: true, total: 0 }
      }
      const dim = Number(dimRow.dim)
      if (!Number.isSafeInteger(dim) || dim <= 0) return { available: true, synced: 0, ready: false, error: 'invalid embedding dimension' }
      if (!this.ensureVecTables(dim)) return { available: true, synced: 0, ready: false, error: this.vecError }
      this.vecDim = dim
      const total = Number(this.database.prepare('SELECT COUNT(*) AS n FROM embeddings WHERE dim = ?').get(dim)?.n ?? 0)
      const mapped = Number(this.database.prepare(`SELECT COUNT(*) AS n FROM ${VEC_MAP_TABLE}`).get()?.n ?? 0)
      this.vecTotal = total
      if (total === mapped) {
        this.vecReady = true
        return { available: true, synced: 0, ready: true, total }
      }
      let synced = 0
      while (synced < maxRows) {
        const batch = Math.min(1000, maxRows - synced)
        const rows = this.database
          .prepare(
            `SELECT e.owner_kind, e.owner_id, e.ordinal, e.model, e.vec, e.profile_fingerprint,
                    (SELECT c.book_id FROM chunks c WHERE c.owner_kind = e.owner_kind AND c.owner_id = e.owner_id LIMIT 1) AS book_id
             FROM embeddings e
             LEFT JOIN ${VEC_MAP_TABLE} m
               ON m.owner_kind = e.owner_kind AND m.owner_id = e.owner_id AND m.ordinal = e.ordinal AND m.model = e.model
             WHERE m.vec_rowid IS NULL AND e.dim = ?
             LIMIT ?`,
          )
          .all(dim, batch)
        if (rows.length === 0) break
        this.transaction(() => {
          for (const row of rows) {
            this.upsertVecRow({
              owner_kind: row.owner_kind,
              owner_id: row.owner_id,
              ordinal: row.ordinal,
              model: row.model,
              profile_fingerprint: row.profile_fingerprint,
              book_id: row.book_id ?? null,
              vector: fromBlob(row.vec),
            }, { replace: false })
          }
        })
        synced += rows.length
        if (rows.length < batch) break
      }
      this.refreshVecReady()
      this.vecTotal = total
      return { available: true, synced, ready: this.vecReady, total }
    } catch (error) {
      this.vecError = String(error?.message ?? error)
      this.vecReady = false
      return { available: true, synced: 0, ready: false, error: this.vecError }
    }
  }

  /** Drop and rebuild the vector tables from `embeddings` (used by maintenance reindex). */
  rebuildVectorIndex() {
    if (!this.vecAvailable) return { available: false, rebuilt: 0, ready: false, error: this.vecError }
    this.dropVecTables()
    return { available: true, ...this.syncVectorIndex({ maxRows: Number.MAX_SAFE_INTEGER }) }
  }

  /** Delete the vector rows of one owner (items and chapters), if any. */
  deleteVecRows(ownerKind, ownerId) {
    if (!this.vecAvailable || !this.hasVecTables()) return
    try {
      this.database
        .prepare(`DELETE FROM ${VEC_TABLE} WHERE rowid IN (SELECT vec_rowid FROM ${VEC_MAP_TABLE} WHERE owner_kind = ? AND owner_id = ?)`)
        .run(ownerKind, ownerId)
      this.database.prepare(`DELETE FROM ${VEC_MAP_TABLE} WHERE owner_kind = ? AND owner_id = ?`).run(ownerKind, ownerId)
      this.vecTotal = 0
    } catch (error) {
      this.vecError = String(error?.message ?? error)
    }
  }

  /** Delete the vector rows of every chapter of one book (same LIKE shape as embeddings). */
  deleteVecRowsByBook(bookId) {
    if (!this.vecAvailable || !this.hasVecTables()) return
    const like = `${bookId}_ch%`
    try {
      this.database
        .prepare(`DELETE FROM ${VEC_TABLE} WHERE rowid IN (SELECT vec_rowid FROM ${VEC_MAP_TABLE} WHERE owner_kind = 'chapter' AND owner_id LIKE ?)`)
        .run(like)
      this.database.prepare(`DELETE FROM ${VEC_MAP_TABLE} WHERE owner_kind = 'chapter' AND owner_id LIKE ?`).run(like)
      this.vecTotal = 0
    } catch (error) {
      this.vecError = String(error?.message ?? error)
    }
  }

  /** Clear all derived vector rows (embeddings reset). */
  clearVectors() {
    if (!this.vecAvailable) return
    try {
      if (this.hasVecTables()) this.database.exec(`DELETE FROM ${VEC_TABLE}`)
    } catch (error) {
      this.vecError = String(error?.message ?? error)
    }
    try {
      this.database.exec(`DELETE FROM ${VEC_MAP_TABLE}`)
    } catch {
      // Map table absent: nothing to clear.
    }
    this.vecTotal = 0
    this.vecReady = true
  }

  /**
   * Vector search entry point.
   *
   * `auto` uses the SQLite extension when it is loaded, in sync, and the corpus is
   * above `annMinRows`; otherwise it falls back to the exact JS scan. The extension
   * path stays exact too (vec0 0.1.x is a full scan in C), so recall does not
   * change — only where the scan runs.
   */
  vectorSearch(queryVector, options = {}) {
    const backend = options.backend === 'bruteforce' || options.backend === 'ann' ? options.backend : 'auto'
    if (this.vecAvailable && backend !== 'bruteforce') {
      const dim = this.vecDim ?? this.vecTableDim()
      if (dim !== null) {
        if (this.vecTotal === 0) this.refreshVecReady()
        const minRows = Number.isSafeInteger(options.annMinRows) && options.annMinRows > 0 ? options.annMinRows : 5000
        if (backend === 'ann' || this.vecTotal >= minRows) {
          const hits = this.vectorSearchVec(queryVector, options)
          if (hits !== null) return hits
        }
      }
    }
    return this.vectorSearchExact(queryVector, options)
  }

  /** KNN through `vec0`; returns null when the derived table cannot answer. */
  vectorSearchVec(queryVector, options = {}) {
    if (!this.vecAvailable) return null
    if (!this.vecReady) {
      this.refreshVecReady()
      if (!this.vecReady) return null
    }
    const model = options.model
    if (typeof model !== 'string' || model === '') return null
    const limit = Number.isSafeInteger(options.limit) ? options.limit : 20
    const topK = Number.isSafeInteger(options.vectorTopK) && options.vectorTopK > 0 ? options.vectorTopK : 0
    const k = Math.max(limit, topK)
    const conditions = ['embedding MATCH ?', 'k = ?', 'model = ?']
    const params = [toBlob(queryVector), k, model]
    if (typeof options.fingerprint === 'string' && options.fingerprint !== '') {
      conditions.push('fingerprint = ?')
      params.push(options.fingerprint)
    }
    if (typeof options.ownerKind === 'string') {
      conditions.push('owner_kind = ?')
      params.push(options.ownerKind)
    }
    if (typeof options.bookId === 'string') {
      conditions.push('book_id = ?')
      params.push(options.bookId)
    }
    const rows = this.database.prepare(`SELECT rowid, distance FROM ${VEC_TABLE} WHERE ${conditions.join(' AND ')}`).all(...params)
    if (rows.length === 0) return []
    const ids = rows.map(row => BigInt(row.rowid))
    const placeholders = ids.map(() => '?').join(',')
    const mapped = this.database
      .prepare(`SELECT vec_rowid, owner_kind, owner_id, ordinal FROM ${VEC_MAP_TABLE} WHERE vec_rowid IN (${placeholders})`)
      .all(...ids)
    const byId = new Map(mapped.map(entry => [String(entry.vec_rowid), entry]))
    const scored = []
    for (const row of rows) {
      const entry = byId.get(String(row.rowid))
      if (entry === undefined) continue
      scored.push({ owner_kind: entry.owner_kind, owner_id: entry.owner_id, ordinal: entry.ordinal, score: 1 - Number(row.distance) })
    }
    scored.sort((a, b) => b.score - a.score)
    return scored.slice(0, limit)
  }

  /** Exact cosine scan over `embeddings` (the fallback and the correctness oracle). */
  vectorSearchExact(queryVector, options = {}) {
    const model = options.model
    const limit = Number.isSafeInteger(options.limit) ? options.limit : 20
    const conditions = ['model = ?']
    const params = [model]
    if (typeof options.fingerprint === 'string' && options.fingerprint !== '') {
      conditions.push('profile_fingerprint = ?')
      params.push(options.fingerprint)
    }
    if (typeof options.ownerKind === 'string') {
      conditions.push('owner_kind = ?')
      params.push(options.ownerKind)
    }
    if (typeof options.bookId === 'string') {
      conditions.push('owner_id IN (SELECT owner_id FROM chunks WHERE book_id = ?)')
      params.push(options.bookId)
    }
    const rows = this.database
      .prepare(`SELECT owner_kind, owner_id, ordinal, dim, vec FROM embeddings WHERE ${conditions.join(' AND ')}`)
      .all(...params)
    const scored = []
    for (const row of rows) {
      const vector = fromBlob(row.vec)
      if (vector.length !== queryVector.length) continue
      scored.push({ owner_kind: row.owner_kind, owner_id: row.owner_id, ordinal: row.ordinal, score: cosine(queryVector, vector) })
    }
    scored.sort((a, b) => b.score - a.score)
    return scored.slice(0, limit)
  }

  stats() {
    const one = sql => {
      const row = this.database.prepare(sql).get()
      return row === undefined ? 0 : Number(Object.values(row)[0] ?? 0)
    }
    return {
      backend: 'sqlite',
      books: one('SELECT COUNT(*) AS n FROM books'),
      chapters: one('SELECT COUNT(*) AS n FROM chapters'),
      chunks: one('SELECT COUNT(*) AS n FROM chunks'),
      items: one('SELECT COUNT(*) AS n FROM items'),
      relations: one('SELECT COUNT(*) AS n FROM relations'),
      embeddings: one('SELECT COUNT(*) AS n FROM embeddings'),
    }
  }
}

/** Dependency-free fallback index persisted as one JSON file. */
class JsonIndex {
  constructor(filePath, state) {
    this.filePath = filePath
    this.backend = 'json'
    this.available = true
    this.state = state ?? { meta: {}, books: {}, chapters: {}, chunks: [], items: {}, relations: {}, embeddings: {} }
  }

  async flush() {
    await writeJson(this.filePath, this.state)
  }

  close() {}

  setMeta(key, value) {
    this.state.meta[key] = String(value)
  }

  getMeta(key) {
    return this.state.meta[key]
  }

  upsertBook(book) {
    this.state.books[book.book_id] = book
  }

  getBook(bookId) {
    return this.state.books[bookId]
  }

  listBooks() {
    return Object.values(this.state.books)
  }

  deleteBook(bookId) {
    delete this.state.books[bookId]
    for (const [key, value] of Object.entries(this.state.chapters)) {
      if (value.book_id === bookId) delete this.state.chapters[key]
    }
    this.state.chunks = this.state.chunks.filter(chunk => chunk.book_id !== bookId)
  }

  upsertChapter(bookId, chapter) {
    this.state.chapters[`${bookId}::${chapter.chapter_id}`] = { ...chapter, book_id: bookId }
  }

  listChapters(bookId) {
    return Object.values(this.state.chapters)
      .filter(chapter => chapter.book_id === bookId)
      .sort((a, b) => (a.ordinal ?? 0) - (b.ordinal ?? 0))
  }

  setChapterStatus(bookId, chapterId, status) {
    const key = `${bookId}::${chapterId}`
    const chapter = this.state.chapters[key]
    if (chapter === undefined) return false
    chapter.status = status
    chapter.updated_at = new Date().toISOString()
    return true
  }

  deleteChaptersExcept(bookId, keepIds) {
    const keep = new Set(keepIds)
    let removed = 0
    for (const [key, chapter] of Object.entries(this.state.chapters)) {
      if (chapter.book_id !== bookId || keep.has(chapter.chapter_id)) continue
      delete this.state.chapters[key]
      removed += 1
    }
    return removed
  }

  replaceChunks(ownerKind, ownerId, chunks) {
    this.state.chunks = this.state.chunks.filter(chunk => !(chunk.owner_kind === ownerKind && chunk.owner_id === ownerId))
    for (const chunk of chunks) this.state.chunks.push({ ...chunk, owner_kind: ownerKind, owner_id: ownerId })
  }

  /**
   * JSON backend has no transactions; state lives in memory and is written once on
   * flush, so a failed batch leaves nothing half-written on disk.
   */
  transaction(fn) {
    return fn()
  }

  replaceChunksMany(entries) {
    for (const entry of entries) this.replaceChunks(entry.owner_kind, entry.owner_id, entry.chunks ?? [])
  }

  upsertItemsMany(items) {
    for (const item of items) this.upsertItem(item)
  }

  deleteChunks(ownerKind, ownerId) {
    this.state.chunks = this.state.chunks.filter(chunk => !(chunk.owner_kind === ownerKind && chunk.owner_id === ownerId))
  }

  /** Drop one knowledge item and its chunks (JSON backend). */
  deleteItem(itemId) {
    delete this.state.items[itemId]
    this.deleteChunks('item', itemId)
    this.deleteEmbeddings('item', itemId)
  }

  /** Drop the vectors of one owner (JSON backend). */
  deleteEmbeddings(ownerKind, ownerId) {
    this.state.embeddings = (this.state.embeddings ?? []).filter(entry => !(entry.owner_kind === ownerKind && entry.owner_id === ownerId))
  }

  deleteChunksByBook(bookId) {
    this.state.chunks = this.state.chunks.filter(chunk => chunk.book_id !== bookId)
  }

  getChunk(ownerKind, ownerId, ordinal) {
    return this.state.chunks.find(chunk => chunk.owner_kind === ownerKind && chunk.owner_id === ownerId && chunk.ordinal === ordinal)
  }

  searchFts(query, options = {}) {
    const queryBag = termBag(query)
    if (queryBag.size === 0) return []
    const limit = Number.isSafeInteger(options.limit) ? options.limit : 20
    const scored = []
    for (const chunk of this.state.chunks) {
      if (typeof options.bookId === 'string' && chunk.book_id !== options.bookId) continue
      if (Array.isArray(options.ownerKinds) && options.ownerKinds.length > 0 && !options.ownerKinds.includes(chunk.owner_kind)) continue
      const bag = termBag(`${chunk.text} ${chunk.title ?? ''}`)
      let hits = 0
      for (const [token, count] of queryBag) if (bag.has(token)) hits += count
      if (hits === 0) continue
      scored.push({ owner_kind: chunk.owner_kind, owner_id: chunk.owner_id, ordinal: chunk.ordinal, book_id: chunk.book_id, chapter_id: chunk.chapter_id, score: hits / Math.sqrt(bag.size + 1) })
    }
    scored.sort((a, b) => b.score - a.score)
    return scored.slice(0, limit)
  }

  upsertItem(item) {
    this.state.items[item.id] = item
  }

  getItem(itemId) {
    return this.state.items[itemId]
  }

  listItems(options = {}) {
    return Object.values(this.state.items).filter(item => {
      if (typeof options.type === 'string' && item.type !== options.type) return false
      if (typeof options.bookId === 'string' && !(item.book_ids ?? []).includes(options.bookId)) return false
      if (typeof options.status === 'string' && item.review_status !== options.status) return false
      return true
    })
  }

  upsertRelation(relation) {
    this.state.relations[relation.relation_id] = relation
  }

  listRelations(options = {}) {
    return Object.values(this.state.relations).filter(relation => {
      if (typeof options.from === 'string' && relation.from !== options.from) return false
      if (typeof options.to === 'string' && relation.to !== options.to) return false
      return true
    })
  }

  upsertEmbedding({ owner_kind, owner_id, ordinal = 0, model, dim, vector, profile_fingerprint = null, text_hash = null }) {
    const key = `${owner_kind}::${owner_id}::${ordinal}::${model}::${profile_fingerprint ?? 'legacy'}`
    this.state.embeddings[key] = { owner_kind, owner_id, ordinal, model, dim, profile_fingerprint, text_hash, vector: Array.from(vector) }
  }

  findEmbeddingByTextHash({ model, profile_fingerprint = null, text_hash }) {
    if (typeof text_hash !== 'string' || text_hash === '') return undefined
    for (const entry of Object.values(this.state.embeddings)) {
      if (entry.model !== model || entry.text_hash !== text_hash) continue
      if (typeof profile_fingerprint === 'string' && profile_fingerprint !== '' && entry.profile_fingerprint !== profile_fingerprint) continue
      return Float32Array.from(entry.vector)
    }
    return undefined
  }

  hasEmbedding(ownerKind, ownerId, ordinal, model, fingerprint = undefined) {
    return Object.values(this.state.embeddings).some(entry =>
      entry.owner_kind === ownerKind &&
      entry.owner_id === ownerId &&
      (entry.ordinal ?? 0) === ordinal &&
      entry.model === model &&
      (typeof fingerprint !== 'string' || fingerprint === '' || entry.profile_fingerprint === fingerprint),
    )
  }

  countEmbeddings(model) {
    return Object.values(this.state.embeddings).filter(entry => model === undefined || entry.model === model).length
  }

  resetEmbeddings() {
    this.state.embeddings = {}
  }

  needsEmbeddingMigration() {
    return false
  }

  embeddingStats() {
    const values = Object.values(this.state.embeddings)
    const byModel = {}
    const byFingerprint = {}
    let legacy = 0
    for (const entry of values) {
      byModel[entry.model] = (byModel[entry.model] ?? 0) + 1
      if (entry.profile_fingerprint === null || entry.profile_fingerprint === undefined) legacy += 1
      else byFingerprint[entry.profile_fingerprint] = (byFingerprint[entry.profile_fingerprint] ?? 0) + 1
    }
    return { total: values.length, chunks: this.state.chunks.length, by_model: byModel, by_fingerprint: byFingerprint, legacy }
  }

  vectorSearch(queryVector, options = {}) {
    const model = options.model
    const limit = Number.isSafeInteger(options.limit) ? options.limit : 20
    const scored = []
    for (const entry of Object.values(this.state.embeddings)) {
      if (entry.model !== model) continue
      if (typeof options.fingerprint === 'string' && options.fingerprint !== '' && entry.profile_fingerprint !== options.fingerprint) continue
      if (typeof options.ownerKind === 'string' && entry.owner_kind !== options.ownerKind) continue
      scored.push({ owner_kind: entry.owner_kind, owner_id: entry.owner_id, ordinal: entry.ordinal ?? 0, score: cosine(queryVector, Float32Array.from(entry.vector)) })
    }
    scored.sort((a, b) => b.score - a.score)
    return scored.slice(0, limit)
  }

  stats() {
    return {
      backend: 'json',
      books: Object.keys(this.state.books).length,
      chapters: Object.keys(this.state.chapters).length,
      chunks: this.state.chunks.length,
      items: Object.keys(this.state.items).length,
      relations: Object.keys(this.state.relations).length,
      embeddings: Object.keys(this.state.embeddings).length,
    }
  }
}

/**
 * Open (or create) the index for one knowledge-base root.
 * @param {string} root knowledge-base root.
 * @param {object} [options] `{ forceJson }` used by the backend-parity test.
 * @returns {Promise<SqliteIndex|JsonIndex>}
 */
export async function openIndex(root, options = {}) {
  const paths = layout(root)
  await ensureDir(paths.indexDir)
  let DatabaseSync
  if (options.forceJson !== true) {
    try {
      const sqlite = await import('node:sqlite')
      DatabaseSync = sqlite.DatabaseSync
    } catch {
      DatabaseSync = undefined
    }
  }
  if (DatabaseSync !== undefined) {
    try {
      let database
      try {
        // `allowExtension` must be set at construction; `enableLoadExtension(true)`
        // alone cannot turn it on afterwards. Older runtimes reject the option and
        // simply keep the exact JS fallback.
        database = new DatabaseSync(paths.index, { allowExtension: true })
      } catch {
        database = new DatabaseSync(paths.index)
      }
      // Every tool call opens its own connection, so a concurrent writer must wait
      // instead of failing with "database is locked".
      database.exec('PRAGMA busy_timeout = 5000')
      database.exec('PRAGMA journal_mode = WAL')
      database.exec(SCHEMA)
      // Older libraries may have an embeddings table without the fingerprint column.
      const embeddingColumns = database.prepare('PRAGMA table_info(embeddings)').all()
      if (!embeddingColumns.some(column => column.name === 'profile_fingerprint')) {
        database.exec('ALTER TABLE embeddings ADD COLUMN profile_fingerprint TEXT')
      }
      // Phase 1: text-hash cache for identical chunks (derived column, additive).
      const afterFingerprint = database.prepare('PRAGMA table_info(embeddings)').all()
      if (!afterFingerprint.some(column => column.name === 'text_hash')) {
        database.exec('ALTER TABLE embeddings ADD COLUMN text_hash TEXT')
      }
      database.exec('CREATE INDEX IF NOT EXISTS embeddings_text_hash ON embeddings(model, profile_fingerprint, text_hash)')
      const index = new SqliteIndex(database, paths.index)
      // Embeddings are derived data. A table built before per-chunk vectors is
      // dropped and recreated rather than migrated in place; only the cost of
      // re-embedding is lost.
      if (index.needsEmbeddingMigration()) {
        index.dropVecTables()
        database.exec('DROP TABLE IF EXISTS embeddings')
        database.exec(SCHEMA)
        index.setMeta('embeddings_schema', 'v2')
      }
      // The vector extension is optional: loading the DLL opens a new capability,
      // never a new failure path. A bounded sync keeps the first open cheap even
      // when an older index still needs its derived vector table built.
      if (index.enableVectors()) {
        try {
          index.syncVectorIndex({ maxRows: 2000 })
        } catch (error) {
          index.vecError = String(error?.message ?? error)
          index.vecReady = false
        }
      }
      return index
    } catch (error) {
      // Fall through to the JSON backend only when SQLite genuinely cannot be
      // created; a schema error should surface rather than silently degrade.
      const message = String(error?.message ?? error)
      if (!/cannot open|unable to open|SQLITE_CANTOPEN/i.test(message)) throw error
    }
  }
  const fallbackPath = path.join(paths.indexDir, 'fallback-index.json')
  const state = await readJson(fallbackPath)
  return new JsonIndex(fallbackPath, state)
}


