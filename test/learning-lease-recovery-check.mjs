/**
 * Lease-recovery contract checks (Phase 1, Sprint 2).
 *
 * Restart and takeover cases that must never lose or duplicate work:
 *  - an expired lease is reaped and can be claimed again (attempt_count +1);
 *  - the old owner's late result cannot be marked staged/committed (fencing);
 *  - a staged (model-finished) lease is never reaped away, and its staged result is
 *    listed for recovery after a restart.
 *
 *   node --experimental-sqlite test/learning-lease-recovery-check.mjs
 */

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { ensureKb } from '../lib/core/config.js'
import {
  acquireLease,
  assertLeaseOwner,
  leaseDir,
  listLeases,
  markLease,
  reapExpiredLeases,
} from '../lib/learn/lease-store.js'
import { listStaged, pendingRecovery, stageResult } from '../lib/learn/outbox.js'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

async function runEngine(root, jobIds) {
  // a tiny helper that would normally be a restart: the lease store reads from disk
  return Promise.all(jobIds.map(jobId => listLeases(root, jobId)))
}

async function main() {
  const root = path.join(os.tmpdir(), `hkb-leaserec-${Date.now().toString(36)}`)
  await fs.rm(root, { recursive: true, force: true })
  const kb = await ensureKb(root)
  const jobId = 'job_lease_recovery'

  // ---- 1. Expired lease is reaped and reclaimed with a new attempt ----------
  const first = (await acquireLease(root, { jobId, kbId: kb.kb_id, workerId: 'worker-a', chapterId: 'bk_r_ch1', bookId: 'bk_r', ttlMs: 60000 })).lease
  const file = path.join(leaseDir(root, jobId), 'bk_r_ch1.json')
  const stored = JSON.parse(await fs.readFile(file, 'utf8'))
  await fs.writeFile(file, JSON.stringify({ ...stored, lease_expires_at: new Date(Date.now() - 60000).toISOString() }, null, 2))
  const reaped = await reapExpiredLeases(root, jobId)
  check('expired lease is marked expired', reaped.some(lease => lease.chapter_id === 'bk_r_ch1' && lease.status === 'expired'), JSON.stringify(reaped.map(lease => lease.status)))
  const reclaimed = await acquireLease(root, { jobId, kbId: kb.kb_id, workerId: 'worker-b', chapterId: 'bk_r_ch1', bookId: 'bk_r', ttlMs: 60000 })
  check('expired lease can be reclaimed', reclaimed.ok === true && reclaimed.lease.attempt_count === 2 && reclaimed.lease.lease_token !== first.lease_token, JSON.stringify({ attempt: reclaimed.lease?.attempt_count }))
  check('the old owner no longer passes fencing', (await assertLeaseOwner(root, first)) .ok === false)
  const lateMark = await markLease(root, first, 'staged')
  check('the old owner cannot mark a late result as staged', lateMark.ok === false && lateMark.code === 'fencing_mismatch', JSON.stringify(lateMark))

  // ---- 2. Staged lease survives expiry: result is recoverable, not re-run ----
  const second = reclaimed.lease
  await markLease(root, second, 'staged')
  await stageResult(root, jobId, {
    chapterId: 'bk_r_ch1',
    leaseToken: second.lease_token,
    payload: { prepared: { status: 'ready', log: {}, target: { book: { book_id: 'bk_r', title: 'r' }, chapter: { chapter_id: 'bk_r_ch1', title: 'r1', status: 'pending' } }, cards: [], fingerprint: 'fp-r' } },
  })
  const stagedFile = path.join(leaseDir(root, jobId), 'bk_r_ch1.json')
  const stagedRecord = JSON.parse(await fs.readFile(stagedFile, 'utf8'))
  await fs.writeFile(stagedFile, JSON.stringify({ ...stagedRecord, lease_expires_at: new Date(Date.now() - 60000).toISOString() }, null, 2))
  const reapedAgain = await reapExpiredLeases(root, jobId)
  check('a staged lease is never reaped', reapedAgain.every(lease => lease.chapter_id !== 'bk_r_ch1'), JSON.stringify(reapedAgain.map(lease => lease.status)))
  const blocked = await acquireLease(root, { jobId, kbId: kb.kb_id, workerId: 'worker-c', chapterId: 'bk_r_ch1', bookId: 'bk_r', ttlMs: 60000 })
  check('a live staged lease blocks a new claim', blocked.ok === false && blocked.code === 'lease_active', JSON.stringify(blocked.code))

  // ---- 3. Restart: leases and staged results are readable from disk ---------
  const [leases] = await runEngine(root, [jobId])
  const stagedAfterRestart = (await listStaged(root, jobId)).filter(entry => entry.record.chapter_id === 'bk_r_ch1')
  const pending = await pendingRecovery(root, jobId)
  check('restart sees the staged lease', leases.some(lease => lease.chapter_id === 'bk_r_ch1' && lease.status === 'staged'))
  check('restart sees the staged result', stagedAfterRestart.length === 1)
  check('restart lists the staged result as recovery work', pending.length === 1 && pending[0].record.chapter_id === 'bk_r_ch1')

  // ---- 4. Committed result is no longer recovery work ----------------------
  await markLease(root, second, 'committed')
  const { markCommitted } = await import('../lib/learn/outbox.js')
  await markCommitted(root, jobId, 'bk_r_ch1', { batch_id: 'test' })
  const afterCommit = await pendingRecovery(root, jobId)
  check('a committed chapter is not offered for recovery again', afterCommit.length === 0, String(afterCommit.length))

  await fs.rm(root, { recursive: true, force: true }).catch(() => {})
}

await main()
  .catch(error => check('lease recovery suite completed', false, String(error?.stack ?? error).slice(0, 600)))
  .finally(() => {
    const failed = results.filter(entry => !entry.ok)
    console.log(`\nLEASE-RECOVERY ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
    if (failed.length > 0) process.exitCode = 1
  })
