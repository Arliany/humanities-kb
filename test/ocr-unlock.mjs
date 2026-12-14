/**
 * OCR-unlock checks that do not need Windows OCR.
 *
 * The real OCR path is exercised against a live scanned book; these checks cover the
 * parts that decide *whether* to OCR and what state to leave behind, so a regression
 * in the bookkeeping is caught without a multi-second render.
 *
 *   node test/ocr-unlock.mjs
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

import { openIndex } from '../lib/search/index.js'
import { normalizeConfig } from '../lib/core/config.js'
import { layout } from '../lib/core/paths.js'
import { ensureDir, writeJson } from '../lib/core/fsx.js'
import { chapterPageRange, countShortChapters, unlockBook, unlockChapter } from '../lib/ocr/unlock.js'

const root = path.join(os.tmpdir(), `hkb-ocr-${Date.now().toString(36)}`)
const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

async function seed(textChars) {
  const bookId = 'bk_scan_test'
  const chapterId = 'bk_scan_test_ch0001'
  await ensureDir(path.join(root, 'sources', bookId, 'text'))
  await writeJson(layout(root).metadata(bookId), { book_id: bookId, title: '扫描测试书', primary_discipline: 'philosophy', file: { source_path: 'C:/nonexistent.pdf' } })
  await fs.writeFile(path.join(layout(root).sourceDir(bookId), 'text', `${chapterId}.txt`), '字'.repeat(textChars), 'utf8')
  await writeJson(layout(root).chapterMap(bookId), {
    book_id: bookId,
    chapters: [{ chapter_id: chapterId, ordinal: 1, title: '第一章', level: 1, pdf_pages: [3, 7], status: 'pending' }],
  })
  const index = await openIndex(root)
  index.upsertBook({ book_id: bookId, title: '扫描测试书', primary_discipline: 'philosophy' })
  index.upsertChapter(bookId, { chapter_id: chapterId, title: '第一章', ordinal: 1, pdf_pages: [3, 7], status: 'pending', text_chars: textChars })
  return { index, bookId, chapterId }
}

async function main() {
  check('page range parses [3,7]', JSON.stringify(chapterPageRange({ pdf_pages: [3, 7] })) === JSON.stringify({ start: 3, end: 7 }))
  check('page range accepts a single page', JSON.stringify(chapterPageRange({ pdf_pages: [5, 5] })) === JSON.stringify({ start: 5, end: 5 }))
  check('page range fills a missing end', JSON.stringify(chapterPageRange({ pdf_pages: [9, null] })) === JSON.stringify({ start: 9, end: 9 }))
  check('page range rejects missing pages', chapterPageRange({}) === null)

  const config = normalizeConfig({})
  const seeded = await seed(800)
  const ready = await unlockChapter({ root, index: seeded.index, config }, { bookId: seeded.bookId, chapterId: seeded.chapterId })
  check('a chapter with text is not OCRed', ready.status === 'already_text' && ready.text_chars === 800, ready.status)

  let unknownThrew = false
  try {
    await unlockChapter({ root, index: seeded.index, config }, { bookId: seeded.bookId, chapterId: 'missing' })
  } catch (error) {
    unknownThrew = /没有这个章节/.test(String(error?.message ?? error))
  }
  check('unknown chapter throws a clear error', unknownThrew)

  const counted = await countShortChapters(root, seeded.index, 200)
  check('short-chapter count sees a full-text chapter as readable', counted.chapters === 0, JSON.stringify(counted))

  const bookRun = await unlockBook({ root, index: seeded.index, config }, { bookId: seeded.bookId, maxPages: 2 })
  check('unlockBook skips chapters that already have text', bookRun.chapters.length === 0 && bookRun.pages_used === 0)

  seeded.index.close?.()
}

await main()
  .catch(error => check('ocr-unlock suite completed', false, String(error?.stack ?? error).slice(0, 300)))
  .finally(async () => {
    await fs.rm(root, { recursive: true, force: true }).catch(() => {})
    const failed = results.filter(entry => !entry.ok)
    console.log(`\nOCR-UNLOCK ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
    if (failed.length > 0) process.exitCode = 1
  })
