/**
 * Book import: register, parse, split into chapters, index.
 *
 * Import is idempotent by file hash. A second import of the same PDF reuses the
 * existing `book_id`; `reparse: true` redoes the parsing while keeping the id so
 * knowledge cards keep pointing at the same book.
 *
 * The original file is only ever opened for reading. Everything produced here
 * is derived data written under the knowledge-base root.
 *
 * @module humanities-kb/lib/ingest/import
 */

import path from 'node:path'
import fs from 'node:fs/promises'
import { CODES, fail } from '../core/errors.js'
import { ensureDir, sha256, sha256File, sizeOf, writeJson, writeAtomic, readJson, exists, listDir, walkFiles } from '../core/fsx.js'
import { layout } from '../core/paths.js'
import { bookIdFromHash, chapterId as makeChapterId } from '../core/ids.js'
import { extractMetadata, guessLanguage } from './metadata.js'
import { buildChapters, chaptersFromOutline, detectHeadings, pageText, printedPageLabel } from './toc.js'
import { extractOutline } from './outline.js'
import { specFingerprint } from '../search/embedding-profile.js'
import { withChapterSourceLock } from '../learn/source-version.js'

const SUPPORTED = new Set(['.pdf'])

/** Split text into overlapping chunks for retrieval. */
export function chunkText(text, options = {}) {
  const size = Number.isSafeInteger(options.chunkChars) ? options.chunkChars : 1200
  const overlap = Number.isSafeInteger(options.chunkOverlap) ? options.chunkOverlap : 120
  const source = String(text ?? '')
  if (source.trim() === '') return []
  const chunks = []
  let cursor = 0
  while (cursor < source.length) {
    let end = Math.min(cursor + size, source.length)
    if (end < source.length) {
      const window = source.slice(cursor, end)
      const breakAt = Math.max(window.lastIndexOf('\n'), window.lastIndexOf('。'), window.lastIndexOf('. '))
      if (breakAt > size * 0.5) end = cursor + breakAt + 1
    }
    chunks.push({ ordinal: chunks.length, text: source.slice(cursor, end) })
    if (end >= source.length) break
    cursor = Math.max(end - overlap, cursor + 1)
  }
  return chunks
}

/**
 * Load the PDF text layer through the vendored pdfjs module.
 * @param {string} filePath absolute path.
 * @param {object} options `{ maxPages }`.
 */
export async function extractText(filePath, options = {}) {
  let module
  try {
    module = await import('../pdf-text.mjs')
  } catch (error) {
    fail(CODES.PARSE_FAILED, 'PDF text extractor is unavailable (lib/pdf-text.mjs could not be loaded)', { reason: String(error?.message ?? error) })
  }
  if (typeof module.extractPdfText !== 'function') {
    fail(CODES.PARSE_FAILED, 'lib/pdf-text.mjs does not export extractPdfText()')
  }
  const result = await module.extractPdfText(filePath, options)
  if (result?.ok === false) {
    fail(CODES.PARSE_FAILED, `PDF parsing failed: ${result.error ?? 'unknown error'}`, { file: filePath })
  }
  return result
}

/**
 * Import one file or a directory of files.
 * @param {object} context `{ root, config, index, options }`.
 * @returns {Promise<object>} import report.
 */
export async function importBooks(context) {
  const { root, config, index, options = {} } = context
  const paths = layout(root)
  const targets = typeof options.path === 'string' && options.path.trim() !== '' ? options.path.trim() : undefined
  if (targets === undefined) fail(CODES.BAD_ARGUMENT, 'path is required (a PDF file or a directory of PDFs)')
  const stat = await fs.stat(targets).catch(() => undefined)
  if (stat === undefined) fail(CODES.SOURCE_NOT_FOUND, `source path does not exist: ${targets}`)
  const files = stat.isDirectory() ? await walkFiles(targets, { extensions: ['.pdf'] }) : [targets]

  const results = []
  for (const file of files) {
    if (!SUPPORTED.has(path.extname(file).toLowerCase())) {
      results.push({ file, ok: false, code: CODES.UNSUPPORTED_FORMAT, message: 'only PDF is supported in phase one' })
      continue
    }
    try {
      results.push(await importOne({ ...context, file, paths, options }))
    } catch (error) {
      results.push({ file, ok: false, code: error?.code ?? 'IMPORT_FAILED', message: String(error?.message ?? error), details: error?.details })
    }
  }
  await writeImportReport(root, results)
  return {
    ok: results.every(result => result.ok),
    imported: results.filter(result => result.ok).length,
    failed: results.filter(result => !result.ok).length,
    results,
  }
}

/**
 * Fold a translated title page into the section it introduces.
 *
 * A bilingual edition prints 「从故事到信息」 on its own page, then
 * 「Von der Erzählung zur Information」 at the top of the following page — and the
 * next chapter's page range starts on that same page. The geometry gives the
 * pattern away: a one-page chapter whose successor starts on that page. Merging
 * is decided on page ranges only, so no text is duplicated when the ranges overlap.
 *
 * Ids are reassigned after merging because they encode the ordinal. Reparsing the
 * same file therefore reproduces the same ids.
 *
 * @returns {Array} merged chapters with stable, renumbered ids.
 */
function mergeTitlePagePairs(bookId, chapters) {
  const kept = []
  for (const chapter of chapters) {
    const previous = kept[kept.length - 1]
    const singlePage = previous !== undefined && previous.pdf_pages[0] === previous.pdf_pages[1]
    const overlaps = previous !== undefined && chapter.pdf_pages[0] <= previous.pdf_pages[1]
    const notSynthetic = previous !== undefined && previous.synthetic !== true && chapter.synthetic !== true
    if (singlePage && overlaps && notSynthetic) {
      previous.title = `${previous.title} / ${chapter.title}`
      previous.pdf_pages = [previous.pdf_pages[0], Math.max(previous.pdf_pages[1], chapter.pdf_pages[1])]
      previous.structure_note = `${previous.structure_note ?? ''}; merged with a following title page`
      previous.structure_confidence = 'medium'
      continue
    }
    kept.push(chapter)
  }
  return kept.map((chapter, index) => ({ ...chapter, ordinal: index + 1, chapter_id: makeChapterId(bookId, index + 1) }))
}

/**
 * Split a chapter that swallowed most of the book.
 *
 * When heading detection fails after the front matter, one chapter can end up
 * covering hundreds of pages — useless as a reading unit. Such a chapter is cut
 * into equal page blocks and the fact is reported: the blocks are a convenience,
 * not the book's own structure.
 *
 * @returns {{chapters: Array, splitCount: number, maxSpan: number}}
 */
function splitOversizedChapters(bookId, chapters, options) {
  // Guard the loop locally too: a non-positive span makes `start += maxSpan` never
  // advance (infinite loop / heap exhaustion) and a negative one silently drops the
  // chapter while the import still reports success.
  const maxSpan = Number.isSafeInteger(options.maxSpan) && options.maxSpan >= 1 ? options.maxSpan : 40
  const out = []
  let splitCount = 0
  for (const chapter of chapters) {
    const [start, end] = chapter.pdf_pages
    const span = end - start + 1
    if (span <= maxSpan) {
      out.push(chapter)
      continue
    }
    splitCount += 1
    const parts = Math.ceil(span / maxSpan)
    for (let index = 0; index < parts; index += 1) {
      const partStart = start + index * maxSpan
      const partEnd = Math.min(end, partStart + maxSpan - 1)
      out.push({
        ...chapter,
        title: `${chapter.title}（第 ${index + 1}/${parts} 段，PDF ${partStart}-${partEnd} 页）`,
        pdf_pages: [partStart, partEnd],
        structure_confidence: 'low',
        structure_note: `${chapter.structure_note ?? ''}; split from a ${span}-page span (block, not a detected chapter)`,
        sections: [],
      })
    }
  }
  return {
    chapters: out.map((chapter, index) => ({ ...chapter, ordinal: index + 1, chapter_id: makeChapterId(bookId, index + 1) })),
    splitCount,
    maxSpan,
  }
}

/** Import a single PDF. */
async function importOne(context) {
  const { root, config, index, file, paths, options } = context
  const fileSha256 = await sha256File(file)
  const bookId = bookIdFromHash(fileSha256)
  const existing = index.getBook(bookId)
  if (existing !== undefined && options.reparse !== true) {
    return { file, ok: true, book_id: bookId, skipped: 'already imported (same file hash)', title: existing.title }
  }

  const parsed = await extractText(file, { maxPages: options.maxPages })
  const pages = parsed.pages ?? []
  const totalPages = parsed.pdf?.numPages ?? pages.length
  const textPages = pages.filter(page => page.textLayerPresent !== false && (page.textCharCount ?? 0) > 0).length
  const emptyPages = pages.filter(page => (page.textCharCount ?? 0) === 0).map(page => page.pdfPage)

  const metadata = extractMetadata(pages, { fileName: path.basename(file), language: undefined })
  const language = metadata.language ?? guessLanguage(pages.map(page => pageText(page)).join(' '))

  // Structure: outline first, typographic headings second, page blocks last.
  let chapters
  let structureSource
  let warnings = []
  const outline = await extractOutline(file)
  const fromOutline = outline === undefined ? undefined : chaptersFromOutline(bookId, outline.outline, totalPages)
  if (fromOutline !== undefined) {
    chapters = fromOutline
    structureSource = 'pdf-outline'
  } else {
    const headings = detectHeadings(pages, { maxPages: Math.min(totalPages, 60) })
    const built = buildChapters(pages, headings, {
      bookId,
      totalPages,
      fallbackPages: Number.isSafeInteger(options.fallbackPages) && options.fallbackPages >= 1 ? options.fallbackPages : 10,
    })
    chapters = built.chapters
    structureSource = built.structureSource
    warnings = built.warnings
  }

  if (emptyPages.length > 0) {
    warnings.push(`${emptyPages.length} 页没有文字层（可能为扫描页）：${emptyPages.slice(0, 20).join(', ')}${emptyPages.length > 20 ? ' …' : ''}。这些页的正文缺失，除非执行 hkb_ocr_page。`)
  }
  if (language === null) warnings.push('无法判断正文语言，OCR 语言包将按配置默认值使用。')

  await ensureDir(paths.sourceDir(bookId))
  await ensureDir(path.join(paths.sourceDir(bookId), 'text'))

  const printedLabels = new Map()
  for (const page of pages) printedLabels.set(page.pdfPage, printedPageLabel(page))

  // Structure post-processing happens before any text is derived, so a merged or
  // split chapter never inherits duplicated page text.
  const beforeMerge = chapters.length
  chapters = mergeTitlePagePairs(bookId, chapters)
  if (chapters.length < beforeMerge) {
    warnings.push(`合并了 ${beforeMerge - chapters.length} 组「标题页 + 正文页」：多语种标题各占一页，按同一小节处理（id 已重编号）。`)
  }
  const splitResult = splitOversizedChapters(bookId, chapters, {
    maxSpan: Number.isSafeInteger(options.maxChapterPages) && options.maxChapterPages >= 1 ? options.maxChapterPages : 40,
  })
  chapters = splitResult.chapters
  if (splitResult.splitCount > 0) {
    warnings.push(`${splitResult.splitCount} 个章节跨度超过 ${splitResult.maxSpan} 页，已按页均分并标记为 low confidence：这是分块，不是原书章节。`)
  }

  // NOTE: some Chinese PDFs map whitespace to a stray glyph (「前摇言」 for
  // 「前言」). Detecting that reliably needs the font's encoding table, not a
  // frequency guess; a frequency heuristic flagged ordinary characters instead of
  // the artifact, so the module says nothing here and the parsing report carries
  // the caveat in prose. Derived text is never rewritten to "fix" it.

  // Derived per-chapter text, computed once from the final structure.
  //
  // The body is the same join the OCR writer produces (pages in order, empty pages
  // dropped, blank line between pages), and `page_text_map` records where each
  // physical page starts. Two consequences matter:
  //   - the derived learning view can drop a confirmed noise page from a *text* book
  //     too, not only from an OCR book;
  //   - `source_version` is stamped here, so importing/re-parsing while a learning
  //     worker is running is caught by the same stale-result guard as OCR writes.
  // The write takes the chapter source lock, which is the same key the learner and
  // the OCR writer use.
  for (const chapter of chapters) {
    const [start, end] = chapter.pdf_pages
    const pageEntries = pages
      .filter(page => page.pdfPage >= start && page.pdfPage <= end)
      .map(page => ({ pdfPage: page.pdfPage, text: pageText(page) }))
      .filter(entry => entry.text.trim() !== '')
    const pageMap = []
    let text = ''
    for (const entry of pageEntries) {
      if (text !== '') text += '\n\n'
      const offset = text.length
      text += entry.text
      pageMap.push({ pdf_page: entry.pdfPage, start: offset, end: text.length })
    }
    chapter.text_chars = text.length
    chapter.printed_pages = [printedLabels.get(start) ?? null, printedLabels.get(end) ?? null]
    chapter.page_text_map = pageMap
    await withChapterSourceLock(root, bookId, chapter.chapter_id, async () => {
      await writeAtomic(path.join(paths.sourceDir(bookId), 'text', `${chapter.chapter_id}.txt`), text)
      chapter.source_version = sha256(text)
      chapter.source_updated_at = new Date().toISOString()
    })
  }

  const now = new Date().toISOString()
  const book = {
    book_id: bookId,
    title: metadata.title,
    authors: metadata.authors,
    translators: metadata.translators,
    publisher: metadata.publisher,
    year: metadata.year,
    // Edition matters for source location: the same printed page differs between
    // printings, so a card's evidence can name the edition it was read in.
    edition:
      typeof options.edition === 'string' && options.edition.trim() !== ''
        ? options.edition.trim()
        : existing?.edition ?? null,
    language,
    isbn: metadata.isbn,
    // A reparse without an explicit discipline must not silently wipe the
    // classification that a previous import recorded.
    primary_discipline:
      typeof options.discipline === 'string' && options.discipline !== ''
        ? options.discipline
        : existing?.primary_discipline ?? null,
    secondary_disciplines: [],
    tags: [],
    theoretical_tradition: [],
    file: {
      name: path.basename(file),
      format: 'pdf',
      size_bytes: await sizeOf(file),
      sha256: fileSha256,
      // The absolute path is device-local; it is recorded for this machine only
      // and is never the sole locator of any knowledge.
      source_path: file,
    },
    parse: {
      status: emptyPages.length === 0 ? 'parsed' : 'partial',
      engine: 'pdfjs-dist (vendored)',
      pages: totalPages,
      text_pages: textPages,
      ocr_pages: emptyPages,
      structure_source: structureSource,
      warnings,
    },
    toc: { levels: chapters.reduce((max, chapter) => (Number.isFinite(chapter.level) && chapter.level > max ? chapter.level : max), 1), chapters: chapters.length },
    metadata_evidence: metadata.evidence,
    unconfirmed: metadata.unconfirmed,
    created_at: existing?.created_at ?? now,
    updated_at: now,
    schema_version: 1,
  }

  await writeJson(paths.metadata(bookId), book)
  await writeJson(paths.toc(bookId), {
    book_id: bookId,
    structure_source: structureSource,
    generated_at: now,
    chapters: chapters.map(chapter => ({
      chapter_id: chapter.chapter_id,
      ordinal: chapter.ordinal,
      title: chapter.title,
      level: chapter.level,
      parent_id: chapter.parent_id,
    })),
  })
  // Chapter ids are derived from ordinals, so a reparse that merges or splits
  // changes them. Record old → new by page overlap so a stale reference in a card
  // or schema can be re-anchored instead of silently pointing at nothing.
  const previousMap = await readJson(paths.chapterMap(bookId))
  const migrations = Array.isArray(previousMap?.id_migrations) ? previousMap.id_migrations.slice(-9) : []
  const previousChapterList = previousMap?.chapters ?? []
  if (previousChapterList.length > 0) {
    const mapping = {}
    for (const old of previousChapterList) {
      const [oldStart, oldEnd] = Array.isArray(old.pdf_pages) ? old.pdf_pages : [null, null]
      if (typeof oldStart !== 'number' || typeof oldEnd !== 'number') continue
      const successors = chapters.filter(chapter => chapter.pdf_pages[0] <= oldEnd && chapter.pdf_pages[1] >= oldStart).map(chapter => chapter.chapter_id)
      const unchanged = successors.length === 1 && successors[0] === old.chapter_id
      if (!unchanged) mapping[old.chapter_id] = { new_ids: successors, title: old.title ?? null }
    }
    if (Object.keys(mapping).length > 0) {
      migrations.push({ at: now, reason: 'structure re-detected (merge/split/renumber)', mapping })
      warnings.push(`${Object.keys(mapping).length} 个章节 id 因结构变化而失效；旧→新映射已写入 chapter-map.json 的 id_migrations`)
    }
  }
  await writeJson(paths.chapterMap(bookId), {
    book_id: bookId,
    generated_at: now,
    page_basis: 'pdf_pages are 1-based PDF page indices; printed_pages are labels read off the page and may be null',
    // Progress lives in the index, not in this file: the chapter map describes
    // structure, and re-parsing must not overwrite reading state.
    chapters: chapters.map(({ status, ...rest }) => rest),
    id_migrations: migrations,
  })
  await writeParsingReport(paths, book, chapters, warnings)

  // Index: book, chapters, chapter text chunks.
  index.upsertBook(book)
  // Chapter ids can change when a reparse merges or splits (bilingual title pages,
  // oversized spans), so older chunks for this book are dropped before re-indexing.
  if (typeof index.deleteChunksByBook === 'function') index.deleteChunksByBook(bookId)
  // A reparse must not reset learning progress. Chapter ids are stable (derived
  // from book id + ordinal), so the state recorded for the same id is carried
  // over; only a genuinely new chapter starts at `pending`.
  const previousChapters = new Map(index.listChapters(bookId).map(chapter => [chapter.chapter_id, chapter]))
  for (const chapter of chapters) {
    const before = previousChapters.get(chapter.chapter_id)
    if (before !== undefined && typeof before.status === 'string') {
      chapter.status = before.status
      if (before.text_chars !== undefined) chapter.previous_text_chars = before.text_chars
    }
    index.upsertChapter(bookId, chapter)
    const chapterText = await fs.readFile(path.join(paths.sourceDir(bookId), 'text', `${chapter.chapter_id}.txt`), 'utf8').catch(() => '')
    const chunks = chunkText(chapterText, config.retrieval).map(chunk => ({
      ...chunk,
      book_id: bookId,
      chapter_id: chapter.chapter_id,
      title: chapter.title,
      meta: { pdf_pages: chapter.pdf_pages },
    }))
    index.replaceChunks('chapter', chapter.chapter_id, chunks)
    // Vector tier: best effort, never fatal.
    const { embedOwner } = await import('../search/vectors.js')
    const vectorResult = await embedOwner(index, config.embedding, 'chapter', chapter.chapter_id, chunks, { maxChunks: 400, fingerprint: specFingerprint(config) })
    chapter.vectors = vectorResult.embedded
  }
  // A reparse can drop chapters (merged title pages). Remove their rows and their
  // derived text so progress counts and the migration package stay accurate.
  const keptChapterIds = chapters.map(chapter => chapter.chapter_id)
  if (typeof index.deleteChaptersExcept === 'function') {
    const removed = index.deleteChaptersExcept(bookId, keptChapterIds)
    if (removed > 0) book.parse.replaced_chapters = removed
  }
  const textDir = path.join(paths.sourceDir(bookId), 'text')
  const keptFiles = new Set(keptChapterIds.map(id => `${id}.txt`))
  const { listDir } = await import('../core/fsx.js')
  for (const entry of await listDir(textDir)) {
    if (!entry.isFile() || !entry.name.endsWith('.txt')) continue
    if (keptFiles.has(entry.name)) continue
    await fs.rm(path.join(textDir, entry.name), { force: true })
  }

  // Re-apply any progress recorded before this parse: the index was just rebuilt
  // from structure alone, and reading state lives in learning-state/progress.json.
  const { restoreProgress, persistProgress } = await import('../learning/state.js')
  await restoreProgress(root, index)
  await persistProgress(root, index)
  await appendCatalog(root, book)

  return {
    file,
    ok: true,
    book_id: bookId,
    title: book.title,
    pages: totalPages,
    text_pages: textPages,
    empty_pages: emptyPages.length,
    chapters: chapters.length,
    structure_source: structureSource,
    warnings,
  }
}

/** Rewrite the one-line-per-book catalog entry for this book. */
async function appendCatalog(root, book) {
  const { readJsonl, writeJsonl } = await import('../core/fsx.js')
  const { withFileLock } = await import('../core/lock.js')
  const file = layout(root).catalog
  // Read-modify-write on one JSONL file: two imports (two DSH instances, or a
  // future parallel import) would otherwise drop each other's entry.
  return withFileLock(file, async () => {
    const records = await readJsonl(file)
    const summary = {
      book_id: book.book_id,
      title: book.title,
      authors: book.authors,
      year: book.year,
      language: book.language,
      primary_discipline: book.primary_discipline,
      pages: book.parse.pages,
      chapters: book.toc.chapters,
      status: book.parse.status,
      updated_at: book.updated_at,
    }
    const next = records.filter(record => record.book_id !== book.book_id)
    next.push(summary)
    next.sort((a, b) => String(a.book_id).localeCompare(String(b.book_id)))
    await writeJsonl(file, next)
  })
}

/** Human-readable parsing report for one book. */
async function writeParsingReport(paths, book, chapters, warnings) {
  const lines = [
    `# 解析报告：${book.title ?? '（未确认标题）'}`,
    '',
    `- book_id: \`${book.book_id}\``,
    `- 源文件: \`${book.file.name}\``,
    `- 哈希: \`${book.file.sha256}\``,
    `- 总页数: ${book.parse.pages}`,
    `- 有文字层页数: ${book.parse.text_pages}`,
    `- 无文字层页数: ${book.parse.ocr_pages.length}`,
    `- 章节数: ${chapters.length}`,
    `- 结构来源: ${book.parse.structure_source}`,
    `- 解析状态: ${book.parse.status}`,
    '',
    '## 未确认字段',
    '',
    book.unconfirmed.length === 0 ? '无。' : book.unconfirmed.map(field => `- ${field}（文本未提供，需人工确认）`).join('\n'),
    '',
    '## 警告',
    '',
    warnings.length === 0 ? '无。' : warnings.map(warning => `- ${warning}`).join('\n'),
    '',
    '## 章节与页码映射',
    '',
    '| # | 章节 | 层级 | PDF 页 | 印刷页 | 置信度 |',
    '|---|---|---|---|---|---|',
    ...chapters.map(chapter =>
      `| ${chapter.ordinal} | ${escapeCell(chapter.title)} | ${chapter.level} | ${chapter.pdf_pages.join('–')} | ${chapter.printed_pages.map(value => value ?? '不可用').join('–')} | ${chapter.structure_confidence} |`,
    ),
    '',
    '> 印刷页码与 PDF 页序可能不同，本表分列两栏；`不可用` 表示该页没有可读的页码标签，未做推断。',
    '',
  ]
  await writeAtomic(paths.parsingReport(book.book_id), lines.join('\n'))
}

function escapeCell(text) {
  return String(text ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ')
}

/** Write the newest import report to reports/ingestion/. */
async function writeImportReport(root, results) {
  const paths = layout(root)
  await ensureDir(paths.ingestionReports)
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const file = path.join(paths.ingestionReports, `import-${stamp}.json`)
  await writeJson(file, { generated_at: new Date().toISOString(), results })
  return file
}

/** Read one stored chapter text (derived data, rebuildable from the PDF). */
export async function readChapterText(root, bookId, chapterId) {
  const file = path.join(layout(root).sourceDir(bookId), 'text', `${chapterId}.txt`)
  try {
    return await fs.readFile(file, 'utf8')
  } catch {
    return undefined
  }
}

/** List OCR page artifacts already produced for a book. */
export async function listOcrPages(root, bookId) {
  const dir = layout(root).ocrDir(bookId)
  const entries = await listDir(dir)
  return entries.filter(entry => entry.isFile() && entry.name.endsWith('.json')).map(entry => entry.name).sort()
}

/** True when this root has an initialized knowledge base. */
export async function isInitialized(root) {
  return exists(layout(root).config)
}

/** Read a stored book record from disk (authoritative), falling back to the index. */
export async function loadBook(root, bookId, index) {
  const fromDisk = await readJson(layout(root).metadata(bookId))
  if (fromDisk !== undefined) return fromDisk
  return index.getBook(bookId)
}

/** Read chapter map from disk. */
export async function loadChapterMap(root, bookId) {
  return readJson(layout(root).chapterMap(bookId))
}
