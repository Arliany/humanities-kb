/**
 * Page-level state: content classification, OCR, source sync, learning, index.
 *
 * The old design tried to express "what is on this page", "did OCR run", "was it
 * learned" and "is the index current" in one `page_status` value. Those are four
 * independent facts: a page can be `learnable` *and* `ocr_status=succeeded` *and*
 * `learning_status=pending` *and* `index_status=pending` at the same time. Each
 * dimension therefore has its own field, and writing one never rewrites another.
 *
 * Where the data lives matters as much as its shape. A page classification is a
 * *user decision about their own sources*, so it is stored next to the book:
 *
 *   sources/<book_id>/page-state/classification.jsonl   (append-only, last wins)
 *   sources/<book_id>/page-state/audit.jsonl            (append-only events)
 *   sources/<book_id>/page-state/meta.json              (schema + version)
 *
 * `learning-state/` may hold derived caches (recycle-bin views, learning views),
 * but it is never the only place this decision exists: clearing runtime state
 * must not lose it. `classification.jsonl` is append-only so a page write is
 * O(1); readers fold the last record per page, and `compactPageState` rewrites
 * the file when dead records outnumber live ones.
 *
 * @module humanities-kb/lib/pages/state
 */

import path from 'node:path'

import { appendJsonl, ensureDir, readJson, readJsonl, readJsonlReport, readText, writeJson, writeJsonl } from '../core/fsx.js'
import { layout } from '../core/paths.js'
import { withFileLock } from '../core/lock.js'

/** Schema version of one page-state record. */
export const PAGE_STATE_SCHEMA_VERSION = 1

/** Everything a page classification may be. Confirmation is never inferred from length alone. */
export const CONTENT_CLASSIFICATION = Object.freeze({
  unknown: { label: '未分类', inLearningQueue: true, inRecycleBin: false },
  noise_candidate: { label: '噪音候选（待确认）', inLearningQueue: true, inRecycleBin: false },
  noise_confirmed: { label: '已确认噪音', inLearningQueue: false, inRecycleBin: true },
  learnable: { label: '可学习', inLearningQueue: true, inRecycleBin: false },
})

/** OCR acquisition state. `not_required` means "has a usable text layer", not "worthless". */
export const OCR_STATUS = Object.freeze({
  not_required: { label: '已有文字层，无需 OCR' },
  pending: { label: '等待 OCR' },
  running: { label: '正在 OCR' },
  succeeded: { label: 'OCR 成功' },
  low_quality: { label: 'OCR 质量不足' },
  failed: { label: 'OCR 失败' },
  manual_attention: { label: '需要人工处理' },
})

/** Whether the OCR text has been merged back into the chapter body/page map. */
export const SOURCE_SYNC_STATUS = Object.freeze({
  not_required: { label: '无需写回' },
  pending: { label: '等待写回章节正文' },
  running: { label: '正在写回章节正文' },
  succeeded: { label: '已写回章节正文' },
  failed: { label: '写回章节正文失败' },
})

/** Learning state. Chapter-level learning is projected here read-only. */
export const LEARNING_STATUS = Object.freeze({
  not_applicable: { label: '不参与学习' },
  pending: { label: '等待学习' },
  running: { label: '正在学习' },
  completed: { label: '已完成学习' },
  failed: { label: '学习失败' },
})

/** Retrieval-index state. Kept apart from OCR so an index failure never re-runs OCR. */
export const INDEX_STATUS = Object.freeze({
  not_required: { label: '无需更新索引' },
  pending: { label: '等待更新索引' },
  running: { label: '正在更新索引' },
  succeeded: { label: '索引已更新' },
  failed: { label: '索引更新失败' },
})

/** Page classification sources. `user` decisions outrank rules and are never overwritten. */
export const CLASSIFICATION_SOURCE = Object.freeze({
  rule: '规则判定',
  user: '用户确认',
  migration: '历史迁移',
  restore: '用户恢复',
})

const CLASSIFICATION_KEYS = Object.keys(CONTENT_CLASSIFICATION)
const OCR_KEYS = Object.keys(OCR_STATUS)
const SYNC_KEYS = Object.keys(SOURCE_SYNC_STATUS)
const LEARNING_KEYS = Object.keys(LEARNING_STATUS)
const INDEX_KEYS = Object.keys(INDEX_STATUS)

/**
 * Stable page identity: book + 1-based physical PDF page.
 *
 * Chapter ordinals change when a book is re-parsed (merge/split), printed page
 * labels are often missing, so neither can identify a page across time.
 *
 * @param {string} bookId book id.
 * @param {number} pdfPage 1-based physical page number.
 */
export function pageIdOf(bookId, pdfPage) {
  return `${bookId}:${Number(pdfPage)}`
}

/**
 * Parse a page id back into its parts.
 * @param {string} pageId `<book_id>:<pdf_page>`.
 * @returns {{bookId: string, pdfPage: number} | null}
 */
export function parsePageId(pageId) {
  const text = String(pageId ?? '')
  const at = text.lastIndexOf(':')
  if (at <= 0) return null
  const pdfPage = Number(text.slice(at + 1))
  if (!Number.isSafeInteger(pdfPage) || pdfPage < 1) return null
  return { bookId: text.slice(0, at), pdfPage }
}

/** Directory holding a book's authoritative page state. */
export function pageStateDir(root, bookId) {
  return path.join(layout(root).sourceDir(bookId), 'page-state')
}

/** Append-only current-classification log (last record per page wins). */
export function classificationFile(root, bookId) {
  return path.join(pageStateDir(root, bookId), 'classification.jsonl')
}

/** Append-only audit log: every classification, confirmation, restore and removal. */
export function auditFile(root, bookId) {
  return path.join(pageStateDir(root, bookId), 'audit.jsonl')
}

/** Schema marker + monotonic classification version (used to invalidate derived views). */
export function metaFile(root, bookId) {
  return path.join(pageStateDir(root, bookId), 'meta.json')
}

/**
 * A blank page-state record.
 * @param {object} input `{ bookId, pdfPage }`.
 */
export function defaultPageState(input) {
  const bookId = String(input.bookId ?? '')
  const pdfPage = Number(input.pdfPage)
  return {
    schema_version: PAGE_STATE_SCHEMA_VERSION,
    page_id: pageIdOf(bookId, pdfPage),
    book_id: bookId,
    pdf_physical_page_number: pdfPage,
    chapter_id: null,
    printed_page_number: null,
    content_classification: 'unknown',
    classification_reason: null,
    classification_source: null,
    classification_confidence: null,
    classified_at: null,
    ocr_status: 'not_required',
    ocr_artifact_ref: null,
    ocr_attempt_count: 0,
    ocr_last_error: null,
    source_sync_status: 'not_required',
    learning_status: 'not_applicable',
    // Chapter learning is still the authority; this field is a read-only projection.
    learning_status_derived: true,
    index_status: 'not_required',
    source_version: null,
    text_hash: null,
    restored_from: null,
    restored_at: null,
    updated_at: null,
  }
}

/**
 * Coerce an on-disk record into the current schema without losing unknown fields.
 *
 * Unknown fields survive (forward compatibility); known fields are validated and
 * any value outside its enum falls back to the safest default rather than being
 * silently trusted.
 *
 * @param {object} record stored or partial record.
 * @returns {object} normalized record.
 */
export function normalizePageState(record) {
  const base = defaultPageState({
    bookId: record?.book_id ?? parsePageId(record?.page_id)?.bookId ?? '',
    pdfPage: record?.pdf_physical_page_number ?? parsePageId(record?.page_id)?.pdfPage ?? 0,
  })
  const next = { ...base, ...record }
  next.schema_version = PAGE_STATE_SCHEMA_VERSION
  next.page_id = record?.page_id ?? base.page_id
  next.book_id = record?.book_id ?? base.book_id
  next.pdf_physical_page_number = Number.isSafeInteger(record?.pdf_physical_page_number)
    ? record.pdf_physical_page_number
    : base.pdf_physical_page_number
  if (CLASSIFICATION_KEYS.includes(next.content_classification) !== true) next.content_classification = 'unknown'
  if (OCR_KEYS.includes(next.ocr_status) !== true) next.ocr_status = 'not_required'
  if (SYNC_KEYS.includes(next.source_sync_status) !== true) next.source_sync_status = 'not_required'
  if (LEARNING_KEYS.includes(next.learning_status) !== true) next.learning_status = 'not_applicable'
  if (INDEX_KEYS.includes(next.index_status) !== true) next.index_status = 'not_required'
  next.ocr_attempt_count = Number.isSafeInteger(next.ocr_attempt_count) ? Math.max(0, next.ocr_attempt_count) : 0
  return next
}

/**
 * Validate a page-state record; used by tests and by the migration preview.
 * @param {object} record candidate record.
 * @returns {{ok: boolean, errors: string[]}}
 */
export function validatePageState(record) {
  const errors = []
  if (record === null || typeof record !== 'object') return { ok: false, errors: ['记录不是对象'] }
  if (record.schema_version !== PAGE_STATE_SCHEMA_VERSION) errors.push(`schema_version 必须是 ${PAGE_STATE_SCHEMA_VERSION}`)
  const parsed = parsePageId(record.page_id)
  if (parsed === null) errors.push('page_id 必须形如 <book_id>:<pdf_page>')
  if (typeof record.book_id !== 'string' || record.book_id === '') errors.push('book_id 不能为空')
  if (!Number.isSafeInteger(record.pdf_physical_page_number) || record.pdf_physical_page_number < 1) {
    errors.push('pdf_physical_page_number 必须是 ≥1 的整数')
  }
  if (parsed !== null && record.book_id !== parsed.bookId) errors.push('page_id 与 book_id 不一致')
  if (parsed !== null && record.pdf_physical_page_number !== parsed.pdfPage) errors.push('page_id 与物理页码不一致')
  for (const [field, allowed] of [
    ['content_classification', CLASSIFICATION_KEYS],
    ['ocr_status', OCR_KEYS],
    ['source_sync_status', SYNC_KEYS],
    ['learning_status', LEARNING_KEYS],
    ['index_status', INDEX_KEYS],
  ]) {
    if (allowed.includes(record[field]) !== true) errors.push(`${field} 非法：${String(record[field])}`)
  }
  return { ok: errors.length === 0, errors }
}

/**
 * Fold an append-only classification log into one current record per page.
 * @param {Array<object>} records JSONL records in write order.
 * @returns {Map<string, object>} page id → normalized record.
 */
export function foldClassification(records) {
  const byPage = new Map()
  for (const record of records) {
    if (record === null || typeof record !== 'object') continue
    if (typeof record.page_id !== 'string' || record.page_id === '') continue
    byPage.set(record.page_id, normalizePageState(record))
  }
  return byPage
}

/** Read one book's current page states. Missing or corrupt lines are skipped. */
export async function readPageStates(root, bookId) {
  const records = await readJsonl(classificationFile(root, bookId))
    .catch(() => [])
  return foldClassification(records)
}

/** Read one book's meta (schema/version). */
export async function readPageStateMeta(root, bookId) {
  const meta = await readJson(metaFile(root, bookId)).catch(() => undefined)
  return {
    schema_version: PAGE_STATE_SCHEMA_VERSION,
    book_id: bookId,
    version: Number.isSafeInteger(meta?.version) ? meta.version : 0,
    updated_at: meta?.updated_at ?? null,
    records: Number.isSafeInteger(meta?.records) ? meta.records : 0,
  }
}

/**
 * Monotonic version of a book's classification. Derived views cache against it.
 * @param {string} root knowledge base root.
 * @param {string} bookId book id.
 */
export async function classificationVersion(root, bookId) {
  return (await readPageStateMeta(root, bookId)).version
}

async function bumpMeta(root, bookId, version) {
  const next = {
    schema_version: PAGE_STATE_SCHEMA_VERSION,
    book_id: bookId,
    version,
    updated_at: new Date().toISOString(),
  }
  await ensureDir(pageStateDir(root, bookId))
  await writeJson(metaFile(root, bookId), next)
  return next
}

/**
 * Merge a patch into one page's record and append it to the authoritative log.
 *
 * This is the *only* function that decides whether a write is allowed to touch
 * `content_classification`: a rule-based write never overwrites a record the user
 * confirmed, because a later rule run (or an OCR pass) must not undo a human
 * decision.
 *
 * @param {string} root knowledge base root.
 * @param {string} bookId book id.
 * @param {object} patch `{ pdfPage, ...fields }`.
 * @param {object} [context] `{ actor, reason, source, force }`.
 * @returns {Promise<object>} the stored record.
 */
export async function writePageState(root, bookId, patch, context = {}) {
  const written = await writePageStates(root, bookId, [patch], context)
  return written[0]
}

/**
 * Batch wrapper of {@link writePageState}: one lock, one meta bump, one audit
 * entry per changed page.
 *
 * @param {string} root knowledge base root.
 * @param {string} bookId book id.
 * @param {Array<object>} patches patches with `pdfPage`.
 * @param {object} [context] `{ actor, reason, source, force }`.
 */
export async function writePageStates(root, bookId, patches, context = {}) {
  const list = (Array.isArray(patches) ? patches : [patches]).filter(entry => entry !== null && typeof entry === 'object')
  if (list.length === 0) return []
  const source = typeof context.source === 'string' ? context.source : 'rule'
  const actor = typeof context.actor === 'string' ? context.actor : 'system'
  const reason = typeof context.reason === 'string' ? context.reason : null
  const file = classificationFile(root, bookId)
  return withFileLock(file, async () => {
    await ensureDir(pageStateDir(root, bookId))
    const existing = await readPageStates(root, bookId)
    const meta = await readPageStateMeta(root, bookId)
    const now = new Date().toISOString()
    const out = []
    const audit = []
    for (const patch of list) {
      const pdfPage = Number(patch.pdfPage ?? patch.pdf_physical_page_number)
      if (!Number.isSafeInteger(pdfPage) || pdfPage < 1) continue
      const pageId = pageIdOf(bookId, pdfPage)
      const previous = existing.get(pageId) ?? defaultPageState({ bookId, pdfPage })
      const next = normalizePageState({ ...previous, ...patch, page_id: pageId, book_id: bookId, pdf_physical_page_number: pdfPage })
      next.updated_at = now
      // A rule or migration write must not silently reverse a user decision.
      if (previous.classification_source === 'user' && (source === 'rule' || source === 'migration') && context.force !== true) {
        delete next.content_classification
        Object.assign(next, {
          content_classification: previous.content_classification,
          classification_reason: previous.classification_reason,
          classification_source: previous.classification_source,
          classification_confidence: previous.classification_confidence,
          classified_at: previous.classified_at,
        })
      }
      if (patch.content_classification !== undefined && previous.content_classification !== next.content_classification) {
        next.classified_at = now
        next.classification_source = source
        next.classification_reason = patch.classification_reason ?? reason ?? previous.classification_reason ?? null
        next.classification_confidence = Number.isFinite(patch.classification_confidence)
          ? patch.classification_confidence
          : next.classification_confidence
      }
      const changed = JSON.stringify(stripVolatile(previous)) !== JSON.stringify(stripVolatile(next))
      if (!changed) {
        out.push(previous)
        continue
      }
      await appendJsonl(file, next)
      existing.set(pageId, next)
      out.push(next)
      audit.push({
        ts: now,
        event: patch.audit_event ?? (next.content_classification === 'noise_confirmed' ? 'page_noise_confirmed' : 'page_state_updated'),
        page_id: pageId,
        book_id: bookId,
        pdf_physical_page_number: pdfPage,
        actor,
        source,
        reason: next.classification_reason ?? reason,
        from: {
          content_classification: previous.content_classification,
          classification_source: previous.classification_source,
          ocr_status: previous.ocr_status,
          source_sync_status: previous.source_sync_status,
          learning_status: previous.learning_status,
          index_status: previous.index_status,
        },
        to: {
          content_classification: next.content_classification,
          classification_source: next.classification_source,
          ocr_status: next.ocr_status,
          source_sync_status: next.source_sync_status,
          learning_status: next.learning_status,
          index_status: next.index_status,
        },
        schema_version: PAGE_STATE_SCHEMA_VERSION,
      })
    }
    for (const event of audit) await appendJsonl(auditFile(root, bookId), event)
    const version = meta.version + (audit.length > 0 ? 1 : 0)
    await bumpMeta(root, bookId, version)
    return out
  })
}

/** Fields that always differ and therefore cannot decide "did anything change". */
function stripVolatile(record) {
  const { updated_at: _updated, ...rest } = record
  return rest
}

/**
 * Restore a page from the recycle bin.
 *
 * Restoring is *not* "set status=restored". It restores the content
 * classification that was in force before the noise decision, keeps OCR /
 * learning / index facts exactly as they are, and appends a `page_restored`
 * audit event. The noise decision remains in the audit trail.
 *
 * @param {string} root knowledge base root.
 * @param {string} bookId book id.
 * @param {string} pageId page id (`<book>:<page>`).
 * @param {object} [options] `{ actor, reason }`.
 */
export async function restorePage(root, bookId, pageId, options = {}) {
  const parsed = parsePageId(pageId)
  if (parsed === null || parsed.bookId !== bookId) throw new Error(`页码格式不正确：${pageId}`)
  const states = await readPageStates(root, bookId)
  const current = states.get(pageId)
  if (current === undefined) throw new Error(`没有这一页的状态记录：${pageId}`)
  const audit = await readPageAuditLog(root, bookId)
  const lastConfirm = audit
    .filter(event => event.page_id === pageId && (event.event === 'page_noise_confirmed' || event.event === 'page_state_updated'))
    .filter(event => event.to?.classification_source === 'user' || event.to?.content_classification === 'noise_confirmed')
    .at(-1)
  const restored = lastConfirm?.from?.content_classification
  const target = ['unknown', 'learnable', 'noise_candidate'].includes(restored) ? restored : 'unknown'
  return writePageState(root, bookId, {
    pdfPage: parsed.pdfPage,
    content_classification: target,
    classification_reason: options.reason ?? '用户从噪音页面回收站恢复',
    restored_from: 'noise_confirmed',
    restored_at: new Date().toISOString(),
    audit_event: 'page_restored',
  }, { actor: options.actor ?? 'user', source: 'user', reason: options.reason ?? '用户恢复', force: true })
}

/**
 * Remove a page from the recycle bin without restoring a learning claim.
 * The record stays; only the classification becomes `unknown` again.
 */
export async function removeNoiseClassification(root, bookId, pageId, options = {}) {
  const parsed = parsePageId(pageId)
  if (parsed === null || parsed.bookId !== bookId) throw new Error(`页码格式不正确：${pageId}`)
  return writePageState(root, bookId, {
    pdfPage: parsed.pdfPage,
    content_classification: 'unknown',
    classification_reason: options.reason ?? '用户从回收站移除分类（未恢复为可学习）',
    audit_event: 'page_noise_removed',
  }, { actor: options.actor ?? 'user', source: 'user', reason: options.reason ?? '用户移除分类', force: true })
}

/** Read a book's audit log (newest last). */
export async function readPageAuditLog(root, bookId) {
  return readJsonl(auditFile(root, bookId)).catch(() => [])
}

/**
 * Compact the append-only log to one record per page.
 *
 * Called when dead records outnumber live ones (see `maybeCompact`), so a book
 * with thousands of OCR updates does not grow without bound. Compaction is an
 * atomic rewrite; the audit log is never compacted away.
 */
export async function compactPageState(root, bookId) {
  const file = classificationFile(root, bookId)
  return withFileLock(file, async () => {
    // A rewrite drops what the reader could not parse. A torn *tail* is a crash
    // artifact and is safe to drop; a corrupt *middle* line means history would be
    // lost silently, so compaction stops and reports the file and line instead.
    const audit = await readJsonlReport(file)
    if (audit.corrupt_lines.length > 0) {
      return {
        compacted: false,
        records: 0,
        code: 'PAGE_STATE_CORRUPT',
        file,
        corrupt_lines: audit.corrupt_lines,
      }
    }
    const states = await readPageStates(root, bookId)
    if (states.size === 0) return { compacted: false, records: 0 }
    await writeJsonl(file, [...states.values()])
    const meta = await readPageStateMeta(root, bookId)
    await bumpMeta(root, bookId, meta.version)
    return { compacted: true, records: states.size, tail_quarantined: audit.tail_quarantined ?? null }
  })
}

/** Compact only when the log is more than 2× the live record count. */
export async function maybeCompactPageState(root, bookId) {
  const text = await readText(classificationFile(root, bookId)).catch(() => undefined)
  if (text === undefined) return { compacted: false, records: 0 }
  const lines = text.split(/\r?\n/).filter(line => line.trim() !== '').length
  const states = await readPageStates(root, bookId)
  if (states.size === 0 || lines < states.size * 2) return { compacted: false, records: states.size }
  return compactPageState(root, bookId)
}

/**
 * Page inventory of one book: every physical PDF page with its known facts.
 *
 * `parse.ocr_pages` (written at import time) is the only authoritative record of
 * "this page had no text layer". Pages outside it are treated as having a text
 * layer, which is why a page is never called noise merely for lacking text.
 *
 * @param {object} book metadata record (`parse.pages`, `parse.ocr_pages`).
 * @param {Map<string, object>} states page states.
 * @returns {Array<{pdfPage: number, pageId: string, hasTextLayer: boolean, state: object}>}
 */
export function pageInventory(book, states) {
  const total = Number.isSafeInteger(book?.parse?.pages) ? book.parse.pages : 0
  const emptyPages = new Set((Array.isArray(book?.parse?.ocr_pages) ? book.parse.ocr_pages : []).map(Number))
  const pages = []
  for (let page = 1; page <= total; page += 1) {
    const pageId = pageIdOf(book.book_id, page)
    pages.push({
      pdfPage: page,
      pageId,
      hasTextLayer: emptyPages.has(page) !== true,
      state: states.get(pageId) ?? defaultPageState({ bookId: book.book_id, pdfPage: page }),
    })
  }
  return pages
}

/**
 * List recycle-bin items across books, newest first, with stable paging.
 *
 * The view is derived from the authoritative classification logs: delete
 * `learning-state/` and this list comes back unchanged.
 *
 * @param {string} root knowledge base root.
 * @param {object} index opened index.
 * @param {object} [options] `{ bookId, offset, limit, sort }`.
 */
export async function listRecycleBin(root, index, options = {}) {
  const all = options.all === true
  const offset = Number.isSafeInteger(options.offset) ? Math.max(0, options.offset) : 0
  const limit = all
    ? Number.MAX_SAFE_INTEGER
    : Number.isSafeInteger(options.limit) ? Math.max(1, Math.min(50, options.limit)) : 12
  const books = index.listBooks().filter(book => options.bookId === undefined || book.book_id === options.bookId)
  const items = []
  for (const book of books) {
    const states = await readPageStates(root, book.book_id)
    for (const state of states.values()) {
      if (state.content_classification !== 'noise_confirmed') continue
      items.push({
        page_id: state.page_id,
        book_id: state.book_id,
        book_title: book.title,
        pdf_physical_page_number: state.pdf_physical_page_number,
        chapter_id: state.chapter_id,
        classification_reason: state.classification_reason,
        classification_source: state.classification_source,
        classification_confidence: state.classification_confidence,
        ocr_status: state.ocr_status,
        source_sync_status: state.source_sync_status,
        learning_status: state.learning_status,
        index_status: state.index_status,
        classified_at: state.classified_at,
        updated_at: state.updated_at,
      })
    }
  }
  const sort = options.sort === 'page' ? 'page' : 'time'
  items.sort((a, b) => {
    if (sort === 'page') return String(a.book_id).localeCompare(String(b.book_id)) || a.pdf_physical_page_number - b.pdf_physical_page_number
    const at = String(b.updated_at ?? '').localeCompare(String(a.updated_at ?? ''))
    if (at !== 0) return at
    return String(a.page_id).localeCompare(String(b.page_id))
  })
  const total = items.length
  const pageItems = all ? items : items.slice(offset, offset + limit)
  return { items: pageItems, total, offset, limit: all ? total : limit, sort }
}
