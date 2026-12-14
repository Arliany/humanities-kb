/**
 * Chapter structure detection and page mapping.
 *
 * Two sources, in order of trust:
 *   1. the PDF outline (`getOutline()`), which is the publisher's own structure;
 *   2. typographic heading detection on the text layer.
 *
 * When neither yields a usable structure the book is split into fixed page
 * blocks and that fact is reported as a warning. A fabricated chapter tree
 * would be worse than an honest "structure not detected".
 *
 * Printed page numbers are captured separately from PDF page indices, because
 * a book's page 1 is rarely PDF page 1.
 *
 * @module humanities-kb/lib/ingest/toc
 */

import { chapterId } from '../core/ids.js'

const CN_NUM = '[一二三四五六七八九十百零〇两\\d]'
const HEADING_PATTERNS = [
  { level: 1, regex: new RegExp(`^第\\s*${CN_NUM}{1,4}\\s*[编部卷篇]`), kind: 'part' },
  { level: 2, regex: new RegExp(`^第\\s*${CN_NUM}{1,4}\\s*[章节節]`), kind: 'chapter' },
  { level: 3, regex: new RegExp(`^${CN_NUM}{1,3}\\s*[、.．]\\s*\\S`), kind: 'section' },
  // Chinese enumerations often letter-spaced into `一 引 言`, and sometimes carry
  // no punctuation at all. Length is capped separately so body lines that merely
  // start with a numeral are not mistaken for headings.
  { level: 2, regex: new RegExp(`^[一二三四五六七八九十]{1,3}[、.．：:]?\\s*(?=[\\u4e00-\\u9fff])`), kind: 'chapter', maxLength: 24 },
  { level: 1, regex: /^(chapter|part|book)\s+([0-9]{1,3}|[ivxlcdm]{1,6})\b/i, kind: 'chapter' },
  { level: 2, regex: /^(§|附录|結語|结语|导论|导言|前言|序言|后记|跋|参考文献|索引|abstract|摘要|keywords|appendix|preface|introduction|conclusion|conclusions|bibliography|references|index)\b/i, kind: 'back' },
]
/**
 * Decimal numbering is level-aware: `3` is a chapter, `3.1` a section, `3.1.2`
 * a subsection. Without this, a paper with nested numbering produces a chapter
 * tree with dozens of leaves that nobody can read a book through.
 */
const DECIMAL_HEADING = /^(\d{1,2})((?:\.\d{1,2}){0,3})\.?\s+(\S.*)$/
const PAGE_NUMBER = /^[ivxlcdm]{1,6}$|^[-—–\s]*(\d{1,4})[-—–\s]*$/i
/** Front-matter and metadata lines that are never chapter headings. */
const METADATA_LINE = /\b(ISSN|ISBN|DOI|E-?mail|www\.|https?:\/\/|©|版权|版权所有|copyright|received|accepted|published online)\b/i

/** Characters treated as "CJK side" when de-spacing letter-spaced text. */
const CJK_SIDE = '\\u3400-\\u4dbf\\u4e00-\\u9fff\\u3000-\\u303f\\uff00-\\uffef\\u2018-\\u201f'

/** Chinese typesetting often letter-spaces a heading: 「三 主 体 意 识」. */
export function normalizeCjkSpacing(text) {
  const source = String(text ?? '')
  if (!/[\u4e00-\u9fff]/.test(source)) return source
  const side = `[${CJK_SIDE}]`
  return source
    .replace(new RegExp(`(${side})[ \\t]+(?=${side})`, 'g'), '$1')
    .replace(new RegExp(`(${side})[ \\t]+(?=[，。、；：？！「」『』（）《》])`, 'g'), '$1')
    // Letter-spaced dates and page ranges: 「2 0 2 1 年」「第 1 2 页」.
    .replace(/(\d)[ \t]+(?=[\d年月底辑期卷册页章节])/g, '$1')
}

/**
 * Flatten one page's lines into text, preserving reading order.
 *
 * Chinese PDFs frequently letter-space their text layer (「内 容 摘 要」), which
 * destroys bigram matching and reads badly. Derived text is therefore
 * de-spaced between CJK characters; the original file is untouched, and snippet
 * verification compares with all whitespace removed, so either spelling matches.
 */
export function pageText(page) {
  const lines = Array.isArray(page?.lines) ? page.lines : []
  const ordered = [...lines].sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
  return ordered
    .map(line => normalizeCjkSpacing(String(line.text ?? '').trimEnd()))
    .filter(text => text !== '')
    .join('\n')
}

/** Detect the printed page label shown on one page, if any. */
export function printedPageLabel(page) {
  const lines = Array.isArray(page?.lines) ? page.lines : []
  for (const line of lines) {
    const text = String(line.text ?? '').trim()
    if (text.length > 16) continue
    const match = text.match(PAGE_NUMBER)
    if (match === null) continue
    const digits = (match[1] ?? text).replace(/[-—–\s]/g, '')
    if (digits !== '') return digits
  }
  return null
}

/** Median font size of body lines, used as the heading threshold baseline. */
function bodyFontSize(pages) {
  const sizes = []
  for (const page of pages) {
    for (const line of page.lines ?? []) {
      const size = Number(line.fontSize ?? 0)
      if (size > 0) sizes.push(size)
    }
  }
  if (sizes.length === 0) return 0
  sizes.sort((a, b) => a - b)
  return sizes[Math.floor(sizes.length / 2)]
}

/**
 * Detect candidate headings across the text layer.
 *
 * Three things are filtered out before a line may become a heading, because each
 * of them otherwise produces a fake chapter: running headers/footers (detected by
 * repetition across pages), bare page numbers, and body lines that merely happen
 * to use a slightly larger type.
 *
 * @param {Array} pages pages from `extractPdfText`.
 * @param {object} [options] `{ maxPages }`.
 * @returns {Array<{page:number,text:string,level:number,kind:string,fontSize:number,confidence:string,reason:string}>}
 */
export function detectHeadings(pages, options = {}) {
  const maxPages = Number.isSafeInteger(options.maxPages) ? options.maxPages : 40
  const baseline = bodyFontSize(pages)
  const repeated = repeatedLines(pages)
  const headingThreshold = baseline > 0 ? baseline * 1.22 : 0
  const headings = []
  const seen = new Set()

  for (const page of pages.slice(0, maxPages)) {
    const count = page.lines?.length ?? 0
    if (count === 0) continue
    for (let index = 0; index < count; index += 1) {
      const line = page.lines[index]
      const text = normalizeCjkSpacing(String(line.text ?? '').replace(/\s+/g, ' ').trim())
      if (text === '' || text.length > 60) continue
      // Running header/footer or bare page number.
      if (repeated.has(normalizeRunning(text))) continue
      if (/^[\s\d\-–—_·.]+$/.test(text)) continue
      // Decoration-only lines (page arrows, rules) are never headings.
      if ((text.match(/[\p{L}\p{N}]/gu) ?? []).length < 2) continue
      // Bibliographic furniture, never a chapter.
      if (METADATA_LINE.test(text)) continue
      // Journal running heads carry a year even when their wording varies.
      if (/(?:19|20)\d{2}\s*年|(?:19|20)\d{2}\s*[（(]/.test(text)) continue
      // A heading does not end like a sentence.
      if (/[。；;:,，]$/.test(text)) continue
      // Table cells and figure rows: several standalone numeric tokens.
      if ((text.match(/(?<![\d.])\d{2,4}(?![\d.])/g) ?? []).length >= 2) continue

      const matched = HEADING_PATTERNS.find(
        pattern => pattern.regex.test(text) && (pattern.maxLength === undefined || text.length <= pattern.maxLength),
      )
      const decimal = text.length <= 60 ? text.match(DECIMAL_HEADING) : null
      const decimalMatch =
        decimal === null
          ? undefined
          : {
              level: 2 + (decimal[2].match(/\./g) ?? []).length,
              kind: decimal[2] === '' ? 'chapter' : 'section',
            }
      const caps = /^[A-Z][A-Z0-9\s\-:&,'’()/]{3,}$/.test(text) && text.length <= 40 && /[A-Z]{4,}/.test(text)
      const capsMatch = caps ? { level: 2, kind: 'caps-heading' } : undefined

      const fontSize = Number(line.fontSize ?? 0)
      const larger = headingThreshold > 0 && fontSize >= headingThreshold
      const heading = matched ?? decimalMatch ?? capsMatch
      if (heading === undefined && !larger) continue
      // Font-only candidates must look like a heading, not like a wide body line.
      if (heading === undefined && (text.length > 50 || /\s{3,}/.test(text))) continue
      // The title page is front matter, not a chapter: only pattern matches count.
      if (page.pdfPage === 1 && heading === undefined) continue

      const key = `${page.pdfPage}:${text}`
      if (seen.has(key)) continue
      seen.add(key)

      const level = heading?.level ?? 2
      headings.push({
        page: page.pdfPage,
        text,
        level,
        kind: heading?.kind ?? 'typographic',
        fontSize,
        confidence: heading === undefined ? 'low' : larger ? 'high' : 'medium',
        reason:
          heading === undefined
            ? 'larger type than body text'
            : matched !== undefined
              ? `matched ${matched.kind} heading pattern`
              : decimalMatch !== undefined
                ? `decimal numbering depth ${level - 1}`
                : 'all-caps heading line',
      })
    }
  }
  return headings
}

/** Normalize a line for running-header comparison. */
function normalizeRunning(text) {
  return String(text ?? '')
    .replace(/\d+/g, '#')
    .replace(/\s+/g, '')
    .slice(0, 80)
}

/** Lines repeated across many pages: running headers, footers, journal banners. */
function repeatedLines(pages) {
  const counts = new Map()
  for (const page of pages) {
    const perPage = new Set()
    for (const line of page.lines ?? []) {
      const key = normalizeRunning(line.text)
      if (key.length < 8 || perPage.has(key)) continue
      perPage.add(key)
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
  }
  const threshold = Math.max(3, Math.min(6, Math.ceil(pages.length * 0.2)))
  const repeated = new Set()
  for (const [key, count] of counts) if (count >= threshold) repeated.add(key)
  return repeated
}

/**
 * Build the chapter list from headings, or fall back to page blocks.
 *
 * Only headings at level 1–2 become chapters; deeper headings are kept as
 * `sections` inside their chapter. A reading unit that is two pages of a dense
 * journal article is useless, and a chapter tree with forty leaves is not a
 * structure anyone can work with.
 *
 * @param {Array} pages pages from `extractPdfText`.
 * @param {Array} headings result of {@link detectHeadings}.
 * @param {object} options `{ bookId, fallbackPages, totalPages }`.
 * @returns {{chapters: Array, warnings: string[], structureSource: string}}
 */
export function buildChapters(pages, headings, options) {
  const bookId = String(options.bookId)
  const warnings = []
  const printedByPage = new Map()
  for (const page of pages) printedByPage.set(page.pdfPage, printedPageLabel(page))
  const totalPages = Number.isSafeInteger(options.totalPages) ? options.totalPages : pages.length

  const chapterLevel = headings.filter(heading => heading.level <= 2)
  const usable = chapterLevel.length >= 2 ? chapterLevel : headings.filter(heading => heading.confidence !== 'low')
  const overSplit = usable.length > Math.max(60, totalPages * 2)

  if (usable.length < 2 || overSplit) {
    if (overSplit) warnings.push(`识别到 ${usable.length} 个标题，超过页数的合理倍数，判定为标题误检，改用按页分块。`)
    return fixedBlocks({ bookId, pages, printedByPage, totalPages, warnings, options })
  }

  const spans = []
  // Pages before the first detected heading are real pages (cover, abstract,
  // opening section). They get their own leading unit so no page is unreadable.
  if (usable[0].page > 1) {
    spans.push({
      title: `前置部分：PDF 1-${usable[0].page - 1} 页`,
      level: 1,
      pdf_pages: [1, usable[0].page - 1],
      structure_confidence: 'medium',
      structure_note: 'pages before the first detected heading (cover, abstract or untitled opening)',
      sections: [],
      synthetic: true,
    })
  }
  for (let index = 0; index < usable.length; index += 1) {
    const heading = usable[index]
    const next = usable[index + 1]
    const startPage = heading.page
    const endPage = next === undefined ? totalPages : Math.max(heading.page, next.page - 1)
    const sections = headings
      .filter(candidate => candidate.level > 2 && candidate.page >= startPage && candidate.page <= endPage)
      .map(candidate => ({ title: candidate.text, pdf_page: candidate.page }))
    spans.push({
      title: heading.text,
      level: heading.level,
      pdf_pages: [startPage, Math.max(startPage, endPage)],
      structure_confidence: heading.confidence,
      structure_note: heading.reason,
      sections,
    })
  }

  const chapters = spans.map((span, index) => ({
    chapter_id: chapterId(bookId, index + 1),
    ordinal: index + 1,
    title: span.title,
    level: span.level,
    parent_id: null,
    pdf_pages: span.pdf_pages,
    printed_pages: sanePageLabels(
      printedByPage.get(span.pdf_pages[0]) ?? null,
      printedByPage.get(span.pdf_pages[1]) ?? null,
      span.pdf_pages[1] - span.pdf_pages[0] + 1,
    ),
    status: 'pending',
    structure_confidence: span.structure_confidence,
    structure_note: span.structure_note,
    sections: span.sections,
    synthetic: span.synthetic === true,
  }))

  // Link levels: each chapter's parent is the closest previous shallower heading.
  // The synthetic front-matter block never becomes a parent — it is a page range,
  // not a section that contains the following chapters.
  const stack = []
  for (const chapter of chapters) {
    while (stack.length > 0 && stack[stack.length - 1].level >= chapter.level) stack.pop()
    chapter.parent_id = stack.length > 0 ? stack[stack.length - 1].chapter_id : null
    if (chapter.synthetic !== true) stack.push(chapter)
  }

  if (chapters.length === 1) {
    warnings.push('只识别到 1 个章节标题：全书会被当成单章处理，跨章比较的意义有限。')
  }
  const lowConfidence = chapters.filter(chapter => chapter.structure_confidence === 'low').length
  if (lowConfidence > 0) {
    warnings.push(`${lowConfidence} 个章节标题只凭字号推断（confidence=low），建议人工确认 chapter-map.json。`)
  }
  return { chapters, warnings, structureSource: 'typographic-headings' }
}

/**
 * Keep the printed page range only when it is physically plausible.
 *
 * Printed labels are read off the page, and a stray header or an OCR slip can
 * turn 48 into 418. Printed pages cannot advance much faster than PDF pages, so a
 * label that jumps far beyond the chapter's own page span is dropped and the
 * range reports "unavailable" instead of a fabricated number.
 */
function sanePageLabels(start, end, chapterPages) {
  if (start === null || end === null) return [start ?? null, end ?? null]
  const a = Number(start)
  const b = Number(end)
  if (!Number.isFinite(a) || !Number.isFinite(b)) return [start, null]
  if (b < a) return [start, null]
  const span = Number.isFinite(chapterPages) ? Math.max(1, chapterPages) : 1
  if (b - a > span * 5 + 10) return [start, null]
  return [start, end]
}

/** Uniform page blocks, used when no usable structure was detected. */
function fixedBlocks({ bookId, pages, printedByPage, totalPages, warnings, options }) {
  // `blockSize` is also the loop step: 0 or a negative value would never terminate.
  const requested = Number.isSafeInteger(options.fallbackPages) ? options.fallbackPages : 10
  const blockSize = requested >= 1 ? requested : 10
  const chapters = []
  let ordinal = 0
  for (let start = 1; start <= totalPages; start += blockSize) {
    const end = Math.min(start + blockSize - 1, totalPages)
    ordinal += 1
    chapters.push({
      chapter_id: chapterId(bookId, ordinal),
      ordinal,
      title: `未识别章节结构：PDF ${start}-${end} 页`,
      level: 1,
      parent_id: null,
      pdf_pages: [start, end],
      printed_pages: sanePageLabels(printedByPage.get(start) ?? null, printedByPage.get(end) ?? null, end - start + 1),
      status: 'pending',
      structure_confidence: 'none',
      structure_note: 'no usable outline or typographic heading; pages grouped in blocks',
      sections: [],
    })
  }
  warnings.push(`章节结构未识别：按每 ${blockSize} 页分块，共 ${chapters.length} 块。需要人工确认后再据此做全书综合。`)
  return { chapters, warnings, structureSource: 'page-blocks' }
}

/** Chapter list from the PDF outline, when the document provides one. */
export function chaptersFromOutline(bookId, outline, totalPages) {
  const flat = []
  const walk = (items, level) => {
    for (const item of items ?? []) {
      const title = String(item?.title ?? '').trim()
      const page = resolveDestPage(item)
      if (title !== '' && page !== null) flat.push({ title, page, level })
      if (Array.isArray(item?.items) && item.items.length > 0) walk(item.items, level + 1)
    }
  }
  walk(outline, 1)
  if (flat.length < 2) return undefined
  flat.sort((a, b) => a.page - b.page)
  const chapters = flat.map((entry, index) => {
    const next = flat[index + 1]
    return {
      chapter_id: chapterId(bookId, index + 1),
      ordinal: index + 1,
      title: entry.title,
      level: entry.level,
      parent_id: null,
      pdf_pages: [entry.page, next === undefined ? totalPages : Math.max(entry.page, next.page - 1)],
      printed_pages: [null, null],
      status: 'pending',
      structure_confidence: 'high',
      structure_note: 'from the document outline',
    }
  })
  const stack = []
  for (const chapter of chapters) {
    while (stack.length > 0 && stack[stack.length - 1].level >= chapter.level) stack.pop()
    chapter.parent_id = stack.length > 0 ? stack[stack.length - 1].chapter_id : null
    stack.push(chapter)
  }
  return chapters
}

/** Resolve an outline destination to a 1-based page number. */
function resolveDestPage(item) {
  const dest = item?.dest
  if (Array.isArray(dest)) {
    const first = dest[0]
    if (Number.isInteger(first)) return first + 1
    if (first !== null && typeof first === 'object' && Number.isInteger(first.num)) return first.num + 1
  }
  if (typeof dest === 'string') return null
  if (Number.isInteger(item?.page)) return item.page
  return null
}
