/**
 * Lock-manager recovery: a failing holder must not poison the queue.
 *
 * The original implementation chained `tails.set(key, result.then(noop, noop))`, which
 * looked safe but had no way to prove it. These checks are the proof:
 *
 *  - a critical section that throws still releases the lock;
 *  - the next waiter runs (and in FIFO order);
 *  - the release count equals the acquisition count (no double release, no leak);
 *  - a long mixed workload of failures and successes still drains to zero live keys.
 *
 *   node test/lock-manager-recovery-check.mjs
 */

import { configureLockThresholds, lockStats, resetLockManager, withFileLock } from '../lib/core/lock.js'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

resetLockManager()
configureLockThresholds({ warnMs: 50, blockedMs: 200, stalledMs: 500 })

// ---- 1. First holder throws, second acquires ------------------------------
let secondRan = false
const first = withFileLock('recovery-a', async () => {
  throw new Error('deliberate failure inside the critical section')
})
const second = withFileLock('recovery-a', async () => {
  secondRan = true
  return 'ok'
})
let firstError = null
await first.catch(error => { firstError = error })
const secondValue = await second
check('the failing holder rejects to its own caller', firstError?.message === 'deliberate failure inside the critical section', String(firstError?.message))
check('the next waiter still acquires the same key', secondRan === true && secondValue === 'ok')
const afterFailures = lockStats()
check('release count equals acquisition count', afterFailures.releases === afterFailures.acquisitions, JSON.stringify({ acq: afterFailures.acquisitions, rel: afterFailures.releases }))
check('an idle key is dropped from the map', afterFailures.total_keys === 0, String(afterFailures.total_keys))

// ---- 2. Rejections inside a queue of three do not skip anyone ------------
const order = []
const throwing = withFileLock('recovery-b', async () => {
  order.push('holder')
  await new Promise(resolve => setTimeout(resolve, 5))
  throw new Error('b-holder failed')
})
const waiterOne = withFileLock('recovery-b', async () => { order.push('one') })
const waiterTwo = withFileLock('recovery-b', async () => { order.push('two') })
await Promise.allSettled([throwing, waiterOne, waiterTwo])
check('waiters keep FIFO order after a failure', order.join(',') === 'holder,one,two', order.join(','))

// ---- 3. A rejected holder does not leave a permanently rejected chain -----
for (let at = 0; at < 5; at += 1) {
  await withFileLock('recovery-c', async () => { throw new Error(`fail-${at}`) }).catch(() => {})
}
const survivor = await withFileLock('recovery-c', async () => 'survived')
check('five consecutive failures still allow the sixth acquisition', survivor === 'survived')

// ---- 4. Mixed stress: errors and successes interleaved -------------------
let ran = 0
const stress = []
for (let at = 0; at < 200; at += 1) {
  const shouldFail = at % 7 === 0
  stress.push(withFileLock(`stress-${at % 5}`, async () => {
    ran += 1
    if (shouldFail) throw new Error('stress failure')
    return at
  }).catch(() => undefined))
}
await Promise.all(stress)
const snapshot = lockStats()
check('every body ran exactly once', ran === 200, String(ran))
check('stress leaves no live key behind', snapshot.total_keys === 0, String(snapshot.total_keys))
check('stress acquires and releases the same number of times', snapshot.acquisitions === snapshot.releases, JSON.stringify({ acq: snapshot.acquisitions, rel: snapshot.releases }))
check('no release mismatch was recorded', snapshot.release_errors === 0, String(snapshot.release_errors))

const failed = results.filter(entry => !entry.ok)
console.log(`\nLOCK-MANAGER-RECOVERY ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
if (failed.length > 0) process.exitCode = 1
