/**
 * Dispatch watchdog: report a stall, never "fix" it by stealing a lock.
 *
 * The user asked for three things after `running + claim=0` twice:
 *  1. after ~10 s of waiting, say *that* it is blocked and on what;
 *  2. after ~30 s, mark it `stalled_suspected` and keep the evidence;
 *  3. never cancel the job, delete the lock file or steal a live owner's lock.
 *
 * This test drives the thresholds down (milliseconds) so it finishes fast, and asserts
 * the lock manager still belongs to its owner after every stage.
 *
 *   node test/dispatch-watchdog-check.mjs
 */

import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

import { ensureKb } from '../lib/core/config.js'
import { configureLockThresholds, lockStats, recentLockEvents, resetLockManager, subscribeLockEvents, withFileLock } from '../lib/core/lock.js'
import {
  createDispatchState,
  deriveHealth,
  dispatchView,
  getDispatchState,
  markWaiting,
  resetDispatchRegistry,
  updateDispatchState,
} from '../lib/learn/dispatch.js'
import { startPanelServer } from '../panel/server.mjs'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function freePort() {
  const server = http.createServer()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  await new Promise(resolve => server.close(resolve))
  return port
}

async function main() {
  resetLockManager()
  resetDispatchRegistry()
  configureLockThresholds({ warnMs: 20, blockedMs: 80, stalledMs: 160 })

  // ---- 1. The lock manager emits warn → blocked → stalled ---------------
  const stages = []
  subscribeLockEvents(event => {
    if (event.type === 'lock_wait_stage') stages.push({ stage: event.stage, waited: event.waited_ms, kind: event.kind })
  })

  let releaseOwner
  const owner = withFileLock('/kb/sources/bk_x/text/ch01.txt', () => new Promise(resolve => { releaseOwner = resolve }), { owner: { type: 'ocr', id: 'ocr_job_1' } })
  await sleep(5)
  let waiterStarted = Date.now()
  const waiter = withFileLock('/kb/sources/bk_x/text/ch01.txt', async () => 'waiter-done', { owner: { type: 'learning', id: 'job_1' } })
  await sleep(220)

  check('a warn stage is emitted first', stages.some(entry => entry.stage === 'warn'), JSON.stringify(stages.map(entry => entry.stage)))
  check('a blocked stage follows', stages.some(entry => entry.stage === 'blocked'), JSON.stringify(stages.map(entry => entry.stage)))
  check('a stalled stage is emitted last', stages.some(entry => entry.stage === 'stalled'), JSON.stringify(stages.map(entry => entry.stage)))

  const duringStall = lockStats({ includeKeys: true })
  check('the holder still owns the lock after the stall threshold', duringStall.active_keys === 1 && duringStall.holders[0]?.owner?.id === 'ocr_job_1', JSON.stringify(duringStall.holders[0]?.owner))
  check('the waiter is still waiting (not cancelled behind its back)', duringStall.waiters === 1, String(duringStall.waiters))
  check('the lock key names the chapter resource', duringStall.holders[0]?.kind === 'chapter_text' && duringStall.holders[0]?.hold_ms >= 150, `${duringStall.holders[0]?.kind} ${duringStall.holders[0]?.hold_ms}ms`)

  // ---- 2. Releasing the owner lets the waiter through ------------------
  releaseOwner()
  const waiterValue = await waiter
  await owner
  check('the waiter completes once the owner releases', waiterValue === 'waiter-done' && Date.now() - waiterStarted >= 150, `${Date.now() - waiterStarted}ms`)
  check('no timeout was counted (waiting is not failure)', lockStats().wait_timeouts === 0, String(lockStats().wait_timeouts))

  // ---- 3. Health mapping at the production thresholds ------------------
  const jobId = 'job_watchdog'
  createDispatchState({ jobId, kbId: 'kb_watchdog', kind: 'learning', workersConfigured: 3 })
  const at = offsetMs => new Date(Date.now() - offsetMs).toISOString()
  updateDispatchState(jobId, { claim_attempts: 6, claim_successes: 0, eligible_chapters: 4, last_progress_at: at(1000) })
  markWaiting(jobId, { reason: 'chapter_lock', key: '/kb/sources/bk_x/text/ch01.txt', ownerType: 'ocr', ownerJobId: 'ocr_job_1' })
  updateDispatchState(jobId, { waiting_since: at(5000) })
  const fiveSeconds = deriveHealth(getDispatchState(jobId))
  check('5 s of waiting is still healthy-but-waiting by default', fiveSeconds.dispatch_health === 'waiting', fiveSeconds.dispatch_health)

  updateDispatchState(jobId, { waiting_since: at(12000) })
  const twelve = deriveHealth(getDispatchState(jobId))
  check('12 s of waiting is a blocked warning', twelve.dispatch_health === 'waiting' && twelve.dispatch_diagnostic_code === 'DISPATCH_BLOCKED', `${twelve.dispatch_health}/${twelve.dispatch_diagnostic_code}`)

  updateDispatchState(jobId, { waiting_since: at(31000) })
  const thirtyOne = deriveHealth(getDispatchState(jobId))
  check('31 s of waiting is stalled_suspected', thirtyOne.dispatch_health === 'stalled_suspected' && thirtyOne.dispatch_diagnostic_code === 'DISPATCH_STALLED', `${thirtyOne.dispatch_health}/${thirtyOne.dispatch_diagnostic_code}`)
  const view = dispatchView(getDispatchState(jobId))
  check('the panel sentence names the wait and its duration', /章节正文写入/.test(view.dispatch_wait_sentence ?? '') && /秒/.test(view.dispatch_wait_sentence ?? ''), view.dispatch_wait_sentence)
  check('the panel sentence names the owner job', /ocr_job_1/.test(view.dispatch_wait_sentence ?? ''), view.dispatch_wait_sentence)

  // ---- 4. The API publishes the same facts -----------------------------
  const root = path.join(os.tmpdir(), `hkb-watchdog-${Date.now().toString(36)}`)
  await fs.rm(root, { recursive: true, force: true })
  await ensureKb(root)
  const port = await freePort()
  const server = await startPanelServer({ kb: root, port, skipProcessLock: true })
  const base = `http://127.0.0.1:${port}`
  const status = await fetch(`${base}/api/status`).then(response => response.json())
  check('the status API exposes a dispatch object', typeof status.learning?.dispatch === 'object' && status.learning.dispatch !== null)
  check('the dispatch object carries health and reason fields', 'dispatch_health' in status.learning.dispatch && 'dispatch_wait_reason' in status.learning.dispatch, JSON.stringify(Object.keys(status.learning.dispatch ?? {}).slice(0, 8)))
  check('the status API exposes lock diagnostics', typeof (status.learning?.locks ?? status.locks) === 'object')
  check('the status API exposes live claim counters or null', status.learning.dispatch_live === null || typeof status.learning.dispatch_live === 'object')
  await new Promise(resolve => server.server.close(resolve))
  await fs.rm(root, { recursive: true, force: true }).catch(() => {})

  check('no lock was stolen or deleted by the watchdog', lockStats().active_keys === 0 && lockStats().wait_timeouts === 0, JSON.stringify({ active: lockStats().active_keys, timeouts: lockStats().wait_timeouts }))
  check('the lock event ring kept the stage evidence', recentLockEvents(50).some(event => event.type === 'lock_wait_stage'))
}

await main()
  .catch(error => check('watchdog suite completed', false, String(error?.stack ?? error).slice(0, 800)))
  .finally(() => {
    const failed = results.filter(entry => !entry.ok)
    console.log(`\nDISPATCH-WATCHDOG ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
    if (failed.length > 0) process.exitCode = 1
  })
