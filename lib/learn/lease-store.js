/**
 * Durable chapter leases: the single claim gate for parallel learning workers.
 *
 * Before this module every worker called `pickPendingChapters()` itself and started
 * a model request, so two workers could read the same chapter before either card
 * existed. The fingerprint check came too late to stop the duplicate request.
 *
 * A lease is a small file per `(job_id, chapter_id)` created under a per-job
 * critical section and written atomically. The rule is simple: a worker may only
 * run a model request for a chapter whose lease it holds, and only the lease token
 * it holds may stage or commit the result. The token is a fencing token: after a
 * takeover the old worker's writes are refused instead of overwriting the new
 * attempt.
 *
 * Lease status is deliberately separate from the chapter's learning state
 * (`pending / reading / analyzed / …`): a lease is scheduling bookkeeping and must
 * never be written into `chapters.status`.
 *
 * @module humanities-kb/lib/learn/lease-store
 */

import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'

import { ensureDir, listDir, readJson, writeAtomic, sha256 } from '../core/fsx.js'
import { LockError, withFileLock } from '../core/lock.js'
import { pidAlive } from '../core/process-lock.js'
import { layout } from '../core/paths.js'

/** Lease states. `leased` and `staged` are the two live states. */
export const LEASE_STATUSES = Object.freeze(['leased', 'staged', 'committed', 'released', 'expired', 'failed', 'cancelled'])

/** Defaults: heartbeat well below TTL so one slow event-loop tick cannot steal a lease. */
export const LEASE_DEFAULT_TTL_MS = 60000
export const LEASE_RENEW_MS = 10000

const HOST = (() => {
  try {
    return os.hostname()
  } catch {
    return 'unknown-host'
  }
})()

/** Directory holding every lease of one job. */
export function leasesRoot(root) {
  return path.join(layout(root).root, 'learning-state', 'leases')
}

export function leaseDir(root, jobId) {
  return path.join(leasesRoot(root), String(jobId))
}

export function leaseFile(root, jobId, chapterId) {
  return path.join(leaseDir(root, jobId), `${chapterId}.json`)
}

function claimLockKey(root, jobId) {
  return path.join(leaseDir(root, jobId), '.claim.lock')
}

function newLeaseId() {
  return `lease_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
}

function newToken() {
  return randomBytes(12).toString('hex')
}

/** Read one lease, or undefined. */
export async function readLease(root, jobId, chapterId) {
  return readJson(leaseFile(root, jobId, chapterId)).catch(() => undefined)
}

/** All leases of a job, oldest first. */
export async function listLeases(root, jobId) {
  const entries = await listDir(leaseDir(root, jobId)).catch(() => [])
  const leases = []
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue
    const lease = await readJson(path.join(leaseDir(root, jobId), entry.name)).catch(() => undefined)
    if (lease !== undefined) leases.push(lease)
  }
  return leases.sort((a, b) => String(a.claimed_at).localeCompare(String(b.claimed_at)))
}

/** Lease counts for status endpoints and backpressure decisions. */
export async function leaseStats(root, jobId) {
  const leases = await listLeases(root, jobId)
  const now = Date.now()
  const live = leases.filter(lease => (lease.status === 'leased' || lease.status === 'staged') && Date.parse(lease.lease_expires_at) > now)
  return {
    total: leases.length,
    live: live.length,
    staged: leases.filter(lease => lease.status === 'staged').length,
    expired: leases.filter(lease => lease.status === 'expired').length,
    by_status: leases.reduce((acc, lease) => {
      acc[lease.status] = (acc[lease.status] ?? 0) + 1
      return acc
    }, {}),
  }
}

/**
 * True when a lease still blocks a new claim.
 *
 * A staged lease always blocks: the model result is already durable and must be
 * committed, never re-learned, even if its wall-clock TTL has elapsed. A leased
 * lease blocks until its TTL expires (then recovery may reclaim it).
 */
function isLive(lease, now) {
  if (lease === undefined) return false
  if (lease.status === 'staged') return true
  if (lease.status !== 'leased') return false
  const expires = Date.parse(lease.lease_expires_at)
  return Number.isFinite(expires) && expires > now
}

/** A light, stable fingerprint used when the caller has no full learning fingerprint. */
function fallbackFingerprint(kbId, bookId, chapterId) {
  return sha256([kbId ?? '', bookId ?? '', chapterId ?? '', 'lease-claim'].join('|'))
}

/**
 * Acquire a lease for one chapter. Serialised per job, so two concurrent callers
 * cannot both create a lease for the same chapter.
 *
 * A claim-lock wait is reported as `lock_timeout` / `lock_aborted` instead of
 * throwing: the caller must be able to say "blocked by the claim lock", which is the
 * difference between a waiting job and a job with nothing to do.
 *
 * @param {string} root knowledge-base root.
 * @param {object} input `{ jobId, kbId, workerId, chapterId, bookId, inputFingerprint, ttlMs, signal, lockTimeoutMs }`.
 * @returns {Promise<{ok: boolean, lease?: object, code?: string, holder?: object}>}
 */
export async function acquireLease(root, input) {
  const jobId = String(input.jobId)
  const chapterId = String(input.chapterId)
  const ttlMs = Number.isSafeInteger(input.ttlMs) ? Math.max(1000, input.ttlMs) : LEASE_DEFAULT_TTL_MS
  await ensureDir(leaseDir(root, jobId))
  let guarded
  try {
    guarded = await withFileLock(claimLockKey(root, jobId), async () => {
      const now = Date.now()
      const existing = await readJson(leaseFile(root, jobId, chapterId)).catch(() => undefined)
      if (isLive(existing, now)) {
        return { ok: false, code: 'lease_active', holder: summarize(existing) }
      }
      if (existing !== undefined && existing.status === 'committed') {
        return { ok: false, code: 'already_committed', holder: summarize(existing) }
      }
      const attempt = Number.isSafeInteger(existing?.attempt_count) ? existing.attempt_count + 1 : 1
      const at = new Date(now).toISOString()
      const lease = {
        lease_id: newLeaseId(),
        kb_id: input.kbId ?? null,
        job_id: jobId,
        book_id: input.bookId ?? null,
        chapter_id: chapterId,
        worker_id: String(input.workerId ?? 'worker'),
        input_fingerprint: String(input.inputFingerprint ?? fallbackFingerprint(input.kbId, input.bookId, chapterId)),
        status: 'leased',
        claimed_at: at,
        heartbeat_at: at,
        lease_expires_at: new Date(now + ttlMs).toISOString(),
        attempt_count: attempt,
        lease_token: newToken(),
        pid: process.pid,
        host: HOST,
      }
      await writeAtomic(leaseFile(root, jobId, chapterId), JSON.stringify(lease, null, 2))
      return { ok: true, lease }
    }, {
      signal: input.signal,
      timeoutMs: Number.isFinite(input.lockTimeoutMs) ? input.lockTimeoutMs : undefined,
      owner: { type: 'learning', id: jobId },
      label: `claim:${chapterId}`,
    })
  } catch (error) {
    if (error instanceof LockError && (error.code === 'LOCK_WAIT_TIMEOUT' || error.code === 'LOCK_WAIT_ABORTED')) {
      return { ok: false, code: error.code === 'LOCK_WAIT_TIMEOUT' ? 'lock_timeout' : 'lock_aborted', chapter_id: chapterId, waited_ms: error.waited_ms ?? null }
    }
    throw error
  }
  return guarded
}

/**
 * Coordinator entry point: take the next claimable chapter from an ordered
 * candidate list. Chapters already learned are reported without a lease so the
 * caller can reconcile state without paying for a model request.
 *
 * The returned `code` distinguishes *why* nothing was claimed, which the old single
 * `no_work` could not:
 *
 *   - `no_eligible_work` — every candidate was already committed/finished;
 *   - `waiting_for_lease` — candidates exist but live leases hold them;
 *   - `waiting_for_lock` — the claim lock itself could not be taken in time;
 *   - `retryable_error` — a transient file-system / lock I/O problem;
 *   - `stopped` — the caller cancelled.
 *
 * `waiting_*` must never be treated as "nothing to do": the job still has work.
 *
 * @param {string} root knowledge-base root.
 * @param {object} input `{ jobId, kbId, workerId, candidates, ttlMs, isDone, shouldStop, signal, lockTimeoutMs }`.
 */
export async function claimNextChapter(root, input) {
  const candidates = Array.isArray(input.candidates) ? input.candidates : []
  const ttlMs = Number.isSafeInteger(input.ttlMs) ? input.ttlMs : LEASE_DEFAULT_TTL_MS
  // Every candidate that could not be claimed leaves a readable reason behind, so
  // the panel can say "waiting for another worker" or "already committed" instead
  // of the useless "no work available".
  const tried = []
  const counts = { lease_active: 0, already_committed: 0, lock_timeout: 0, lock_aborted: 0, other: 0 }
  let retryable = null
  for (const target of candidates) {
    if (typeof input.shouldStop === 'function' && input.shouldStop() === true) {
      return { ok: false, code: 'stopped', tried, counts }
    }
    const chapterId = target?.chapter?.chapter_id
    if (chapterId === undefined) continue
    if (typeof input.isDone === 'function') {
      // Callers may pass a sync predicate (a Set lookup) or an async one (a file
      // check); both must be safe.
      const done = await Promise.resolve().then(() => input.isDone(target)).catch(() => false)
      if (done === true) return { ok: true, outcome: 'already_learned', target }
    }
    let acquired
    try {
      acquired = await acquireLease(root, {
        jobId: input.jobId,
        kbId: input.kbId,
        workerId: input.workerId,
        chapterId,
        bookId: target?.book?.book_id ?? null,
        inputFingerprint: typeof input.fingerprintOf === 'function' ? await input.fingerprintOf(target) : undefined,
        ttlMs,
        signal: input.signal,
        lockTimeoutMs: input.lockTimeoutMs,
      })
    } catch (error) {
      // A real I/O failure is not "no work": stop claiming and let the caller retry
      // after a backoff instead of silently draining the queue.
      retryable = { code: error?.code ?? 'EIO', message: String(error?.message ?? error).slice(0, 200) }
      tried.push({ chapter_id: chapterId, reason: 'retryable_error', detail: retryable })
      counts.other += 1
      break
    }
    if (acquired.ok === true) return { ok: true, outcome: 'claimed', target, lease: acquired.lease, tried, counts }
    if (acquired.code === 'already_committed') {
      counts.already_committed += 1
      tried.push({ chapter_id: chapterId, reason: 'already_committed', holder: acquired.holder ?? null })
      continue
    }
    if (acquired.code === 'lease_active') counts.lease_active += 1
    else if (acquired.code === 'lock_timeout') counts.lock_timeout += 1
    else if (acquired.code === 'lock_aborted') counts.lock_aborted += 1
    else counts.other += 1
    tried.push({ chapter_id: chapterId, reason: acquired.code ?? 'unknown', holder: acquired.holder ?? null, waited_ms: acquired.waited_ms ?? null })
  }
  if (retryable !== null) return { ok: false, code: 'retryable_error', error: retryable, tried, counts }
  if (counts.lock_timeout > 0) return { ok: false, code: 'waiting_for_lock', tried, counts }
  if (tried.length > 0 && counts.lock_aborted === tried.length) return { ok: false, code: 'stopped', tried, counts }
  if (counts.lease_active > 0) return { ok: false, code: 'waiting_for_lease', tried, counts }
  if (counts.other > 0) return { ok: false, code: 'retryable_error', tried, counts, error: { code: 'CLAIM_UNKNOWN_OUTCOME' } }
  return { ok: false, code: 'no_eligible_work', tried, counts }
}

/** Renew a live lease. A forged/stale token is refused, never silently accepted. */
export async function renewLease(root, lease, options = {}) {
  if (lease === undefined || lease === null) return { ok: false, code: 'no_lease' }
  const jobId = String(lease.job_id)
  const chapterId = String(lease.chapter_id)
  const ttlMs = Number.isSafeInteger(options.ttlMs) ? Math.max(1000, options.ttlMs) : LEASE_DEFAULT_TTL_MS
  await ensureDir(leaseDir(root, jobId))
  return withFileLock(claimLockKey(root, jobId), async () => {
    const current = await readJson(leaseFile(root, jobId, chapterId)).catch(() => undefined)
    if (current === undefined) return { ok: false, code: 'missing' }
    if (current.lease_token !== lease.lease_token) return { ok: false, code: 'fencing_mismatch', current: summarize(current) }
    if (current.status !== 'leased' && current.status !== 'staged') {
      return { ok: false, code: 'not_live', current: summarize(current) }
    }
    const now = Date.now()
    const next = {
      ...current,
      heartbeat_at: new Date(now).toISOString(),
      lease_expires_at: new Date(now + ttlMs).toISOString(),
    }
    await writeAtomic(leaseFile(root, jobId, chapterId), JSON.stringify(next, null, 2))
    return { ok: true, lease: next }
  }, { owner: { type: 'learning', id: jobId }, label: `renew:${chapterId}` })
}

/** Transition a lease the caller still owns (`staged`, `committed`, `failed`, …). */
export async function markLease(root, lease, status, extra = {}) {
  if (lease === undefined || lease === null) return { ok: false, code: 'no_lease' }
  if (!LEASE_STATUSES.includes(status)) return { ok: false, code: 'bad_status' }
  const jobId = String(lease.job_id)
  const chapterId = String(lease.chapter_id)
  await ensureDir(leaseDir(root, jobId))
  return withFileLock(claimLockKey(root, jobId), async () => {
    const current = await readJson(leaseFile(root, jobId, chapterId)).catch(() => undefined)
    if (current === undefined) return { ok: false, code: 'missing' }
    if (current.lease_token !== lease.lease_token) return { ok: false, code: 'fencing_mismatch' }
    const next = {
      ...current,
      ...extra,
      status,
      heartbeat_at: new Date().toISOString(),
      [`${status}_at`]: new Date().toISOString(),
    }
    await writeAtomic(leaseFile(root, jobId, chapterId), JSON.stringify(next, null, 2))
    return { ok: true, lease: next }
  }, { owner: { type: 'learning', id: jobId }, label: `${status}:${chapterId}` })
}

/** Release a lease so the chapter may be claimed again. */
export async function releaseLease(root, lease, options = {}) {
  const status = options.status === 'failed' || options.status === 'cancelled' ? options.status : 'released'
  return markLease(root, lease, status, options.reason === undefined ? {} : { reason: String(options.reason).slice(0, 300) })
}

/**
 * Fencing check used before staging or committing a result: the caller must still
 * own this exact lease token. Expiry alone does not revoke ownership (a slow model
 * call may outlive one renewal); a takeover replaces the token, which does.
 */
export async function assertLeaseOwner(root, lease) {
  if (lease === undefined || lease === null) return { ok: false, code: 'no_lease' }
  const current = await readLease(root, lease.job_id, lease.chapter_id)
  if (current === undefined) return { ok: false, code: 'missing' }
  if (current.lease_token !== lease.lease_token) return { ok: false, code: 'fencing_mismatch', current: summarize(current) }
  if (current.status !== 'leased' && current.status !== 'staged') {
    return { ok: false, code: 'not_live', current: summarize(current) }
  }
  return { ok: true, current }
}

/**
 * Whether the process that took a lease is known to be gone.
 *
 * A TTL is a safety net, not a liveness test: after a crash the chapter sits locked
 * for up to 60 s even though nobody is working on it, so a resume either waits or
 * (worse) skips that chapter and spends its quota on a later one. The pid answers
 * the question directly on the same host.
 *
 * Same-process leases are judged by heartbeat age instead: the pid is obviously
 * alive, but a run that stopped renewing is not working on the chapter any more.
 */
function ownerIsGone(lease, now) {
  if (!Number.isSafeInteger(lease?.pid) || lease.pid <= 0) return false
  if (lease.pid === process.pid) {
    const beat = Date.parse(lease.heartbeat_at ?? lease.claimed_at ?? '')
    return !Number.isFinite(beat) || now - beat > LEASE_RENEW_MS * 3
  }
  if (lease.host !== undefined && lease.host !== null && lease.host !== HOST) return false
  return pidAlive(lease.pid) !== true
}

/**
 * Mark expired `leased` leases as expired so the coordinator can reclaim them.
 * `staged` leases stay staged: their model result is recoverable and must be
 * committed instead of being re-run.
 *
 * A `leased` row is reclaimed when either its TTL elapsed or the worker that owns it
 * is provably gone (dead pid, or a stale heartbeat in this process).
 */
export async function reapExpiredLeases(root, jobId, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  const reaped = []
  for (const lease of await listLeases(root, jobId)) {
    if (lease.status !== 'leased') continue
    const expires = Date.parse(lease.lease_expires_at)
    const expired = Number.isFinite(expires) && expires <= now
    const orphaned = ownerIsGone(lease, now)
    if (!expired && !orphaned) continue
    const marked = await markLease(root, lease, 'expired', { reason: expired ? 'lease ttl elapsed' : 'owner process exited' })
    if (marked.ok) reaped.push(marked.lease)
  }
  return reaped
}

/** Compact view for status payloads. */
export function summarize(lease) {
  if (lease === undefined || lease === null) return null
  return {
    lease_id: lease.lease_id,
    chapter_id: lease.chapter_id,
    book_id: lease.book_id ?? null,
    worker_id: lease.worker_id ?? null,
    status: lease.status,
    attempt_count: lease.attempt_count ?? 0,
    claimed_at: lease.claimed_at ?? null,
    heartbeat_at: lease.heartbeat_at ?? null,
    lease_expires_at: lease.lease_expires_at ?? null,
  }
}
