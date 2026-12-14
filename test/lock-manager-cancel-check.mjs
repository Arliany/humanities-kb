/**
 * Lock-manager cancellation: a waiter can give up, a holder is never revoked.
 *
 * The rule the whole design rests on: `AbortSignal` / `timeoutMs` remove *the waiter*
 * from the queue. They never delete a live holder's lock and never let a second writer
 * into the critical section. These checks pin that down:
 *
 *  - abort while queued → LOCK_WAIT_ABORTED, holder keeps running;
 *  - timeout while queued → LOCK_WAIT_TIMEOUT, holder keeps running;
 *  - after both, a third caller still acquires the key (the queue is intact);
 *  - aborting before waiting fails fast and takes no lock;
 *  - the holder's own work is unaffected by waiters leaving.
 *
 *   node test/lock-manager-cancel-check.mjs
 */

import { LockError, configureLockThresholds, lockStats, resetLockManager, withFileLock } from '../lib/core/lock.js'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

resetLockManager()
configureLockThresholds({ warnMs: 20, blockedMs: 100, stalledMs: 300 })

let releaseHolder
const holderFinished = new Promise(resolve => { releaseHolder = resolve })
let holderSawWaiterAbort = false
// The holder deliberately takes a while: waiters must be able to leave meanwhile.
const holder = withFileLock('cancel-a', async () => {
  await new Promise(resolve => setTimeout(resolve, 120))
  holderSawWaiterAbort = true
  return 'holder-done'
}, { owner: { type: 'test', id: 'holder' } })

// ---- 1. Abort while queued ----------------------------------------------
const controller = new AbortController()
const aborted = withFileLock('cancel-a', async () => 'should-not-run', { signal: controller.signal })
setTimeout(() => controller.abort(), 20)
let abortError = null
await aborted.catch(error => { abortError = error })
check('aborted waiter rejects with LOCK_WAIT_ABORTED', abortError instanceof LockError && abortError.code === 'LOCK_WAIT_ABORTED', String(abortError?.code))
check('holder is still running after the waiter aborted', holderFinished !== null && lockStats().active_keys === 1, String(lockStats().active_keys))

// ---- 2. Timeout while queued -------------------------------------------
const timed = withFileLock('cancel-a', async () => 'should-not-run', { timeoutMs: 30 })
let timeoutError = null
await timed.catch(error => { timeoutError = error })
check('timed-out waiter rejects with LOCK_WAIT_TIMEOUT', timeoutError instanceof LockError && timeoutError.code === 'LOCK_WAIT_TIMEOUT', String(timeoutError?.code))
const during = lockStats()
check('the live holder still owns the key after a timeout', during.active_keys === 1 && during.waiters === 0, JSON.stringify({ active: during.active_keys, waiters: during.waiters }))

// ---- 3. The holder is not disturbed ------------------------------------
const holderValue = await holder
check('the holder completed its critical section', holderValue === 'holder-done' && holderSawWaiterAbort === true)
check('a timeout never incremented the holder count', lockStats().acquisitions === 1, String(lockStats().acquisitions))

// ---- 4. A third caller still acquires the key --------------------------
const later = await withFileLock('cancel-a', async () => 'later-ok')
check('a later caller acquires the lock normally', later === 'later-ok')
check('queue is empty and the key is reclaimed', lockStats().total_keys === 0, String(lockStats().total_keys))

// ---- 5. Aborting before waiting fails fast -----------------------------
const preAborted = new AbortController()
preAborted.abort()
const start = Date.now()
let fastError = null
await withFileLock('cancel-b', async () => 'nope', { signal: preAborted.signal }).catch(error => { fastError = error })
check('an already-aborted signal fails fast', fastError instanceof LockError && fastError.code === 'LOCK_WAIT_ABORTED' && Date.now() - start < 50, `${Date.now() - start}ms`)
check('failing fast did not create a lock entry', lockStats().total_keys === 0, String(lockStats().total_keys))

// ---- 6. Abort during a long queue: only that waiter leaves -------------
resetLockManager()
let releaseLong
const longHolder = withFileLock('cancel-c', async () => new Promise(resolve => { releaseLong = resolve }))
const ctrl = new AbortController()
const leaving = withFileLock('cancel-c', async () => 'left', { signal: ctrl.signal })
setTimeout(() => ctrl.abort(), 20)
await leaving.catch(() => {})
const queuedAfterAbort = lockStats()
check('the aborted waiter is gone from the queue', queuedAfterAbort.waiters === 0, String(queuedAfterAbort.waiters))
releaseLong('held')
await longHolder
check('the holder still finishes', true)

const failed = results.filter(entry => !entry.ok)
console.log(`\nLOCK-MANAGER-CANCEL ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
if (failed.length > 0) process.exitCode = 1
