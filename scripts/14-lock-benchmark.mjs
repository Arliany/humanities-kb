/**
 * Lock benchmark: what the waits actually cost, with the sample count behind each number.
 *
 * The task book asks for P50/P95/max **and the number of samples**, and forbids quoting a
 * single fast run as a P95. This script therefore prints `samples` next to every
 * distribution and marks anything under 20 samples as insufficient.
 *
 *   node scripts/14-lock-benchmark.mjs [out.json]
 */

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'

import { ensureKb, normalizeConfig } from '../lib/core/config.js'
import { layout } from '../lib/core/paths.js'
import { ensureDir, writeJson } from '../lib/core/fsx.js'
import { lockStats, lockStatsByKind, resetLockManager, withFileLock } from '../lib/core/lock.js'
import { openIndex } from '../lib/search/index.js'
import { rebuildIndex } from '../lib/ingest/rebuild.js'
import { acquireLease, claimNextChapter } from '../lib/learn/lease-store.js'
import { withChapterSourceLock } from '../lib/learn/source-version.js'
import { storeChapterText } from '../lib/ocr/unlock.js'
import { runOcrJob } from '../lib/ocr/runner.js'
import { createOcrJob } from '../lib/ocr/job-store.js'
import { submitAutoLearn } from '../lib/learn/job-runner.js'
import * as jobStore from '../lib/learn/job-store.js'
import { getDispatchState } from '../lib/learn/dispatch.js'
import { fakeOcrPage, makeContentionKb, replyFor } from '../test/fixtures/contention-fixture.mjs'

const OUT = process.argv[2]
const SAMPLE_MIN = 20
const peak = { rss: 0, heap: 0 }

function sampleMemory() {
  const usage = process.memoryUsage()
  peak.rss = Math.max(peak.rss, usage.rss)
  peak.heap = Math.max(peak.heap, usage.heapUsed)
}

function stats(samples) {
  if (samples.length === 0) return { samples: 0, p50: null, p95: null, max: null, note: 'no samples' }
  const sorted = [...samples].sort((a, b) => a - b)
  const at = percentile => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((percentile / 100) * sorted.length) - 1))]
  return {
    samples: samples.length,
    p50: at(50),
    p95: at(95),
    max: sorted[sorted.length - 1],
    min: sorted[0],
    note: samples.length < SAMPLE_MIN ? '样本不足' : 'ok',
  }
}

async function main() {
  resetLockManager()
  const root = path.join(os.tmpdir(), `hkb-bench-${Date.now().toString(36)}`)
  await fs.rm(root, { recursive: true, force: true })
  await ensureKb(root)

  // ---- 1. Claim path with no contention --------------------------------
  const claimSamples = []
  const jobId = 'job_bench_claim'
  for (let at = 0; at < 60; at += 1) {
    const started = Date.now()
    await claimNextChapter(root, {
      jobId,
      kbId: 'kb_bench',
      workerId: `w_${at}`,
      candidates: [{ book: { book_id: 'bk_bench', title: 'bench' }, chapter: { chapter_id: `ch_${at}`, title: `ch ${at}`, status: 'pending' } }],
      ttlMs: 60000,
    })
    claimSamples.push(Date.now() - started)
    if (at % 10 === 0) sampleMemory()
  }

  // ---- 2. Chapter body critical section --------------------------------
  const textFile = path.join(root, 'sources', 'bk_bench', 'text', 'ch_bench.txt')
  await ensureDir(path.dirname(textFile))
  await fs.writeFile(textFile, '正文'.repeat(5000), 'utf8')
  const holdSamples = []
  for (let at = 0; at < 40; at += 1) {
    const started = Date.now()
    await withChapterSourceLock(root, 'bk_bench', 'ch_bench', async () => {
      await fs.writeFile(textFile, `正文 ${at} `.repeat(2000), 'utf8')
    })
    holdSamples.push(Date.now() - started)
  }

  // ---- 3. Index write transaction --------------------------------------
  const config = normalizeConfig({})
  config.embedding = { ...config.embedding, model: '' }
  const index = await openIndex(root)
  const indexSamples = []
  for (let at = 0; at < 40; at += 1) {
    const started = Date.now()
    index.transaction(() => {
      for (let card = 0; card < 20; card += 1) {
        index.upsertItem({ id: `k_bench_${at}_${card}`, type: 'chapter_note', title: `bench ${at}-${card}`, review_status: 'draft', book_ids: [] })
        index.replaceChunks('item', `k_bench_${at}_${card}`, [{ text: `检索块 ${at} ${card}`, title: 'bench', ordinal: 0, meta: {} }])
      }
    })
    indexSamples.push(Date.now() - started)
    if (at % 10 === 0) sampleMemory()
  }
  index.close?.()

  // ---- 4. OCR + learning in parallel ----------------------------------
  resetLockManager()
  const fixture = await makeContentionKb({ label: 'bench', chapters: 5, pagesPerChapter: 100 })
  const ocrIndex = await openIndex(fixture.root)
  const created = await createOcrJob(fixture.root, { scope: 'all', book_ids: [fixture.scanBookId] })
  const ocrPromise = runOcrJob(
    { root: fixture.root, index: ocrIndex, config: fixture.config, ocrPage: fakeOcrPage(fixture.root, { delayMs: 2 }) },
    created.job,
    { concurrency: 1 },
  )
  const chat = async prompt => {
    await new Promise(resolve => setTimeout(resolve, 40))
    return replyFor(String(prompt).slice(0, 20))
  }
  const startedParallel = Date.now()
  const submitted = await submitAutoLearn({ root: fixture.root, index: fixture.index, config: fixture.config, chat, modelLabel: 'bench:fake' }, { count: 5, maxWorkers: 3 })
  const waited = await jobStore.waitForJob(fixture.root, submitted.job_id, { timeoutMs: 180000, pollMs: 100 })
  const ocrResult = await ocrPromise
  const parallelMs = Date.now() - startedParallel
  const parallelLocks = lockStats()
  const parallelByKind = lockStatsByKind()
  const job = await jobStore.readJob(fixture.root, submitted.job_id)
  const dispatch = getDispatchState(submitted.job_id)
  sampleMemory()

  const report = {
    at: new Date().toISOString(),
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    device: { cpu: os.cpus()?.[0]?.model ?? 'unknown', cores: os.cpus()?.length ?? null, total_ram_gb: Math.round(os.totalmem() / 1024 / 1024 / 1024) },
    thresholds: { lock_warn_ms: 2000, lock_blocked_ms: 10000, lock_stalled_ms: 30000, dispatch_stalled_ms: 30000 },
    claim_path: stats(claimSamples),
    chapter_body_critical_section: stats(holdSamples),
    index_write_20_cards: stats(indexSamples),
    parallel: {
      wall_ms: parallelMs,
      ocr_status: ocrResult.status,
      learning_status: waited.job?.status,
      learned: job?.done ?? null,
      failed: job?.failed ?? null,
      lock_wait_ms: parallelLocks.wait_ms,
      lock_hold_ms: parallelLocks.hold_ms,
      max_queue_depth: parallelLocks.max_queue_depth_observed,
      wait_timeouts: parallelLocks.wait_timeouts,
      keys_after: parallelLocks.total_keys,
      by_kind: parallelByKind,
      claim: {
        attempts: dispatch?.claim_attempts ?? null,
        successes: dispatch?.claim_successes ?? null,
        no_eligible: dispatch?.claim_no_eligible ?? null,
        blocked_by_lock: dispatch?.claim_blocked_by_lock ?? null,
        waiting_for_lease: dispatch?.claim_waiting_for_lease ?? null,
        retryable_errors: dispatch?.claim_retryable_errors ?? null,
        eligible_chapters: dispatch?.eligible_chapters ?? null,
      },
    },
    memory_peak: { rss_mb: Math.round(peak.rss / 1024 / 1024), heap_mb: Math.round(peak.heap / 1024 / 1024) },
    notes: [
      'claim_path 使用临时库、无并发、无模型调用；只测租约领取的锁与文件开销。',
      'chapter_body_critical_section 只包含章节正文写回，不含 OCR/Embedding（v2.1 已移出锁外）。',
      'parallel 段同时运行 500 页合成 OCR 与 5 章假模型学习，样本量受本次运行时长限制。',
    ],
  }

  await fs.rm(fixture.root, { recursive: true, force: true }).catch(() => {})
  await fs.rm(root, { recursive: true, force: true }).catch(() => {})

  const json = `${JSON.stringify(report, null, 2)}\n`
  if (OUT === undefined) process.stdout.write(json)
  else {
    await fs.mkdir(path.dirname(OUT), { recursive: true })
    await fs.writeFile(OUT, json, 'utf8')
    process.stdout.write(`wrote ${OUT}\n`)
    process.stdout.write(`claim p95=${report.claim_path.p95}ms chapter p95=${report.chapter_body_critical_section.p95}ms index p95=${report.index_write_20_cards.p95}ms parallel wait p95=${report.parallel.lock_wait_ms.p95}ms\n`)
  }
}

await main().catch(error => {
  console.error(String(error?.stack ?? error))
  process.exitCode = 1
})
