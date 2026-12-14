/**
 * Learning-performance trace: per-chapter stage timings and job-level aggregates.
 *
 * The job log answered "what happened", never "where the time went". A worker can
 * now report queue wait, model latency, JSON parsing, evidence validation, card
 * writes, SQLite indexing and embedding as separate wall-clock measurements taken
 * around the real operations (never derived from the total).
 *
 * Design constraints that matter more than the numbers:
 *  - one append-only JSONL per job under `reports/performance/`, locked so parallel
 *    workers cannot interleave partial lines;
 *  - an in-memory aggregate so the panel polls a snapshot instead of re-scanning
 *    every JSONL on each refresh (spec §6.5);
 *  - privacy by whitelist: identifiers, timings, counters, fingerprints only;
 *  - telemetry failure never fails the chapter: it is recorded as a warning.
 *
 * @module humanities-kb/lib/learn/perf-trace
 */

import path from 'node:path'

import { appendJsonl, ensureDir, readJson, readText, writeAtomic } from '../core/fsx.js'
import { layout } from '../core/paths.js'

export const TRACE_SCHEMA_VERSION = 1

/** Stage fields, in the order the pipeline runs them. */
export const STAGE_FIELDS = Object.freeze([
  'queue_wait_ms',
  'claim_ms',
  'llm_latency_ms',
  'json_parse_ms',
  'evidence_validation_ms',
  'card_validation_ms',
  'staging_write_ms',
  'card_file_write_ms',
  'sqlite_index_ms',
  'embedding_ms',
  'progress_commit_ms',
])

/** Fields copied from a chapter event into the aggregate. Privacy is this list. */
const COUNTER_FIELDS = Object.freeze([
  'llm_request_count',
  'llm_attempts',
  'retry_count',
  'rate_limit_count',
  'card_count',
  'evidence_verified',
  'evidence_rejected',
])

/** In-process registry: the panel shares this process with the runner. */
const TRACES = new Map()

export function traceDir(root) {
  return path.join(layout(root).root, 'reports', 'performance')
}

export function traceFile(root, jobId) {
  return path.join(traceDir(root), `learning-${jobId}.jsonl`)
}

export function summaryFile(root, jobId) {
  return path.join(traceDir(root), `learning-${jobId}.summary.json`)
}

function nowMs() {
  return Date.now()
}

function percentile(samples, p) {
  if (!Array.isArray(samples) || samples.length === 0) return null
  const sorted = [...samples].sort((a, b) => a - b)
  const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[rank]
}

/**
 * Create the per-job trace.
 *
 * @param {object} input `{ root, jobId, kbId, provider, model, maxWorkers }`.
 * @returns {Promise<object>} trace handle: `record`, `setWorkers`, `snapshot`, `finish`.
 */
export async function createJobTrace(input) {
  const root = input.root
  const jobId = String(input.jobId)
  await ensureDir(traceDir(root)).catch(() => {})
  const started = nowMs()
  const state = {
    root,
    job_id: jobId,
    kb_id: input.kbId ?? null,
    schema_version: TRACE_SCHEMA_VERSION,
    provider: input.provider ?? null,
    model: input.model ?? null,
    started_at: new Date(started).toISOString(),
    finished_at: null,
    status: 'running',
    counters: {
      chapters_total: 0,
      claimed: 0,
      committed: 0,
      failed: 0,
      skipped: 0,
      cancelled: 0,
      already_learned: 0,
      dedupe_before_llm: 0,
      dedupe_after_claim: 0,
      // Claim outcomes that are not "no work": kept separately on purpose.
      claim_blocked: 0,
      claim_no_eligible: 0,
      claim_wait_budget_exhausted: 0,
    },
    totals: Object.fromEntries(COUNTER_FIELDS.map(field => [field, 0])),
    token_samples: { input_tokens: 0, output_tokens: 0, input_seen: 0, output_seen: 0 },
    stages: Object.fromEntries(STAGE_FIELDS.map(field => [field, []])),
    workers: {
      configured: Number.isSafeInteger(input.maxWorkers) ? input.maxWorkers : 1,
      active: 0,
      max_observed: 0,
      weighted: 0,
      seconds: 0,
      last_sample_at: nowMs(),
    },
    batches: { count: 0, cards: 0, flushes: 0 },
    embedding: { new: 0, cached: 0, failed_pending: 0 },
    telemetry: { errors: 0, last_error: null },
  }

  const sampleWorkers = () => {
    const at = nowMs()
    const dt = Math.max(0, at - state.workers.last_sample_at) / 1000
    state.workers.weighted += state.workers.active * dt
    state.workers.seconds += dt
    state.workers.last_sample_at = at
  }

  const trace = {
    job_id: jobId,
    get path() {
      return traceFile(root, jobId)
    },
    async record(event) {
      try {
        const enriched = normalizeEvent(state, event)
        if (enriched === undefined) return undefined
        applyEvent(state, enriched)
        await appendJsonl(traceFile(root, jobId), enriched)
        return enriched
      } catch (error) {
        // Telemetry must never take a chapter down; keep counting in memory.
        state.telemetry.errors += 1
        state.telemetry.last_error = String(error?.message ?? error).slice(0, 200)
        return undefined
      }
    },
    setWorkers(active) {
      sampleWorkers()
      const value = Number.isFinite(active) ? Math.max(0, Math.floor(active)) : 0
      state.workers.active = value
      if (value > state.workers.max_observed) state.workers.max_observed = value
    },
    snapshot() {
      return snapshotOf(state)
    },
    async finish(patch = {}) {
      sampleWorkers()
      state.status = patch.status ?? 'completed'
      state.finished_at = new Date().toISOString()
      state.telemetry = { ...state.telemetry, ...(patch.telemetry ?? {}) }
      const summary = snapshotOf(state)
      try {
        await writeAtomic(summaryFile(root, jobId), JSON.stringify(summary, null, 2))
      } catch (error) {
        state.telemetry.errors += 1
        state.telemetry.last_error = String(error?.message ?? error).slice(0, 200)
      }
      TRACES.set(jobId, state)
      return summary
    },
  }
  TRACES.set(jobId, state)
  return trace
}

/** Keep only whitelisted, privacy-safe fields; drop anything else the caller sent. */
function normalizeEvent(state, event) {
  if (event === undefined || event === null) return undefined
  const kind = String(event.kind ?? 'chapter')
  if (kind === 'batch') {
    return {
      schema_version: TRACE_SCHEMA_VERSION,
      kind: 'batch',
      job_id: state.job_id,
      kb_id: state.kb_id,
      at: new Date().toISOString(),
      batch_id: event.batch_id === undefined ? null : String(event.batch_id),
      cards: Number.isFinite(event.cards) ? event.cards : 0,
      chapters: Number.isFinite(event.chapters) ? event.chapters : 0,
      duration_ms: Number.isFinite(event.duration_ms) ? event.duration_ms : 0,
      flush_reason: event.flush_reason === undefined ? null : String(event.flush_reason),
    }
  }
  if (kind === 'embedding') {
    return {
      schema_version: TRACE_SCHEMA_VERSION,
      kind: 'embedding',
      job_id: state.job_id,
      kb_id: state.kb_id,
      at: new Date().toISOString(),
      new: Number.isFinite(event.new) ? event.new : 0,
      cached: Number.isFinite(event.cached) ? event.cached : 0,
      failed_pending: Number.isFinite(event.failed_pending) ? event.failed_pending : 0,
      duration_ms: Number.isFinite(event.duration_ms) ? event.duration_ms : 0,
      reason: event.reason === undefined ? null : String(event.reason).slice(0, 120),
    }
  }
  if (kind === 'lease') {
    return {
      schema_version: TRACE_SCHEMA_VERSION,
      kind: 'lease',
      job_id: state.job_id,
      kb_id: state.kb_id,
      at: new Date().toISOString(),
      chapter_id: event.chapter_id === undefined ? null : String(event.chapter_id),
      worker_id: event.worker_id === undefined ? null : String(event.worker_id),
      action: event.action === undefined ? null : String(event.action),
      outcome: event.outcome === undefined ? null : String(event.outcome),
      duration_ms: Number.isFinite(event.duration_ms) ? event.duration_ms : 0,
      // Per-candidate rejection reasons. Identifiers and short reason codes only —
      // this is what made the historical "claim=0" incidents unanswerable.
      tried: Array.isArray(event.tried)
        ? event.tried.slice(0, 20).map(entry => ({
          chapter_id: entry?.chapter_id === undefined ? null : String(entry.chapter_id),
          reason: entry?.reason === undefined ? null : String(entry.reason).slice(0, 60),
        }))
        : [],
    }
  }
  const record = {
    schema_version: TRACE_SCHEMA_VERSION,
    kind: 'chapter',
    job_id: state.job_id,
    kb_id: state.kb_id,
    at: new Date().toISOString(),
    book_id: event.book_id === undefined ? null : String(event.book_id),
    chapter_id: event.chapter_id === undefined ? null : String(event.chapter_id),
    lease_id: event.lease_id === undefined ? null : String(event.lease_id),
    worker_id: event.worker_id === undefined ? null : String(event.worker_id),
    provider: event.provider === undefined ? state.provider : String(event.provider),
    model: event.model === undefined ? state.model : String(event.model),
    input_fingerprint: event.input_fingerprint === undefined ? null : String(event.input_fingerprint),
    outcome: event.outcome === undefined ? 'failed' : String(event.outcome),
    reason: event.reason === undefined ? null : String(event.reason).slice(0, 200),
    dedupe_before_llm: event.dedupe_before_llm === true,
    dedupe_after_claim: event.dedupe_after_claim === true,
  }
  for (const field of STAGE_FIELDS) {
    record[field] = Number.isFinite(event[field]) ? Math.max(0, event[field]) : 0
  }
  // Which stages actually ran. A skipped chapter has zero timings because nothing
  // ran, not because the stage took 0 ms; including those zeros would drag every
  // percentile toward zero.
  record.stage_present = STAGE_FIELDS.filter(field => Number.isFinite(event[field]))
  for (const field of COUNTER_FIELDS) {
    if (field === 'llm_attempts') continue
    record[field] = Number.isFinite(event[field]) ? Math.max(0, event[field]) : 0
  }
  record.llm_attempts = Number.isFinite(event.llm_attempts) ? Math.max(0, event.llm_attempts) : record.llm_request_count
  // Token counts: null means "provider did not return usage" — never estimated.
  record.input_tokens = Number.isFinite(event.input_tokens) ? Math.max(0, event.input_tokens) : null
  record.output_tokens = Number.isFinite(event.output_tokens) ? Math.max(0, event.output_tokens) : null
  record.total_duration_ms = Number.isFinite(event.total_duration_ms) ? Math.max(0, event.total_duration_ms) : 0
  return record
}

function applyEvent(state, event) {
  if (event.kind === 'batch') {
    state.batches.count += 1
    state.batches.cards += event.cards
    if (event.flush_reason === 'last-worker' || event.flush_reason === 'shutdown' || event.flush_reason === 'cancel') {
      state.batches.flushes += 1
    }
    return
  }
  if (event.kind === 'embedding') {
    state.embedding.new += event.new
    state.embedding.cached += event.cached
    state.embedding.failed_pending += event.failed_pending
    return
  }
  if (event.kind === 'lease') {
    // `claimed` used to be declared but never incremented, so the panel's "claim"
    // number was always 0 — the reason "running + claim=0" could be reported for a
    // healthy job. It is now derived from the real claim event.
    if (event.action === 'claim_acquired' || event.outcome === 'claimed') state.counters.claimed += 1
    if (event.action === 'claim_blocked' || event.action === 'claim_rejected') {
      state.counters.claim_blocked = (state.counters.claim_blocked ?? 0) + 1
      state.claim_blocked_by_code = state.claim_blocked_by_code ?? {}
      const code = String(event.outcome ?? 'unknown')
      state.claim_blocked_by_code[code] = (state.claim_blocked_by_code[code] ?? 0) + 1
    }
    if (event.action === 'claim_no_eligible') state.counters.claim_no_eligible = (state.counters.claim_no_eligible ?? 0) + 1
    if (event.action === 'claim_wait_budget_exhausted') state.counters.claim_wait_budget_exhausted = (state.counters.claim_wait_budget_exhausted ?? 0) + 1
    return
  }
  state.counters.chapters_total += 1
  if (event.outcome === 'committed' || event.outcome === 'saved_with_problems') state.counters.committed += 1
  else if (event.outcome === 'failed') state.counters.failed += 1
  else if (event.outcome === 'skipped') state.counters.skipped += 1
  else if (event.outcome === 'cancelled') state.counters.cancelled += 1
  else if (event.outcome === 'already_learned') state.counters.already_learned += 1
  if (event.dedupe_before_llm === true) state.counters.dedupe_before_llm += 1
  if (event.dedupe_after_claim === true) state.counters.dedupe_after_claim += 1
  for (const field of COUNTER_FIELDS) state.totals[field] += event[field] ?? 0
  if (Number.isFinite(event.input_tokens)) {
    state.token_samples.input_tokens += event.input_tokens
    state.token_samples.input_seen += 1
  }
  if (Number.isFinite(event.output_tokens)) {
    state.token_samples.output_tokens += event.output_tokens
    state.token_samples.output_seen += 1
  }
  const present = Array.isArray(event.stage_present) ? event.stage_present : STAGE_FIELDS
  for (const field of STAGE_FIELDS) {
    if (present.includes(field)) state.stages[field].push(event[field] ?? 0)
  }
}

function stageSummary(samples) {
  if (samples.length === 0) return { count: 0, total: 0, avg: null, p50: null, p95: null }
  const total = samples.reduce((sum, value) => sum + value, 0)
  return {
    count: samples.length,
    total,
    avg: Math.round(total / samples.length),
    p50: percentile(samples, 50),
    p95: percentile(samples, 95),
  }
}

function snapshotOf(state) {
  const elapsedMs = nowMs() - Date.parse(state.started_at)
  const minutes = Math.max(elapsedMs / 60000, 0.0001)
  const averageWorkers = state.workers.seconds > 0 ? state.workers.weighted / state.workers.seconds : 0
  return {
    schema_version: TRACE_SCHEMA_VERSION,
    job_id: state.job_id,
    kb_id: state.kb_id,
    status: state.status,
    provider: state.provider,
    model: state.model,
    started_at: state.started_at,
    finished_at: state.finished_at,
    wall_clock_duration_ms: elapsedMs,
    throughput_chapters_per_minute: Number((state.counters.committed / minutes).toFixed(2)),
    ...state.counters,
    total_llm_requests: state.totals.llm_request_count,
    total_llm_attempts: state.totals.llm_attempts,
    total_input_tokens: state.token_samples.input_seen === 0 ? null : state.token_samples.input_tokens,
    total_output_tokens: state.token_samples.output_seen === 0 ? null : state.token_samples.output_tokens,
    total_retry_count: state.totals.retry_count,
    total_rate_limit_count: state.totals.rate_limit_count,
    total_card_count: state.totals.card_count,
    total_evidence_verified: state.totals.evidence_verified,
    total_evidence_rejected: state.totals.evidence_rejected,
    // Job-level worker aggregates (spec §6.3) plus the nested view used by the panel.
    max_workers_configured: state.workers.configured,
    max_workers_observed: state.workers.max_observed,
    average_active_workers: Number(averageWorkers.toFixed(2)),
    claimed_chapters: state.counters.claimed,
    committed_chapters: state.counters.committed,
    stages: Object.fromEntries(STAGE_FIELDS.map(field => [field, stageSummary(state.stages[field])])),
    workers: {
      configured: state.workers.configured,
      active: state.workers.active,
      max_observed: state.workers.max_observed,
      average_active: Number(averageWorkers.toFixed(2)),
      // Spec §6.3 aliases: the same numbers under the names the job summary uses.
      max_workers_configured: state.workers.configured,
      max_workers_observed: state.workers.max_observed,
      average_active_workers: Number(averageWorkers.toFixed(2)),
    },
    batches: { ...state.batches, average_size: state.batches.count === 0 ? 0 : Number((state.batches.cards / state.batches.count).toFixed(1)) },
    embedding: { ...state.embedding },
    telemetry: { ...state.telemetry },
  }
}

/** Snapshot from the in-process registry (panel fast path). */
export function liveTrace(jobId) {
  const state = TRACES.get(String(jobId))
  return state === undefined ? undefined : snapshotOf(state)
}

/** The newest live trace, for `/api/status`. */
export function latestLiveTrace() {
  let newest = null
  for (const state of TRACES.values()) {
    if (newest === null || Date.parse(state.started_at) > Date.parse(newest.started_at)) newest = state
  }
  return newest === null ? null : snapshotOf(newest)
}

/** Read every event of a job (paged by caller). */
export async function readTraceEvents(root, jobId) {
  const text = await readText(traceFile(root, jobId))
  if (text === undefined || text.trim() === '') return []
  const events = []
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '') continue
    try {
      events.push(JSON.parse(line))
    } catch {
      // A torn last line is a crash artifact; keep the readable events.
    }
  }
  return events
}

/** Read the summary written by `finish`. */
export async function readTraceSummary(root, jobId) {
  return readJson(summaryFile(root, jobId)).catch(() => undefined)
}

/** Drop a finished trace from the registry (test hygiene / long-running host). */
export function forgetTrace(jobId) {
  return TRACES.delete(String(jobId))
}
