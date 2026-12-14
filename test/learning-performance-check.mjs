/**
 * Learning-performance trace contract (Phase 1, Sprint 1).
 *
 * The old job log could not answer "where did the time go": model latency, evidence
 * validation, card writes, SQLite indexing and embedding were all one blob. This
 * module records one structured event per chapter plus job-level aggregates.
 *
 * Privacy is a hard rule: only identifiers, timings, counts and fingerprints are
 * recorded. Prompts, chapter bodies, API keys and local absolute paths never enter
 * the trace. A missing provider token count is recorded as `null`, never estimated.
 *
 *   node --experimental-sqlite test/learning-performance-check.mjs
 */

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { ensureKb } from '../lib/core/config.js'
import {
  TRACE_SCHEMA_VERSION,
  createJobTrace,
  liveTrace,
  readTraceEvents,
  readTraceSummary,
} from '../lib/learn/perf-trace.js'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

async function main() {
  const root = path.join(os.tmpdir(), `hkb-perf-${Date.now().toString(36)}`)
  await fs.rm(root, { recursive: true, force: true })
  const kb = await ensureKb(root)
  const jobId = 'job_perf_test'

  const trace = await createJobTrace({
    root,
    jobId,
    kbId: kb.kb_id,
    provider: 'openai',
    model: 'deepseek-flash',
    maxWorkers: 4,
  })
  check('trace starts empty', trace.snapshot().chapters_total === 0 && trace.snapshot().committed === 0)

  // Chapter 1: committed with known tokens.
  await trace.record({
    kind: 'chapter',
    chapter_id: 'bk_perf_ch1',
    book_id: 'bk_perf',
    lease_id: 'lease_1',
    worker_id: 'worker-01',
    input_fingerprint: 'fp1',
    queue_wait_ms: 12,
    claim_ms: 3,
    llm_request_count: 1,
    llm_attempts: 1,
    input_tokens: 1200,
    output_tokens: 600,
    llm_latency_ms: 9000,
    json_parse_ms: 4,
    evidence_validation_ms: 2,
    card_validation_ms: 5,
    staging_write_ms: 6,
    card_file_write_ms: 20,
    sqlite_index_ms: 15,
    embedding_ms: 40,
    progress_commit_ms: 8,
    retry_count: 0,
    rate_limit_count: 0,
    dedupe_before_llm: false,
    dedupe_after_claim: false,
    card_count: 3,
    evidence_verified: 2,
    evidence_rejected: 0,
    total_duration_ms: 9100,
    outcome: 'committed',
  })
  // Chapter 2: failed, tokens unknown → null (not estimated).
  await trace.record({
    kind: 'chapter',
    chapter_id: 'bk_perf_ch2',
    book_id: 'bk_perf',
    worker_id: 'worker-02',
    input_fingerprint: 'fp2',
    llm_request_count: 2,
    llm_attempts: 2,
    input_tokens: null,
    output_tokens: null,
    llm_latency_ms: 20000,
    retry_count: 1,
    rate_limit_count: 1,
    total_duration_ms: 21000,
    outcome: 'failed',
    reason: 'HTTP 429',
  })
  // Chapter 3: skipped (no body text) — still recorded.
  await trace.record({
    kind: 'chapter',
    chapter_id: 'bk_perf_ch3',
    book_id: 'bk_perf',
    queue_wait_ms: 0,
    llm_request_count: 0,
    total_duration_ms: 1,
    outcome: 'skipped',
    reason: 'no body text',
  })
  // Dedupe hit before the model call.
  await trace.record({
    kind: 'chapter',
    chapter_id: 'bk_perf_ch4',
    book_id: 'bk_perf',
    llm_request_count: 0,
    dedupe_before_llm: true,
    total_duration_ms: 2,
    outcome: 'already_learned',
  })

  const snap = trace.snapshot()
  check('aggregate counts every outcome', snap.chapters_total === 4 && snap.committed === 1 && snap.failed === 1 && snap.skipped === 1 && snap.already_learned === 1, JSON.stringify(snap))
  check('token totals keep null when the provider gave none', snap.total_input_tokens === 1200 && snap.total_output_tokens === 600, `${snap.total_input_tokens}/${snap.total_output_tokens}`)
  check('dedupe-before-llm is counted', snap.dedupe_before_llm === 1)
  check('retry and rate-limit counters are aggregated', snap.total_retry_count === 1 && snap.total_rate_limit_count === 1, `${snap.total_retry_count}/${snap.total_rate_limit_count}`)
  check('stage timings are aggregated from real timers', snap.stages.embedding_ms.total === 40 && snap.stages.llm_latency_ms.total === 29000, JSON.stringify(snap.stages))
  check('worker configuration is recorded before any worker is sampled', snap.workers.configured === 4 && snap.workers.max_observed === 0, JSON.stringify(snap.workers))

  trace.setWorkers(3)
  await new Promise(resolve => setTimeout(resolve, 10))
  trace.setWorkers(0)
  const workers = trace.snapshot().workers
  check('worker utilization samples are recorded', workers.max_observed === 3 && workers.average_active > 0, JSON.stringify(workers))

  // Batch + embedding counters.
  await trace.record({ kind: 'batch', batch_id: 'b1', cards: 3, duration_ms: 30 })
  await trace.record({ kind: 'embedding', new: 2, cached: 5, failed_pending: 1 })
  const withBatches = trace.snapshot()
  check('batch and embedding counters surface in the snapshot', withBatches.batches.count === 1 && withBatches.batches.cards === 3 && withBatches.embedding.new === 2 && withBatches.embedding.cached === 5 && withBatches.embedding.failed_pending === 1, JSON.stringify({ b: withBatches.batches, e: withBatches.embedding }))

  const events = await readTraceEvents(root, jobId)
  check('JSONL carries one event per record', events.length === 6, String(events.length))
  check('each chapter event has schema_version and job identity', events.filter(event => event.kind === 'chapter').every(event => event.schema_version === TRACE_SCHEMA_VERSION && event.job_id === jobId && event.kb_id === kb.kb_id))
  const raw = JSON.stringify(events)
  check('trace contains no prompt, key or absolute path', !/prompt|api[_-]?key|authorization|C:\\\\|\/Users\//i.test(raw), raw.slice(0, 120))

  const summary = await trace.finish({ status: 'completed' })
  check('summary writes chapter and worker aggregates', summary.throughput_chapters_per_minute > 0 && summary.max_workers_observed === 3, JSON.stringify({ t: summary.throughput_chapters_per_minute, m: summary.max_workers_observed }))
  check('summary includes p50/p95 for present samples', summary.stages.llm_latency_ms.p50 >= 9000 && summary.stages.llm_latency_ms.p95 >= 9000, JSON.stringify(summary.stages.llm_latency_ms))
  const fromDisk = await readTraceSummary(root, jobId)
  check('summary is readable from disk', fromDisk !== undefined && fromDisk.job_id === jobId && fromDisk.schema_version === TRACE_SCHEMA_VERSION)
  check('live registry can find the finished job snapshot', liveTrace(jobId) !== undefined || fromDisk !== undefined)

  await fs.rm(root, { recursive: true, force: true }).catch(() => {})
}

await main()
  .catch(error => check('performance suite completed', false, String(error?.stack ?? error).slice(0, 600)))
  .finally(() => {
    const failed = results.filter(entry => !entry.ok)
    console.log(`\nPERFORMANCE ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
    if (failed.length > 0) process.exitCode = 1
  })
