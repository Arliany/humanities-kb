/**
 * Shared fixture for the contention tests: two books in one temporary knowledge base.
 *
 *  - `textBook`: five chapters with body text, so the learning coordinator can claim
 *    them immediately;
 *  - `scanBook`: five chapters with **no** body text and 500 pages flagged as scanned,
 *    so the OCR runner has real work, and a fake `ocrPage` seam keeps the test offline.
 *
 * Nothing here touches a production knowledge base: every root is created under the OS
 * temp directory and the caller deletes it.
 *
 * @module humanities-kb/test/fixtures/contention-fixture
 */

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { normalizeConfig } from '../../lib/core/config.js'
import { ensureKb } from '../../lib/core/config.js'
import { layout } from '../../lib/core/paths.js'
import { ensureDir, writeJson } from '../../lib/core/fsx.js'
import { openIndex } from '../../lib/search/index.js'
import { rebuildIndex } from '../../lib/ingest/rebuild.js'

export const NOTE = {
  '核心问题': '本章讨论并发写入与来源版本的关系。',
  '本章功能': '为来源版本守卫提供足够长的章节笔记内容。',
  '关键论点': '领取先于模型调用，提交必须核对来源版本。',
  '概念与用法': '此处「派发」指从提交到第一个工作单元领取章节的过程。',
  '与前后的关系': '承接调度设计，引出写入通道。',
  '待复核': '测试使用假模型，结论只用于机制验证。',
}
export const ANCHOR = '提交必须核对来源版本'

export function replyFor(title = 'fake') {
  return JSON.stringify({
    chapter_note: NOTE,
    evidence: [{ pdf_page: 1, anchor_snippet: ANCHOR }],
    confidence: 'low',
    confidence_reason: `假模型 ${title}`,
  })
}

function chaptersFor(bookId, count, pagesPer) {
  return Array.from({ length: count }, (_, index) => ({
    chapter_id: `${bookId}_ch${String(index + 1).padStart(2, '0')}`,
    ordinal: index + 1,
    title: `第 ${index + 1} 章`,
    level: 1,
    parent_id: null,
    pdf_pages: [index * pagesPer + 1, (index + 1) * pagesPer],
    status: 'pending',
  }))
}

/**
 * Build the fixture.
 * @param {object} [options] `{ label, chapters, pagesPerChapter }`.
 */
export async function makeContentionKb(options = {}) {
  const label = options.label ?? 'contention'
  const chapterCount = Number.isSafeInteger(options.chapters) ? options.chapters : 5
  const pagesPerChapter = Number.isSafeInteger(options.pagesPerChapter) ? options.pagesPerChapter : 100
  const root = path.join(os.tmpdir(), `hkb-${label}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`)
  await fs.rm(root, { recursive: true, force: true })
  await ensureKb(root)

  const textBookId = `bk_${label}_text`
  const scanBookId = `bk_${label}_scan`
  const textChapters = chaptersFor(textBookId, chapterCount, 4)
  const scanChapters = chaptersFor(scanBookId, chapterCount, pagesPerChapter)

  await writeJson(layout(root).metadata(textBookId), {
    book_id: textBookId,
    title: `${label} 文本书`,
    primary_discipline: 'philosophy',
    file: { source_path: 'C:/fixture-text.pdf' },
    parse: { pages: chapterCount * 4, ocr_pages: [], text_pages: chapterCount * 4, status: 'parsed' },
  })
  await writeJson(layout(root).chapterMap(textBookId), { book_id: textBookId, chapters: textChapters })
  await ensureDir(path.join(layout(root).sourceDir(textBookId), 'text'))
  for (const chapter of textChapters) {
    await fs.writeFile(
      path.join(layout(root).sourceDir(textBookId), 'text', `${chapter.chapter_id}.txt`),
      `${chapter.title}正文：` + '领取必须发生在模型调用之前，提交必须核对来源版本。'.repeat(30),
      'utf8',
    )
  }

  const totalScanPages = chapterCount * pagesPerChapter
  await writeJson(layout(root).metadata(scanBookId), {
    book_id: scanBookId,
    title: `${label} 扫描书`,
    primary_discipline: 'philosophy',
    file: { source_path: 'C:/fixture-scan.pdf' },
    // `ocr_pages` = pages whose text layer is empty: the only pages OCR may touch.
    parse: { pages: totalScanPages, ocr_pages: Array.from({ length: totalScanPages }, (_, index) => index + 1), text_pages: 0, status: 'parsed' },
  })
  await writeJson(layout(root).chapterMap(scanBookId), { book_id: scanBookId, chapters: scanChapters })

  const config = normalizeConfig({})
  config.embedding = { ...config.embedding, model: '' }
  const index = await openIndex(root)
  await rebuildIndex({ root, index, config }, { embed: false })

  return { root, textBookId, scanBookId, textChapters, scanChapters, totalScanPages, index, config }
}

/**
 * A fake OCR seam: writes the page artifact the runner expects and returns its
 * metadata. Deliberately slow enough that OCR overlaps a learning run.
 *
 * @param {object} options `{ delayMs, onPage }`.
 */
export function fakeOcrPage(root, options = {}) {
  const delayMs = Number.isSafeInteger(options.delayMs) ? options.delayMs : 2
  return async (_context, input) => {
    const { bookId, page } = input
    const artifact = {
      schema: 1,
      engine: 'fake-ocr',
      dpi: input.dpi ?? 300,
      pdf_page: page,
      original: `第 ${page} 页识别文本：` + '本节讨论文本写回与索引更新的边界。'.repeat(6),
      corrected: null,
      correction_reviewed: false,
      char_count: 100,
      suspect: false,
    }
    const target = layout(root).ocrPage(bookId, page)
    await ensureDir(path.dirname(target))
    await writeJson(target, artifact)
    if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs))
    if (typeof options.onPage === 'function') options.onPage(bookId, page)
    return { ...artifact, artifact_path: target }
  }
}

export async function cleanup(root) {
  await fs.rm(root, { recursive: true, force: true }).catch(() => {})
}
