/**
 * Quality review for cards, chapters and book coverage.
 *
 * Two different jobs live here:
 *
 *   - structural review: does a card actually contain what its type demands
 *     (delegated to the schema validator);
 *   - source verification: does the cited page/anchor really exist in the book,
 *     and does the quoted snippet really appear there.
 *
 * The second one is what turns "有来源" from a claim into a check. When a printed
 * page label is missing the finding says so instead of asserting a page number.
 *
 * @module humanities-kb/lib/knowledge/quality
 */

import path from 'node:path'
import { CODES } from '../core/errors.js'
import { readJson } from '../core/fsx.js'
import { layout } from '../core/paths.js'
import { readChapterText } from '../ingest/import.js'
import { bodySections } from './frontmatter.js'
import { validateCard } from './schema.js'
import { createCardEvidenceLookup } from './store.js'
import { parseLinguisticAnnotations } from '../linguistics/annotation.js'
import { annotationErrorLines, annotationWarningLines, validateLinguisticAnnotations } from '../linguistics/validate.js'

/** Normalize text for snippet comparison (whitespace, width). */
function normalizeForCompare(text) {
  return String(text ?? '')
    .normalize('NFKC')
    .replace(/\s+/g, '')
    .toLowerCase()
}

/**
 * Verify one evidence entry against the book's chapter text.
 * @returns {Promise<{status: string, detail: string}>} status is
 *   `verified` | `snippet_missing` | `page_out_of_range` | `chapter_missing` | `no_text`.
 */
export async function verifyEvidence(root, evidence, chapterMap) {
  const chapter = (chapterMap?.chapters ?? []).find(entry => entry.chapter_id === evidence.chapter_id)
  if (chapter === undefined) {
    return { status: 'chapter_missing', detail: `chapter-map 中没有 ${evidence.chapter_id}` }
  }
  const [start, end] = chapter.pdf_pages ?? [null, null]
  if (evidence.pdf_page !== null && evidence.pdf_page !== undefined) {
    if (typeof start !== 'number' || typeof end !== 'number') {
      return { status: 'page_out_of_range', detail: '该章没有可用的 PDF 页区间，无法核对页码' }
    }
    if (evidence.pdf_page < start || evidence.pdf_page > end) {
      return { status: 'page_out_of_range', detail: `第 ${evidence.pdf_page} 页不在本章区间 ${start}–${end} 内` }
    }
  }
  const text = await readChapterText(root, evidence.book_id, evidence.chapter_id)
  if (text === undefined || text.trim() === '') {
    return { status: 'no_text', detail: '本章没有可用正文（可能是扫描页，尚未 OCR）' }
  }
  if (typeof evidence.anchor_snippet === 'string' && evidence.anchor_snippet.trim() !== '') {
    const haystack = normalizeForCompare(text)
    const needle = normalizeForCompare(evidence.anchor_snippet)
    const probe = needle.slice(0, Math.min(80, needle.length))
    if (probe !== '' && !haystack.includes(probe)) {
      return { status: 'snippet_missing', detail: '引文片段未在本章正文中找到（可能是 OCR 误差或页码/章节错位）' }
    }
  }
  return { status: 'verified', detail: '页区间与引文片段均核对通过' }
}

/**
 * Full quality review of one knowledge card.
 * @param {object} context `{ root, index }`.
 * @param {string} itemId item id.
 * @returns {Promise<object>} review report.
 */
export async function reviewCard(context, itemId) {
  const { root, index } = context
  const { getCard } = await import('./store.js')
  const { loadActiveStrategy } = await import('../meta/strategy.js')
  const active = await loadActiveStrategy(root)
  const card = await getCard(context, itemId)
  const validation = validateCard(card, {
    requiredSections: active.strategy.cards?.required_sections,
    minSectionChars: active.strategy.cards?.min_section_chars,
  })
  const mapCache = new Map()
  const checks = []
  for (const evidence of card.meta.evidence ?? []) {
    if (!mapCache.has(evidence.book_id)) {
      mapCache.set(evidence.book_id, await readJson(layout(root).chapterMap(evidence.book_id)))
    }
    const result = await verifyEvidence(root, evidence, mapCache.get(evidence.book_id))
    checks.push({ evidence, ...result })
  }

  const unverified = checks.filter(check => check.status !== 'verified')
  const sections = bodySections(card.body)
  const problems = [...validation.errors]
  const warnings = [...validation.warnings]

  // Optional linguistics annotation: the same structural rules as save-time, plus
  // evidence lookups through this knowledge base. A broken block is a problem here,
  // because a quality review is where "needs_review" must be justified in writing.
  const parsedAnnotation = parseLinguisticAnnotations(card.body)
  let linguistics = null
  if (parsedAnnotation.present === true) {
    const linguisticValidation = validateLinguisticAnnotations({
      parsed: parsedAnnotation,
      evidenceLookup: createCardEvidenceLookup({ index, evidence: card.meta.evidence }),
      requireAlternativeAnalysis: active?.strategy?.retrieval?.linguistic?.require_alternative_analysis === true,
    })
    problems.push(...annotationErrorLines(linguisticValidation))
    warnings.push(...annotationWarningLines(linguisticValidation))
    linguistics = {
      ok: linguisticValidation.ok,
      schema_version: parsedAnnotation.annotations?.schema_version ?? null,
      unit_count: linguisticValidation.counts.units,
      mechanisms: linguisticValidation.counts.mechanisms,
      errors: linguisticValidation.errors,
      warnings: linguisticValidation.warnings,
    }
  }

  for (const check of unverified) {
    const line = `${check.evidence.book_id}/${check.evidence.chapter_id}: ${check.detail}`
    if (check.status === 'snippet_missing' || check.status === 'chapter_missing') problems.push(`来源核对失败 — ${line}`)
    else warnings.push(`来源无法完全核对 — ${line}`)
  }
  if (!sections.has('来源定位') && !sections.has('证据')) {
    warnings.push('正文没有「来源定位」或「证据」小节：读者无法在不看 frontmatter 的情况下核对出处')
  }

  const verifiedRatio = checks.length === 0 ? 0 : (checks.length - unverified.length) / checks.length
  const passThreshold = Number.isFinite(active?.strategy?.quality?.verified_ratio_pass) ? active.strategy.quality.verified_ratio_pass : 0.5
  const verdict = problems.length === 0 && verifiedRatio >= passThreshold ? 'pass' : unverified.some(check => check.status === 'snippet_missing') ? 'fail' : 'needs_review'
  return {
    item_id: itemId,
    title: card.meta.title,
    type: card.meta.type,
    verdict,
    verified_ratio: Math.round(verifiedRatio * 100) / 100,
    pass_threshold: passThreshold,
    strategy_version: active?.strategy?.version ?? null,
    problems,
    warnings,
    linguistics,
    evidence_checks: checks.map(check => ({
      book_id: check.evidence.book_id,
      chapter_id: check.evidence.chapter_id,
      pdf_page: check.evidence.pdf_page ?? null,
      status: check.status,
      detail: check.detail,
    })),
  }
}

/**
 * Quality review of one chapter as a unit of learning.
 * @param {object} context `{ root, index }`.
 * @param {string} bookId book id.
 * @param {string} chapterId chapter id.
 */
export async function reviewChapter(context, bookId, chapterId) {
  const { root, index } = context
  const chapters = index.listChapters(bookId)
  const chapter = chapters.find(entry => entry.chapter_id === chapterId)
  if (chapter === undefined) {
    return { book_id: bookId, chapter_id: chapterId, verdict: 'fail', problems: ['章节不存在'], warnings: [] }
  }
  const text = await readChapterText(root, bookId, chapterId)
  const problems = []
  const warnings = []
  if (text === undefined || text.trim() === '') {
    problems.push('章节没有正文（扫描页未 OCR，或章节区间无文字层）')
  } else if (text.trim().length < 200) {
    warnings.push(`章节正文只有 ${text.trim().length} 字，可能只是标题页或解析不完整`)
  }
  const notes = index.listItems({ bookId }).filter(item => (item.chapter_ids ?? []).includes(chapterId))
  if (notes.length === 0) {
    warnings.push('本章还没有任何知识卡（章节笔记/概念/论证/细读），不足以判定为已分析')
  }
  if (chapter.status !== 'analyzed' && chapter.status !== 'needs_review') {
    warnings.push(`章节当前状态为 ${chapter.status}，质量检查通常应在 analyzed 之后执行`)
  }
  if ((chapter.printed_pages ?? [null, null]).every(value => value === null)) {
    warnings.push('本章印刷页码不可用：引用时只能给 PDF 页序与引文片段')
  }
  return {
    book_id: bookId,
    chapter_id: chapterId,
    title: chapter.title,
    verdict: problems.length === 0 ? 'pass' : 'fail',
    problems,
    warnings,
    text_chars: text?.length ?? 0,
    cards: notes.length,
  }
}

/**
 * Assert an index exists and report card/store counts.
 * @param {object} context `{ root, index }`.
 */
export function storeSummary(context) {
  const { index } = context
  const stats = index.stats()
  const items = index.listItems({})
  const byType = {}
  const byStatus = {}
  for (const item of items) {
    byType[item.type] = (byType[item.type] ?? 0) + 1
    byStatus[item.review_status] = (byStatus[item.review_status] ?? 0) + 1
  }
  return { ...stats, items_by_type: byType, items_by_status: byStatus }
}

/** Ensure a path is inside the knowledge base (used by tools taking user paths). */
export function assertRelative(root, target) {
  const resolved = path.resolve(target)
  const relative = path.relative(path.resolve(root), resolved)
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw Object.assign(new Error(`path outside knowledge base: ${target}`), { code: CODES.PATH_ESCAPE })
  }
  return resolved
}
