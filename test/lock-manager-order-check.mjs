/**
 * Lock ordering: two tasks that need the same two resources in opposite order.
 *
 * `withChapterSourceLocks` used to acquire chapter locks one by one in caller order.
 * Two batches that touch {A,B} and {B,A} could then deadlock with no timeout to break
 * it. v2.1 sorts keys before acquisition and releases in reverse order; this test is
 * the adversarial case that must keep passing.
 *
 *   node test/lock-manager-order-check.mjs
 */

import { lockStats, resetLockManager, withFileLock, withFileLocks } from '../lib/core/lock.js'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

resetLockManager()

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

// ---- 1. Opposite order batch acquisition --------------------------------
const seen = []
let deadlocked = false
const timer = setTimeout(() => { deadlocked = true }, 3000)
try {
  const forward = withFileLocks(['order-a', 'order-b'], async () => {
    seen.push('forward:in')
    await sleep(10)
    seen.push('forward:out')
  })
  const backward = withFileLocks(['order-b', 'order-a'], async () => {
    seen.push('backward:in')
    await sleep(10)
    seen.push('backward:out')
  })
  await Promise.all([forward, backward])
} finally {
  clearTimeout(timer)
}
check('opposite-order batches do not deadlock', deadlocked === false)
check('both batches ran to completion', seen.filter(entry => entry.endsWith(':out')).length === 2, seen.join(','))

// ---- 2. Repeated adversarial rounds ------------------------------------
resetLockManager()
let rounds = 0
for (let at = 0; at < 50; at += 1) {
  const a = withFileLocks([`round-${at}-x`, `round-${at}-y`, `round-${at}-z`], async () => {
    await sleep(1)
    rounds += 1
  })
  const b = withFileLocks([`round-${at}-z`, `round-${at}-x`, `round-${at}-y`], async () => {
    await sleep(1)
    rounds += 1
  })
  // A third task overlapping only one key: must still make progress.
  const c = withFileLock(`round-${at}-y`, async () => { rounds += 1 })
  await Promise.all([a, b, c])
}
check('50 adversarial rounds all complete', rounds === 150, String(rounds))

// ---- 3. Overlapping single-key work is not starved by batch holders ----
resetLockManager()
const order = []
const batchA = withFileLocks(['fair-a', 'fair-b'], async () => {
  order.push('batchA')
  await sleep(30)
})
const single = withFileLock('fair-a', async () => { order.push('single') })
const batchB = withFileLocks(['fair-b', 'fair-c'], async () => { order.push('batchB') })
await Promise.all([batchA, single, batchB])
// Strict interleaving order is scheduling-dependent; the invariant that matters is
// that the single-key waiter ran *after* the batch holding that key, i.e. it was not
// served out of order by a duplicate copy of the lock.
check('the single-key waiter ran after the batch that held its key', order.includes('single') && order.includes('batchA') && order.includes('batchB') && order.indexOf('single') > order.indexOf('batchA'), order.join(','))

// ---- 4. Lock stats report the batch as active keys ---------------------
resetLockManager()
await withFileLocks(['stat-a', 'stat-b', 'stat-c'], async () => {
  const snapshot = lockStats()
  check('a batch reports three active keys while held', snapshot.active_keys === 3, String(snapshot.active_keys))
})
check('the batch releases every key', lockStats().total_keys === 0, String(lockStats().total_keys))

const failed = results.filter(entry => !entry.ok)
console.log(`\nLOCK-MANAGER-ORDER ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
if (failed.length > 0) process.exitCode = 1
