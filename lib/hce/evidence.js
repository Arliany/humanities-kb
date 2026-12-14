/**
 * Evidence references.
 *
 * Evidence points at a source and says what it does for the object that cites
 * it — supports, challenges, contextualizes, defines, exemplifies or limits it.
 * Copying the passage into the HCE object would create a second text that drifts
 * from the book; a locator plus an anchor keeps the claim checkable against the
 * edition it came from.
 *
 * @module humanities-kb/lib/hce/evidence
 */

import { shortHash } from '../core/ids.js'
import { readJson } from '../core/fsx.js'
import { layout } from '../core/paths.js'
import { verifyEvidence } from '../knowledge/quality.js'
import {
  EVIDENCE_KINDS,
  EVIDENCE_ROLES,
} from './constants.js'
import { normalizeReference, resolveHceReference } from './references.js'

const LOCATOR_FIELDS = ['book_id', 'chapter_id', 'pdf_page', 'printed_page', 'edition', 'anchor_snippet']

function textOrNull(value, limit = 400) {
  if (value === undefined || value === null) return null
  const text = String(value).trim()
  return text === '' ? null : text.slice(0, limit)
}

function normalizeLocator(input) {
  const source = input !== null && typeof input === 'object' ? input : {}
  const locator = {}
  for (const field of LOCATOR_FIELDS) {
    if (field === 'pdf_page') {
      locator.pdf_page = source.pdf_page === undefined || source.pdf_page === null || source.pdf_page === ''
        ? null
        : Number(source.pdf_page)
    } else if (field === 'anchor_snippet') {
      locator.anchor_snippet = textOrNull(source.anchor_snippet, 400)
    } else if (field === 'edition') {
      locator.edition = textOrNull(source.edition, 120)
    } else {
      locator[field] = textOrNull(source[field], 200)
    }
  }
  // Unknown locator keys are preserved: a future locator (for example a TEI
  // fragment id) must survive a read/write cycle instead of vanishing.
  for (const [key, value] of Object.entries(source)) {
    if (!LOCATOR_FIELDS.includes(key)) locator[key] = value
  }
  return locator
}

/** Deterministic evidence id: same source + locator + role yields the same id. */
export function deriveEvidenceId(entry) {
  const identity = {
    source: entry.source === null ? null : { ref_type: entry.source.ref_type, ref_id: entry.source.ref_id, ref_version: entry.source.ref_version ?? null },
    locator: entry.locator,
    role: entry.evidence_role,
    kind: entry.evidence_kind,
  }
  return `hce_evd_${shortHash(JSON.stringify(identity), 12)}`
}

/** Normalize one evidence entry. */
export function normalizeEvidenceRef(input) {
  const source = input !== null && typeof input === 'object' ? input : {}
  const entry = {
    evidence_ref_id: source.evidence_ref_id === undefined || source.evidence_ref_id === null ? null : String(source.evidence_ref_id),
    source: source.source === undefined || source.source === null ? null : normalizeReference(source.source),
    locator: normalizeLocator(source.locator),
    evidence_role: source.evidence_role === undefined || source.evidence_role === null ? null : String(source.evidence_role).trim(),
    evidence_kind: source.evidence_kind === undefined || source.evidence_kind === null ? null : String(source.evidence_kind).trim(),
    note: textOrNull(source.note, 500),
  }
  for (const [key, value] of Object.entries(source)) {
    if (!['evidence_ref_id', 'source', 'locator', 'evidence_role', 'evidence_kind', 'note'].includes(key)) entry[key] = value
  }
  if (entry.evidence_ref_id === null) entry.evidence_ref_id = deriveEvidenceId(entry)
  return entry
}

async function chapterMapFor(context, bookId) {
  if (!(context.__hceChapterMaps instanceof Map)) context.__hceChapterMaps = new Map()
  if (!context.__hceChapterMaps.has(bookId)) {
    context.__hceChapterMaps.set(bookId, await readJson(layout(context.root).chapterMap(bookId)))
  }
  return context.__hceChapterMaps.get(bookId)
}

/**
 * Validate a set of evidence references.
 * @returns {{ok: boolean, errors: string[], warnings: string[], entries: Array<object>}}
 */
export async function validateEvidenceRefs(refs, context = {}) {
  const errors = []
  const warnings = []
  const entries = []
  const list = Array.isArray(refs) ? refs : []
  for (let index = 0; index < list.length; index += 1) {
    const entry = normalizeEvidenceRef(list[index])
    entries.push(entry)
    const where = `evidence_refs[${index}]`
    if (entry.source === null) {
      errors.push(`${where} 缺少 source：证据必须指向已有来源`)
    } else {
      const resolved = await resolveHceReference(entry.source, context)
      if (!resolved.ok) {
        // A withdrawn source is a state warning, not a broken reference: the
        // evidence stays readable while the object is flagged for review.
        if (resolved.status === 'withdrawn') warnings.push(`${where} 的来源已撤回：${resolved.warnings.join('；')}`)
        else errors.push(`${where} 的来源无法解析：${resolved.errors.join('；')}`)
      }
    }
    if (!EVIDENCE_ROLES.includes(entry.evidence_role)) {
      errors.push(`${where} 的 evidence_role 不合法：${entry.evidence_role ?? '(空)'}（允许：${EVIDENCE_ROLES.join(', ')}）`)
    }
    if (!EVIDENCE_KINDS.includes(entry.evidence_kind)) {
      errors.push(`${where} 的 evidence_kind 不合法：${entry.evidence_kind ?? '(空)'}（允许：${EVIDENCE_KINDS.join(', ')}）`)
    }
    const page = entry.locator.pdf_page
    if (page !== null && (!Number.isInteger(page) || page < 1)) {
      errors.push(`${where} 的 pdf_page 必须是从 1 开始的整数：${entry.locator.pdf_page}`)
    }
    if (entry.locator.book_id !== null) {
      const book = await resolveHceReference({ ref_type: 'book', ref_id: entry.locator.book_id }, context)
      if (!book.ok) errors.push(`${where} 指向的书籍不存在：${entry.locator.book_id}`)
    }
    if (entry.locator.chapter_id !== null) {
      const chapter = await resolveHceReference({ ref_type: 'chapter', ref_id: entry.locator.chapter_id }, context)
      if (!chapter.ok) errors.push(`${where} 指向的章节不存在：${entry.locator.chapter_id}`)
      if (entry.locator.book_id !== null && chapter.ok && chapter.target?.book_id !== entry.locator.book_id) {
        errors.push(`${where} 的章节 ${entry.locator.chapter_id} 不属于书籍 ${entry.locator.book_id}`)
      }
    }
    if (entry.locator.book_id !== null && entry.locator.chapter_id !== null) {
      // Reuse the existing evidence verifier rather than inventing a second
      // notion of "the quote checks out". Textless chapters are reported as
      // pending review, not as verified and not as fabricated.
      const chapterMap = await chapterMapFor(context, entry.locator.book_id)
      const checked = await verifyEvidence(context.root, entry.locator, chapterMap)
      if (checked.status === 'snippet_missing' || checked.status === 'page_out_of_range') {
        errors.push(`${where} 引文核对失败：${checked.detail}`)
      } else if (checked.status !== 'verified') {
        warnings.push(`${where} 引文暂不可回查（${checked.status}）：${checked.detail}，需人工复核`)
      }
    }
    const hasPage = entry.locator.pdf_page !== null || entry.locator.printed_page !== null
    const hasAnchor = entry.locator.anchor_snippet !== null
    if (!hasPage && !hasAnchor) {
      warnings.push(`${where} 没有页码或文本锚点：可追溯性较低，发布前应补充定位或标记为低可追溯`)
    }
  }
  return { ok: errors.length === 0, errors, warnings, entries }
}
