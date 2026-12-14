/**
 * Regression checks for the defects found by the 2026-12-04 learning-flow test.
 *
 * Each check pins the exact failure that was observed in the live run:
 *
 *   D1 (fatal)  the DSH route capped maxTokens at 3000/4000, so a chapter's card JSON
 *               was truncated and every one of 20 chapters failed to parse.
 *   D2 (medium) the job summary printed the budget counter as "成功", so a run where
 *               all chapters failed read "处理 20，成功 20".
 *   D4 (high)   bulk OCR chose chapters by body length, so a chapter whose only text
 *               layer was a scan-noise page never got its real pages OCRed.
 *   D5 (medium) `all=true` ignored `book_id` and swept the whole library.
 *   D3 (high)   a book stuck on page-blocks was never relabelled after OCR, so 10-page
 *               blocks stayed the unit of learning with meaningless titles.
 *
 *   node test/ocr-selection-budget-check.mjs
 */

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { ensureKb } from '../lib/core/config.js'
import { layout } from '../lib/core/paths.js'
import { writeJson } from '../lib/core/fsx.js'
import { openIndex } from '../lib/search/index.js'
import { planBulkUnlock, unlockAllPending } from '../lib/ocr/unlock.js'
import { scanOcrTargets, invalidateOcrTargetCache } from '../lib/ocr/targets.js'
import { recheckBookStructure } from '../lib/ingest/structure-recheck.js'
import { dshChat } from '../lib/learn/providers.js'
import { summarizeOutcomes } from '../lib/learn/job-runner.js'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

const BOOK_A = 'bk_scan_a'
const BOOK_B = 'bk_scan_b'

/**
 * A scanned book whose first chapter has 900 chars of body text (the Anna's Archive
 * metadata page) plus 8 pages without a text layer — exactly the shape that the
 * length-based selector dropped.
 */
async function seedBook(root, bookId, { blocks = 2, pages = 20, bodyChars = 900 } = {}) {
  const paths = layout(root)
  const emptyPages = []
  for (let page = 1; page <= pages; page += 1) emptyPages.push(page)
  // One page has a text layer (the metadata page), so it is *not* in ocr_pages.
  const textPages = [pages]
  await writeJson(paths.metadata(bookId), {
    book_id: bookId,
    title: `scanned ${bookId}`,
    file: { source_path: path.join(root, 'missing.pdf') },
    parse: { pages, text_pages: 1, ocr_pages: emptyPages.filter(page => !textPages.includes(page)), structure_source: 'page-blocks', warnings: [] },
  })
  const chapters = []
  const per = Math.ceil(pages / blocks)
  for (let index = 0; index < blocks; index += 1) {
    const start = index * per + 1
    const end = Math.min(pages, (index + 1) * per)
    const chapterId = `${bookId}_ch${String(index + 1).padStart(4, '0')}`
    const heading = index === 0 ? '第一章 语言、文学和真实' : '第二章 修辞'
    const text = `${heading}\n${'正文'.repeat(Math.ceil(bodyChars / 2))}\n`
    chapters.push({
      chapter_id: chapterId,
      ordinal: index + 1,
      title: `未识别章节结构：PDF ${start}-${end} 页`,
      level: 1,
      pdf_pages: [start, end],
      page_text_map: [{ pdf_page: start, start: 0, end: text.length }],
      text_chars: text.length,
    })
    await fs.mkdir(path.dirname(path.join(paths.sourceDir(bookId), 'text', `${chapterId}.txt`)), { recursive: true })
    await fs.writeFile(path.join(paths.sourceDir(bookId), 'text', `${chapterId}.txt`), text, 'utf8')
  }
  await writeJson(paths.chapterMap(bookId), { book_id: bookId, chapters })
  return chapters
}

async function seedIndex(root) {
  const index = await openIndex(root)
  try {
    for (const bookId of [BOOK_A, BOOK_B]) {
      index.upsertBook({ book_id: bookId, title: `scanned ${bookId}`, primary_discipline: 'literature' })
      for (const chapter of await (async () => {
        const map = JSON.parse(await fs.readFile(layout(root).chapterMap(bookId), 'utf8'))
        return map.chapters
      })()) {
        index.upsertChapter(bookId, { ...chapter, status: 'pending', text_chars: 900 })
      }
    }
  } finally {
    index.close?.()
  }
}

async function main() {
  const root = path.join(os.tmpdir(), `hkb-ocr-select-${Date.now().toString(36)}`)
  await fs.rm(root, { recursive: true, force: true })
  await ensureKb(root)
  await seedBook(root, BOOK_A)
  await seedBook(root, BOOK_B)
  await seedIndex(root)

  const index = await openIndex(root)
  const context = { root, index, config: { ocr: { langs: ['zh-Hans-CN'], unlockDpi: 300 } } }
  try {
    // ---- D4: page coverage decides, not body length ----------------------
    const scan = await scanOcrTargets(context, { force: true })
    const entryA = scan.books.find(book => book.book_id === BOOK_A)
    check(
      'D4 a chapter with body text but unOCRed pages is still an OCR target',
      entryA !== undefined && entryA.chapters.length === 2 && entryA.chapters.every(chapter => chapter.missing_pages > 0),
      JSON.stringify(entryA?.chapters.map(chapter => ({ id: chapter.chapter_id, missing: chapter.missing_pages }))),
    )
    check(
      'D4 the scan exposes the exact missing pages a vision plan needs',
      Array.isArray(entryA?.chapters?.[0]?.missing_page_list)
        && entryA.chapters[0].missing_page_list.length === 10
        // The one page that *does* have a text layer must stay out of the list: OCR
        // never replaces a real text layer with a worse OCR reading.
        && entryA.chapters[1].missing_page_list.includes(19) === true
        && entryA.chapters[1].missing_page_list.includes(20) === false,
      JSON.stringify({ first: entryA?.chapters?.[0]?.missing_page_list, second: entryA?.chapters?.[1]?.missing_page_list }),
    )

    const planned = await planBulkUnlock(context, { force: true })
    check(
      'D4 bulk unlock plans the text-bearing scanned chapter (old selector skipped it)',
      planned.targets.length === 2 && planned.targets.every(entry => entry.chapters.length === 2),
      JSON.stringify(planned.targets.map(entry => ({ book: entry.book_id, chapters: entry.chapters.length }))),
    )

    // ---- D5: book_id narrows the bulk run --------------------------------
    const scoped = await planBulkUnlock(context, { bookIds: [BOOK_B], force: true })
    check(
      'D5 bookIds narrows a bulk unlock to that book',
      scoped.targets.length === 1 && scoped.targets[0].book_id === BOOK_B,
      JSON.stringify(scoped.targets.map(entry => entry.book_id)),
    )
    const unscoped = await planBulkUnlock(context, { force: true })
    check('D5 without bookIds the plan still covers every book', unscoped.targets.length === 2, JSON.stringify(unscoped.targets.map(entry => entry.book_id)))

    // ---- D8: a moved PDF is one named problem, not N page failures --------
    const bulk = await unlockAllPending(context, { bookIds: [BOOK_B], maxChapters: 2 })
    check(
      'D8 a book whose original PDF is gone is reported once with its path',
      bulk.origin_missing.length === 1 && bulk.origin_missing[0].book_id === BOOK_B && /relink/.test(bulk.note),
      JSON.stringify({ origin_missing: bulk.origin_missing, note: bulk.note }),
    )

    // ---- D3: post-OCR structure re-check ---------------------------------
    // Give the first block a printed TOC page so the re-check can name it.
    const chapterA = (await scanOcrTargets(context, { force: true })).books.find(book => book.book_id === BOOK_A).chapters[0]
    const tocPage = chapterA.range[0] + 3
    const body = `第一章 语言、文学和真实\n${'正文'.repeat(20)}\n目录\n第一章 语言的魔力：塑造和囚禁 2\n第二章 修辞 85\n`
    const mapPath = layout(root).chapterMap(BOOK_A)
    const map = JSON.parse(await fs.readFile(mapPath, 'utf8'))
    map.chapters[0].page_text_map = [
      { pdf_page: chapterA.range[0], start: 0, end: 12 },
      { pdf_page: tocPage, start: 12, end: body.length },
    ]
    map.chapters[0].text_chars = body.length
    await writeJson(mapPath, map)
    await fs.writeFile(path.join(layout(root).sourceDir(BOOK_A), 'text', `${map.chapters[0].chapter_id}.txt`), body, 'utf8')

    const recheck = await recheckBookStructure(context, BOOK_A)
    check(
      'D3 a block whose first line is a heading is relabelled after OCR',
      recheck.relabeled.length === 2
        && /^第一章 语言、文学和真实（PDF 1-10 页）$/.test(recheck.relabeled[0].to)
        && /^第二章 修辞（PDF 11-20 页）$/.test(recheck.relabeled[1].to),
      JSON.stringify(recheck.relabeled),
    )
    const afterMeta = JSON.parse(await fs.readFile(layout(root).metadata(BOOK_A), 'utf8'))
    check(
      'D3 the book is labelled page-blocks-provisional, not silently "parsed"',
      afterMeta.parse.structure_source === 'page-blocks-provisional',
      afterMeta.parse.structure_source,
    )
    check('D3 the printed TOC pages are recorded for a later rebuild', recheck.toc_page_candidates.includes(tocPage), JSON.stringify(recheck.toc_page_candidates))
    check('D3 re-check keeps the chapter id (no renumbering)', map.chapters[0].chapter_id === `${BOOK_A}_ch0001`)

    invalidateOcrTargetCache(root)
  } finally {
    index.close?.()
  }

  // ---- D2: the job summary must not read the budget counter as success ----
  const failedRun = summarizeOutcomes({ succeeded: 0, failed: 20, learned: 20, processed: 20 }, [])
  check('D2 all-failed run reports 成功 0 / 失败 20', failedRun.succeeded === 0 && failedRun.failed === 20, JSON.stringify(failedRun))
  const mixedRun = summarizeOutcomes({}, [{ status: 'completed' }, { status: 'completed' }, { status: 'failed' }])
  check('D2 legacy result falls back to the chapter records', mixedRun.succeeded === 2 && mixedRun.failed === 1, JSON.stringify(mixedRun))

  // ---- D1: the DSH route keeps the output budget floor -------------------
  let captured = null
  const fakeLlm = {
    stream(options) {
      captured = options
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: 'text-delta', text: '{"ok":true}' }
        },
      }
    },
  }
  const chat = dshChat({ llm: fakeLlm }, { provider: 'deepseek-account', model: 'deepseek-flash' })
  const reply = await chat('读这一章', { numPredict: 3000 })
  check('D1 reply still flows through the DSH route', reply === '{"ok":true}', reply)
  check('D1 DSH maxTokens is floored at 12000 (3000 truncated the card JSON)', captured?.maxTokens === 12000, String(captured?.maxTokens))
  await chat('读这一章', { numPredict: 20000 })
  check('D1 an explicit larger budget is not lowered', captured?.maxTokens === 20000, String(captured?.maxTokens))

  const failed = results.filter(entry => !entry.ok)
  console.log(`\n${results.length - failed.length}/${results.length} passed`)
  if (failed.length > 0) {
    console.log(`FAILED: ${failed.map(entry => entry.id).join(' | ')}`)
    process.exitCode = 1
  }
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
