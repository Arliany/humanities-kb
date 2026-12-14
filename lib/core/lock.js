/**
 * Per-resource write serialisation.
 *
 * A model may issue several tool calls in one step, and the executor is allowed to
 * run them concurrently. Any tool that does read → modify → write on a shared
 * JSON/JSONL file would then lose one of the writes: the last writer wins with a
 * stale read. This is a real, observed failure (two genealogy edges added in
 * parallel produced one persisted edge), so the write path is serialised per file.
 *
 * The lock is in-process only. Two host processes sharing one knowledge base are
 * arbitrated by `.hkb-writer.lock` (`lib/core/process-lock.js`), which is a
 * *process ownership* lock and must not be taken per page or per chapter.
 *
 * ## Contract (v2.1)
 *
 * - **Exactly-once release.** A granted lock is released in a `finally`, whatever
 *   the critical section does (throw, reject, abort). Releasing is the only way a
 *   queued waiter can starve, so a failure to release is recorded as its own event
 *   instead of being swallowed.
 * - **A rejected holder never poisons the queue.** The queue is an explicit FIFO,
 *   not a promise chain: the next waiter is granted by `release()` itself.
 * - **Fair (FIFO) per key.** A high-frequency writer cannot jump ahead of an older
 *   waiter, so OCR page checkpoints cannot starve a chapter commit.
 * - **Bounded wait.** `timeoutMs` and `signal` let a caller stop waiting without
 *   ever revoking a live holder's lock. There is no "steal the lock" path.
 * - **Reentrancy is detected, not guessed.** `AsyncLocalStorage` carries the keys a
 *   task already holds; asking for one of them again fails fast with
 *   `LOCK_REENTRANT` instead of waiting for itself forever.
 * - **Idle keys are dropped.** An entry disappears once it has no holder and no
 *   waiters, so a long-lived host does not accumulate one entry per chapter/page.
 * - **Observable.** Wait/hold samples, queue depth, owners and wait reasons are
 *   exposed to the panel, so "the job is just slow" becomes "waiting 12 s for
 *   `sources/bk_x/text/ch07.txt` held by OCR job ocr_…".
 *
 * @module humanities-kb/lib/core/lock
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import path from 'node:path'

/** Wait thresholds, in ms. Configurable so tests do not sleep for 30 s. */
export const LOCK_THRESHOLDS = { warnMs: 2000, blockedMs: 10000, stalledMs: 30000 }

const SAMPLE_LIMIT = 5000

/** Monotonic token counter (identifies one hold, never an acquisition count). */
let tokenSeq = 0

/** One entry per key that is held or has waiters. */
const entries = new Map()

/** Keys held by the current async task (reentrancy detection). */
const HELD = new AsyncLocalStorage()

const stats = {
  acquisitions: 0,
  releases: 0,
  wait_timeouts: 0,
  wait_aborts: 0,
  reentrant_blocked: 0,
  release_errors: 0,
  max_queue_depth: 0,
  max_keys: 0,
  wait_samples: [],
  hold_samples: [],
  by_kind: new Map(),
}

const listeners = new Set()
const events = []
const EVENT_LIMIT = 500

/** Error with a stable `code` so callers can branch instead of string-matching. */
export class LockError extends Error {
  constructor(code, message, extra = {}) {
    super(message)
    this.name = 'LockError'
    this.code = code
    Object.assign(this, extra)
  }
}

function nowMs() {
  return Date.now()
}

/** Coarse resource kind derived from the key's path, for aggregate metrics only. */
export function lockKindOf(key) {
  const value = String(key ?? '')
  const markers = [
    ['/learning-state/leases/', 'claim_lock'],
    ['/learning-state/jobs/', 'job_json'],
    ['/learning-state/ocr-jobs/', 'ocr_job_json'],
    ['/learning-state/outbox/', 'outbox'],
    ['/page-state/', 'page_state'],
    ['/chapter-map.json', 'chapter_map'],
    ['/sources/', 'chapter_text'],
    ['/knowledge/', 'knowledge_file'],
    ['/indexes/', 'index_file'],
    ['/reports/', 'report_file'],
  ]
  for (const [marker, kind] of markers) {
    if (value.includes(marker)) return kind
  }
  return 'file'
}

function emit(event) {
  const record = { at: new Date().toISOString(), ...event }
  events.push(record)
  if (events.length > EVENT_LIMIT) events.shift()
  for (const listener of listeners) {
    try {
      listener(record)
    } catch {
      // A diagnostic listener must never break a critical section.
    }
  }
}

/** Subscribe to lock lifecycle events. Returns an unsubscribe function. */
export function subscribeLockEvents(listener) {
  if (typeof listener !== 'function') return () => {}
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** Recent lock events (bounded ring). Diagnostics only. */
export function recentLockEvents(limit = 100) {
  const size = Number.isSafeInteger(limit) ? Math.max(1, Math.min(EVENT_LIMIT, limit)) : 100
  return events.slice(-size)
}

/** Override wait thresholds (tests shorten them; production keeps the defaults). */
export function configureLockThresholds(options = {}) {
  for (const field of ['warnMs', 'blockedMs', 'stalledMs']) {
    if (Number.isFinite(options[field]) && options[field] > 0) LOCK_THRESHOLDS[field] = options[field]
  }
  return { ...LOCK_THRESHOLDS }
}

function pushSample(list, value) {
  list.push(value)
  if (list.length > SAMPLE_LIMIT) list.shift()
}

function percentile(samples, p) {
  if (samples.length === 0) return null
  const sorted = [...samples].sort((a, b) => a - b)
  const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[rank]
}

function distribution(samples) {
  if (samples.length === 0) return { count: 0, p50: null, p95: null, max: null }
  let max = 0
  for (const value of samples) if (value > max) max = value
  return { count: samples.length, p50: percentile(samples, 50), p95: percentile(samples, 95), max }
}

function kindStats(kind) {
  let bucket = stats.by_kind.get(kind)
  if (bucket === undefined) {
    bucket = { acquisitions: 0, wait_samples: [], hold_samples: [], wait_timeouts: 0, wait_aborts: 0, max_queue_depth: 0 }
    stats.by_kind.set(kind, bucket)
  }
  return bucket
}

function entryFor(key) {
  let entry = entries.get(key)
  if (entry === undefined) {
    entry = { key, kind: lockKindOf(key), holder: null, queue: [], createdAt: nowMs() }
    entries.set(key, entry)
    if (entries.size > stats.max_keys) stats.max_keys = entries.size
  }
  return entry
}

function describeOwner(owner) {
  if (owner === undefined || owner === null) return null
  if (typeof owner === 'string') return { type: owner, id: null }
  return { type: owner.type === undefined ? 'unknown' : String(owner.type), id: owner.id === undefined ? null : String(owner.id) }
}

function clearWaiterTimers(waiter) {
  for (const timer of waiter.timers) clearTimeout(timer)
  waiter.timers = []
}

function removeWaiter(entry, waiter) {
  const at = entry.queue.indexOf(waiter)
  if (at === -1) return false
  entry.queue.splice(at, 1)
  return true
}

function dropIfIdle(entry) {
  if (entry.holder !== null || entry.queue.length > 0) return
  entries.delete(entry.key)
}

/**
 * Grant the next waiter, if any. Called synchronously by `release()` so the queue
 * cannot keep a slot that nobody releases.
 */
function grantNext(entry) {
  while (entry.queue.length > 0) {
    const waiter = entry.queue.shift()
    clearWaiterTimers(waiter)
    if (waiter.settled === true) continue
    waiter.granted = true
    if (waiter.timer !== null) clearTimeout(waiter.timer)
    if (waiter.onAbort !== null) {
      try { waiter.signal?.removeEventListener('abort', waiter.onAbort) } catch { /* ignore */ }
    }
    const waitMs = nowMs() - waiter.enqueuedAt
    pushSample(stats.wait_samples, waitMs)
    pushSample(kindStats(entry.kind).wait_samples, waitMs)
    emit({ type: 'lock_acquired', key: entry.key, kind: entry.kind, wait_ms: waitMs, owner: waiter.owner, waiter_id: waiter.id })
    // The outer promise is resolved by the body's completion, not by the grant.
    runHolder(entry, waiter).then(
      value => waiter.settleOuter(value, null),
      error => waiter.settleOuter(null, error ?? new Error('lock body failed')),
    )
    return
  }
  entry.holder = null
  dropIfIdle(entry)
}

/**
 * Run one critical section while owning the entry.
 *
 * `release` happens in `finally` — the only place it may happen — and a throwing
 * critical section still hands the lock to the next waiter.
 */
async function runHolder(entry, waiter) {
  // Token uses its own counter: it identifies one hold, not one acquisition (using the
  // acquisition counter here made `acquisitions` and `releases` disagree by 2×).
  const token = `${process.pid}-${++tokenSeq}-${Math.random().toString(36).slice(2, 8)}`
  const hold = { key: entry.key, kind: entry.kind, token, owner: waiter.owner, label: waiter.label, startedAt: nowMs() }
  entry.holder = hold
  stats.acquisitions += 1
  kindStats(entry.kind).acquisitions += 1
  // Batch acquisition needs "granted" as a signal, not "body finished".
  if (typeof waiter.onAcquire === 'function') {
    try { waiter.onAcquire(token) } catch { /* a listener must not break the lock */ }
  }
  const previous = HELD.getStore()
  const keys = new Set(previous?.keys ?? [])
  keys.add(entry.key)
  const store = { keys, token }
  try {
    return await HELD.run(store, waiter.fn)
  } finally {
    const holdMs = nowMs() - hold.startedAt
    pushSample(stats.hold_samples, holdMs)
    pushSample(kindStats(entry.kind).hold_samples, holdMs)
    if (entry.holder !== hold) {
      // Someone else released or replaced the holder: a bug, and one that would let
      // two writers in. Record it loudly instead of pretending it worked.
      stats.release_errors += 1
      emit({ type: 'lock_release_mismatch', key: entry.key, kind: entry.kind, label: hold.label })
    } else {
      stats.releases += 1
      emit({ type: 'lock_released', key: entry.key, kind: entry.kind, hold_ms: holdMs, owner: hold.owner, label: hold.label })
      grantNext(entry)
      dropIfIdle(entry)
    }
  }
}

function scheduleWaiterThresholds(entry, waiter) {
  const stages = [
    ['warn', LOCK_THRESHOLDS.warnMs],
    ['blocked', LOCK_THRESHOLDS.blockedMs],
    ['stalled', LOCK_THRESHOLDS.stalledMs],
  ]
  for (const [stage, threshold] of stages) {
    if (!Number.isFinite(threshold) || threshold <= 0) continue
    const delay = Math.max(0, waiter.enqueuedAt + threshold - nowMs())
    const timer = setTimeout(() => {
      if (waiter.done === true || entry.queue.includes(waiter) !== true) return
      const holder = entry.holder
      emit({
        type: 'lock_wait_stage',
        stage,
        key: entry.key,
        kind: entry.kind,
        waited_ms: nowMs() - waiter.enqueuedAt,
        threshold_ms: threshold,
        owner: holder?.owner ?? null,
        holder_label: holder?.label ?? null,
        queue_depth: entry.queue.length,
        waiter_owner: waiter.owner,
      })
    }, delay)
    timer.unref?.()
    waiter.timers.push(timer)
  }
}

/**
 * Run `fn` exclusively for one key, preserving call order (FIFO).
 *
 * @param {string} key lock key (usually the absolute file path).
 * @param {() => Promise<T>} fn critical section.
 * @param {object} [options] `{ signal, timeoutMs, owner, label, reentrancy }`.
 *   `owner` is `{ type, id }` and is surfaced by the panel when a wait is reported.
 *   `reentrancy: 'allow'` runs the body without re-queuing (only for a caller that
 *   can prove it already owns the key, e.g. a batch commit that held it explicitly).
 * @returns {Promise<T>}
 * @template T
 */
export async function withFileLock(key, fn, options = {}) {
  const lockKey = String(key)
  if (typeof fn !== 'function') throw new LockError('LOCK_BAD_CALL', 'withFileLock(key, fn) requires a function')
  const owner = describeOwner(options.owner)
  const label = options.label === undefined ? null : String(options.label).slice(0, 120)
  const reentrancy = options.reentrancy === 'allow' ? 'allow' : 'error'

  const held = HELD.getStore()
  if (held !== undefined && held.keys.has(lockKey)) {
    if (reentrancy === 'allow') return fn()
    stats.reentrant_blocked += 1
    emit({ type: 'lock_reentrant_blocked', key: lockKey, kind: lockKindOf(lockKey), owner, label })
    throw new LockError('LOCK_REENTRANT', `lock already held by this call chain: ${lockKey}`, { key: lockKey })
  }

  const signal = options.signal
  if (signal?.aborted === true) throw new LockError('LOCK_WAIT_ABORTED', 'aborted before waiting for the lock', { key: lockKey })
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? Math.floor(options.timeoutMs) : null

  const entry = entryFor(lockKey)
  const onAcquire = typeof options.onAcquire === 'function' ? options.onAcquire : null

  // Free lock: take it without queueing (no wait sample, no timers).
  if (entry.holder === null && entry.queue.length === 0) {
    return runHolder(entry, { fn, owner, label, onAcquire, enqueuedAt: nowMs(), timers: [], id: 'immediate' })
  }

  return new Promise((resolve, reject) => {
    const waiter = {
      id: `w_${stats.acquisitions + stats.wait_aborts + stats.wait_timeouts + entry.queue.length + 1}`,
      fn,
      owner,
      label,
      onAcquire,
      signal,
      granted: false,
      settled: false,
      enqueuedAt: nowMs(),
      timers: [],
      onAbort: null,
      timer: null,
    }
    /** Resolve/reject the caller exactly once and stop being a queue member. */
    const settleOuter = (value, error) => {
      if (waiter.settled === true) return
      waiter.settled = true
      clearWaiterTimers(waiter)
      if (waiter.timer !== null) clearTimeout(waiter.timer)
      if (waiter.onAbort !== null) {
        try { signal?.removeEventListener('abort', waiter.onAbort) } catch { /* ignore */ }
      }
      if (waiter.granted !== true) {
        removeWaiter(entry, waiter)
        dropIfIdle(entry)
      }
      if (error !== null && error !== undefined) reject(error)
      else resolve(value)
    }
    waiter.settleOuter = settleOuter

    if (timeoutMs !== null) {
      waiter.timer = setTimeout(() => {
        if (waiter.granted === true || waiter.settled === true) return
        stats.wait_timeouts += 1
        kindStats(entry.kind).wait_timeouts += 1
        emit({ type: 'lock_wait_timeout', key: entry.key, kind: entry.kind, waited_ms: nowMs() - waiter.enqueuedAt, timeout_ms: timeoutMs, owner: entry.holder?.owner ?? null })
        settleOuter(null, new LockError('LOCK_WAIT_TIMEOUT', `timed out after ${timeoutMs} ms waiting for ${entry.key}`, { key: entry.key, waited_ms: nowMs() - waiter.enqueuedAt }))
      }, timeoutMs)
      // Deliberately *not* unref'd: this timer is the only thing that will settle the
      // wait. Unref'ing it lets the process exit with the caller still awaiting.
    }
    if (signal !== undefined) {
      waiter.onAbort = () => {
        if (waiter.granted === true || waiter.settled === true) return
        stats.wait_aborts += 1
        kindStats(entry.kind).wait_aborts += 1
        emit({ type: 'lock_wait_aborted', key: entry.key, kind: entry.kind, waited_ms: nowMs() - waiter.enqueuedAt })
        settleOuter(null, new LockError('LOCK_WAIT_ABORTED', `cancelled while waiting for ${entry.key}`, { key: entry.key }))
      }
      try { signal.addEventListener('abort', waiter.onAbort, { once: true }) } catch { /* ignore */ }
    }

    entry.queue.push(waiter)
    if (entry.queue.length > stats.max_queue_depth) stats.max_queue_depth = entry.queue.length
    if (entry.queue.length > kindStats(entry.kind).max_queue_depth) kindStats(entry.kind).max_queue_depth = entry.queue.length
    emit({
      type: 'lock_wait_started',
      key: entry.key,
      kind: entry.kind,
      queue_depth: entry.queue.length,
      owner: entry.holder?.owner ?? null,
      holder_label: entry.holder?.label ?? null,
      holder_hold_ms: entry.holder === null ? null : nowMs() - entry.holder.startedAt,
      waiter_owner: owner,
    })
    scheduleWaiterThresholds(entry, waiter)
  })
}

/**
 * Acquire several keys and run `fn` while holding all of them.
 *
 * Keys are sorted before acquisition and released in reverse order, so two callers
 * that touch overlapping resources cannot deadlock on opposite order.
 *
 * @param {string[]} keys lock keys.
 * @param {() => Promise<T>} fn critical section.
 * @param {object} [options] same as {@link withFileLock}.
 */
export async function withFileLocks(keys, fn, options = {}) {
  const unique = [...new Set((Array.isArray(keys) ? keys : []).map(String))].sort()
  if (unique.length === 0) return fn()
  if (unique.length === 1) return withFileLock(unique[0], fn, options)
  const handles = []
  try {
    for (const key of unique) {
      let releaseGate
      const gate = new Promise(resolve => { releaseGate = resolve })
      let onAcquire
      const started = new Promise(resolve => { onAcquire = resolve })
      const done = withFileLock(key, () => gate, { ...options, onAcquire })
      done.catch(() => {}) // a failed acquisition is reported through `started`
      handles.push({ key, started, release: releaseGate, done })
      // Sequential on purpose: a stable order is the whole point.
      // eslint-disable-next-line no-await-in-loop
      await started
    }
    // The body runs with every key registered, so an inner lock of the same key is
    // refused instead of silently waiting for itself.
    return await HELD.run({ keys: new Set(unique), token: 'batch' }, fn)
  } finally {
    for (const handle of handles.reverse()) {
      handle.release()
      // eslint-disable-next-line no-await-in-loop
      await handle.done.catch(() => {})
    }
  }
}

/**
 * Current number of tracked keys (diagnostics only; kept for backwards compatibility).
 */
export function lockCount() {
  return entries.size
}

/**
 * Full diagnostic snapshot: active keys, waiters, aggregate wait/hold distributions.
 * Never includes file contents or prompts — keys are the only path-like value.
 */
export function lockStats(options = {}) {
  const now = nowMs()
  const includeKeys = options.includeKeys === true
  const waiters = []
  const holders = []
  let waitingKeys = 0
  let activeKeys = 0
  for (const entry of entries.values()) {
    if (entry.holder !== null) {
      activeKeys += 1
      holders.push({
        key: includeKeys ? entry.key : null,
        kind: entry.kind,
        owner: entry.holder.owner,
        label: entry.holder.label,
        hold_ms: now - entry.holder.startedAt,
      })
    }
    if (entry.queue.length > 0) {
      waitingKeys += 1
      for (const waiter of entry.queue) {
        waiters.push({
          key: includeKeys ? entry.key : null,
          kind: entry.kind,
          waited_ms: now - waiter.enqueuedAt,
          waiter_owner: waiter.owner,
          holder_owner: entry.holder?.owner ?? null,
          holder_label: entry.holder?.label ?? null,
          queue_depth: entry.queue.length,
        })
      }
    }
  }
  const longest = waiters.reduce((max, waiter) => (max === null || waiter.waited_ms > max.waited_ms ? waiter : max), null)
  return {
    active_keys: activeKeys,
    waiting_keys: waitingKeys,
    idle_keys: Math.max(0, entries.size - activeKeys - waitingKeys),
    total_keys: entries.size,
    waiters: waiters.length,
    max_queue_depth_observed: stats.max_queue_depth,
    max_keys_observed: stats.max_keys,
    acquisitions: stats.acquisitions,
    releases: stats.releases,
    wait_timeouts: stats.wait_timeouts,
    wait_aborts: stats.wait_aborts,
    reentrant_blocked: stats.reentrant_blocked,
    release_errors: stats.release_errors,
    wait_ms: distribution(stats.wait_samples),
    hold_ms: distribution(stats.hold_samples),
    longest_wait: longest === null ? null : { kind: longest.kind, waited_ms: longest.waited_ms, waiter_owner: longest.waiter_owner, holder_owner: longest.holder_owner },
    holders: holders.sort((a, b) => b.hold_ms - a.hold_ms).slice(0, 20),
    thresholds: { ...LOCK_THRESHOLDS },
  }
}

/** Per-resource-kind distributions (claimed locks, chapter text, index writer, …). */
export function lockStatsByKind() {
  const out = {}
  for (const [kind, bucket] of stats.by_kind.entries()) {
    out[kind] = {
      acquisitions: bucket.acquisitions,
      wait_ms: distribution(bucket.wait_samples),
      hold_ms: distribution(bucket.hold_samples),
      wait_timeouts: bucket.wait_timeouts,
      wait_aborts: bucket.wait_aborts,
      max_queue_depth: bucket.max_queue_depth,
    }
  }
  return out
}

/**
 * One-line, human-readable reason for a wait. The panel shows this instead of
 * guessing which lock a job is blocked on.
 */
export function describeLockKey(key) {
  const value = String(key ?? '')
  const kind = lockKindOf(value)
  const base = path.basename(value)
  const labels = {
    claim_lock: '章节领取锁',
    chapter_text: '章节正文写入',
    job_json: '学习任务状态写入',
    ocr_job_json: 'OCR 任务状态写入',
    page_state: '页状态写入',
    chapter_map: '章节映射写入',
    outbox: '结果暂存写入',
    knowledge_file: '知识卡写入',
    index_file: '索引写入',
    report_file: '报告写入',
    file: '文件写入',
  }
  return { kind, base, label: labels[kind] ?? labels.file }
}

/** Test hygiene: drop every entry, sample and counter. */
export function resetLockManager() {
  for (const entry of entries.values()) {
    for (const waiter of entry.queue) {
      clearWaiterTimers(waiter)
      if (waiter.timer !== null) clearTimeout(waiter.timer)
    }
    entry.queue = []
    entry.holder = null
  }
  entries.clear()
  stats.acquisitions = 0
  stats.releases = 0
  stats.wait_timeouts = 0
  stats.wait_aborts = 0
  stats.reentrant_blocked = 0
  stats.release_errors = 0
  stats.max_queue_depth = 0
  stats.max_keys = 0
  stats.wait_samples = []
  stats.hold_samples = []
  stats.by_kind.clear()
  events.length = 0
}
