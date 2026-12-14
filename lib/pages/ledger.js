/**
 * Whole-book OCR coverage ledger.
 *
 * Every physical PDF page in a snapshot belongs to exactly one bucket:
 *
 *   total_pdf_pages = text_layer_available + noise_excluded + ocr_succeeded
 *                   + ocr_low_quality + ocr_failed + ocr_pending + ocr_running
 *                   + manual_attention
 *
 * The buckets are mutually exclusive by construction (one branch per page), and
 * the equation is checked anyway: if it ever fails, the report says "coverage
 * incomplete" instead of "all done". `eligible_pages` is never used as a
 * denominator — it is a *target* count, and target pages have their own ledger.
 *
 * @module humanities-kb/lib/pages/ledger
 */

import { exists, readJson } from '../core/fsx.js'
import { layout } from '../core/paths.js'
import { OCR_STATUS, pageIdOf, pageInventory, readPageStates } from './state.js'

/** The eight mutually exclusive coverage buckets, in report order. */
export const LEDGER_BUCKETS = Object.freeze([
  'text_layer_available',
  'noise_excluded',
  'ocr_succeeded',
  'ocr_low_quality',
  'ocr_failed',
  'ocr_pending',
  'ocr_running',
  'manual_attention',
])

/** OCR states that map to a distinct coverage bucket. */
const OCR_TO_BUCKET = Object.freeze({
  succeeded: 'ocr_succeeded',
  low_quality: 'ocr_low_quality',
  failed: 'ocr_failed',
  pending: 'ocr_pending',
  running: 'ocr_running',
  manual_attention: 'manual_attention',
})

/** Read one page's OCR artifact (cheap: one small JSON per page). */
async function readArtifact(root, bookId, pdfPage) {
  return readJson(layout(root).ocrPage(bookId, pdfPage)).catch(() => undefined)
}

/**
 * Resolve a single page's bucket.
 *
 * Precedence is deliberate:
 *   1. a confirmed noise decision excludes the page from OCR coverage;
 *   2. a page with a text layer needs no OCR;
 *   3. everything else follows the recorded OCR status, falling back to the
 *      artifact on disk so a lost state record does not look like "pending".
 *
 * @param {object} page inventory entry.
 * @param {object} artifact OCR artifact, if one exists.
 */
export function bucketOfPage(page, artifact) {
  const state = page.state
  if (state?.content_classification === 'noise_confirmed') return 'noise_excluded'
  if (page.hasTextLayer === true) return 'text_layer_available'
  const recorded = OCR_TO_BUCKET[state?.ocr_status]
  if (recorded !== undefined && state?.ocr_status !== 'not_required') return recorded
  if (artifact !== undefined) {
    if (artifact.char_count >= 50 && artifact.suspect !== true) return 'ocr_succeeded'
    return 'ocr_low_quality'
  }
  return 'ocr_pending'
}

/** Empty counter object. */
export function emptyBuckets() {
  return Object.fromEntries(LEDGER_BUCKETS.map(name => [name, 0]))
}

/**
 * Build a full coverage ledger for one book.
 *
 * @param {string} root knowledge base root.
 * @param {object} book metadata record.
 * @returns {Promise<object>} `{ book_id, total_pdf_pages, buckets, equation_ok, missing_pages, target_pages, target_state }`
 */
export async function bookLedger(root, book) {
  const states = await readPageStates(root, book.book_id)
  const inventory = pageInventory(book, states)
  const buckets = emptyBuckets()
  const labelled = []
  for (const page of inventory) {
    const artifact = page.hasTextLayer ? undefined : await readArtifact(root, book.book_id, page.pdfPage)
    const bucket = bucketOfPage(page, artifact)
    buckets[bucket] += 1
    labelled.push({ pdfPage: page.pdfPage, bucket, hasTextLayer: page.hasTextLayer })
  }
  const sum = LEDGER_BUCKETS.reduce((total, name) => total + buckets[name], 0)
  const total = inventory.length
  // Target pages are the pages this book would still need OCR for: no text layer
  // and not confirmed noise. Their state uses the same OCR enum, so the two
  // ledgers can be compared without mixing denominators.
  const targetState = { succeeded: 0, low_quality: 0, failed: 0, pending: 0, running: 0, manual_attention: 0, skipped_reclassified: 0 }
  for (const entry of labelled) {
    if (entry.hasTextLayer) continue
    if (entry.bucket === 'noise_excluded') {
      targetState.skipped_reclassified += 1
      continue
    }
    const key = entry.bucket.replace(/^ocr_/, '')
    if (targetState[key] !== undefined) targetState[key] += 1
  }
  const targetTotal = Object.values(targetState).reduce((a, b) => a + b, 0)
  return {
    book_id: book.book_id,
    title: book.title ?? book.book_id,
    total_pdf_pages: total,
    buckets,
    covered: total - sum,
    equation_ok: total === sum,
    target_pages: targetTotal,
    target_ledger_ok: targetTotal === targetState.succeeded + targetState.low_quality + targetState.failed + targetState.pending + targetState.running + targetState.manual_attention + targetState.skipped_reclassified,
    target_state: targetState,
    pages: labelled,
    missing_state_pages: inventory.filter(page => page.state?.updated_at === null).length,
  }
}

/**
 * Ledger across the whole knowledge base.
 *
 * @param {string} root knowledge base root.
 * @param {object} index opened index.
 * @param {object} [options] `{ bookIds }` restricts to a snapshot.
 */
export async function coverageLedger(root, index, options = {}) {
  const wanted = Array.isArray(options.bookIds) ? new Set(options.bookIds) : null
  const perBook = []
  const totals = emptyBuckets()
  let totalPages = 0
  let targetPages = 0
  for (const book of index.listBooks()) {
    if (wanted !== null && !wanted.has(book.book_id)) continue
    const meta = await readJson(layout(root).metadata(book.book_id)).catch(() => undefined)
    if (meta === undefined) {
      perBook.push({ book_id: book.book_id, title: book.title, total_pdf_pages: 0, buckets: emptyBuckets(), equation_ok: true, error: '缺少 metadata.json，无法枚举页数' })
      continue
    }
    const ledger = await bookLedger(root, meta)
    perBook.push(ledger)
    totalPages += ledger.total_pdf_pages
    targetPages += ledger.target_pages
    for (const name of LEDGER_BUCKETS) totals[name] += ledger.buckets[name]
  }
  const sum = LEDGER_BUCKETS.reduce((total, name) => total + totals[name], 0)
  const equationOk = totalPages === sum && perBook.every(book => book.equation_ok !== false)
  return {
    scanned_at: new Date().toISOString(),
    books: perBook.length,
    total_pdf_pages: totalPages,
    target_pages: targetPages,
    buckets: totals,
    equation_ok: equationOk,
    per_book: perBook,
    conclusion: equationOk ? 'ok' : 'coverage_incomplete',
  }
}

/**
 * Decide a job's terminal status from its own page ledger.
 *
 * - everything succeeded/skipped and every needed source sync succeeded → completed
 * - every target page is terminal, but some failed / low quality / needs a human,
 *   or source sync / index sync failed → completed_with_issues
 * - pages still pending or running → interrupted (resumable)
 * - the equation does not hold → coverage_incomplete
 *
 * @param {object} input `{ ledger, pending, running, issues }`.
 * @returns {'completed'|'completed_with_issues'|'interrupted'|'coverage_incomplete'}
 */
export function jobStatusFromLedger(input) {
  if (input?.ledger?.equation_ok === false) return 'coverage_incomplete'
  if ((input?.pending ?? 0) > 0 || (input?.running ?? 0) > 0) return 'interrupted'
  if ((input?.issues ?? 0) > 0) return 'completed_with_issues'
  return 'completed'
}

/**
 * Render a human-readable coverage report.
 *
 * @param {object} ledger result of {@link coverageLedger}.
 * @param {object} [extra] `{ job_id, status, reason, retries, failed_pages }`.
 */
export function renderLedgerReport(ledger, extra = {}) {
  const lines = []
  lines.push(`# 全量 OCR 覆盖报告${extra.job_id ? `：${extra.job_id}` : ''}`)
  lines.push('')
  lines.push(`- 生成时间：${new Date().toISOString()}`)
  lines.push(`- 扫描书籍数：${ledger.books}`)
  lines.push(`- 全库 PDF 物理页总数：${ledger.total_pdf_pages}`)
  lines.push(`- 本次 OCR 目标页数：${ledger.target_pages}`)
  lines.push(`- 任务状态：${extra.status ?? '—'}`)
  if (extra.reason) lines.push(`- 终止原因：${extra.reason}`)
  lines.push('')
  lines.push('## 全库覆盖账本（互斥桶）')
  lines.push('')
  lines.push('| 覆盖结果 | 页数 | 含义 |')
  lines.push('|---|---:|---|')
  const explains = {
    text_layer_available: '已有可用文字层，无需 OCR',
    noise_excluded: '已确认噪音，按用户决策排除',
    ocr_succeeded: 'OCR 成功且文字已持久化',
    ocr_low_quality: '已尝试但质量不足',
    ocr_failed: '处理失败',
    ocr_pending: '符合范围但未开始',
    ocr_running: '当前正在处理',
    manual_attention: '需要人工处理',
  }
  for (const name of LEDGER_BUCKETS) {
    lines.push(`| ${name} | ${ledger.buckets[name]} | ${explains[name]} |`)
  }
  const sum = LEDGER_BUCKETS.reduce((total, name) => total + ledger.buckets[name], 0)
  lines.push(`| **合计** | ${sum} | 与总页数 ${ledger.total_pdf_pages} ${sum === ledger.total_pdf_pages ? '相等 ✔' : '不相等 ✘'} |`)
  lines.push('')
  lines.push('## 目标页账本')
  lines.push('')
  lines.push('| 目标页状态 | 页数 |')
  lines.push('|---|---:|')
  for (const [key, value] of Object.entries(ledger.target_pages_by_state ?? {})) lines.push(`| ${key} | ${value} |`)
  lines.push('')
  lines.push('## 逐书明细')
  lines.push('')
  lines.push('| 书籍 | 总页数 | 文字层 | 噪音排除 | OCR 成功 | 低质量 | 失败 | 待处理 | 处理中 | 人工 | 账本相等 |')
  lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|')
  for (const book of ledger.per_book) {
    const b = book.buckets ?? {}
    lines.push(`| ${book.title ?? book.book_id} | ${book.total_pdf_pages} | ${b.text_layer_available ?? 0} | ${b.noise_excluded ?? 0} | ${b.ocr_succeeded ?? 0} | ${b.ocr_low_quality ?? 0} | ${b.ocr_failed ?? 0} | ${b.ocr_pending ?? 0} | ${b.ocr_running ?? 0} | ${b.manual_attention ?? 0} | ${book.equation_ok === false ? '否 ✘' : '是 ✔'} |`)
  }
  lines.push('')
  if (Array.isArray(extra.failed_pages) && extra.failed_pages.length > 0) {
    lines.push('## 未完成 / 需人工处理的页')
    lines.push('')
    for (const entry of extra.failed_pages.slice(0, 500)) {
      lines.push(`- ${entry.book_title ?? entry.book_id} 第 ${entry.page} 页：${entry.status}${entry.reason ? `（${entry.reason}）` : ''}`)
    }
    lines.push('')
  }
  if (Array.isArray(extra.sync_failures) && extra.sync_failures.length > 0) {
    lines.push('## 页面文字已保存、章节正文待同步')
    lines.push('')
    for (const entry of extra.sync_failures.slice(0, 200)) lines.push(`- ${entry.book_id} / ${entry.chapter_id}：${entry.reason ?? '写回失败'}`)
    lines.push('')
  }
  if (Array.isArray(extra.index_failures) && extra.index_failures.length > 0) {
    lines.push('## 章节正文已同步、检索索引待修复')
    lines.push('')
    for (const entry of extra.index_failures.slice(0, 200)) lines.push(`- ${entry.book_id} / ${entry.chapter_id}：${entry.reason ?? '索引更新失败'}`)
    lines.push('')
  }
  if (ledger.equation_ok !== true) {
    lines.push('> **结论：覆盖统计不完整**，不得显示“全部完成”。请核对缺失页与元数据页数。')
  }
  lines.push('')
  return lines.join('\n')
}

/**
 * Whether a page still needs OCR work, from the page's own state.
 * @param {object} state page state.
 * @param {boolean} hasTextLayer import-time text-layer fact.
 */
export function needsOcr(state, hasTextLayer) {
  if (hasTextLayer === true) return false
  if (state?.content_classification === 'noise_confirmed') return false
  const status = state?.ocr_status ?? 'pending'
  if (status === 'succeeded') return false
  return OCR_STATUS[status] !== undefined
}

/** Stable page id helper re-exported for callers that only import the ledger. */
export { pageIdOf }
