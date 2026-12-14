/**
 * Page-level noise classification rules.
 *
 * The point of this module is to be *conservative on purpose*. A short page may be
 * a poem, a chart caption, a formula, a footnote or a critical definition, and an
 * OCR failure is not evidence about content at all. So:
 *
 *   - `noise_confirmed` requires at least two independent signals that agree
 *     (e.g. a copyright block on a front-matter page), or an explicit user decision;
 *   - a single weak signal (short text, empty text) only yields `noise_candidate`;
 *   - pages whose text could not be obtained are never classified as noise;
 *   - text-layer pages are only confirmed when we actually have their text.
 *
 * The rules are local and explainable: no model call is made to classify a page.
 *
 * @module humanities-kb/lib/pages/rules
 */

import { createHash } from 'node:crypto'

/** Bump when rule thresholds change; recorded with every classification. */
export const NOISE_RULE_VERSION = 1

/** Titles that usually belong to book framing rather than body text. */
const FRONT_MATTER_TITLE = [
  /^(cover|front cover|back cover|title page|half ?title( page)?|copyright( page)?|imprint|colophon|table of ?contents|contents)$/i,
  /^(封面|封底|书名页|题名页|扉页|版权页|版权信息|版权声明|目录|目次|出版信息|内容提要|丛书信息)$/,
]

/** Words that only appear on a copyright/imprint page in this position. */
const COPYRIGHT_PATTERN = /(版权所有|著作权|版权|copyright|all rights reserved|isbn|cip|出版发行|出版者|出版社|印刷|印张|开本|字数|版次|定价|书号|印刷日期|出版日期)/i

/** A page whose text is only a page number, a running head or punctuation. */
const ONLY_MARKER_PATTERN = /^[\s\dIVXivx\.\-—–·、()（）\[\]【】页页码第]+$/

/**
 * Normalize page text the way classification wants it: whitespace collapsed,
 * punctuation kept (a copyright block is mostly punctuation and numbers).
 * @param {string} text raw page text.
 */
export function normalizePageText(text) {
  return String(text ?? '')
    .replace(/\r/g, '')
    .replace(/[ \t\u3000]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * Collect the independent signals a page shows.
 *
 * Each signal carries its own evidence string so the recycle bin can explain why
 * a page was classified instead of just showing a label.
 *
 * @param {object} facts `{ pdfPage, totalPages, text, hasTextLayer, ocrStatus, chapterTitle }`.
 * @returns {Array<{id: string, weight: 'strong'|'weak', evidence: string}>}
 */
export function pageSignals(facts) {
  const text = normalizePageText(facts?.text)
  const chars = text.length
  const pdfPage = Number(facts?.pdfPage ?? 0)
  const totalPages = Number(facts?.totalPages ?? 0)
  const chapterTitle = String(facts?.chapterTitle ?? '').trim()
  const ocrStatus = String(facts?.ocrStatus ?? 'not_required')
  const signals = []

  // Text that could not be obtained says nothing about the content.
  if (ocrStatus === 'failed' || ocrStatus === 'low_quality' || ocrStatus === 'manual_attention') {
    return []
  }
  if (facts?.hasTextLayer !== true && ocrStatus !== 'succeeded') {
    return []
  }

  const frontZone = pdfPage >= 1 && pdfPage <= 4
  const backZone = totalPages > 0 && pdfPage >= Math.max(1, totalPages - 1)
  if ((frontZone || backZone) && chars === 0) {
    signals.push({ id: 'blank_in_frame_zone', weight: pdfPage === 1 || backZone ? 'strong' : 'weak', evidence: `第 ${pdfPage} 页位于书框前后且没有任何文字` })
  } else if ((frontZone || backZone) && chars > 0 && chars < 40) {
    signals.push({ id: 'short_in_frame_zone', weight: 'weak', evidence: `第 ${pdfPage} 页位于书框前后且只有 ${chars} 个字符` })
  }
  if (chars > 0 && ONLY_MARKER_PATTERN.test(text)) {
    signals.push({ id: 'page_marker_only', weight: frontZone || backZone ? 'strong' : 'weak', evidence: '整页只有页码/页眉类符号' })
  }
  if (chars > 0 && chars < 400 && COPYRIGHT_PATTERN.test(text)) {
    signals.push({ id: 'copyright_block', weight: frontZone ? 'strong' : 'weak', evidence: '页面文本是出版/版权信息（ISBN、出版发行、定价等）' })
  }
  if (frontZone && FRONT_MATTER_TITLE.some(pattern => pattern.test(chapterTitle))) {
    signals.push({ id: 'front_matter_title', weight: 'weak', evidence: `所属章节标题是「${chapterTitle}」，属于书籍框架` })
  }
  if (chars >= 400) {
    signals.push({ id: 'body_text', weight: 'strong', evidence: `页面有 ${chars} 个字符的连续正文` })
  }
  return signals
}

/**
 * Decide a page's content classification from its signals.
 *
 * @param {object} facts `{ pdfPage, totalPages, text, hasTextLayer, ocrStatus, chapterTitle, existing }`.
 * @returns {{classification: string, reason: string|null, confidence: number|null, signals: Array<object>, rule_version: number, text_hash: string|null}}
 */
export function classifyPage(facts) {
  const text = normalizePageText(facts?.text)
  const ocrStatus = String(facts?.ocrStatus ?? 'not_required')
  const signals = pageSignals(facts)
  const evidence = signals.filter(signal => signal.weight === 'strong')
  const weak = signals.filter(signal => signal.weight === 'weak')
  const body = signals.find(signal => signal.id === 'body_text')
  const hash = text === '' ? null : createHash('sha256').update(text).digest('hex')

  const base = {
    signals,
    rule_version: NOISE_RULE_VERSION,
    text_hash: hash,
    confidence: null,
  }

  if (ocrStatus === 'failed' || ocrStatus === 'low_quality' || ocrStatus === 'manual_attention') {
    return { ...base, classification: 'unknown', reason: `OCR 状态为 ${ocrStatus}，不能据此判断内容` }
  }
  if (facts?.hasTextLayer !== true && ocrStatus !== 'succeeded') {
    return { ...base, classification: 'unknown', reason: '这一页还没有可靠文字，无法判断内容' }
  }
  if (body !== undefined) {
    return { ...base, classification: 'learnable', reason: null, confidence: 0.9 }
  }
  // Two independent signals that both point at book framing: strong enough to be a
  // decision, but only when one of them is itself a strong signal.
  if (evidence.length >= 1 && signals.length >= 2) {
    return {
      ...base,
      classification: 'noise_confirmed',
      reason: [...evidence, ...weak].map(signal => signal.evidence).join('；'),
      confidence: 0.95,
    }
  }
  if (signals.length >= 1) {
    return {
      ...base,
      classification: 'noise_candidate',
      reason: signals.map(signal => signal.evidence).join('；'),
      confidence: 0.6,
    }
  }
  if (text.length > 0) {
    return { ...base, classification: 'unknown', reason: '页面有文字，但没有足够的噪音证据（短文本不等于噪音）' }
  }
  return { ...base, classification: 'unknown', reason: null }
}

/**
 * Classify a page that only has chapter-level evidence (no per-page text).
 *
 * Used for books whose pages were never OCRed and whose PDF is unavailable: the
 * best we can honestly do is a *candidate* when the whole chapter is framing text.
 *
 * @param {object} facts `{ pdfPage, chapterTitle, chapterChars, chapterClassifiedInvalid }`.
 */
export function classifyPageFromChapter(facts) {
  const title = String(facts?.chapterTitle ?? '').trim()
  const chars = Number(facts?.chapterChars ?? 0)
  const signals = []
  if (FRONT_MATTER_TITLE.some(pattern => pattern.test(title))) {
    signals.push({ id: 'front_matter_title', weight: 'weak', evidence: `所属章节标题是「${title}」` })
  }
  if (chars < 200) signals.push({ id: 'chapter_short', weight: 'weak', evidence: `整章正文只有 ${chars} 个字符` })
  // Chapter-level evidence is weak by nature: a short chapter is not a short *page*,
  // and a title-page-looking heading alone proves nothing. One signal is therefore
  // not even a candidate — it would fill the recycle bin with a paper's first pages.
  if (signals.length < 2) {
    return { classification: 'unknown', reason: null, confidence: null, signals, rule_version: NOISE_RULE_VERSION, text_hash: null }
  }
  return {
    classification: 'noise_candidate',
    reason: signals.map(signal => signal.evidence).join('；') + '（仅章节级证据，需人工确认）',
    confidence: 0.35,
    signals,
    rule_version: NOISE_RULE_VERSION,
    text_hash: null,
  }
}
