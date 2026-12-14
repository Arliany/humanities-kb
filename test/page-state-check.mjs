/**
 * Page-state, ledger and derived-view checks.
 *
 * These are the P0 data-safety facts of the follow-up spec:
 *   - five independent state dimensions (content / OCR / sync / learning / index);
 *   - classification is authoritative data under `sources/`, not runtime state;
 *   - the whole-book ledger equation holds, every page falls in exactly one bucket;
 *   - confirmed noise is actually filtered out of the *learning input*, with anchors
 *     that still point at the physical page.
 *
 * Uses a temporary knowledge base and never touches real user data.
 *
 *   node test/page-state-check.mjs
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

import {
  PAGE_STATE_SCHEMA_VERSION,
  classificationVersion,
  defaultPageState,
  listRecycleBin,
  normalizePageState,
  pageIdOf,
  readPageAuditLog,
  readPageStates,
  removeNoiseClassification,
  restorePage,
  validatePageState,
  writePageStates,
} from '../lib/pages/state.js'
import { bookLedger, coverageLedger, emptyBuckets } from '../lib/pages/ledger.js'
import { buildLearningView } from '../lib/pages/view.js'
import { classifyPage, classifyPageFromChapter } from '../lib/pages/rules.js'
import { layout } from '../lib/core/paths.js'
import { ensureDir, readJson, writeJson } from '../lib/core/fsx.js'

const root = path.join(os.tmpdir(), `hkb-page-state-${Date.now().toString(36)}`)
const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

const BOOK = 'bk_pages'
const TOTAL = 10
const EMPTY_PAGES = [1, 2, 3, 4, 5]

async function seedBook() {
  await ensureDir(path.join(layout(root).root, 'sources', BOOK, 'text'))
  await writeJson(layout(root).metadata(BOOK), {
    book_id: BOOK,
    title: '页面状态测试书',
    parse: { pages: TOTAL, ocr_pages: EMPTY_PAGES, text_pages: TOTAL - EMPTY_PAGES.length },
  })
  await writeJson(layout(root).chapterMap(BOOK), {
    book_id: BOOK,
    chapters: [
      { chapter_id: `${BOOK}_ch0001`, ordinal: 1, title: '第一章', pdf_pages: [1, 5], status: 'pending' },
      { chapter_id: `${BOOK}_ch0002`, ordinal: 2, title: '第二章', pdf_pages: [6, 10], status: 'pending' },
    ],
  })
}

/** A fake index: the ledger only needs listBooks / listChapters. */
function fakeIndex() {
  return {
    listBooks: () => [{ book_id: BOOK, title: '页面状态测试书' }],
    listChapters: () => [],
  }
}

async function main() {
  await seedBook()

  // ---- schema ----------------------------------------------------------
  const blank = defaultPageState({ bookId: BOOK, pdfPage: 7 })
  check('默认记录五个维度互相独立', blank.content_classification === 'unknown'
    && blank.ocr_status === 'not_required'
    && blank.source_sync_status === 'not_required'
    && blank.learning_status === 'not_applicable'
    && blank.index_status === 'not_required')
  check('默认记录带 schema 版本', blank.schema_version === PAGE_STATE_SCHEMA_VERSION)
  check('默认记录可校验', validatePageState(blank).ok, validatePageState(blank).errors.join('; '))
  check('page_id 是 book+物理页码', blank.page_id === `${BOOK}:7`)
  check('非法枚举被校验拒绝', validatePageState({ ...blank, ocr_status: 'noise_confirmed' }).ok === false)
  check('单一混合状态枚举不被误读', normalizePageState({ page_id: `${BOOK}:2`, book_id: BOOK, pdf_physical_page_number: 2, ocr_status: 'noise_confirmed' }).ocr_status === 'not_required')

  // ---- five dimensions do not overwrite each other ---------------------
  await writePageStates(root, BOOK, [{ pdfPage: 2, content_classification: 'learnable', classification_reason: '有正文' }], { actor: 'test', source: 'rule' })
  let states = await readPageStates(root, BOOK)
  const page2Before = states.get(pageIdOf(BOOK, 2))
  await writePageStates(root, BOOK, [
    { pdfPage: 2, ocr_status: 'succeeded', source_sync_status: 'pending', learning_status: 'pending', index_status: 'pending' },
  ], { actor: 'test', source: 'rule', reason: 'OCR 完成' })
  states = await readPageStates(root, BOOK)
  const page2 = states.get(pageIdOf(BOOK, 2))
  check('OCR 成功不改内容分类', page2.content_classification === 'learnable' && page2Before.content_classification === page2.content_classification)
  check('同一页可同时是 learnable + succeeded + pending + pending',
    page2.content_classification === 'learnable' && page2.ocr_status === 'succeeded'
    && page2.source_sync_status === 'pending' && page2.learning_status === 'pending' && page2.index_status === 'pending')

  // ---- noise classification is a user decision -------------------------
  await writePageStates(root, BOOK, [{ pdfPage: 3, content_classification: 'noise_confirmed', classification_reason: '用户确认：封面' }], { actor: 'user', source: 'user' })
  await writePageStates(root, BOOK, [{ pdfPage: 3, content_classification: 'learnable', classification_reason: '规则误判' }], { actor: 'rule', source: 'rule' })
  states = await readPageStates(root, BOOK)
  check('规则写入不能覆盖用户确认的噪音', states.get(pageIdOf(BOOK, 3)).content_classification === 'noise_confirmed')
  await writePageStates(root, BOOK, [{ pdfPage: 3, content_classification: 'learnable', classification_reason: '用户改回' }], { actor: 'user', source: 'user', force: true })
  states = await readPageStates(root, BOOK)
  check('用户主动改回可以覆盖', states.get(pageIdOf(BOOK, 3)).content_classification === 'learnable')

  // ---- OCR failure is not noise ---------------------------------------
  await writePageStates(root, BOOK, [{ pdfPage: 4, ocr_status: 'failed', ocr_last_error: '语言包缺失' }], { actor: 'ocr', source: 'rule' })
  states = await readPageStates(root, BOOK)
  check('OCR 失败不被当作噪音', states.get(pageIdOf(BOOK, 4)).content_classification === 'unknown' && states.get(pageIdOf(BOOK, 4)).ocr_status === 'failed')

  // ---- restore keeps OCR/learning/index, adds an audit event -----------
  await writePageStates(root, BOOK, [{ pdfPage: 5, content_classification: 'noise_confirmed', classification_reason: '规则：版权页' }], { actor: 'rule', source: 'rule' })
  await writePageStates(root, BOOK, [{ pdfPage: 5, ocr_status: 'succeeded', learning_status: 'pending', index_status: 'pending' }], { actor: 'ocr', source: 'rule' })
  await restorePage(root, BOOK, pageIdOf(BOOK, 5), { actor: 'user' })
  states = await readPageStates(root, BOOK)
  const page5 = states.get(pageIdOf(BOOK, 5))
  check('恢复只恢复分类，不动 OCR/学习/索引',
    page5.content_classification !== 'noise_confirmed'
    && page5.ocr_status === 'succeeded' && page5.learning_status === 'pending' && page5.index_status === 'pending',
    JSON.stringify({ c: page5.content_classification, o: page5.ocr_status, l: page5.learning_status, i: page5.index_status }))
  const audit = await readPageAuditLog(root, BOOK)
  check('恢复写入 page_restored 审计', audit.some(event => event.event === 'page_restored' && event.page_id === pageIdOf(BOOK, 5)))
  check('审计保留噪音确认历史', audit.some(event => event.event === 'page_noise_confirmed' || event.to?.content_classification === 'noise_confirmed'))

  // ---- removing a classification is not a delete -----------------------
  await removeNoiseClassification(root, BOOK, pageIdOf(BOOK, 3), { actor: 'user' })
  states = await readPageStates(root, BOOK)
  check('移除分类只改分类字段', states.get(pageIdOf(BOOK, 3)).content_classification === 'unknown')
  check('移除分类不删除审计', (await readPageAuditLog(root, BOOK)).length >= 5)

  // ---- authoritative data survives runtime cleanup ---------------------
  const versionBefore = await classificationVersion(root, BOOK)
  await fs.rm(path.join(root, 'learning-state'), { recursive: true, force: true })
  states = await readPageStates(root, BOOK)
  check('清理 learning-state 后分类仍可读', states.size > 0 && (await classificationVersion(root, BOOK)) === versionBefore)

  // ---- recycle bin derives from the authoritative log ------------------
  await writePageStates(root, BOOK, [{ pdfPage: 1, content_classification: 'noise_confirmed', classification_reason: '规则：封面' }], { actor: 'rule', source: 'rule' })
  const bin = await listRecycleBin(root, fakeIndex(), { limit: 12 })
  check('回收站只含 noise_confirmed', bin.items.every(item => item.page_id !== pageIdOf(BOOK, 2)))
  check('回收站含已确认噪音页', bin.items.some(item => item.page_id === pageIdOf(BOOK, 1)) && bin.total >= 1, JSON.stringify({ total: bin.total }))

  // ---- ledger equation -------------------------------------------------
  await writePageStates(root, BOOK, [
    { pdfPage: 2, ocr_status: 'succeeded' },
    { pdfPage: 4, ocr_status: 'failed' },
    { pdfPage: 6, ocr_status: 'pending' },
  ], { actor: 'test', source: 'rule' })
  // page 1 noise confirmed (no text layer) → noise_excluded
  // page 2 ocr succeeded → ocr_succeeded
  // page 3 no text layer, state learnable + ocr not_required → pending (recorded fallback)
  // page 4 failed → ocr_failed
  // page 5 succeeded → ocr_succeeded
  // pages 6..10 have text layer → text_layer_available
  const meta = await readJson(layout(root).metadata(BOOK))
  const ledger = await bookLedger(root, meta)
  check('账本总页数等于元数据页数', ledger.total_pdf_pages === TOTAL, String(ledger.total_pdf_pages))
  check('账本各桶互斥且相加相等', ledger.equation_ok, JSON.stringify(ledger.buckets))
  check('噪音页进入 noise_excluded 而不是 OCR 失败', ledger.buckets.noise_excluded === 1, JSON.stringify(ledger.buckets))
  check('有文字层的页不进入 OCR 桶', ledger.buckets.text_layer_available === 5, String(ledger.buckets.text_layer_available))
  check('OCR 失败单独成桶', ledger.buckets.ocr_failed === 1)
  check('目标页账本独立于全库总页数', ledger.target_pages !== ledger.total_pdf_pages, `${ledger.target_pages} vs ${ledger.total_pdf_pages}`)
  const global = await coverageLedger(root, fakeIndex())
  check('全库账本等式成立', global.equation_ok && global.conclusion === 'ok')
  check('空桶结构固定为 8 个', Object.keys(emptyBuckets()).length === 8)

  // ---- derived learning view ------------------------------------------
  const chapterId = `${BOOK}_ch0002`
  const body = '第一页正文内容\n\n第二页正文内容\n\n第三页正文内容'
  await fs.writeFile(path.join(layout(root).sourceDir(BOOK), 'text', `${chapterId}.txt`), body, 'utf8')
  const map = await readJson(layout(root).chapterMap(BOOK))
  const chapter = map.chapters.find(entry => entry.chapter_id === chapterId)
  chapter.pdf_pages = [6, 8]
  chapter.page_text_map = [
    { pdf_page: 6, start: 0, end: '第一页正文内容'.length },
    { pdf_page: 7, start: '第一页正文内容\n\n'.length, end: '第一页正文内容\n\n第二页正文内容'.length },
    { pdf_page: 8, start: '第一页正文内容\n\n第二页正文内容\n\n'.length, end: body.length },
  ]
  await writeJson(layout(root).chapterMap(BOOK), map)
  // page 7 is inside the chapter range; mark it as confirmed noise
  await writePageStates(root, BOOK, [{ pdf_page_number: 7, pdfPage: 7, content_classification: 'noise_confirmed', classification_reason: '用户确认：空白页' }], { actor: 'user', source: 'user' })
  const view = await buildLearningView({ root }, { bookId: BOOK, chapterId, chapter, body })
  check('派生视图可用且安全', view.ok === true && view.safe === true, view.reason)
  check('派生视图排除已确认噪音页', view.excluded_pages.includes(7), JSON.stringify(view.excluded_pages))
  check('派生视图不含噪音页文字', view.text.includes('第二页正文内容') === false)
  check('派生视图保留其余正文', view.text.includes('第一页正文内容') && view.text.includes('第三页正文内容'))
  check('锚点仍指向物理 PDF 页码', view.anchors.some(anchor => anchor.pdf_page === 6) && view.anchors.some(anchor => anchor.pdf_page === 8))

  // Rebuilding after a restore must show the page again.
  await restorePage(root, BOOK, pageIdOf(BOOK, 7), { actor: 'user' })
  const rebuilt = await buildLearningView({ root }, { bookId: BOOK, chapterId, chapter, body })
  check('恢复后派生视图重建并含回该页', rebuilt.text.includes('第二页正文内容'), rebuilt.reason)

  // No page map at all → unsafe, original text preserved untouched.
  const unsafeChapter = { ...chapter, page_text_map: undefined, pdf_pages: [9, 10] }
  const unsafe = await buildLearningView({ root }, { bookId: BOOK, chapterId: `${BOOK}_unsafe`, chapter: unsafeChapter, body: '没有任何页映射的正文' })
  check('缺少页映射时声明不安全', unsafe.safe === false && unsafe.needs_manual_review === true)
  check('不安全时不改动正文', unsafe.text === '没有任何页映射的正文')

  // ---- classification rules: conservative ------------------------------
  const cover = classifyPage({ pdfPage: 1, totalPages: 300, text: '', hasTextLayer: true, ocrStatus: 'not_required', chapterTitle: '封面' })
  check('封面页 + 书名页标题可确认噪音', cover.classification === 'noise_confirmed', cover.reason)
  const shortPoem = classifyPage({ pdfPage: 120, totalPages: 300, text: '春眠不觉晓，处处闻啼鸟。', hasTextLayer: true, ocrStatus: 'not_required', chapterTitle: '第三章' })
  check('正文中的短诗不因短文本成为噪音', shortPoem.classification === 'unknown', shortPoem.classification)
  const failedPage = classifyPage({ pdfPage: 1, totalPages: 300, text: '', hasTextLayer: false, ocrStatus: 'failed', chapterTitle: '封面' })
  check('OCR 失败页不因空文本成为噪音', failedPage.classification === 'unknown')
  const chapterOnly = classifyPageFromChapter({ pdfPage: 2, chapterTitle: '版权页', chapterChars: 30 })
  check('仅章节级证据最多是候选', chapterOnly.classification === 'noise_candidate')
}

await main()
  .catch(error => check('page-state suite completed', false, String(error?.stack ?? error).slice(0, 500)))
  .finally(async () => {
    await fs.rm(root, { recursive: true, force: true }).catch(() => {})
    const failed = results.filter(entry => !entry.ok)
    console.log(`\nPAGE-STATE ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
    if (failed.length > 0) process.exitCode = 1
  })
