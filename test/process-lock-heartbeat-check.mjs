/**
 * Writer-lock heartbeat: a stale lock must not block the panel forever.
 *
 * Background (11-30 incident): DSH exited without releasing `.hkb-writer.lock`.
 * On the next start the recorded pid had been recycled to a process this host
 * cannot open, so `process.kill(pid, 0)` failed with EPERM 鈥?which `pidAlive`
 * reports as "alive". The start-time cross-check that is supposed to expose PID
 * reuse needs to spawn PowerShell, and in a sandbox that spawn fails with EPERM,
 * so the check is unavailable. The result was a lock that looked held by a live
 * writer for 847 minutes; `startPanel` returned `LOCKED`, the panel never bound
 * port 7860, and the DSH window showed "panel not responding".
 *
 * The lock already records a heartbeat but nothing ever read it. These checks pin
 * the rule down: when the recorded process cannot be verified, a heartbeat that
 * nobody refreshed for several intervals proves the writer is gone 鈥?recover it.
 * When the heartbeat is fresh, or the recorded process is positively verified,
 * the lock stays refused.
 *
 *   node test/process-lock-heartbeat-check.mjs
 */

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import {
  acquireProcessLock,
  inspectProcessLock,
  lockFile,
  releaseProcessLock,
  STALE_HEARTBEAT_MS,
} from '../lib/core/process-lock.js'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  \u2014 ${detail}` : ''}`)
}

const ROOT = await fs.mkdtemp(path.join(os.tmpdir(), 'hkb-wlock-'))
const HOST = os.hostname()
const MINUTE = 60 * 1000

/** Deterministic probe seam: no real PID or PowerShell involved. */
const unverifiable = { pidAlive: () => true, processStartTime: async () => null }
const verified = startedAt => ({ pidAlive: () => true, processStartTime: async () => startedAt })
const deadPid = { pidAlive: () => false, processStartTime: async () => null }

let seq = 0
async function freshRoot() {
  seq += 1
  const root = path.join(ROOT, `case-${seq}`)
  await fs.mkdir(root, { recursive: true })
  return root
}

async function plant(root, overrides = {}) {
  const record = {
    pid: 424242,
    host: HOST,
    process_started_at: new Date(Date.now() - 12 * 60 * MINUTE).toISOString(),
    acquired_at: new Date(Date.now() - 12 * 60 * MINUTE).toISOString(),
    heartbeat_at: new Date(Date.now() - MINUTE).toISOString(),
    kb_id: 'kb_test',
    token: 'previous-holder-token',
    ...overrides,
  }
  await fs.writeFile(lockFile(root), JSON.stringify(record, null, 2), 'utf8')
  return record
}

/** Run one acquire attempt and always give the lock back. */
async function attempt(root, options) {
  const result = await acquireProcessLock(root, options)
  if (result.ok === true) await releaseProcessLock(result.lock)
  return result
}

// ---- 1. Fresh heartbeat + unverifiable process: still refused -------------
{
  const root = await freshRoot()
  const planted = await plant(root)
  const result = await attempt(root, { kbId: 'kb_test', probe: unverifiable })
  const after = await inspectProcessLock(root)
  check('fresh heartbeat keeps the lock refused when the process cannot be verified', result.ok === false && result.code === 'LOCKED', result.code ?? '')
  check('a refused acquire leaves the holder record untouched', after?.token === planted.token && after?.pid === planted.pid)
}

// ---- 2. Stale heartbeat + unverifiable process: recovered -----------------
// This is the 11-30 case; before the fix it returned LOCKED forever.
{
  const root = await freshRoot()
  const planted = await plant(root, { heartbeat_at: new Date(Date.now() - 2 * 60 * MINUTE).toISOString() })
  const result = await attempt(root, { kbId: 'kb_test', probe: unverifiable })
  check('a heartbeat older than the stale threshold recovers the lock', result.ok === true && result.recovered === true, JSON.stringify({ code: result.code ?? null, recovered: result.recovered ?? null }))
  check('recovery records the previous holder for the audit trail', result.recovered === true && result.lock?.recovered?.pid === planted.pid && result.lock?.recovered?.token === undefined, JSON.stringify(result.lock?.recovered ?? null))
}

// ---- 3. Exactly at the boundary is not stale yet -------------------------
{
  const root = await freshRoot()
  await plant(root, { heartbeat_at: new Date(Date.now() - (STALE_HEARTBEAT_MS - MINUTE)).toISOString() })
  const result = await attempt(root, { kbId: 'kb_test', probe: unverifiable })
  check('a heartbeat just inside the threshold is not treated as abandoned', result.ok === false && result.code === 'LOCKED', result.code ?? '')
}

// ---- 4. No heartbeat recorded at all stays conservative ------------------
{
  const root = await freshRoot()
  await plant(root, { heartbeat_at: undefined, acquired_at: undefined })
  const result = await attempt(root, { kbId: 'kb_test', probe: unverifiable })
  check('a lock with no heartbeat is refused rather than stolen', result.ok === false && result.code === 'LOCKED', result.code ?? '')
}

// ---- 5. Positively verified live owner is never stolen -------------------
{
  const root = await freshRoot()
  const planted = await plant(root, { heartbeat_at: new Date(Date.now() - 60 * MINUTE).toISOString() })
  const result = await attempt(root, { kbId: 'kb_test', probe: verified(planted.process_started_at) })
  check('a verified live owner keeps the lock even with an old heartbeat', result.ok === false && result.code === 'LOCKED', result.code ?? '')
}

// ---- 6. Verified PID reuse is still refused, not auto-stolen -------------
{
  const root = await freshRoot()
  await plant(root)
  const result = await attempt(root, { kbId: 'kb_test', probe: verified('2000-01-01T00:00:00.000Z') })
  check('a verified PID reuse still asks for a human decision', result.ok === false && result.code === 'LOCK_PID_REUSE', result.code ?? '')
}

// ---- 7. Dead pid is recovered without a heartbeat at all ----------------
{
  const root = await freshRoot()
  await plant(root, { heartbeat_at: undefined })
  const result = await attempt(root, { kbId: 'kb_test', probe: deadPid })
  check('a provably dead pid is recovered without consulting the heartbeat', result.ok === true && result.recovered === true, JSON.stringify({ code: result.code ?? null, recovered: result.recovered ?? null }))
}

// ---- 8. Another host is never recovered ---------------------------------
{
  const root = await freshRoot()
  await plant(root, { host: 'some-other-machine', heartbeat_at: new Date(Date.now() - 48 * 60 * MINUTE).toISOString() })
  const result = await attempt(root, { kbId: 'kb_test', probe: unverifiable })
  check('a lock from another host is never recovered locally', result.ok === false && result.code === 'LOCK_OTHER_HOST', result.code ?? '')
}

// ---- 9. An unreadable lock is never deleted -----------------------------
{
  const root = await freshRoot()
  await fs.writeFile(lockFile(root), 'not a json lock', 'utf8')
  const result = await attempt(root, { kbId: 'kb_test', probe: unverifiable })
  check('an unreadable lock is refused, not deleted', result.ok === false && result.code === 'LOCK_UNREADABLE', result.code ?? '')
}

await fs.rm(ROOT, { recursive: true, force: true }).catch(() => {})

const failed = results.filter(entry => !entry.ok)
console.log(`\nPROCESS-LOCK-HEARTBEAT ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
if (failed.length > 0) process.exitCode = 1
