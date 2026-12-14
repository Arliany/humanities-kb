/**
 * Lock-manager reentrancy: asking for a key you already hold must fail fast.
 *
 * Before v2.1 a nested acquisition of the same key waited for itself forever: the
 * queue had no timeout, so the only symptom was a job that never finished. Reentrancy
 * is now detected through `AsyncLocalStorage` (the keys the current async call chain
 * holds), which is the only identity that is actually correct in one process — a PID
 * cannot distinguish two concurrent tasks.
 *
 *   node test/lock-manager-reentry-check.mjs
 */

import { LockError, lockStats, resetLockManager, withFileLock, withFileLocks } from '../lib/core/lock.js'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

resetLockManager()

// ---- 1. Direct nesting on the same key ----------------------------------
let nestedError = null
let elapsed = 0
await withFileLock('reentry-a', async () => {
  const started = Date.now()
  await withFileLock('reentry-a', async () => 'inner').catch(error => { nestedError = error })
  elapsed = Date.now() - started
})
check('nested acquisition fails with LOCK_REENTRANT', nestedError instanceof LockError && nestedError.code === 'LOCK_REENTRANT', String(nestedError?.code))
check('it fails fast instead of waiting for itself', elapsed < 50, `${elapsed}ms`)

// ---- 2. Nesting a *different* key is allowed ---------------------------
const different = await withFileLock('reentry-b', async () => withFileLock('reentry-c', async () => 'nested-different'))
check('a different key can be acquired inside a critical section', different === 'nested-different')

// ---- 3. Deep async nesting is still detected ---------------------------
let deepError = null
await withFileLock('reentry-d', async () => {
  await new Promise(resolve => setTimeout(resolve, 5))
  await Promise.resolve().then(async () => {
    await withFileLock('reentry-d', async () => 'x').catch(error => { deepError = error })
  })
})
check('reentrancy is detected across async boundaries', deepError instanceof LockError && deepError.code === 'LOCK_REENTRANT', String(deepError?.code))

// ---- 4. Batch acquisition registers every key --------------------------
let batchError = null
await withFileLocks(['reentry-e', 'reentry-f'], async () => {
  await withFileLock('reentry-f', async () => 'x').catch(error => { batchError = error })
})
check('a batch-held key is refused inside the batch body', batchError instanceof LockError && batchError.code === 'LOCK_REENTRANT', String(batchError?.code))

// ---- 5. The explicit opt-out still works ------------------------------
const allowed = await withFileLock('reentry-g', async () => withFileLock('reentry-g', async () => 'allowed', { reentrancy: 'allow' }))
check("reentrancy: 'allow' runs the body without re-queuing", allowed === 'allowed')

// ---- 6. Reentrancy does not leak into a sibling task -------------------
let siblingError = null
const held = withFileLock('reentry-h', async () => {
  await new Promise(resolve => setTimeout(resolve, 30))
})
const sibling = withFileLock('reentry-h', async () => 'sibling').catch(error => { siblingError = error })
await Promise.all([held, sibling])
check('a sibling task can acquire the key after the holder finishes', siblingError === null, String(siblingError?.code))

const snapshot = lockStats()
check('reentrancy attempts are counted', snapshot.reentrant_blocked === 3, String(snapshot.reentrant_blocked))
check('no key leaked after the suite', snapshot.total_keys === 0, String(snapshot.total_keys))

const failed = results.filter(entry => !entry.ok)
console.log(`\nLOCK-MANAGER-REENTRY ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
if (failed.length > 0) process.exitCode = 1
