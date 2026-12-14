/**
 * Lock-map lifecycle: 10,000 distinct keys must not accumulate.
 *
 * The old implementation kept one entry in `tails` for every file it had ever seen, for
 * the lifetime of the host. A chapter-per-key workload (every chapter body, every page
 * state, every job file) therefore grew the map monotonically — the manual listed this
 * as a known gap. v2.1 drops an entry as soon as it has no holder and no waiters.
 *
 *   node test/lock-manager-memory-check.mjs
 */

import { lockCount, lockStats, resetLockManager, withFileLock } from '../lib/core/lock.js'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

resetLockManager()

const TOTAL = 10000
const samples = []
const started = Date.now()
for (let at = 0; at < TOTAL; at += 1) {
  await withFileLock(`chapter-${at}`, async () => undefined)
  if (at % 2000 === 1999) samples.push(lockCount())
}
const elapsed = Date.now() - started
const snapshot = lockStats()

check(`${TOTAL} distinct keys all acquired and released`, snapshot.acquisitions === TOTAL && snapshot.releases === TOTAL, JSON.stringify({ acq: snapshot.acquisitions, rel: snapshot.releases }))
check('the key map is empty after the last release', snapshot.total_keys === 0, String(snapshot.total_keys))
check('memory does not grow with key count', samples.every(value => value === 0), JSON.stringify(samples))
check('the observed peak key count stays bounded', snapshot.max_keys_observed <= 2, String(snapshot.max_keys_observed))
check(`10k keys complete in a sane time (${elapsed} ms)`, elapsed < 30000, `${elapsed}ms`)

// ---- Contended workload: 2,000 keys × 5 waiters each -------------------
resetLockManager()
const batches = []
for (let at = 0; at < 2000; at += 1) {
  for (let waiter = 0; waiter < 5; waiter += 1) {
    batches.push(withFileLock(`contended-${at}`, async () => undefined))
  }
  if (at % 400 === 0) await Promise.all(batches.splice(0, batches.length))
}
await Promise.all(batches)
const contended = lockStats()
check('contended workload leaves no key behind', contended.total_keys === 0, String(contended.total_keys))
check('contended workload records wait samples', contended.wait_ms.count > 0, JSON.stringify(contended.wait_ms))
check('no acquisition is released twice', contended.release_errors === 0, String(contended.release_errors))

const failed = results.filter(entry => !entry.ok)
console.log(`\nLOCK-MANAGER-MEMORY ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
if (failed.length > 0) process.exitCode = 1
