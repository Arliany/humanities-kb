/**
 * Noise-page classification: conservative rules, authoritative storage, sweep.
 *
 * The acceptance facts:
 *   - a cover / copyright page can become (or be confirmed as) noise;
 *   - a short poem or a table in the body is NOT noise just because it is short;
 *   - an OCR failure or a page with no text yet is never noise;
 *   - a user decision is never overwritten by a later rule sweep;
 *   - the sweep is dry-runnable and never writes when it is.
 *
 *   node test/noise-page-check.mjs
 */

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { ensureKb, normalizeConfig } from '../lib/core/config.js'
import { layout } from '../lib/core/paths.js'
import { ensureDir, writeJson } from '../lib/core/fsx.js'
import { openIndex } from '../lib/search/index.js'
import { rebuildIndex } from '../lib/ingest/rebuild.js'
import { readPageStates, writePageStates, pageIdOf } from '../lib/pages/state.js'
import { classifyPage } from '../lib/pages/rules.js'
import { sweepBook } from '../lib/pages/sweep.js'
import { scanOcrTargets, invalidateOcrTargetCache } from '../lib/ocr/targets.js'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

const root = path.join(os.tmpdir(), `hkb-noise-${Date.now().toString(36)}`)
const BOOK = 'bk_noise'
const TOTAL = 10
const EMPTY_PAGES = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]

async function main() {
  await ensureKb(root)
  const book = {
    book_id: BOOK,
    title: '噪音规则测试书',
    primary_discipline: 'philosophy',
    file: { source_path: path.join(root, 'missing.pdf') },
    parse: { pages: TOTAL, ocr_pages: EMPTY_PAGES, text_pages: 0 },
  }
  await writeJson(layout(root).metadata(BOOK), book)
  await writeJson(layout(root).chapterMap(BOOK), {
    book_id: BOOK,
    chapters: [
      { chapter_id: 'ch_cover', ordinal: 1, title: '封面', pdf_pages: [1, 2], status: 'pending' },
      { chapter_id: 'ch_body', ordinal: 2, title: '第一章 导论', pdf_pages: [3, 10], status: 'pending' },
    ],
  })
  await ensureDir(path.join(layout(root).sourceDir(BOOK), 'text'))
  await fs.writeFile(path.join(layout(root).sourceDir(BOOK), 'text', 'ch_cover.txt'), '', 'utf8')
  await fs.writeFile(path.join(layout(root).sourceDir(BOOK), 'text', 'ch_body.txt'), '正文内容：' + '论读书与论证的关系。'.repeat(60), 'utf8')
  const config = normalizeConfig({})
  config.embedding = { ...config.embedding, model: '' }
  const index = await openIndex(root)
  await rebuildIndex({ root, index, config }, { embed: false })

  // ---- rules: conservative --------------------------------------------
  const cover = classifyPage({ pdfPage: 1, totalPages: 300, text: '', hasTextLayer: true, ocrStatus: 'not_required', chapterTitle: '封面' })
  check('封面页（空文本 + 书名页标题）可确认', cover.classification === 'noise_confirmed', cover.reason)
  const copyright = classifyPage({ pdfPage: 2, totalPages: 300, text: '版权所有 出版发行 ISBN 978-7 定价 68.00 元', hasTextLayer: true, ocrStatus: 'not_required', chapterTitle: '' })
  check('版权信息块可确认', copyright.classification === 'noise_confirmed', copyright.classification)
  const poem = classifyPage({ pdfPage: 120, totalPages: 300, text: '春眠不觉晓，处处闻啼鸟。夜来风雨声，花落知多少。', hasTextLayer: true, ocrStatus: 'not_required', chapterTitle: '第二章' })
  check('短诗不因短文本成为噪音', poem.classification === 'unknown', poem.classification)
  const failedScan = classifyPage({ pdfPage: 1, totalPages: 300, text: '', hasTextLayer: false, ocrStatus: 'failed', chapterTitle: '封面' })
  check('OCR 失败页不被当作噪音', failedScan.classification === 'unknown')
  const pendingScan = classifyPage({ pdfPage: 1, totalPages: 300, text: '', hasTextLayer: false, ocrStatus: 'pending', chapterTitle: '封面' })
  check('尚无文字的扫描页不被当作噪音', pendingScan.classification === 'unknown')
  const table = classifyPage({ pdfPage: 60, totalPages: 300, text: '表 3-1 人口统计（单位：万人）', hasTextLayer: true, ocrStatus: 'not_required', chapterTitle: '第三章' })
  check('表格短文本不自动确认为噪音', table.classification !== 'noise_confirmed', table.classification)

  // ---- sweep: dry run writes nothing ---------------------------------
  invalidateOcrTargetCache(root)
  const dry = await sweepBook({ root, book }, { dryRun: true })
  check('试运行有候选但不等于确认', dry.candidates >= 1 && dry.confirmed === 0, JSON.stringify({ c: dry.candidates, k: dry.confirmed }))
  const afterDry = await readPageStates(root, BOOK)
  check('试运行不写盘', afterDry.size === 0, String(afterDry.size))

  // ---- sweep: chapter-level evidence stays a candidate ---------------
  const applied = await sweepBook({ root, book })
  let states = await readPageStates(root, BOOK)
  check('真实扫描写入候选页', applied.classified >= 1 && states.size >= 1, JSON.stringify({ classified: applied.classified }))
  check('仅章节级证据最多是候选（不是确认）', [...states.values()].every(state => state.content_classification === 'noise_candidate'), JSON.stringify([...states.values()].map(state => state.content_classification)))

  // ---- sweep: with real page text, a cover can be confirmed ----------
  for (const page of [1, 2]) {
    await writeJson(layout(root).ocrPage(BOOK, page), {
      book_id: BOOK, page, engine: 'fake-ocr', lang: 'zh-Hans-CN', dpi: 300,
      image: null, lines: [], original: '', char_count: 0, suspect: false, suspect_reasons: [],
      corrected: null, correction_reviewed: false, created_at: new Date().toISOString(),
    })
  }
  // Clear the earlier candidates so the sweep re-decides them.
  await writePageStates(root, BOOK, [1, 2].map(page => ({ pdfPage: page, content_classification: 'unknown', classification_source: null })), { actor: 'test', source: 'rule', force: true })
  const withText = await sweepBook({ root, book })
  states = await readPageStates(root, BOOK)
  const coverState = states.get(pageIdOf(BOOK, 1))
  check('空文本页 + 书框位置 + 章节标题 → 确认噪音', coverState?.content_classification === 'noise_confirmed', coverState?.classification_reason)
  check('确有确认计数', withText.confirmed >= 1, String(withText.confirmed))

  // ---- user decision is never overwritten ----------------------------
  await writePageStates(root, BOOK, [{ pdfPage: 1, content_classification: 'learnable', classification_reason: '用户认为封面有价值' }], { actor: 'user', source: 'user', force: true })
  await sweepBook({ root, book })
  states = await readPageStates(root, BOOK)
  check('规则扫描不覆盖用户决定', states.get(pageIdOf(BOOK, 1))?.content_classification === 'learnable')

  // ---- confirmed noise leaves OCR targets ----------------------------
  invalidateOcrTargetCache(root)
  const targetsBefore = await scanOcrTargets({ root, index }, { force: true })
  const beforePages = targetsBefore.pages
  await writePageStates(root, BOOK, [{ pdfPage: 3, content_classification: 'noise_confirmed', classification_reason: '用户确认' }], { actor: 'user', source: 'user' })
  invalidateOcrTargetCache(root)
  const targetsAfter = await scanOcrTargets({ root, index }, { force: true })
  check('确认噪音页从 OCR 待办中移除', targetsAfter.pages === beforePages - 1, `${beforePages} → ${targetsAfter.pages}`)

  // ---- noise is not OCR failure in the ledger ------------------------
  const { bookLedger } = await import('../lib/pages/ledger.js')
  const ledger = await bookLedger(root, book)
  check('账本把确认噪音放在独立桶', ledger.buckets.noise_excluded >= 1, JSON.stringify(ledger.buckets))
  check('账本在噪音与待处理混合时仍相等', ledger.equation_ok === true)

  index.close?.()
  await fs.rm(root, { recursive: true, force: true }).catch(() => {})
}

await main().catch(error => check('noise suite completed', false, String(error?.stack ?? error).slice(0, 600)))
  .finally(() => {
    const failed = results.filter(entry => !entry.ok)
    console.log(`\nNOISE ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
    if (failed.length > 0) process.exitCode = 1
  })
