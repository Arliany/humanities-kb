// Real small-scale acceptance for the Phase 1 follow-up (task §13 Step 6).
//
// Uses the repository's own synthetic PDF (5 pages: one page without a text layer,
// one page with only a few characters) so this is a REAL import, a REAL Windows OCR
// pass over the scanned page, a REAL page ledger and a REAL dispatch timeline. The
// model call is a deterministic fake provider: real-provider learning is covered by
// `test/real-model-check.mjs`, and mixing the two here would make the numbers
// incomparable between runs.
//
// Outputs JSON to reports/phase1-followup-acceptance.json and copies the OCR coverage
// report to reports/ocr/ocr-all-acceptance-sample.md.
//
//   node scripts/11-phase1-followup-acceptance.mjs

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { ensureKb, normalizeConfig } from '../lib/core/config.js'
import { layout } from '../lib/core/paths.js'
import { openIndex } from '../lib/search/index.js'
import { importBooks } from '../lib/ingest/import.js'
import { auditChapters } from '../lib/learning/state.js'
import { coverageLedger } from '../lib/pages/ledger.js'
import { sweepAll } from '../lib/pages/sweep.js'
import { listRecycleBin, readPageStates } from '../lib/pages/state.js'
import { startOcrJob } from '../lib/ocr/runner.js'
import * as ocrJobs from '../lib/ocr/job-store.js'
import { submitAutoLearn } from '../lib/learn/job-runner.js'
import * as jobStore from '../lib/learn/job-store.js'
import { computeMilestones } from '../lib/learn/timeline.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const pluginRoot = path.resolve(here, '..')
const reportsDir = path.join(pluginRoot, 'reports')
const pdf = path.join(pluginRoot, 'tmp', 'synthetic-layout.pdf')
const root = path.join(os.tmpdir(), `hkb-accept-${Date.now().toString(36)}`)

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function noteReply() {
  return JSON.stringify({
    chapter_note: {
      '核心问题': '验收用例讨论两栏排版与旋转页在解析与学习链路中的处理方式。',
      '本章功能': '用一份可复现的合成 PDF 验证导入、页级 OCR、覆盖账本与派发时间线。',
      '关键论点': '页面身份必须由物理页码决定；覆盖统计必须逐页对账而不是只看按钮返回。',
      '概念与用法': '此处「覆盖」指每一张 PDF 物理页在同一快照中只落入一个结果桶。',
      '与前后的关系': '承接第一阶段的学习引擎，并给出后续 OCR 与噪音治理的基线。',
      '待复核': '本卡由验收脚本生成，仅用于机制验证，不作为学术结论。',
    },
    evidence: [{ pdf_page: 1, anchor_snippet: 'SYNTHETIC DOUBLE COLUMN' }],
    confidence: 'low',
    confidence_reason: '验收脚本假模型',
  })
}

async function main() {
  await ensureKb(root)
  const config = normalizeConfig({})
  config.embedding = { ...config.embedding, model: '' }
  const index = await openIndex(root)
  const report = { started_at: new Date().toISOString(), kb_root: root, pdf }
  try {
    // 1. Real import.
    const imported = await importBooks({ root, index, config, options: { path: pdf, discipline: 'philosophy' } })
    const first = imported.results?.[0] ?? {}
    report.import = { ok: imported.ok !== false, book_id: first.book_id, title: first.title, chapters: first.chapters, warnings: first.warnings ?? [] }
    const bookId = first.book_id
    const meta = JSON.parse(await fs.readFile(layout(root).metadata(bookId), 'utf8'))
    report.import.parse = { pages: meta.parse.pages, text_pages: meta.parse.text_pages, ocr_pages: meta.parse.ocr_pages }

    const chapters = index.listChapters(bookId)
    report.learning_audit = { total: chapters.length, ...auditChapters(chapters) }

    // 2. Page ledger before OCR (audit only; must already add up).
    const before = await coverageLedger(root, index)
    report.ledger_before_ocr = { total: before.total_pdf_pages, target: before.target_pages, buckets: before.buckets, equation_ok: before.equation_ok }

    // 3. Real noise sweep (dry run first, then applied). Synthetic pages are text
    //    pages, so this exercises the "no evidence → no classification" path.
    const dry = await sweepAll({ root, index }, { dryRun: true })
    const applied = await sweepAll({ root, index }, {})
    report.noise_sweep = { dry: { classified: dry.classified, confirmed: dry.confirmed, candidates: dry.candidates }, applied: { classified: applied.classified, confirmed: applied.confirmed, candidates: applied.candidates } }
    const bin = await listRecycleBin(root, index, { limit: 12 })
    report.recycle_bin = { total: bin.total, items: bin.items.map(item => ({ page_id: item.page_id, page: item.pdf_physical_page_number, reason: item.classification_reason })) }

    // 4. Real OCR job over the whole book (one page has no text layer).
    const started = await startOcrJob({ root, index, config }, { scope: 'all', run: true })
    report.ocr = { started: started.ok === true, job_id: started.job_id, message: started.message ?? null }
    let ocrJob = null
    const deadline = Date.now() + 180000
    for (;;) {
      ocrJob = await ocrJobs.readOcrJob(root, started.job_id)
      if (ocrJob === undefined) break
      if (['completed', 'completed_with_issues', 'coverage_incomplete', 'cancelled', 'failed', 'paused', 'interrupted'].includes(ocrJob.status)) break
      if (Date.now() > deadline) break
      await sleep(500)
    }
    const manifest = await ocrJobs.readOcrManifest(root, started.job_id)
    const after = await coverageLedger(root, index)
    report.ocr.status = ocrJob?.status ?? null
    report.ocr.manifest_pages = manifest.size
    report.ocr.attempts = ocrJob?.attempts ?? null
    report.ocr.totals = ocrJob?.totals ?? null
    report.ocr.issues = ocrJob?.issues ?? null
    report.ocr.report_path = ocrJob?.report_path ?? null
    report.ledger_after_ocr = { total: after.total_pdf_pages, target: after.target_pages, buckets: after.buckets, equation_ok: after.equation_ok, conclusion: after.conclusion }
    const produced = ocrJob?.report_path === null || ocrJob?.report_path === undefined
      ? null
      : await fs.readFile(path.join(root, ocrJob.report_path), 'utf8').catch(() => null)
    if (produced !== null) {
      await fs.mkdir(path.join(reportsDir, 'ocr'), { recursive: true })
      await fs.writeFile(path.join(reportsDir, 'ocr', 'ocr-all-acceptance-sample.md'), produced, 'utf8')
      report.ocr.sample_report = 'reports/ocr/ocr-all-acceptance-sample.md'
    }

    // 5. Dispatch timeline with a deterministic provider (numbers comparable across runs).
    const chat = async () => { await sleep(60); return noteReply() }
    const learnStarted = Date.now()
    const submitted = await submitAutoLearn({ root, index, config, chat, modelLabel: 'acceptance:fake' }, { count: 2, maxWorkers: 2, ocr: false })
    const waited = await jobStore.waitForJob(root, submitted.job_id, { timeoutMs: 120000, pollMs: 100 })
    const job = await jobStore.readJob(root, submitted.job_id)
    const milestones = computeMilestones(job?.timeline)
    report.dispatch = {
      accepted: submitted.accepted === true,
      status: waited.job?.status ?? null,
      done: waited.job?.done ?? 0,
      failed: waited.job?.failed ?? 0,
      wall_ms: Date.now() - learnStarted,
      events: (job?.timeline ?? []).map(entry => entry.event),
      stages: milestones.stages,
      total_dispatch_ms: milestones.total_ms,
    }
    const pageStates = await readPageStates(root, bookId)
    report.page_states = { count: pageStates.size, sample: [...pageStates.values()].slice(0, 3).map(state => ({ page: state.pdf_physical_page_number, content: state.content_classification, ocr: state.ocr_status, sync: state.source_sync_status, index: state.index_status })) }

    // 6. Paging on the recycle bin (0/1 row cases are covered by the unit suite).
    const page1 = await listRecycleBin(root, index, { limit: 1, offset: 0 })
    report.paging = { bin_total: page1.total, page_size: page1.limit }
    report.finished_at = new Date().toISOString()
    await fs.mkdir(reportsDir, { recursive: true })
    await fs.writeFile(path.join(reportsDir, 'phase1-followup-acceptance.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8')
    console.log(JSON.stringify(report, null, 2))
  } finally {
    index.close?.()
  }
}

main().catch(error => {
  console.error('ACCEPTANCE FAILED:', error?.stack ?? error)
  process.exitCode = 1
})
