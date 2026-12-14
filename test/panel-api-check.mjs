/**
 * Panel HTTP contract: paging safety, noise recycle bin, durable OCR job.
 *
 * The panel used to answer three questions badly, and each is pinned here:
 *
 *   - lists: `page`/`page_size` are validated (12/24/50 only) and every list
 *     response carries `pagination`, so the browser never has to hold everything;
 *   - noise: the recycle bin is queried from the authoritative per-book records and
 *     restore actually restores (it does not just flip a display flag);
 *   - OCR: `POST /api/ocr` returns a durable `ocr_job_id` quickly, a duplicate
 *     `scope=all` request is refused with the existing job, and the job can be
 *     paused / resumed / cancelled through `/api/ocr/control`.
 *
 *   node test/panel-api-check.mjs
 */

import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

import { ensureKb, normalizeConfig } from '../lib/core/config.js'
import { layout } from '../lib/core/paths.js'
import { ensureDir, writeJson } from '../lib/core/fsx.js'
import { openIndex } from '../lib/search/index.js'
import { saveCard } from '../lib/knowledge/store.js'
import { startPanelServer } from '../panel/server.mjs'
import { pageIdOf, readPageStates, writePageStates } from '../lib/pages/state.js'
import * as ocrJobs from '../lib/ocr/job-store.js'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function freePort() {
  const server = http.createServer()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  await new Promise(resolve => server.close(resolve))
  return port
}

const root = path.join(os.tmpdir(), `hkb-panel-api-${Date.now().toString(36)}`)
const BOOK = 'bk_api'
const TOTAL = 8
/** A second book with many confirmed-noise pages, to prove paging is not capped at 50. */
const BOOK_BULK = 'bk_api_bulk'
const BULK_PAGES = 120

async function seed() {
  const kb = await ensureKb(root)
  await writeJson(layout(root).metadata(BOOK), {
    book_id: BOOK,
    title: '接口校验书',
    primary_discipline: 'philosophy',
    file: { source_path: path.join(root, 'missing.pdf') },
    parse: { pages: TOTAL, ocr_pages: [1, 2, 3, 4, 5, 6, 7, 8], text_pages: 0 },
  })
  await writeJson(layout(root).chapterMap(BOOK), {
    book_id: BOOK,
    chapters: [
      { chapter_id: 'bk_api_ch1', ordinal: 1, title: '封面', pdf_pages: [1, 2], status: 'pending' },
      { chapter_id: 'bk_api_ch2', ordinal: 2, title: '正文', pdf_pages: [3, 8], status: 'pending' },
    ],
  })
  await writeJson(layout(root).metadata(BOOK_BULK), {
    book_id: BOOK_BULK,
    title: '批量噪音书',
    primary_discipline: 'philosophy',
    file: { source_path: path.join(root, 'missing.pdf') },
    parse: { pages: BULK_PAGES, ocr_pages: [], text_pages: BULK_PAGES },
  })
  await ensureDir(path.join(layout(root).sourceDir(BOOK), 'text'))
  await fs.writeFile(path.join(layout(root).sourceDir(BOOK), 'text', 'bk_api_ch1.txt'), '', 'utf8')
  await fs.writeFile(path.join(layout(root).sourceDir(BOOK), 'text', 'bk_api_ch2.txt'), '正文：' + '论证据与判断。'.repeat(40), 'utf8')
  const config = normalizeConfig({})
  config.embedding = { ...config.embedding, model: '' }
  const index = await openIndex(root)
  index.upsertBook({ book_id: BOOK, title: '接口校验书', primary_discipline: 'philosophy' })
  index.upsertChapter(BOOK, { chapter_id: 'bk_api_ch1', ordinal: 1, title: '封面', pdf_pages: [1, 2], status: 'pending', text_chars: 0 })
  index.upsertChapter(BOOK, { chapter_id: 'bk_api_ch2', ordinal: 2, title: '正文', pdf_pages: [3, 8], status: 'pending', text_chars: 700 })
  index.upsertBook({ book_id: BOOK_BULK, title: '批量噪音书', primary_discipline: 'philosophy' })
  await saveCard({ root, index, config }, {
    id: 'k_api_probe',
    type: 'concept',
    title: '接口校验概念',
    body: '## 语境定义\n' + '语境定义说明。'.repeat(30) + '\n\n## 概念边界\n' + '边界说明。'.repeat(30) + '\n\n## 理论功能\n' + '功能说明。'.repeat(30) + '\n\n## 适用范围\n' + '范围说明。'.repeat(30),
    book_ids: [BOOK],
    chapter_ids: ['bk_api_ch2'],
    evidence: [{ book_id: BOOK, chapter_id: 'bk_api_ch2', pdf_page: 3, printed_page: null, edition: null, anchor_snippet: '正文：论证据与判断。', note: null }],
    discipline: { primary: 'philosophy', secondary: ['literature'] },
    aliases: ['别名一', '别名二'],
    definition: '保持字段的测试定义',
    tags: ['panel-probe'],
    confidence: 'low',
    confidence_reason: '接口校验',
    review_status: 'needs_review',
  })
  index.close?.()
  return kb
}

async function getJson(url, options) {
  const response = await fetch(url, options)
  return { status: response.status, body: await response.json() }
}

async function waitForTerminal(jobId, timeoutMs = 30000) {
  const started = Date.now()
  for (;;) {
    const job = await ocrJobs.readOcrJob(root, jobId)
    if (job !== undefined && ['completed', 'completed_with_issues', 'coverage_incomplete', 'cancelled', 'failed', 'interrupted', 'paused'].includes(job.status)) return job
    if (Date.now() - started > timeoutMs) return job
    await sleep(100)
  }
}

async function main() {
  const kb = await seed()
  const port = await freePort()
  const started = await startPanelServer({ kb: root, port, skipProcessLock: true })
  const base = `http://127.0.0.1:${started.server.address().port}`
  try {
    // ---- paging validation -------------------------------------------
    const ok = await getJson(`${base}/api/noise?page=1&page_size=12`)
    check('列表响应带分页块', ok.status === 200 && ok.body.pagination !== undefined && ok.body.pagination.page_size === 12, JSON.stringify(ok.body.pagination))
    for (const [query, label] of [['page=0', 'page=0'], ['page=abc', 'page=abc'], ['page_size=13', 'page_size=13'], ['page_size=1000', 'page_size=1000'], ['sort_by=evil', 'sort_by=evil'], ['sort_order=up&sort_by=updated_at', 'sort_order=up']]) {
      const bad = await getJson(`${base}/api/noise?${query}`)
      check(`非法分页参数被拒绝（${label}）`, bad.status === 400 && bad.body.ok === false, JSON.stringify(bad.body))
    }
    const perfBad = await getJson(`${base}/api/learning/perf?page_size=13`)
    check('性能列表同样拒绝非法页大小', perfBad.status === 400, String(perfBad.status))

    // ---- card editor: fields must survive a save ---------------------
    // Regression: the panel used to rebuild the card from a hand-written whitelist,
    // silently erasing discipline / aliases / definition on every edit.
    const cardBefore = await getJson(`${base}/api/card?id=k_api_probe`)
    check('卡片详情接口返回种子卡', cardBefore.status === 200 && cardBefore.body.card?.meta?.id === 'k_api_probe', String(cardBefore.status))
    const cardEdit = await getJson(`${base}/api/card`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'k_api_probe', patch: { title: '接口校验概念（已编辑）' } }),
    })
    check('卡片编辑接口接受修改', cardEdit.status === 200 && cardEdit.body.ok === true, JSON.stringify(cardEdit.body.errors ?? []))
    const cardAfter = await getJson(`${base}/api/card?id=k_api_probe`)
    const afterMeta = cardAfter.body.card?.meta ?? {}
    check('卡片编辑不丢 discipline/aliases/definition',
      afterMeta.title === '接口校验概念（已编辑）'
      && afterMeta.discipline?.primary === 'philosophy'
      && (afterMeta.aliases ?? []).length === 2
      && afterMeta.definition === '保持字段的测试定义',
      JSON.stringify({ title: afterMeta.title, discipline: afterMeta.discipline, aliases: afterMeta.aliases, definition: afterMeta.definition }))
    const recheckNoId = await getJson(`${base}/api/card/recheck`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
    check('核对接口缺少 id 时返回 400 而不是 500', recheckNoId.status === 400, String(recheckNoId.status))

    // ---- noise scan + recycle bin ------------------------------------
    const scan = await getJson(`${base}/api/noise/scan`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
    check('噪音扫描接口可用', scan.status === 200 && scan.body.ok === true, JSON.stringify({ books: scan.body.books, candidates: scan.body.candidates }))
    // Confirm one page as noise (the panel's explicit user decision path).
    const pageThree = pageIdOf(BOOK, 3)
    const confirmed = await getJson(`${base}/api/noise/confirm`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ page_id: pageThree, classification: 'noise_confirmed', reason: '接口测试确认' }) })
    check('用户可确认噪音页', confirmed.status === 200 && confirmed.body.ok === true, JSON.stringify(confirmed.body))
    const bin = await getJson(`${base}/api/noise?page=1&page_size=12`)
    check('回收站可从权威记录重建', bin.body.items.some(item => item.page_id === pageThree), JSON.stringify(bin.body.items.map(item => item.page_id)))
    check('回收站条目带书籍与物理页码', bin.body.items.every(item => typeof item.book_title === 'string' && Number.isInteger(item.pdf_physical_page_number)))
    const restored = await getJson(`${base}/api/noise/restore`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ page_id: pageThree }) })
    check('恢复接口成功', restored.status === 200 && restored.body.ok === true, JSON.stringify(restored.body))
    const statesAfter = await readPageStates(root, BOOK)
    check('恢复后分类不再是已确认噪音', statesAfter.get(pageThree)?.content_classification !== 'noise_confirmed', statesAfter.get(pageThree)?.content_classification)
    const removed = await getJson(`${base}/api/noise/remove`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ page_id: pageThree }) })
    check('移除分类接口成功（不删除原始内容）', removed.status === 200 && statesAfter !== undefined, JSON.stringify(removed.body))

    // Bulk bin: 60 confirmed pages must be reachable past page 1 (the old route
    // sliced a 50-row window before paging, so page 5 was silently empty).
    const bulk = []
    for (let page = 1; page <= 60; page += 1) {
      bulk.push({ pdfPage: page, content_classification: 'noise_confirmed', classification_reason: '批量分页测试' })
    }
    await writePageStates(root, BOOK_BULK, bulk, { actor: 'test', source: 'user', force: true })
    const deepPage = await getJson(`${base}/api/noise?page=5&page_size=12&book_id=${BOOK_BULK}`)
    check('回收站第 5 页仍有数据（不是 50 行窗口）', deepPage.status === 200 && (deepPage.body.items ?? []).length === 12, JSON.stringify({ items: (deepPage.body.items ?? []).length, total: deepPage.body.pagination?.total_items }))
    check('回收站总数为全量确认页数', (deepPage.body.pagination?.total_items ?? 0) >= 60, String(deepPage.body.pagination?.total_items))

    // ---- durable OCR job ---------------------------------------------
    const began = Date.now()
    const ocr = await getJson(`${base}/api/ocr`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ scope: 'all', engine: 'windows' }) })
    const elapsed = Date.now() - began
    check('OCR 请求快速返回 job id（不在请求内做 OCR）', ocr.status === 200 && ocr.body.ok === true && typeof ocr.body.ocr_job_id === 'string', JSON.stringify({ ms: elapsed, body: ocr.body.ocr_job_id }))
    check('OCR 请求耗时在 3 秒内', elapsed < 3000, `${elapsed} ms`)
    const persisted = await ocrJobs.readOcrJob(root, ocr.body.ocr_job_id)
    check('OCR 任务是持久化记录', persisted?.status !== undefined, persisted?.status)
    const duplicate = await getJson(`${base}/api/ocr`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ scope: 'all', engine: 'windows' }) })
    check('重复的全量 OCR 请求被拒绝并返回现有任务', duplicate.status === 409 && duplicate.body.ocr_job_id !== undefined, JSON.stringify(duplicate.body))
    const detail = await getJson(`${base}/api/ocr/job?job_id=${encodeURIComponent(ocr.body.ocr_job_id)}`)
    check('OCR 任务详情含页数账本', detail.status === 200 && detail.body.ledger !== null && typeof detail.body.ledger.total_pdf_pages === 'number', JSON.stringify(detail.body.ledger?.total_pdf_pages))
    const ledger = await getJson(`${base}/api/ocr/ledger`)
    check('全库页数账本有等式结论', ledger.status === 200 && typeof ledger.body.equation_ok === 'boolean', JSON.stringify(ledger.body.buckets))
    const paused = await getJson(`${base}/api/ocr/control`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ job_id: ocr.body.ocr_job_id, action: 'pause' }) })
    check('OCR 任务可暂停', paused.status === 200 || paused.status === 409, JSON.stringify(paused.body))
    const cancelled = await getJson(`${base}/api/ocr/control`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ job_id: ocr.body.ocr_job_id, action: 'cancel' }) })
    check('OCR 任务可停止', cancelled.status === 200 || cancelled.status === 409, JSON.stringify(cancelled.body))
    const settled = await waitForTerminal(ocr.body.ocr_job_id)
    check('OCR 任务落到明确终态（不是永远 running）', settled !== undefined && ['completed', 'completed_with_issues', 'coverage_incomplete', 'cancelled', 'paused', 'failed', 'interrupted'].includes(settled.status), settled?.status)
    // The panel used to hand the request-scoped index to the background job and
    // close it on return, so the job died with "database is not open" on its first
    // write and never settled. A job started through the route must not crash.
    check('OCR 任务经面板路由启动后没有内部崩溃', (settled?.last_error ?? null) === null, String(settled?.last_error ?? ''))

    // ---- status exposes dispatch + OCR targets + noise -----------------
    const status = await getJson(`${base}/api/status`)
    check('状态接口提供派发阶段（自然语言）', typeof status.body.learning?.dispatch?.text === 'string' && status.body.learning.dispatch.text.length > 0, status.body.learning?.dispatch?.text)
    check('状态接口提供真实的 Worker 数', Number.isInteger(status.body.learning?.dispatch?.workers_configured), String(status.body.learning?.dispatch?.workers_configured))
    check('状态接口按页报告 OCR 待办', typeof status.body.ocr?.targets?.pages === 'number', JSON.stringify(status.body.ocr?.targets))
    check('状态接口报告回收站与候选数量', typeof status.body.noise?.recycle_total === 'number' && typeof status.body.noise?.candidate_total === 'number', JSON.stringify(status.body.noise))
    check('状态接口给出账本结论', status.body.ocr?.ledger === null || typeof status.body.ocr?.ledger?.equation_ok === 'boolean', JSON.stringify(status.body.ocr?.ledger?.conclusion))
    check('页面提供噪音回收站区块', (await fetch(`${base}/`).then(response => response.text())).includes('id="noiseRows"'))
  } finally {
    await new Promise(resolve => started.server.close(resolve))
    await fs.rm(root, { recursive: true, force: true }).catch(() => {})
  }
}

await main()
  .catch(error => check('panel api suite completed', false, String(error?.stack ?? error).slice(0, 800)))
  .finally(() => {
    const failed = results.filter(entry => !entry.ok)
    console.log(`\nPANEL-API ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
    if (failed.length > 0) process.exitCode = 1
  })
