/**
 * `running + claim=0` must have a reason — and never be `no_work` when work exists.
 *
 * This is the semantics the two reported incidents lacked: the panel showed a running
 * job with zero claims, and nothing distinguished
 *
 *   1. the library really has no eligible chapter;
 *   2. the claim lock could not be taken;
 *   3. other workers hold live leases on every candidate;
 *   4. the claim I/O failed transiently.
 *
 * The first is a normal ending; 2–4 must keep the job alive and say so. Every scenario
 * here uses a temporary knowledge base and a temporary job id.
 *
 *   node test/claim-zero-semantics-check.mjs
 */

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { ensureKb } from '../lib/core/config.js'
import { configureLockThresholds, resetLockManager, withFileLock } from '../lib/core/lock.js'
import { acquireLease, claimNextChapter, leaseDir } from '../lib/learn/lease-store.js'
import {
  createDispatchState,
  deriveHealth,
  getDispatchState,
  markWaiting,
  resetDispatchRegistry,
  updateDispatchState,
} from '../lib/learn/dispatch.js'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

const candidate = (bookId, chapterId) => ({
  book: { book_id: bookId, title: bookId },
  chapter: { chapter_id: chapterId, title: chapterId, status: 'pending' },
})

async function main() {
  resetLockManager()
  resetDispatchRegistry()
  configureLockThresholds({ warnMs: 20, blockedMs: 60, stalledMs: 150 })
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hkb-claimzero-'))
  const kb = await ensureKb(root)
  const jobId = 'job_claim_semantics'
  const kbId = kb.kb_id

  // ---- 1. Truly nothing to claim --------------------------------------
  const empty = await claimNextChapter(root, { jobId, kbId, workerId: 'w1', candidates: [], ttlMs: 60000 })
  check('an empty candidate list is no_eligible_work', empty.ok === false && empty.code === 'no_eligible_work', String(empty.code))

  // ---- 2. Every candidate already committed ---------------------------
  const committedJob = 'job_claim_committed'
  const first = await acquireLease(root, { jobId: committedJob, kbId, workerId: 'w0', chapterId: 'bk_a_ch1', bookId: 'bk_a', ttlMs: 60000 })
  await fs.writeFile(
    path.join(leaseDir(root, committedJob), 'bk_a_ch1.json'),
    JSON.stringify({ ...first.lease, status: 'committed' }, null, 2),
  )
  const committed = await claimNextChapter(root, {
    jobId: committedJob, kbId, workerId: 'w1', candidates: [candidate('bk_a', 'bk_a_ch1')], ttlMs: 60000,
  })
  check('an already-committed chapter is no_eligible_work', committed.ok === false && committed.code === 'no_eligible_work', String(committed.code))

  // ---- 3. Live lease held by another worker ---------------------------
  const leased = await acquireLease(root, { jobId, kbId, workerId: 'w-other', chapterId: 'bk_b_ch1', bookId: 'bk_b', ttlMs: 60000 })
  check('a live lease was taken for the blocked scenario', leased.ok === true)
  const blocked = await claimNextChapter(root, {
    jobId, kbId, workerId: 'w1', candidates: [candidate('bk_b', 'bk_b_ch1')], ttlMs: 60000,
  })
  check('a live lease blocks the claim', blocked.ok === false)
  check('the blocked claim reports waiting_for_lease (never no_work)', blocked.code === 'waiting_for_lease', String(blocked.code))
  check('the blocker is named in the per-candidate reasons', Array.isArray(blocked.tried) && blocked.tried[0]?.reason === 'lease_active' && blocked.tried[0]?.holder?.worker_id === 'w-other', JSON.stringify(blocked.tried[0]?.holder?.worker_id))

  // ---- 4. Claim lock busy: a bounded wait, never "no work" ------------
  const lockKey = path.join(leaseDir(root, jobId), '.claim.lock')
  let releaseHolder
  const holder = withFileLock(lockKey, async () => new Promise(resolve => { releaseHolder = resolve }))
  await new Promise(resolve => setTimeout(resolve, 10))
  const lockBusy = await claimNextChapter(root, {
    jobId, kbId, workerId: 'w2', candidates: [candidate('bk_c', 'bk_c_ch1')], ttlMs: 60000, lockTimeoutMs: 40,
  })
  check('a busy claim lock times out instead of hanging', lockBusy.ok === false)
  check('the timeout is reported as waiting_for_lock', lockBusy.code === 'waiting_for_lock', String(lockBusy.code))
  releaseHolder()
  await holder
  const afterRelease = await claimNextChapter(root, {
    jobId, kbId, workerId: 'w3', candidates: [candidate('bk_c', 'bk_c_ch1')], ttlMs: 60000, lockTimeoutMs: 500,
  })
  check('the same claim succeeds once the lock is free', afterRelease.ok === true && afterRelease.outcome === 'claimed', String(afterRelease.outcome ?? afterRelease.code))

  // ---- 5. Cancellation is not "no work" ------------------------------
  const stopping = await claimNextChapter(root, {
    jobId, kbId, workerId: 'w4', candidates: [candidate('bk_d', 'bk_d_ch1')], ttlMs: 60000, shouldStop: () => true,
  })
  check('a stopped claim reports stopped', stopping.ok === false && stopping.code === 'stopped', String(stopping.code))

  // ---- 6. Dispatch health separates waiting from stalled --------------
  const watchJob = 'job_claim_watch'
  createDispatchState({ jobId: watchJob, kbId, kind: 'learning', workersConfigured: 3 })
  updateDispatchState(watchJob, {
    claim_attempts: 4,
    claim_successes: 0,
    claim_blocked_by_lock: 4,
    eligible_chapters: 7,
    last_progress_at: new Date(Date.now() - 200).toISOString(),
  })
  markWaiting(watchJob, { reason: 'claim_lock', phase: 'claim_blocked' })
  updateDispatchState(watchJob, { waiting_since: new Date(Date.now() - 200).toISOString() })
  // Dispatch thresholds are their own contract (10 s blocked / 30 s stalled in
  // production); the test shortens them explicitly instead of sleeping for 30 s.
  const stalled = deriveHealth(getDispatchState(watchJob), { thresholds: { blockedMs: 60, stalledMs: 150 } })
  check('a lock wait beyond the stalled threshold is stalled_suspected', stalled.dispatch_health === 'stalled_suspected', stalled.dispatch_health)
  check('the stalled state names the resource type', stalled.dispatch_wait_reason === 'claim_lock', stalled.dispatch_wait_reason)
  markWaiting(watchJob, { reason: 'no_eligible_work', phase: 'no_eligible_work' })
  updateDispatchState(watchJob, { waiting_since: null })
  const noWork = deriveHealth(getDispatchState(watchJob), { thresholds: { blockedMs: 60, stalledMs: 150 } })
  check('no eligible work is healthy, not stalled', noWork.dispatch_health === 'healthy', noWork.dispatch_health)
  check('the wait reason survives for the panel', noWork.dispatch_wait_reason === 'no_eligible_work', noWork.dispatch_wait_reason)

  // ---- 7. The old ambiguous code is gone -----------------------------
  const sources = await fs.readFile(new URL('../lib/learn/coordinator.js', import.meta.url), 'utf8')
  const leaseSources = await fs.readFile(new URL('../lib/learn/lease-store.js', import.meta.url), 'utf8')
  check("lease-store no longer returns the ambiguous 'no_work'", leaseSources.includes("code: 'no_work'") !== true)
  check('the coordinator distinguishes no_eligible_work from waiting', sources.includes('no_eligible_work') && sources.includes('waiting_for_lock'))

  // ---- 8. A dispatch snapshot is written outside the job schema -------
  const persistedPath = path.join(root, 'learning-state', 'dispatch', `${watchJob}.json`)
  const { persistDispatchState } = await import('../lib/learn/dispatch.js')
  await persistDispatchState(root, getDispatchState(watchJob), { force: true })
  const persisted = await fs.readFile(persistedPath, 'utf8').then(text => JSON.parse(text)).catch(() => undefined)
  check('dispatch state persists as a separate, ignorable file', persisted?.job_id === watchJob && persisted?.schema_version === 1, String(persisted?.job_id))

  await fs.rm(root, { recursive: true, force: true }).catch(() => {})
}

await main()
  .catch(error => check('claim semantics suite completed', false, String(error?.stack ?? error).slice(0, 600)))
  .finally(() => {
    const failed = results.filter(entry => !entry.ok)
    console.log(`\nCLAIM-ZERO-SEMANTICS ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
    if (failed.length > 0) process.exitCode = 1
  })
