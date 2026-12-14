/**
 * Auto-learn Coordinator: one claim gate, a bounded worker pool, one writer.
 *
 * The spec's shape, in code:
 *   - workers never choose a chapter; `nextClaim` is the only selector, and it takes
 *     a durable lease before any model request (no duplicate inference);
 *   - `maxWorkers` bounds concurrent model calls through the provider limiter;
 *   - a finished model result is written to a durable outbox before any card is
 *     touched, so an index failure or a crash never forces a second model call;
 *   - exactly one writer commits staged results, in batches (20 cards / 1 s /
 *     last worker / cancel), through `saveCardsBatch` (one index transaction).
 *
 * Recovery runs before new work: expired leases are reaped and staged results are
 * committed without calling the model again.
 *
 * @module humanities-kb/lib/learn/coordinator
 */

import { appendJsonl, readText } from '../core/fsx.js'
import { layout } from '../core/paths.js'
import { loadKb } from '../core/config.js'
import { openIndex } from '../search/index.js'
import { persistProgress } from '../learning/state.js'
import { LockError, lockStats, subscribeLockEvents } from '../core/lock.js'
import { createJobTrace } from './perf-trace.js'
import {
  assertLeaseOwner,
  claimNextChapter,
  leaseStats,
  markLease,
  reapExpiredLeases,
  releaseLease,
  renewLease,
  LEASE_DEFAULT_TTL_MS,
  LEASE_RENEW_MS,
} from './lease-store.js'
import {
  clearStaged,
  listCommitted,
  markCommitted,
  pendingRecovery,
  pruneOutbox,
  stageResult,
} from './outbox.js'
import { commitPrepared, pickPendingChapters, prepareChapter } from './worker.js'
import { saveCardsBatch } from '../knowledge/store.js'
import { createProviderLimiter } from './backpressure.js'
import { createTimeline } from './timeline.js'
import { assertSourceUnchanged, withChapterSourceLocks } from './source-version.js'
import { readJob, updateJob } from './job-store.js'
import {
  bumpClaimCounter,
  createDispatchState,
  deriveHealth,
  markProgress,
  markWaiting,
  persistDispatchState,
  updateDispatchState,
  waitReasonForLockKey,
} from './dispatch.js'

const FLUSH_CARDS = 20
const FLUSH_AGE_MS = 1000
// A worker that cannot claim because a lock/lease is busy keeps retrying with a
// bounded exponential backoff instead of exiting (exiting made a waiting job look
// "finished") and instead of spinning (a hot retry loop starves the event loop).
const CLAIM_RETRY_BASE_MS = 100
const CLAIM_RETRY_MAX_MS = 2000
const CLAIM_RETRY_BUDGET_MS = 120000 // 2 min of continuous waiting before reporting

/**
 * Learning jobs that want lock waits translated into their dispatch state.
 *
 * One module-level subscription is used instead of one per job: a per-job listener
 * would leak whenever a run threw before its cleanup, and a long-lived host runs a
 * job every few minutes.
 */
const LOCK_WATCH_JOBS = new Set()
const LOCK_WATCH_LIMIT = 20
let lockWatchInstalled = false

/** Register a job for lock translation; bounded in case a run throws before cleanup. */
function watchJobLocks(jobId) {
  LOCK_WATCH_JOBS.add(jobId)
  while (LOCK_WATCH_JOBS.size > LOCK_WATCH_LIMIT) {
    const oldest = LOCK_WATCH_JOBS.values().next()
    if (oldest.done === true) break
    LOCK_WATCH_JOBS.delete(oldest.value)
  }
}

function lockEventBelongsToJob(event, jobId) {
  if (event?.type === 'lock_wait_started') {
    const ownerId = event.waiter_owner?.id ?? null
    if (ownerId !== null) return String(ownerId) === String(jobId)
    // Chapter text/map and claim locks are only ever taken by a learning or OCR task,
    // so with no owner the kind decides. Job files carry their job id in the key.
    if (event.kind === 'chapter_text' || event.kind === 'chapter_map' || event.kind === 'claim_lock') return true
    return String(event.key ?? '').includes(String(jobId))
  }
  return String(event?.key ?? '').includes(String(jobId))
}

function installLockWatch() {
  if (lockWatchInstalled) return
  lockWatchInstalled = true
  subscribeLockEvents(event => {
    if (LOCK_WATCH_JOBS.size === 0) return
    if (event.type !== 'lock_wait_started' && event.type !== 'lock_acquired') return
    for (const jobId of LOCK_WATCH_JOBS) {
      if (lockEventBelongsToJob(event, jobId) !== true) continue
      if (event.type === 'lock_wait_started') {
        const reason = waitReasonForLockKey(event.key)
        markWaiting(jobId, {
          reason,
          key: event.key,
          ownerType: event.owner?.type ?? null,
          ownerJobId: event.owner?.id ?? null,
          phase: 'waiting_for_lock',
        })
      } else {
        markProgress(jobId, { kind: 'lock_acquired', phase: 'running' })
      }
    }
  })
}

function clampWorkers(value) {
  return Number.isSafeInteger(value) ? Math.max(1, Math.min(6, value)) : 1
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/** Abort-aware sleep: a cancelled job must not wait out a backoff. */
function sleepWithSignal(ms, signal) {
  if (signal?.aborted === true) return Promise.reject(new LockError('LOCK_WAIT_ABORTED', 'aborted'))
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve()
    }, Math.max(0, ms))
    const onAbort = () => {
      clearTimeout(timer)
      reject(new LockError('LOCK_WAIT_ABORTED', 'aborted'))
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

/** Backoff for a claim retry: 100 → 250 → 500 → 1000 → 2000 ms, plus jitter. */
function claimBackoffMs(attempt) {
  const base = Math.min(CLAIM_RETRY_MAX_MS, CLAIM_RETRY_BASE_MS * 2 ** Math.max(0, attempt - 1))
  return base + Math.floor(Math.random() * Math.max(1, Math.round(base / 4)))
}

function nowIso() {
  return new Date().toISOString()
}

/** Map a final chapter log to a trace outcome. */
function outcomeOf(log) {
  if (log?.status === 'ok' || log?.status === 'saved_with_problems') return 'committed'
  if (log?.status === 'skipped') return 'skipped'
  if (log?.status === 'cancelled') return 'cancelled'
  if (log?.status === 'already_learned') return 'already_learned'
  return 'failed'
}

/** Durable copy of a prepared result (no chapter body, no prompt). */
export function snapshotPrepared(prepared) {
  return {
    status: prepared.status,
    log: prepared.log,
    fingerprint: prepared.fingerprint ?? null,
    // The body hash read during prepare. The commit re-reads the body and compares,
    // inside the chapter source lock, so a card cannot be written against text that
    // OCR or a reparse replaced meanwhile.
    source_hash: prepared.source_hash ?? null,
    target: {
      book: { book_id: prepared.target.book.book_id, title: prepared.target.book.title ?? null },
      chapter: {
        chapter_id: prepared.target.chapter.chapter_id,
        title: prepared.target.chapter.title ?? null,
        status: prepared.target.chapter.status ?? 'pending',
        pdf_pages: prepared.target.chapter.pdf_pages ?? null,
      },
    },
    cards: prepared.cards ?? [],
    skippedCards: prepared.skippedCards ?? [],
    thinNoteSections: prepared.thinNoteSections ?? [],
    evidenceCount: prepared.evidenceCount ?? 0,
    rejected: prepared.rejected ?? [],
    chapter_status_at_prepare: prepared.chapter_status_at_prepare ?? 'pending',
    passage_checkpoint_file: prepared.passage_checkpoint_file ?? null,
  }
}

async function collectUnlearnable(root, index) {
  const file = `${layout(root).root}/learning-state/auto-learn.jsonl`
  const text = await readText(file)
  const previous = text === undefined || text.trim() === ''
    ? []
    : text.split(/\r?\n/).filter(line => line.trim() !== '').map(line => {
      try {
        return JSON.parse(line)
      } catch {
        return { status: 'skipped', chapter_id: null }
      }
    })
  const textless = new Set()
  for (const book of index.listBooks()) {
    for (const chapter of index.listChapters(book.book_id)) {
      if ((chapter.text_chars ?? 0) < 200) textless.add(chapter.chapter_id)
    }
  }
  return new Set(previous.filter(entry => entry.status === 'skipped' && textless.has(entry.chapter_id)).map(entry => entry.chapter_id))
}

/**
 * Run one job with the coordinator.
 *
 * @param {object} context `{ root, config, chat, modelLabel, provider }`.
 * @param {object} job durable job record.
 * @param {object} options `{ count, timeoutMs, maxWorkers, ocr, ocrBooks, ocrPagesPerBook, onProgress }`.
 * @param {AbortController} controller cancellation handle.
 */
export async function runCoordinatedJob(context, job, options = {}, controller) {
  const root = context.root
  const jobId = String(job.job_id)
  const signal = controller.signal
  const count = Number.isSafeInteger(options.count) ? Math.max(1, Math.min(20, options.count)) : 1
  const maxWorkers = clampWorkers(options.maxWorkers ?? context.config?.learning?.maxWorkers ?? 4)
  const timeoutMs = Number.isSafeInteger(options.timeoutMs) ? options.timeoutMs : 300000
  const deadline = Date.parse(job.deadline_at ?? '')
  const kbId = job.kb_id ?? (await loadKb(root).catch(() => undefined))?.kb_id ?? ''
  const index = await openIndex(root)
  const trace = await createJobTrace({
    root,
    jobId,
    kbId,
    provider: context.provider ?? job.request?.provider ?? 'unknown',
    model: context.modelLabel ?? null,
    maxWorkers,
  })

  // Live dispatch state: the single producer of "what is this job waiting for".
  // The panel reads it; it never guesses an owner or a wait reason from counters.
  const dispatch = createDispatchState({ jobId, kbId, kind: 'learning', workersConfigured: maxWorkers })
  updateDispatchState(jobId, { phase: 'starting' }, { root, progress: true })
  // Lock waits involving this job (or the chapter it needs) become visible dispatch
  // facts, so the panel never has to infer "blocked by OCR" from timing.
  watchJobLocks(jobId)
  installLockWatch()
  function publish(patch, options = {}) {
    updateDispatchState(jobId, patch, { root, ...options })
  }

  const providerStats = { byChapter: new Map(), retries: 0, rate_limited: 0, slot_waits: 0 }
  const limiter = createProviderLimiter({
    maxConcurrent: maxWorkers,
    maxAttempts: 2,
    onEvent: event => {
      if (event.type === 'rate_limit') providerStats.rate_limited += 1
      if (event.type === 'retry') providerStats.retries += 1
      if (event.type === 'slot_wait') {
        // Waiting for a model slot is an honest reason, but it must never be
        // confused with a file/claim lock: it holds no lock while it waits.
        providerStats.slot_waits += 1
        markWaiting(jobId, { reason: 'provider_slot', phase: 'provider_wait' })
        return
      }
      if (event.type === 'slot_acquired') {
        if (dispatch.waiting_reason === 'provider_slot') markProgress(jobId, { kind: 'provider_slot_acquired', phase: 'model_request' })
        return
      }
      if (event.label === undefined || event.label === null) return
      const current = providerStats.byChapter.get(String(event.label)) ?? { retry_count: 0, rate_limit_count: 0 }
      if (event.type === 'rate_limit') current.rate_limit_count += 1
      if (event.type === 'retry') current.retry_count += 1
      providerStats.byChapter.set(String(event.label), current)
    },
  })

  // Dispatch milestones are written to the job record (bounded, ≤10 writes) so the
  // panel can say *where* a slow start went, instead of only "it was slow".
  const timeline = createTimeline(job)
  async function milestone(event, detail) {
    if (!timeline.record(event, detail)) return
    await updateJob(root, jobId, { timeline: timeline.list }).catch(() => {})
  }

  const workerContext = {
    ...context,
    // The coordinator's own connection is the single writer for this job.
    index,
    chat: typeof context.chat === 'function' ? limiter.wrap(context.chat) : context.chat,
  }

  const doneChapters = new Set()
  // A chapter is claimed at most once per run. Without this, a chapter whose lease
  // was released after a failure (its status is still `pending`) could be claimed
  // again before the writer recorded the outcome — the same chapter would be paid
  // for twice in one job.
  const attemptedChapters = new Set()
  const counted = new Set()
  const results = []
  let processed = 0
  // `learned` counts the chapters this run spent budget on (any outcome except
  // `skipped`), which is what the quota logic needs. It is *not* a success count:
  // a chapter that failed to produce a single verified card still consumed its slot.
  // The job summary used to print it as "成功 N", so a run where every chapter failed
  // read "处理 20，成功 20". Success and failure are now counted separately.
  let learned = 0
  let succeeded = 0
  let failedChapters = 0
  let consumed = 0
  let inFlight = 0
  let claimAttempts = 0
  let claimRejected = 0
  let budgetExceeded = false
  let stopped = false
  let cancelled = false
  const pending = []
  // Entries dropped because their chapter body changed during learning; they are
  // finished as failures after the source locks are released.
  let rejectedSourceChanged = []
  let activeWorkers = 0
  let workersRunning = 0
  let progressDirty = false
  let lastProgressMs = 0

  function stopNow() {
    if (signal.aborted === true) {
      cancelled = true
      stopped = true
      return true
    }
    if (Number.isFinite(deadline) && Date.now() > deadline) {
      budgetExceeded = true
      stopped = true
      return true
    }
    return stopped
  }

  // Cancellation from another process (the panel vs. the agent tool) only writes
  // `cancel_requested` to the job file; without polling it, cancelling from the
  // panel would not take effect until the run finished on its own.
  let lastControlCheck = 0
  async function pollCancel() {
    if (Date.now() - lastControlCheck < 1000) return
    lastControlCheck = Date.now()
    const latest = await readJob(root, jobId).catch(() => undefined)
    if (latest?.cancel_requested === true) {
      cancelled = true
      stopped = true
    }
  }

  let lastWorkerSync = 0
  function syncWorkerCount(force = false) {
    if (force !== true && Date.now() - lastWorkerSync < 1500) return
    lastWorkerSync = Date.now()
    updateJob(root, jobId, { workers_active: activeWorkers }).catch(() => {})
  }

  // Serialise the claim read so two workers cannot read the same candidate list and
  // race the lease store (the lease store itself is the final arbiter).
  let claimChain = Promise.resolve()
  function serialisedClaim(fn) {
    const next = claimChain.then(fn, fn)
    claimChain = next.then(() => undefined, () => undefined)
    return next
  }

  const unlearnable = await collectUnlearnable(root, index)
  // Chapters the job file already counted before this run. Recovered work for one of
  // them must not consume the resume quota a second time.
  const priorCounted = new Set(
    (Array.isArray(job.chapters) ? job.chapters : [])
      .filter(entry => ['completed', 'failed', 'skipped', 'already_learned', 'cancelled'].includes(entry.status))
      .map(entry => entry.chapter_id),
  )
  function reserveRecoveredQuota(chapterId) {
    if (chapterId === null || chapterId === undefined) return false
    if (priorCounted.has(chapterId) || counted.has(chapterId)) return false
    counted.add(chapterId)
    consumed += 1
    return true
  }

  async function nextClaim(workerId) {
    return serialisedClaim(async () => {
      if (stopNow()) return { ok: false, code: 'stopped' }
      if (consumed + inFlight >= count) return { ok: false, code: 'quota' }
      claimAttempts += 1
      bumpClaimCounter(jobId, 'claim_attempts')
      publish({ last_claim_started_at: new Date().toISOString(), phase: 'claiming' })
      await milestone('first_claim_attempt', { worker: workerId })
      // Exclude chapters already handled in this run *inside* the scan window. Filtering
      // after truncation let a window full of just-processed chapters look like "no
      // work", ending the job before its quota was used.
      const exclude = new Set(unlearnable)
      for (const chapterId of doneChapters) exclude.add(chapterId)
      for (const chapterId of attemptedChapters) exclude.add(chapterId)
      const windowSize = Math.max(8, (count - consumed) * 2 + maxWorkers)
      const relearnIds = Array.isArray(options.relearnChapterIds) && options.relearnChapterIds.length > 0 ? new Set(options.relearnChapterIds) : null
      const pickOptions = { force: options.forceRelearn === true, allowedIds: relearnIds }
      const scanned = pickPendingChapters(index, windowSize, exclude, pickOptions)
        .filter(entry => !doneChapters.has(entry.chapter.chapter_id) && !attemptedChapters.has(entry.chapter.chapter_id))
      // Publish the real denominator: "nothing to learn" and "blocked" must not look
      // the same, and the panel must not have to guess.
      const eligible = scanned.length === 0 ? 0 : pickPendingChapters(index, Number.MAX_SAFE_INTEGER, exclude, pickOptions).length
      publish({ candidate_chapters: scanned.length, eligible_chapters: eligible })
      if (scanned.length === 0) {
        bumpClaimCounter(jobId, 'claim_no_eligible')
        publish({ phase: 'no_eligible_work', last_claim_completed_at: new Date().toISOString() })
        markWaiting(jobId, { reason: 'no_eligible_work', phase: 'no_eligible_work' })
        await trace.record({ kind: 'lease', action: 'claim_no_eligible', outcome: 'no_eligible_work' })
        return { ok: false, code: 'no_eligible_work', tried: [] }
      }
      const claim = await claimNextChapter(root, {
        jobId,
        kbId,
        workerId,
        candidates: scanned,
        ttlMs: LEASE_DEFAULT_TTL_MS,
        shouldStop: stopNow,
        isDone: target => doneChapters.has(target.chapter.chapter_id),
        // A claim lock is a *short* critical section: waiting forever on it is a
        // defect, waiting a little is normal. The timeout only cancels the wait; it
        // never revokes the holder's lock.
        lockTimeoutMs: Math.max(2000, Math.min(10000, Math.round(count * 500))),
      })
      publish({ last_claim_completed_at: new Date().toISOString() })
      if (claim.ok !== true) {
        claimRejected += 1
        const code = claim.code ?? 'unknown'
        if (code === 'waiting_for_lock') {
          bumpClaimCounter(jobId, 'claim_blocked_by_lock')
          markWaiting(jobId, { reason: 'claim_lock', phase: 'claim_blocked' })
        } else if (code === 'waiting_for_lease') {
          bumpClaimCounter(jobId, 'claim_waiting_for_lease')
          markWaiting(jobId, { reason: 'unknown', resourceType: 'lease', phase: 'claim_waiting_for_lease', ownerType: 'learning-worker' })
          publish({ diagnostic_code: 'CLAIM_ALL_LEASES_BUSY' })
        } else if (code === 'retryable_error') {
          bumpClaimCounter(jobId, 'claim_retryable_errors')
          markWaiting(jobId, { reason: 'file_lock', phase: 'claim_retry', ownerType: 'unknown' })
        } else if (code === 'no_eligible_work') {
          bumpClaimCounter(jobId, 'claim_no_eligible')
          markWaiting(jobId, { reason: 'no_eligible_work', phase: 'no_eligible_work' })
        } else {
          publish({ diagnostic_code: `CLAIM_${String(code).toUpperCase()}` })
        }
        await trace.record({
          kind: 'lease',
          action: 'claim_blocked',
          outcome: code,
          duration_ms: 0,
          // Reasons per candidate, so a later investigation does not have to guess.
          tried: Array.isArray(claim.tried) ? claim.tried.slice(0, 20) : [],
        })
        return { ...claim, tried: claim.tried ?? [] }
      }
      if (claim.outcome === 'claimed') {
        // Reserve the quota slot inside the serialised section: releasing the claim
        // lock before this increment lets a second worker see a stale count and
        // claim one chapter too many.
        inFlight += 1
        attemptedChapters.add(claim.lease.chapter_id)
        bumpClaimCounter(jobId, 'claim_successes')
        publish({ phase: 'claimed', current_chapter_id: claim.lease.chapter_id, current_book_id: claim.target?.book?.book_id ?? null })
        markProgress(jobId, { kind: 'claim_acquired', phase: 'claimed' })
        await trace.record({ kind: 'lease', action: 'claim_acquired', outcome: 'claimed', chapter_id: claim.lease.chapter_id, worker_id: workerId })
        await milestone('first_lease_acquired', { worker: workerId, chapter_id: claim.lease?.chapter_id ?? null })
      }
      if (claim.outcome === 'already_learned') attemptedChapters.add(claim.target.chapter.chapter_id)
      return claim
    })
  }

  // ---- recovery before new work -----------------------------------------
  const reaped = await reapExpiredLeases(root, jobId).catch(() => [])
  if (reaped.length > 0) await trace.record({ kind: 'lease', action: 'reaped', outcome: 'expired' })
  const recovered = await pendingRecovery(root, jobId).catch(() => [])
  for (const entry of recovered) {
    const record = entry.record
    const lease = { job_id: jobId, chapter_id: record.chapter_id, lease_token: record.lease_token ?? '' }
    const owned = record.lease_token ? await assertLeaseOwner(root, lease) : { ok: false, code: 'no_lease' }
    if (owned.ok !== true) {
      await clearStaged(root, jobId, record.chapter_id, record.lease_token).catch(() => {})
      continue
    }
    const committed = await commitPrepared(workerContext, record.prepared)
    await markCommitted(root, jobId, record.chapter_id, {
      batch_id: 'recovered',
      lease_token: record.lease_token,
      book_id: record.prepared?.target?.book?.book_id ?? null,
      book_title: record.prepared?.target?.book?.title ?? null,
      title: record.prepared?.target?.chapter?.title ?? null,
      status: committed.log?.status ?? 'ok',
      chapter_state: committed.log?.chapter_state ?? null,
      card_ids: (committed.log?.cards ?? []).filter(card => card.ok).map(card => card.item_id),
    })
    await clearStaged(root, jobId, record.chapter_id, record.lease_token).catch(() => {})
    await markLease(root, lease, 'committed').catch(() => {})
    await trace.record({ kind: 'lease', action: 'recovered_commit', outcome: 'committed' })
    if (typeof options.onProgress === 'function') {
      try {
        options.onProgress({ phase: 'start', target: record.prepared.target })
        options.onProgress({ phase: 'done', result: committed.log })
      } catch {
        // A listener must not break the job.
      }
    }
    results.push(committed.log)
    processed += 1
    if (committed.log?.status !== 'skipped') {
      learned += 1
    }
    if (outcomeOf(committed.log) === 'committed') succeeded += 1
    if (outcomeOf(committed.log) === 'failed') failedChapters += 1
    reserveRecoveredQuota(record.chapter_id)
  }

  // A crash between the card commit and the job patch leaves a commit marker that
  // the job file does not know about. Reconcile those before claiming anything: the
  // model result already exists, so re-learning the chapter would only burn tokens.
  const reconcileStarted = Date.now()
  for (const marker of await listCommitted(root, jobId)) {
    const chapterId = marker.chapter_id
    if (chapterId === undefined || doneChapters.has(chapterId)) continue
    const bookId = marker.book_id ?? null
    if (bookId !== null) {
      const chapter = index.listChapters(bookId).find(entry => entry.chapter_id === chapterId)
      if (chapter !== undefined && (chapter.status === 'pending' || chapter.status === 'reading')) {
        const { transitionChapter } = await import('../learning/state.js')
        transitionChapter(index, bookId, chapterId, 'reading')
        transitionChapter(index, bookId, chapterId, 'analyzed')
      }
    }
    doneChapters.add(chapterId)
    const log = {
      book_id: bookId,
      chapter_id: chapterId,
      title: marker.title ?? null,
      at: nowIso(),
      model: context.modelLabel ?? null,
      status: marker.status === 'saved_with_problems' ? 'saved_with_problems' : 'ok',
      chapter_state: marker.chapter_state ?? 'analyzed',
      cards: (marker.card_ids ?? []).map(itemId => ({ type: 'chapter_note', ok: true, item_id: itemId })),
      reason: '崩溃恢复：该章已提交且模型结果存在，直接核对状态，不重新调用模型',
    }
    processed += 1
    if (log.status !== 'skipped') learned += 1
    if (outcomeOf(log) === 'committed') succeeded += 1
    results.push(log)
    reserveRecoveredQuota(chapterId)
    if (typeof options.onProgress === 'function') {
      try {
        options.onProgress({ phase: 'start', target: { book: { book_id: bookId, title: marker.book_title ?? null }, chapter: { chapter_id: chapterId, title: marker.title ?? null } } })
        options.onProgress({ phase: 'done', result: log })
      } catch {
        // ignore
      }
    }
    await trace.record({ kind: 'lease', action: 'reconciled_commit', outcome: 'committed' })
  }
  if (processed > 0) {
    await persistProgress(root, index).catch(() => {})
    lastProgressMs = Date.now() - reconcileStarted
  }

  // ---- worker pool ------------------------------------------------------
  function enqueue(entry) {
    pending.push(entry)
  }

  // Workers that are alive but cannot claim (lock busy / all leases taken) are
  // *waiting*, not idle and not finished. The count is published so the panel can
  // show "3 workers waiting" instead of "0 active, job running".
  let workersWaiting = 0
  const waitingWorkers = new Set()
  function publishWorkerCounts() {
    workersWaiting = waitingWorkers.size
    publish({ workers_active: Math.max(0, activeWorkers - workersWaiting), workers_waiting: workersWaiting })
    syncWorkerCount(true)
  }

  async function workerLoop(workerId) {
    workersRunning += 1
    activeWorkers += 1
    trace.setWorkers(activeWorkers)
    publishWorkerCounts()
    // Continuous waiting is bounded: after the budget a worker exits with a clear
    // diagnostic instead of retrying forever (which would look like a hung job) or
    // exiting immediately (which made a waiting job look finished).
    let waitingSince = null
    let retryAttempt = 0
    let lastClaimCode = null
    try {
      for (;;) {
        if (stopNow()) break
        await pollCancel()
        if (stopNow()) break
        const claimedAt = Date.now()
        const claim = await nextClaim(workerId)
        if (claim.ok !== true) {
          const code = claim.code ?? 'unknown'
          lastClaimCode = code
          // Terminal-for-this-worker outcomes. `waiting_*` and `retryable_error` are
          // deliberately NOT terminal: the job still has work.
          if (code === 'quota' || code === 'no_eligible_work' || code === 'stopped') break
          if (code === 'waiting_for_lock' || code === 'waiting_for_lease' || code === 'retryable_error') {
            if (waitingSince === null) waitingSince = Date.now()
            retryAttempt += 1
            waitingWorkers.add(workerId)
            publishWorkerCounts()
            if (Date.now() - waitingSince > CLAIM_RETRY_BUDGET_MS) {
              // Give up claiming, but report it: this is not "no work".
              publish({ diagnostic_code: code === 'retryable_error' ? 'CLAIM_RETRY_BUDGET_EXHAUSTED' : 'CLAIM_WAIT_BUDGET_EXHAUSTED' })
              await trace.record({ kind: 'lease', action: 'claim_wait_budget_exhausted', outcome: code, duration_ms: Date.now() - waitingSince })
              break
            }
            const backoff = claimBackoffMs(retryAttempt)
            // Waiting must not hold a lock: nothing is acquired across this sleep.
            await sleepWithSignal(backoff, signal).catch(() => {})
            waitingWorkers.delete(workerId)
            publishWorkerCounts()
            continue
          }
          // Unknown/fatal outcome: stop this worker and leave a reason behind.
          publish({ diagnostic_code: `WORKER_STOP_${String(code).toUpperCase()}` })
          await trace.record({ kind: 'lease', action: 'worker_stop', outcome: code, duration_ms: 0 })
          break
        }
        if (waitingSince !== null) {
          waitingWorkers.delete(workerId)
          waitingSince = null
          retryAttempt = 0
          publishWorkerCounts()
        }
        if (claim.outcome === 'already_learned') {
          const target = claim.target
          enqueue({
            kind: 'direct',
            claim_ms: Date.now() - claimedAt,
            workerId,
            at: Date.now(),
            lease: null,
            prepared: {
              status: 'already_learned',
              log: {
                book_id: target.book.book_id,
                chapter_id: target.chapter.chapter_id,
                title: target.chapter.title,
                at: nowIso(),
                model: context.modelLabel ?? null,
                status: 'already_learned',
                reason: '章节已完成（Job 记录命中），不重复调用模型',
              },
              target,
              chapter_status_at_prepare: target.chapter.status ?? 'pending',
              fingerprint: null,
            },
          })
          continue
        }
        const lease = claim.lease
        const renewTimer = setInterval(() => {
          renewLease(root, lease, { ttlMs: LEASE_DEFAULT_TTL_MS }).catch(() => {})
        }, LEASE_RENEW_MS)
        renewTimer.unref?.()
        try {
          // Announce the chapter *before* the model call: without this the panel had
          // no evidence that anything was being learned until the chapter finished.
          if (typeof options.onProgress === 'function') {
            try {
              options.onProgress({ phase: 'start', target: claim.target, worker_id: workerId })
            } catch {
              // A listener must not break the job.
            }
          }
          const prepared = await prepareChapter(workerContext, claim.target, {
            timeoutMs,
            maxCharsPerChapter: options.maxCharsPerChapter,
            signal,
            label: lease.chapter_id,
            // Fixed at task creation by job-runner; every chapter of the job uses it.
            protocolSnapshot: options.protocolSnapshot,
            // v2.0: the cognitive-rules snapshot captured with the job, so publishing a
            // new Active method bundle mid-run cannot change a chapter already queued.
            // `jobId` lets the TLCM observatory aggregate runs per Job (§20).
            jobId,
            mlfSnapshot: options.mlfSnapshot ?? null,
            generalProtocolSnapshot: options.generalProtocolSnapshot ?? null,
            // Controlled re-review: bypass the fingerprint duplicate gate and tag the
            // new cards with the plan, keeping the old ones untouched (§10 P2-5).
            forceRelearn: options.forceRelearn === true,
            relearnPlanId: options.relearnPlanId ?? null,
            onModelRequest: () => milestone('first_model_request_started', { chapter_id: lease.chapter_id }),
          })
          // Claim time is measured at the claim, not after the model reply.
          prepared.timings.claim_ms = Date.now() - claimedAt
          const owned = await assertLeaseOwner(root, lease)
          if (owned.ok !== true) {
            claimRejected += 1
            inFlight = Math.max(0, inFlight - 1)
            await trace.record({ kind: 'lease', action: 'stale_result_rejected', outcome: owned.code ?? 'fencing_mismatch' })
            await releaseLease(root, lease, { status: 'released', reason: 'lease lost before staging' }).catch(() => {})
            continue
          }
          if (prepared.status === 'ready') {
            const stagedAt = Date.now()
            const staged = await stageResult(root, jobId, {
              chapterId: lease.chapter_id,
              leaseToken: lease.lease_token,
              payload: { prepared: snapshotPrepared(prepared), timings: { ...prepared.timings, staged_ms: 0 } },
            })
            const stagedMs = Date.now() - stagedAt
            if (staged.ok !== true) {
              await releaseLease(root, lease, { status: 'failed', reason: `staging failed: ${staged.code}` }).catch(() => {})
              enqueue({
                kind: 'direct',
                claim_ms: prepared.timings.claim_ms,
                workerId,
                at: Date.now(),
                lease,
                prepared: { ...prepared, status: 'failed', log: { ...prepared.log, status: 'failed', reason: `本地暂存失败：${staged.code}` } },
              })
              continue
            }
            prepared.timings.staged_ms = stagedMs
            await milestone('first_result_staged', { chapter_id: lease.chapter_id })
            await markLease(root, lease, 'staged')
            enqueue({ kind: 'staged', claim_ms: prepared.timings.claim_ms, workerId, at: Date.now(), lease, prepared })
          } else {
            await releaseLease(root, lease, { status: prepared.status === 'cancelled' ? 'cancelled' : 'released', reason: prepared.log?.reason }).catch(() => {})
            enqueue({ kind: 'direct', claim_ms: prepared.timings.claim_ms, workerId, at: Date.now(), lease, prepared })
          }
        } catch (error) {
          await releaseLease(root, lease, { status: 'failed', reason: String(error?.message ?? error).slice(0, 200) }).catch(() => {})
          enqueue({
            kind: 'direct',
            claim_ms: Date.now() - claimedAt,
            workerId,
            at: Date.now(),
            lease,
            prepared: {
              status: signal.aborted === true ? 'cancelled' : 'failed',
              log: {
                book_id: claim.target.book.book_id,
                chapter_id: claim.target.chapter.chapter_id,
                title: claim.target.chapter.title,
                at: nowIso(),
                model: context.modelLabel ?? null,
                status: signal.aborted === true ? 'cancelled' : 'failed',
                reason: String(error?.message ?? error).slice(0, 300),
              },
              target: claim.target,
              chapter_status_at_prepare: claim.target.chapter.status ?? 'pending',
            },
          })
        } finally {
          clearInterval(renewTimer)
        }
      }
    } finally {
      activeWorkers = Math.max(0, activeWorkers - 1)
      workersRunning -= 1
      trace.setWorkers(activeWorkers)
      syncWorkerCount(true)
    }
  }

  // ---- single writer ----------------------------------------------------
  async function flush(flushReason) {
    if (pending.length === 0) return
    const entries = pending.splice(0, FLUSH_CARDS * 4)
    const started = Date.now()
    const ready = entries.filter(entry => entry.kind === 'staged' && entry.prepared.status === 'ready')
    let sharedBatch = null
    const views = new Map()
    if (ready.length > 0) {
      // Verify every chapter's source hash *inside* one held set of chapter locks,
      // then write the cards before releasing them. Checking first and writing later
      // would leave exactly the race window the spec forbids: OCR could replace the
      // body after the check and before the card write.
      const targets = ready.map(entry => ({
        bookId: entry.prepared.target.book.book_id,
        chapterId: entry.prepared.target.chapter.chapter_id,
        entry,
      }))
      const accepted = await withChapterSourceLocks(root, targets.map(target => ({ bookId: target.bookId, chapterId: target.chapterId })), async () => {
        const keep = []
        const rejected = []
        for (const target of targets) {
          const check = await assertSourceUnchanged(root, target.bookId, target.chapterId, target.entry.prepared.source_hash)
          if (check.ok === true) {
            keep.push(target)
            continue
          }
          // Old result must not enter the knowledge base. Keep diagnostics, queue the
          // chapter for a safe retry (its status is untouched, so it stays claimable).
          await trace.record({ kind: 'lease', action: 'stale_source_rejected', outcome: 'source_changed_during_learning' })
          await releaseLease(root, target.entry.lease, { status: 'released', reason: 'source_changed_during_learning' }).catch(() => {})
          await clearStaged(root, jobId, target.chapterId, target.entry.lease?.lease_token).catch(() => {})
          rejected.push(target.entry)
        }
        if (keep.length === 0) return { keep, rejected, batch: null }
        const cards = keep.flatMap(target => target.entry.prepared.cards ?? [])
        const written = await saveCardsBatch({ root, index, config: context.config }, cards, { embedding: true, deferEmbedding: true })
        let cursor = 0
        for (const target of keep) {
          const length = (target.entry.prepared.cards ?? []).length
          views.set(target.entry, {
            results: (written.results ?? []).slice(cursor, cursor + length),
            timings: { card_file_write_ms: 0, sqlite_index_ms: 0, embedding_ms: 0 },
            index_ok: written.index_ok,
            index_error: written.index_error,
          })
          cursor += length
        }
        return { keep, rejected, batch: written }
      })
      sharedBatch = accepted.batch
      // Entries whose source changed are no longer "staged": turn them into direct
      // failures carrying the reason, and drop them from the staged queue.
      rejectedSourceChanged = accepted.rejected
      for (let at = entries.length - 1; at >= 0; at -= 1) {
        const entry = entries[at]
        if (entry.kind === 'staged' && entry.prepared.status === 'ready' && views.has(entry) !== true) entries.splice(at, 1)
      }
      if (sharedBatch !== null) await milestone('first_batch_committed', { chapters: accepted.keep.length })
    }
    const outcomes = []
    for (const entry of rejectedSourceChanged) {
      outcomes.push(await finishDirect({
        ...entry,
        kind: 'direct',
        prepared: {
          ...entry.prepared,
          status: 'failed',
          log: {
            ...entry.prepared.log,
            status: 'failed',
            reason: '正文在学习期间被改写（OCR/重解析写回）：旧结果已丢弃，章节可安全重试',
            reason_code: 'source_changed_during_learning',
          },
        },
      }))
    }
    rejectedSourceChanged = []
    for (const entry of entries) {
      if (entry.kind === 'staged' && entry.prepared.status === 'ready') {
        const outcome = await finishStaged(entry, views.get(entry), sharedBatch)
        if (outcome !== null) outcomes.push(outcome)
      } else {
        outcomes.push(await finishDirect(entry))
      }
    }
    // One progress.json rewrite per flush, not per chapter.
    if (progressDirty) {
      const progressStarted = Date.now()
      await persistProgress(root, index)
      lastProgressMs = Date.now() - progressStarted
      progressDirty = false
    }
    for (const outcome of outcomes) await recordOutcome(outcome.entry, outcome.log, outcome.commitTimings)
    const cardCount = ready.reduce((sum, entry) => sum + (entry.prepared.cards ?? []).length, 0)
    await trace.record({ kind: 'batch', batch_id: `b_${started.toString(36)}`, cards: cardCount, chapters: entries.length, duration_ms: Date.now() - started, flush_reason: flushReason })
    // Embeddings are derived data: compute them after the commit so a slow provider
    // never delays a chapter's durable completion.
    const owners = sharedBatch?.embedding_owners ?? []
    if (owners.length > 0) {
      const embeddingStarted = Date.now()
      try {
        const { embedOwnersBatch } = await import('../search/vectors.js')
        const { specFingerprint } = await import('../search/embedding-profile.js')
        const embedding = await embedOwnersBatch(index, context.config.embedding, owners, {
          fingerprint: specFingerprint(context.config),
          skipExisting: false,
          maxChunksPerOwner: 200,
        })
        await trace.record({
          kind: 'embedding',
          new: embedding.embedded ?? 0,
          cached: embedding.reused ?? 0,
          failed_pending: embedding.pending ?? 0,
          duration_ms: Date.now() - embeddingStarted,
          reason: embedding.reason ?? null,
        })
      } catch (error) {
        await trace.record({ kind: 'embedding', new: 0, cached: 0, failed_pending: owners.length, duration_ms: Date.now() - embeddingStarted, reason: String(error?.message ?? error).slice(0, 160) })
      }
    }
  }

  async function finishStaged(entry, view, sharedBatch) {
    const prepared = entry.prepared
    if (sharedBatch.index_ok !== true) {
      // Cards are on disk and the model result is safe; never re-call the model.
      return {
        entry,
        log: { ...prepared.log, status: 'failed', reason: `索引提交失败，结果已暂存：${sharedBatch.index_error ?? 'unknown'}` },
        commitTimings: {},
      }
    }
    const owned = entry.lease === null ? { ok: true } : await assertLeaseOwner(root, entry.lease)
    if (owned.ok !== true) {
      await trace.record({ kind: 'lease', action: 'stale_result_rejected', outcome: owned.code ?? 'fencing_mismatch' })
      await clearStaged(root, jobId, prepared.target.chapter.chapter_id, entry.lease?.lease_token).catch(() => {})
      return null
    }
    // The source hash was verified and the cards were written inside the same held
    // chapter lock (see `flush`), so the commit must not re-check or re-lock: doing
    // so would either deadlock or leave cards behind a failed re-check.
    const committed = await commitPrepared(workerContext, prepared, { batch: view, deferProgress: true, sourceLockHeld: true })
    progressDirty = true
    await markCommitted(root, jobId, prepared.target.chapter.chapter_id, {
      batch_id: 'coordinated',
      lease_token: entry.lease?.lease_token ?? null,
      book_id: prepared.target.book.book_id,
      book_title: prepared.target.book.title ?? null,
      title: prepared.target.chapter.title ?? null,
      status: committed.log?.status ?? 'ok',
      chapter_state: committed.log?.chapter_state ?? null,
      card_ids: (committed.log?.cards ?? []).filter(card => card.ok).map(card => card.item_id),
    })
    await clearStaged(root, jobId, prepared.target.chapter.chapter_id, entry.lease?.lease_token).catch(() => {})
    if (entry.lease !== null) await markLease(root, entry.lease, 'committed').catch(() => {})
    entry.commit_timings = committed.commit_timings
    return { entry, log: committed.log, commitTimings: committed.commit_timings }
  }

  async function finishDirect(entry) {
    const committed = await commitPrepared(workerContext, entry.prepared)
    entry.commit_timings = committed.commit_timings
    return { entry, log: committed.log, commitTimings: committed.commit_timings }
  }

  async function recordOutcome(entry, log, commitTimings = {}) {
    const chapterId = log?.chapter_id ?? entry.prepared?.target?.chapter?.chapter_id ?? null
    inFlight = Math.max(0, inFlight - 1)
    if (chapterId !== null) doneChapters.add(chapterId)
    const outcome = outcomeOf(log)
    if (outcome !== 'skipped' && chapterId !== null && !counted.has(chapterId)) {
      counted.add(chapterId)
      consumed += 1
      learned += 1
    }
    if (outcome === 'committed') succeeded += 1
    if (outcome === 'failed') failedChapters += 1
    processed += 1
    results.push(log)
    try {
      await appendJsonl(`${layout(root).root}/learning-state/auto-learn.jsonl`, log)
    } catch {
      // Diagnostic log only.
    }
    if (typeof options.onProgress === 'function') {
      try {
        options.onProgress({ phase: 'done', result: log })
      } catch {
        // A listener must not break the job.
      }
    }
    const attribution = providerStats.byChapter.get(String(chapterId)) ?? { retry_count: 0, rate_limit_count: 0 }
    const cardCount = Array.isArray(log.cards) ? log.cards.filter(card => card.ok === true).length : 0
    await trace.record({
      kind: 'chapter',
      chapter_id: chapterId,
      book_id: entry.prepared?.target?.book?.book_id ?? log.book_id ?? null,
      lease_id: entry.lease?.lease_id ?? null,
      worker_id: entry.workerId ?? null,
      input_fingerprint: entry.prepared?.fingerprint ?? null,
      outcome,
      reason: log.reason ?? null,
      queue_wait_ms: entry.queued_ms ?? 0,
      claim_ms: entry.claim_ms ?? 0,
      llm_request_count: entry.prepared?.timings?.llm_request_count ?? 0,
      llm_attempts: entry.prepared?.timings?.llm_attempts ?? 0,
      input_tokens: entry.prepared?.timings?.input_tokens ?? null,
      output_tokens: entry.prepared?.timings?.output_tokens ?? null,
      llm_latency_ms: entry.prepared?.timings?.llm_latency_ms ?? 0,
      json_parse_ms: entry.prepared?.timings?.json_parse_ms ?? 0,
      evidence_validation_ms: entry.prepared?.timings?.evidence_validation_ms ?? 0,
      card_validation_ms: commitTimings?.card_validation_ms ?? 0,
      staging_write_ms: entry.prepared?.timings?.staged_ms ?? 0,
      card_file_write_ms: commitTimings?.card_file_write_ms ?? 0,
      sqlite_index_ms: commitTimings?.sqlite_index_ms ?? 0,
      embedding_ms: commitTimings?.embedding_ms ?? 0,
      progress_commit_ms: lastProgressMs,
      retry_count: attribution.retry_count,
      rate_limit_count: attribution.rate_limit_count,
      dedupe_before_llm: log.status === 'already_learned',
      dedupe_after_claim: false,
      card_count: cardCount,
      evidence_verified: entry.prepared?.evidenceCount ?? 0,
      evidence_rejected: entry.prepared?.rejected?.length ?? 0,
      total_duration_ms: (entry.prepared?.timings?.total_duration_ms ?? 0) + (commitTimings?.total_commit_ms ?? 0),
    })
  }

  async function writerLoop() {
    for (;;) {
      if (pending.length === 0) {
        if (workersRunning === 0) break
        await sleep(25)
        continue
      }
      const oldest = pending[0].at
      const cards = pending.reduce((sum, entry) => sum + (entry.prepared?.cards?.length ?? 0), 0)
      const lastWorker = workersRunning === 0
      // Flush a full wave of finished workers as well as the spec's 20-card / 1 s /
      // last-worker triggers: a job smaller than one wave would otherwise show no
      // durable checkpoint until it is already over.
      const wave = Math.max(1, Math.min(FLUSH_CARDS, maxWorkers))
      const shouldFlush = cards >= FLUSH_CARDS || pending.length >= wave || Date.now() - oldest >= FLUSH_AGE_MS || lastWorker || stopNow()
      if (!shouldFlush) {
        await sleep(25)
        continue
      }
      await flush(lastWorker ? 'last-worker' : stopNow() ? 'cancel' : 'threshold')
    }
  }

  // OCR used to run here, *before* the worker pool existed, so every learning job
  // paid for up to 2 books × 24 pages of render+OCR before a worker could claim
  // anything. It is now opt-in (`options.ocr === true`), bounded, and its duration is
  // a named milestone instead of a mystery gap. A separate durable OCR job
  // (`lib/ocr/runner.js`) is the normal way to unlock scans.
  //
  // It is also published as a dispatch phase: when this opt-in path does run, the
  // panel must say "正在准备正文（OCR）" instead of showing a running job with no
  // claims and no reason (the exact shape of the two historical incidents).
  let ocr = null
  if (options.ocr === true && options.reconcileOnly !== true) {
    publish({ phase: 'text_prepare', diagnostic_code: 'INLINE_OCR_OPT_IN' }, { progress: true })
    markWaiting(jobId, { reason: 'unknown', phase: 'text_prepare', resourceType: 'inline_ocr' })
    await milestone('text_prepare_started', { books: options.ocrBooks ?? 2 })
    try {
      const { unlockPending } = await import('../ocr/unlock.js')
      ocr = await unlockPending({ root, index, config: context.config }, {
        maxBooks: Number.isSafeInteger(options.ocrBooks) ? options.ocrBooks : 2,
        maxPagesPerBook: Number.isSafeInteger(options.ocrPagesPerBook) ? options.ocrPagesPerBook : 24,
        minChars: 200,
        onProgress: typeof options.onOcrProgress === 'function' ? options.onOcrProgress : undefined,
      })
    } catch (error) {
      ocr = { ok: false, error: String(error?.message ?? error) }
    }
    await milestone('text_prepare_completed', { ok: ocr?.ok !== false })
    markProgress(jobId, { kind: 'text_prepare_completed', phase: 'pool_starting' })
  }

  // Start the workers first: `workerLoop` increments `workersRunning` synchronously,
  // so the writer cannot see "no workers" and exit before any result exists (that
  // ordering bug meant every commit happened only at the very end of the job).
  const workers = options.reconcileOnly === true
    // Quota already consumed by the previous run: only reconcile committed work and
    // finish, never learn another chapter.
    ? []
    : Array.from({ length: maxWorkers }, (_, index) => workerLoop(`worker-${String(index + 1).padStart(2, '0')}`))
  await milestone('worker_pool_ready', { workers: workers.length })
  if (workers.length > 0 && typeof options.onProgress === 'function') {
    try {
      options.onProgress({ phase: 'pool_ready', workers: workers.length })
    } catch {
      // A listener must not break the job.
    }
  }
  const writer = writerLoop()
  await Promise.all(workers)
  await writer
  while (pending.length > 0) await flush(stopNow() ? 'cancel' : 'last-worker')

  const leftover = await pendingRecovery(root, jobId).catch(() => [])
  await pruneOutbox(root, jobId, { keepCommitted: 200 }).catch(() => {})
  // Final dispatch facts: leases staged results, lock wait distribution. A finished
  // job keeps this snapshot so the panel can explain what happened, not just "done".
  const finalLeases = await leaseStats(root, jobId).catch(() => null)
  const locks = lockStats()
  publish({
    phase: cancelled ? 'cancelled' : budgetExceeded ? 'budget_exceeded' : 'finished',
    active_leases: finalLeases?.live ?? null,
    staged_results: finalLeases?.staged ?? null,
    pending_commits: leftover.length,
    eligible_chapters: dispatch.eligible_chapters,
    last_progress_kind: 'finished',
  }, { progress: true })
  await persistDispatchState(root, dispatch, { force: true }).catch(() => {})
  LOCK_WATCH_JOBS.delete(jobId)
  await index.flush?.()
  index.close?.()
  const summary = await trace.finish({
    status: cancelled ? 'cancelled' : budgetExceeded ? 'budget_exceeded' : 'completed',
    telemetry: {
      recovered_staged: recovered.length,
      reaped_leases: reaped.length,
      claim_attempts: claimAttempts,
      claim_rejected: claimRejected,
      claim_successes: dispatch.claim_successes,
      claim_blocked_by_lock: dispatch.claim_blocked_by_lock,
      claim_waiting_for_lease: dispatch.claim_waiting_for_lease,
      claim_retryable_errors: dispatch.claim_retryable_errors,
      provider: limiter.stats(),
      pending_recovery: leftover.length,
      lock_wait_ms: locks.wait_ms,
      lock_hold_ms: locks.hold_ms,
      lock_wait_timeouts: locks.wait_timeouts,
      lock_max_queue_depth: locks.max_queue_depth_observed,
    },
  })
  return {
    ok: results.some(result => result.status === 'ok'),
    processed,
    learned,
    // Explicit outcome counts: `learned` is a budget counter, not a success count.
    succeeded,
    failed: failedChapters,
    results,
    ocr,
    cancelled: cancelled || signal.aborted === true,
    budget_exceeded: budgetExceeded,
    max_workers: maxWorkers,
    perf: summary,
    pending_recovery: leftover.length,
    dispatch: dispatchViewOf(dispatch),
  }
}

/** Small, JSON-safe view returned to the caller (job runner / tools / tests). */
function dispatchViewOf(state) {
  if (state === undefined || state === null) return null
  const health = deriveHealth(state)
  return {
    ...health,
    eligible_chapters: state.eligible_chapters,
    claim_attempts: state.claim_attempts,
    claim_successes: state.claim_successes,
    claim_no_eligible: state.claim_no_eligible,
    claim_blocked_by_lock: state.claim_blocked_by_lock,
    claim_waiting_for_lease: state.claim_waiting_for_lease,
    claim_retryable_errors: state.claim_retryable_errors,
    workers_configured: state.workers_configured,
    workers_active: state.workers_active,
    workers_waiting: state.workers_waiting,
  }
}
