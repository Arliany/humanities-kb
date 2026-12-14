/**
 * Live dispatch state: "what is this background job waiting for, and since when".
 *
 * `running` on its own is not an explanation. A job can be running and legitimately
 * waiting for a chapter lease, a chapter body lock, the index writer, a provider
 * slot, or nothing at all because the library has no eligible chapter left. Before
 * this module the panel had to infer the reason from counters that were only written
 * when the job finished — so a job that never got its first claim looked identical
 * to a job with nothing to do.
 *
 * Design rules:
 *
 *  - **One producer per fact.** The coordinator and the OCR runner publish state;
 *    the panel only reads. The UI never guesses an owner or a wait reason.
 *  - **Derived, not persisted into the job schema.** Learning job records, OCR job
 *    records and page-state keep their existing fields. Dispatch state lives in
 *    `learning-state/dispatch/<job_id>.json`, so an older build of the plugin can
 *    read the knowledge base without knowing this file exists.
 *  - **Bounded writes.** Persistence is throttled (2 s) and atomic; the in-process
 *    registry is the primary source while the host is alive.
 *  - **No sensitive data.** Resource keys are sanitised to `kind:basename#hash`;
 *    prompts, chapter bodies and credentials never enter this file.
 *
 * @module humanities-kb/lib/learn/dispatch
 */

import path from 'node:path'
import { createHash } from 'node:crypto'

import { ensureDir, readJson, writeAtomic } from '../core/fsx.js'
import { layout } from '../core/paths.js'
import { describeLockKey } from '../core/lock.js'

/** Wait reasons the panel can render. */
export const DISPATCH_WAIT_REASONS = Object.freeze([
  'none',
  'file_lock',
  'chapter_lock',
  'claim_lock',
  'index_writer',
  'provider_slot',
  'no_eligible_work',
  'agent_session',
  'unknown',
])

/** Scheduling health, separate from the job's own status machine. */
export const DISPATCH_HEALTH = Object.freeze(['healthy', 'waiting', 'stalled_suspected', 'recovery_required'])

/** Claim outcomes. `no_work` is intentionally absent: it was the ambiguous one. */
export const CLAIM_OUTCOMES = Object.freeze({
  acquired: 'acquired',
  noEligibleWork: 'no_eligible_work',
  waitingForLock: 'waiting_for_lock',
  waitingForLease: 'waiting_for_lease',
  waitingForProviderSlot: 'waiting_for_provider_slot',
  cancelled: 'cancelled',
  stopped: 'stopped',
  retryableError: 'retryable_error',
  fatalError: 'fatal_error',
})

/** Thresholds for the derived health, in ms. */
export const DISPATCH_THRESHOLDS = { blockedMs: 10000, stalledMs: 30000 }

/** Live states are kept for the panel; bound the registry on a long-lived host. */
const REGISTRY_LIMIT = 40
const REGISTRY = new Map()
const PERSIST_MIN_INTERVAL_MS = 2000

function nowIso() {
  return new Date().toISOString()
}

/** Directory for dispatch snapshots (derived runtime state, safe to delete). */
export function dispatchDir(root) {
  return path.join(layout(root).root, 'learning-state', 'dispatch')
}

export function dispatchFile(root, jobId) {
  return path.join(dispatchDir(root), `${jobId}.json`)
}

/**
 * Sanitise a lock key for display: keep the resource kind and the file stem, drop
 * the knowledge-base path, and append a short hash so two chapters stay distinct.
 */
export function sanitizeResourceKey(key) {
  if (key === undefined || key === null) return null
  const raw = String(key)
  const { kind, base, label } = describeLockKey(raw)
  const hash = createHash('sha256').update(raw).digest('hex').slice(0, 8)
  return { kind, label, display: `${label}:${base}#${hash}`, hash }
}

function baseState(input) {
  const now = nowIso()
  return {
    schema_version: 1,
    job_id: String(input.jobId),
    kb_id: input.kbId ?? null,
    kind: input.kind === 'ocr' ? 'ocr' : 'learning',
    started_at: now,
    updated_at: now,
    // Claim accounting. Every field is produced by a real scheduler event.
    eligible_chapters: null,
    candidate_chapters: null,
    claim_attempts: 0,
    claim_successes: 0,
    claim_no_eligible: 0,
    claim_blocked_by_lock: 0,
    claim_waiting_for_lease: 0,
    claim_retryable_errors: 0,
    workers_configured: input.workersConfigured ?? 0,
    workers_active: 0,
    workers_waiting: 0,
    active_leases: null,
    staged_results: null,
    pending_commits: null,
    // Recency.
    last_claim_started_at: null,
    last_claim_completed_at: null,
    last_progress_at: now,
    last_progress_kind: 'started',
    // Current wait, if any.
    waiting_reason: 'none',
    waiting_resource_type: null,
    waiting_resource_key: null,
    waiting_owner_type: null,
    waiting_owner_job_id: null,
    waiting_since: null,
    // OCR-specific progress (also useful for learning: which chapter is in flight).
    phase: 'starting',
    current_book_id: null,
    current_chapter_id: null,
    current_page: null,
    pages_completed: 0,
    last_page_completed_at: null,
    diagnostic_code: null,
    notes: [],
  }
}

/**
 * Create or reuse the dispatch state for a job.
 * @param {object} input `{ jobId, kbId, kind, workersConfigured }`.
 */
export function createDispatchState(input) {
  const jobId = String(input.jobId)
  const existing = REGISTRY.get(jobId)
  if (existing !== undefined) return existing
  const state = baseState({ ...input, jobId })
  REGISTRY.set(jobId, state)
  // Map keeps insertion order, so the first key is the oldest job.
  while (REGISTRY.size > REGISTRY_LIMIT) {
    const oldest = REGISTRY.keys().next()
    if (oldest.done === true) break
    REGISTRY.delete(oldest.value)
  }
  return state
}

export function getDispatchState(jobId) {
  return REGISTRY.get(String(jobId))
}

/** Newest live state of a kind (learning or ocr), for `/api/status`. */
export function latestDispatchState(kind) {
  let newest = null
  for (const state of REGISTRY.values()) {
    if (kind !== undefined && state.kind !== kind) continue
    if (newest === null || String(state.started_at) > String(newest.started_at)) newest = state
  }
  return newest ?? null
}

export function forgetDispatchState(jobId) {
  return REGISTRY.delete(String(jobId))
}

/** Test hygiene. */
export function resetDispatchRegistry() {
  REGISTRY.clear()
}

/**
 * Merge a patch into the live state and persist (throttled).
 *
 * Counters are additive only through their dedicated helpers; a plain `update`
 * overwrites, which is what phase/page progress needs.
 *
 * @param {string} jobId job id.
 * @param {object} patch fields to merge.
 * @param {object} [options] `{ root, progress, persist }`.
 */
export function updateDispatchState(jobId, patch, options = {}) {
  const state = REGISTRY.get(String(jobId))
  if (state === undefined) return undefined
  Object.assign(state, patch, { updated_at: nowIso() })
  if (options.progress === true) {
    state.last_progress_at = nowIso()
    state.last_progress_kind = patch.last_progress_kind ?? state.last_progress_kind
  }
  if (options.root !== undefined && options.persist !== false) {
    void persistDispatchState(options.root, state).catch(() => {})
  }
  return state
}

/** Increment one claim counter and stamp the relevant timestamp. */
export function bumpClaimCounter(jobId, field, delta = 1) {
  const state = REGISTRY.get(String(jobId))
  if (state === undefined) return undefined
  if (typeof state[field] === 'number') state[field] += delta
  state.updated_at = nowIso()
  return state
}

/**
 * Record the start of a wait. Idempotent: an already-waiting job keeps its original
 * `waiting_since` (the panel shows "waiting since", not "last re-tried").
 */
export function markWaiting(jobId, input) {
  const state = REGISTRY.get(String(jobId))
  if (state === undefined) return undefined
  const sanitized = sanitizeResourceKey(input.key)
  const sameWait = state.waiting_reason === input.reason
    && state.waiting_resource_key === (sanitized?.display ?? null)
    && state.waiting_owner_job_id === (input.ownerJobId ?? null)
  if (!sameWait && state.waiting_since !== null) {
    // A different wait starts a new clock.
    state.waiting_since = null
  }
  state.waiting_reason = DISPATCH_WAIT_REASONS.includes(input.reason) ? input.reason : 'unknown'
  state.waiting_resource_type = sanitized?.kind ?? (input.resourceType ?? null)
  state.waiting_resource_key = sanitized?.display ?? null
  state.waiting_owner_type = input.ownerType ?? null
  state.waiting_owner_job_id = input.ownerJobId ?? null
  if (state.waiting_since === null) state.waiting_since = nowIso()
  state.phase = input.phase ?? state.phase
  state.updated_at = nowIso()
  return state
}

/** Clear the wait and (optionally) count the progress that ended it. */
export function markProgress(jobId, input = {}) {
  const state = REGISTRY.get(String(jobId))
  if (state === undefined) return undefined
  state.waiting_reason = 'none'
  state.waiting_resource_type = null
  state.waiting_resource_key = null
  state.waiting_owner_type = null
  state.waiting_owner_job_id = null
  state.waiting_since = null
  state.last_progress_at = nowIso()
  state.last_progress_kind = input.kind ?? 'progress'
  if (typeof input.phase === 'string') state.phase = input.phase
  if (input.diagnosticCode !== undefined) state.diagnostic_code = input.diagnosticCode
  state.updated_at = nowIso()
  return state
}

/** Wait length in ms, or null when not waiting. */
export function waitingMs(state, now = Date.now()) {
  if (state === undefined || state === null || state.waiting_since === null) return null
  const since = Date.parse(state.waiting_since)
  if (!Number.isFinite(since)) return null
  return Math.max(0, now - since)
}

/**
 * Derive scheduling health from the facts. Never cancels, never steals a lock, never
 * marks the job complete — it only says how the dispatch looks right now.
 *
 * @param {object} state dispatch state.
 * @param {object} [options] `{ now, thresholds }`.
 */
export function deriveHealth(state, options = {}) {
  if (state === undefined || state === null) {
    return { dispatch_health: 'healthy', dispatch_wait_reason: 'none', dispatch_wait_ms: null, dispatch_last_progress_at: null, dispatch_diagnostic_code: null }
  }
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  const thresholds = { ...DISPATCH_THRESHOLDS, ...(options.thresholds ?? {}) }
  const waitMs = waitingMs(state, now)
  const sinceProgress = state.last_progress_at === null ? null : Math.max(0, now - Date.parse(state.last_progress_at))
  const reason = state.waiting_reason ?? 'none'
  let health = 'healthy'
  let code = state.diagnostic_code ?? null
  if (reason === 'no_eligible_work') {
    // A library with nothing left to learn is a normal ending, not a stall — even if
    // the job has not claimed anything for a while.
    return {
      dispatch_health: 'healthy',
      dispatch_wait_reason: reason,
      dispatch_wait_ms: null,
      dispatch_last_progress_at: state.last_progress_at,
      dispatch_diagnostic_code: null,
    }
  }
  if (waitMs !== null && waitMs >= thresholds.stalledMs) {
    health = 'stalled_suspected'
    code = code ?? 'DISPATCH_STALLED'
  } else if (waitMs !== null && waitMs >= thresholds.blockedMs) {
    health = 'waiting'
    code = code ?? 'DISPATCH_BLOCKED'
  } else if (waitMs !== null) {
    health = 'waiting'
  } else if (sinceProgress !== null && sinceProgress >= thresholds.stalledMs && state.claim_attempts > 0 && state.claim_successes === 0) {
    // No explicit wait, but nothing has moved and nothing was ever claimed.
    health = 'stalled_suspected'
    code = code ?? 'DISPATCH_NO_CLAIM_PROGRESS'
  } else if (reason === 'no_eligible_work') {
    health = 'healthy'
  }
  return {
    dispatch_health: health,
    dispatch_wait_reason: reason,
    dispatch_wait_ms: waitMs,
    dispatch_last_progress_at: state.last_progress_at,
    dispatch_diagnostic_code: code,
  }
}

/** Persist one state snapshot atomically (throttled per job). */
const lastPersist = new Map()

export async function persistDispatchState(root, state, options = {}) {
  const jobId = String(state.job_id)
  const at = Date.now()
  const last = lastPersist.get(jobId) ?? 0
  if (options.force !== true && at - last < PERSIST_MIN_INTERVAL_MS) return false
  lastPersist.set(jobId, at)
  await ensureDir(dispatchDir(root))
  await writeAtomic(dispatchFile(root, jobId), JSON.stringify(state, null, 2))
  return true
}

/** Read a persisted snapshot (diagnostics after a crash / from another process). */
export async function readDispatchState(root, jobId) {
  return readJson(dispatchFile(root, String(jobId))).catch(() => undefined)
}

/**
 * The payload the panel renders. Pure read of one state plus derived health; the
 * human sentence is generated here so the API and the UI cannot disagree.
 */
export function dispatchView(state, options = {}) {
  if (state === undefined || state === null) return null
  const health = deriveHealth(state, options)
  const waitMs = health.dispatch_wait_ms
  const leaseOwner = state.waiting_owner_job_id ?? null
  const sentences = {
    none: null,
    file_lock: `正在等待${state.waiting_resource_type !== null ? '文件写入' : '文件锁'}完成，已等待 ${formatMs(waitMs)}`,
    chapter_lock: `正在等待章节正文写入完成${leaseOwner === null ? '' : `（占用：${leaseOwner}）`}，已等待 ${formatMs(waitMs)}；等待期间不会重复调用模型`,
    claim_lock: `有可学习章节，但章节领取锁正在排队，已等待 ${formatMs(waitMs)}；系统不会把任务误判为完成`,
    index_writer: `索引更新暂时繁忙，已等待 ${formatMs(waitMs)}；正文与学习结果都已保存`,
    provider_slot: `模型并发槽已满，已等待 ${formatMs(waitMs)}；不会占用其他文件锁`,
    no_eligible_work: '目前没有可学习章节：其余章节已学习、需复核、尚未完成 OCR 或不符合学习条件',
    agent_session: '正在等待会话智能体完成视觉转写；OCR 未在执行',
    unknown: `正在等待未知资源，已等待 ${formatMs(waitMs)}`,
  }
  return {
    ...health,
    dispatch_wait_since: state.waiting_since,
    dispatch_wait_sentence: sentences[state.waiting_reason] ?? sentences.unknown,
    phase: state.phase,
    eligible_chapters: state.eligible_chapters,
    candidate_chapters: state.candidate_chapters,
    claim_attempts: state.claim_attempts,
    claim_successes: state.claim_successes,
    claim_no_eligible: state.claim_no_eligible,
    claim_blocked_by_lock: state.claim_blocked_by_lock,
    claim_waiting_for_lease: state.claim_waiting_for_lease,
    claim_retryable_errors: state.claim_retryable_errors,
    workers_configured: state.workers_configured,
    workers_active: state.workers_active,
    workers_waiting: state.workers_waiting,
    active_leases: state.active_leases,
    staged_results: state.staged_results,
    pending_commits: state.pending_commits,
    last_claim_started_at: state.last_claim_started_at,
    last_claim_completed_at: state.last_claim_completed_at,
    last_progress_at: state.last_progress_at,
    last_progress_kind: state.last_progress_kind,
    waiting_resource_type: state.waiting_resource_type,
    waiting_resource_key: state.waiting_resource_key,
    waiting_owner_type: state.waiting_owner_type,
    waiting_owner_job_id: state.waiting_owner_job_id,
    current_book_id: state.current_book_id,
    current_chapter_id: state.current_chapter_id,
    current_page: state.current_page,
    pages_completed: state.pages_completed,
    last_page_completed_at: state.last_page_completed_at,
    updated_at: state.updated_at,
  }
}

function formatMs(ms) {
  if (ms === null || ms === undefined) return '未知时长'
  if (ms < 1000) return `${Math.round(ms)} 毫秒`
  if (ms < 60000) return `${(ms / 1000).toFixed(1)} 秒`
  return `${Math.floor(ms / 60000)} 分 ${Math.round((ms % 60000) / 1000)} 秒`
}

/**
 * Map a lock-wait into the dispatch vocabulary, using the resource kind of the key.
 * @param {string} key lock key.
 */
export function waitReasonForLockKey(key) {
  const { kind } = describeLockKey(key)
  if (kind === 'claim_lock') return 'claim_lock'
  if (kind === 'chapter_text' || kind === 'chapter_map') return 'chapter_lock'
  if (kind === 'index_file') return 'index_writer'
  return 'file_lock'
}
