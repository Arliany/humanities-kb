/**
 * OCR pipeline: local recognition, suspect scoring, bounded model correction.
 *
 * Order of work for one page:
 *   1. if the page already has a text layer, use it (no OCR at all);
 *   2. otherwise render + recognise locally (Windows-only path);
 *   3. score the result with local rules — no model call for that;
 *   4. only suspect pages may be sent for text correction, and only while the
 *      per-run page cap and the daily token budget allow it.
 *
 * The original OCR text is always kept. A correction is stored beside it and is
 * not treated as the source text until a human marks it reviewed.
 *
 * @module humanities-kb/lib/ocr/pipeline
 */

import path from 'node:path'
import fs from 'node:fs/promises'
import { CODES, fail } from '../core/errors.js'
import { ensureDir, readJson, writeJson, exists } from '../core/fsx.js'
import { layout } from '../core/paths.js'
import { correctOcrPage } from '../infra/correction.js'

/** Characters that usually indicate a broken recognition, not prose. */
const SUSPECT_CHARS = /[\uFFFD\u0000-\u0008\u000B\u000C\u000E-\u001F]/
const LATIN_IN_CJK = /[\u4e00-\u9fff][A-Za-z]{1,3}[\u4e00-\u9fff]/

/**
 * Put OCR lines into reading order and repair the two systematic artifacts the
 * Windows engine produces (measured, not guessed):
 *
 *   1. lines arrive in recognition order, not visual order — table pages and
 *      pages with margin line numbers come out scrambled, so lines are sorted by
 *      their bounding box (top, then left);
 *   2. Chinese text comes back with a space between every character, so spaces
 *      between adjacent CJK characters are removed — but spaces next to Latin
 *      words are preserved, because `"中文 AI 模型"` must not lose its separators.
 *
 * @param {Array} lines OCR lines with `text` and `bbox`.
 * @returns {string} normalized page text.
 */
export function normalizeOcrText(lines) {
  const entries = (Array.isArray(lines) ? lines : []).map((line, index) => ({
    text: String(line?.text ?? ''),
    box: Array.isArray(line?.bbox) && line.bbox.length >= 4 ? line.bbox.map(Number) : null,
    index,
  }))
  const ordered = entries.every(entry => entry.box !== null && entry.box.every(Number.isFinite))
    ? [...entries].sort((a, b) => (a.box[1] - b.box[1]) || (a.box[0] - b.box[0]))
    : entries
  const joined = ordered
    .map(entry => entry.text.trimEnd())
    .filter(text => text.trim() !== '')
    .join('\n')
  return joined.replace(/([\u3400-\u4dbf\u4e00-\u9fff\u3000-\u303f\uff00-\uffef])[ \t]+(?=[\u3400-\u4dbf\u4e00-\u9fff\u3000-\u303f\uff00-\uffef])/g, '$1')
}

/**
 * Score one OCR result for quality problems using local rules only.
 * @param {object} page parsed OCR payload.
 * @param {object} settings `{suspectMinChars, suspectBadCharRatio}`.
 * @returns {{suspect: boolean, reasons: string[], charCount: number}}
 */
export function scoreOcrPage(page, settings = {}) {
  const text = normalizeOcrText(page?.lines)
  const lines = String(text).split('\n').filter(line => line.trim() !== '')
  const charCount = text.replace(/\s+/g, '').length
  const reasons = []

  const minChars = Number.isSafeInteger(settings.suspectMinChars) ? settings.suspectMinChars : 50
  if (charCount < minChars) reasons.push(`识别字数过少（${charCount} < ${minChars}），可能是空白页、图片页或渲染失败`)

  const bad = (text.match(SUSPECT_CHARS) ?? []).length
  const ratio = Number.isFinite(settings.suspectBadCharRatio) ? settings.suspectBadCharRatio : 0.08
  if (charCount > 0 && bad / Math.max(1, text.length) > ratio) {
    reasons.push(`异常字符比例 ${(bad / Math.max(1, text.length)).toFixed(3)} 超过阈值 ${ratio}`)
  }
  if (LATIN_IN_CJK.test(text)) reasons.push('中文文本中夹入孤立拉丁字母，可能是字形误识')

  // `lines` are plain strings here, not objects with a `.text` field: reading
  // `line.text` made every width empty and this rule could never fire.
  const widths = lines.map(line => String(line).trim().length).filter(length => length > 0)
  if (widths.length >= 5) {
    const mean = widths.reduce((sum, value) => sum + value, 0) / widths.length
    const variance = widths.reduce((sum, value) => sum + (value - mean) ** 2, 0) / widths.length
    const deviation = Math.sqrt(variance) / Math.max(1, mean)
    if (deviation > 0.85) reasons.push(`行宽离散度 ${deviation.toFixed(2)} 偏大，可能栏位错位或混入页眉页脚`)
  }

  const lower = text.toLowerCase()
  const noSpaceLines = text.split('\n').filter(line => line.trim() !== '')
  if (noSpaceLines.length > 0 && noSpaceLines.every(line => line.length > 40)) {
    reasons.push('所有行都异常长，可能没有按行切分（双栏被合并成一行）')
  }
  if (noSpaceLines.length < 3 && charCount > 200) reasons.push('行数过少但字数不少，可能整页被并成少数几行')

  return { suspect: reasons.length > 0, reasons, charCount }
}

/** Where the per-day correction budget is tracked. */
function budgetFile(root) {
  return path.join(layout(root).root, 'learning-state', 'ocr-budget.json')
}

async function readBudget(root) {
  const data = await readJson(budgetFile(root))
  const today = new Date().toISOString().slice(0, 10)
  if (data === undefined || data.date !== today) return { date: today, tokens: 0, pages: 0 }
  return data
}

async function writeBudget(root, budget) {
  await ensureDir(path.dirname(budgetFile(root)))
  await writeJson(budgetFile(root), budget)
}

/** Load the OCR module produced for this module (Windows-only implementation). */
async function loadOcr() {
  let module
  try {
    module = await import('./ocr.mjs')
  } catch (error) {
    fail(CODES.OCR_UNAVAILABLE, '本地 OCR 模块不可用（lib/ocr/ocr.mjs 未加载）', { reason: String(error?.message ?? error) })
  }
  if (typeof module.ocrPdfPage !== 'function') {
    fail(CODES.OCR_UNAVAILABLE, 'lib/ocr/ocr.mjs 没有导出 ocrPdfPage()')
  }
  return module
}

/**
 * OCR one page and cache the artifact.
 * @param {object} context `{root, config, llm}`.
 * @param {object} request `{bookId, page, dpi, lang, correct, force}`.
 */
export async function ocrPage(context, request) {
  const { root, config, llm } = context
  const { bookId, page } = request
  if (!Number.isSafeInteger(page) || page < 1) fail(CODES.BAD_ARGUMENT, 'page must be a positive integer')

  const paths = layout(root)
  const cachePath = paths.ocrPage(bookId, page)
  if (request.force !== true && (await exists(cachePath))) {
    const cached = await readJson(cachePath)
    if (cached !== undefined) {
      return { ...cached, cached: true }
    }
  }

  const book = await readJson(paths.metadata(bookId))
  if (book === undefined) fail(CODES.SOURCE_NOT_FOUND, `book ${bookId} is not imported`)
  const pdfPath = book.file?.source_path
  if (typeof pdfPath !== 'string' || pdfPath === '') {
    fail(CODES.SOURCE_NOT_FOUND, 'book record has no device-local source path; re-import the file first')
  }
  if (!(await exists(pdfPath))) {
    fail(CODES.SOURCE_NOT_FOUND, `原始文件不在本机：${pdfPath}；请重新关联后再做 OCR`, { book_id: bookId })
  }

  const ocr = await loadOcr()
  const langs = Array.isArray(config.ocr.langs) ? config.ocr.langs : ['zh-Hans-CN']
  const lang = typeof request.lang === 'string' && request.lang !== '' ? request.lang : langs[0]
  const dpi = Number.isSafeInteger(request.dpi) ? request.dpi : config.ocr.dpi

  let recognized
  try {
    recognized = await ocr.ocrPdfPage({ pdfPath, page, dpi, lang, timeoutMs: 180000 })
  } catch (error) {
    fail(CODES.OCR_FAILED, `第 ${page} 页 OCR 失败：${String(error?.message ?? error)}`, { book_id: bookId, page })
  }

  const score = scoreOcrPage(recognized, config.ocr)
  const originalText = normalizeOcrText(recognized.lines)
  const artifact = {
    book_id: bookId,
    page,
    engine: 'windows-ocr',
    lang,
    dpi,
    image: recognized.image ?? null,
    lines: recognized.lines ?? [],
    original: originalText,
    char_count: score.charCount,
    suspect: score.suspect,
    suspect_reasons: score.reasons,
    corrected: null,
    corrected_model: null,
    correction_reviewed: false,
    created_at: new Date().toISOString(),
  }

  // Correction is gated: explicit request, suspect page, budget available.
  if (request.correct === true && config.correction.enabled === true && score.suspect) {
    const budget = await readBudget(root)
    if (budget.pages >= config.correction.maxPagesPerRun) {
      artifact.correction_skipped = `本批次校正页数已达上限 ${config.correction.maxPagesPerRun}`
    } else if (budget.tokens >= config.correction.dailyBudgetTokens) {
      artifact.correction_skipped = `今日校正 token 预算 ${config.correction.dailyBudgetTokens} 已用尽`
    } else {
      try {
        const result = await correctOcrPage(
          { llm },
          config.correction,
          originalText,
          { title: book.title, page, lang },
        )
        artifact.corrected = result.corrected
        artifact.corrected_model = `${result.provider}/${result.model}`
        artifact.correction_usage = { input_tokens: result.inputTokens, output_tokens: result.outputTokens }
        budget.pages += 1
        budget.tokens += (result.inputTokens ?? 0) + (result.outputTokens ?? 0)
        await writeBudget(root, budget)
      } catch (error) {
        artifact.correction_skipped = `校正失败：${String(error?.message ?? error)}`
      }
    }
  } else if (request.correct === true && !score.suspect) {
    artifact.correction_skipped = '该页未命中可疑规则，按成本策略不送校'
  } else if (request.correct === true && config.correction.enabled !== true) {
    artifact.correction_skipped = '校正功能已在配置中关闭'
  }

  await ensureDir(paths.ocrDir(bookId))
  await writeJson(cachePath, artifact)
  return artifact
}

/**
 * Read the text a card should cite for one page: OCR original unless a human
 * reviewed the correction.
 */
export function citableText(artifact) {
  if (artifact === undefined) return ''
  if (artifact.correction_reviewed === true && typeof artifact.corrected === 'string') return artifact.corrected
  return typeof artifact.original === 'string' ? artifact.original : ''
}

/** Merge per-page OCR text for a chapter range. */
export async function chapterOcrText(root, bookId, pages) {
  const parts = []
  const missing = []
  for (const page of pages) {
    const artifact = await readJson(layout(root).ocrPage(bookId, page))
    if (artifact === undefined) {
      missing.push(page)
      continue
    }
    parts.push(citableText(artifact))
  }
  return { text: parts.filter(part => part.trim() !== '').join('\n\n'), missing }
}

/** List pending OCR work for one book (pages with no text layer and no artifact). */
export async function pendingOcrPages(root, book) {
  const candidates = book?.parse?.ocr_pages ?? []
  const pending = []
  for (const page of candidates) {
    if (!(await exists(layout(root).ocrPage(book.book_id, page)))) pending.push(page)
  }
  return pending
}

/** Write a human-readable pending OCR report. */
export async function writePendingReport(root, bookId, pending) {
  const dir = layout(root).ingestionReports
  await ensureDir(dir)
  const file = path.join(dir, `ocr-pending-${bookId}.md`)
  const lines = [
    `# 待 OCR 页清单：${bookId}`,
    '',
    `生成时间：${new Date().toISOString()}`,
    '',
    pending.length === 0 ? '无待处理页。' : `共 ${pending.length} 页：${pending.join(', ')}`,
    '',
    '> 这些页没有文字层，正文缺失。在补齐之前，引用这些页的知识卡不能通过质量检查。',
    '',
  ]
  await fs.writeFile(file, lines.join('\n'), 'utf8')
  return file
}
