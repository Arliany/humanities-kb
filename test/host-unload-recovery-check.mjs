/**
 * Host unload / restart: finished pages, staged results and cards must survive.
 *
 * The reported recovery path was "cancel the task and restart the host". That is
 * exactly what must NOT be necessary, and what must not lose data. This test builds the
 * state a mid-run host leaves behind and then performs only the *recovery* reads/writes:
 *
 *  - a learning job left `running` with a stale heartbeat becomes `interrupted`;
 *  - its staged outbox results are still offered for commit (no second model call);
 *  - an expired lease is reaped and claimable, a staged lease is not;
 *  - an OCR job left `running` becomes `interrupted` and its manifest keeps every page;
 *  - the cross-process writer lock is recovered only when its pid is provably dead.
 *
 *   node test/host-unload-recovery-check.mjs
 */

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { ensureKb } from '../lib/core/config.js'
import { acquireProcessLock, inspectProcessLock, lockFile, pidAlive, releaseProcessLock } from '../lib/core/process-lock.js'
import { ensureDir, writeJson } from '../lib/core/fsx.js'
import { createJob, jobFile, recoverJobs, updateJob } from '../lib/learn/job-store.js'
import { acquireLease, claimNextChapter, listLeases, leaseDir, markLease, reapExpiredLeases } from '../lib/learn/lease-store.js'
import { listStaged, markCommitted, pendingRecovery, stageResult } from '../lib/learn/outbox.js'
import { createOcrJob, appendOcrAttempt, ocrManifestFile, readOcrManifest, recoverOcrJobs, updateOcrJob } from '../lib/ocr/job-store.js'
import { readJsonlReport } from '../lib/core/fsx.js'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

async function main() {
  const root = path.join(os.tmpdir(), `hkb-unload-${Date.now().toString(36)}`)
  await fs.rm(root, { recursive: true, force: true })
  const kb = await ensureKb(root)

  // ---- 1. Learning job left running with a stale heartbeat ---------------
  const created = await createJob(root, { kb_id: kb.kb_id, total: 3, planned: [] })
  const jobId = created.job.job_id
  await updateJob(root, jobId, { status: 'running', started_at: new Date(Date.now() - 600000).toISOString() })
  const stored = JSON.parse(await fs.readFile(jobFile(root, jobId), 'utf8'))
  await writeJson(jobFile(root, jobId), {
    ...stored,
    status: 'running',
    pid: 999999,
    heartbeat_at: new Date(Date.now() - 600000).toISOString(),
    started_at: new Date(Date.now() - 600000).toISOString(),
  })
  const recoveredJobs = await recoverJobs(root, { staleMs: 60000 })
  const afterRecovery = JSON.parse(await fs.readFile(jobFile(root, jobId), 'utf8'))
  check('a running job with a stale heartbeat is marked interrupted', recoveredJobs.some(job => job.job_id === jobId) || afterRecovery.status === 'interrupted', afterRecovery.status)
  check('the interrupted job keeps its record and plan', Array.isArray(afterRecovery.chapters) && afterRecovery.job_id === jobId)
  check('the interrupted job is marked resumable', afterRecovery.needs_recovery === true || ['interrupted', 'needs_recovery'].includes(afterRecovery.status), JSON.stringify({ status: afterRecovery.status, recovery: afterRecovery.needs_recovery }))

  // ---- 2. Staged results survive and are recovered without a model call ---
  const stagedLease = (await acquireLease(root, { jobId, kbId: kb.kb_id, workerId: 'worker-a', chapterId: 'bk_un_ch2', bookId: 'bk_un', ttlMs: 60000 })).lease
  await markLease(root, stagedLease, 'staged')
  await stageResult(root, jobId, {
    chapterId: 'bk_un_ch2',
    leaseToken: stagedLease.lease_token,
    payload: {
      prepared: {
        status: 'ready',
        log: { status: 'ok', chapter_id: 'bk_un_ch2' },
        fingerprint: 'fp_un_ch2',
        source_hash: 'a'.repeat(64),
        target: { book: { book_id: 'bk_un', title: 'unload' }, chapter: { chapter_id: 'bk_un_ch2', title: 'ch2', status: 'pending' } },
        cards: [],
      },
    },
  })
  const staged = await listStaged(root, jobId)
  check('the staged result survives the restart', staged.some(entry => entry.record.chapter_id === 'bk_un_ch2'))
  const pending = await pendingRecovery(root, jobId)
  check('the staged result is offered for recovery', pending.some(entry => entry.record.chapter_id === 'bk_un_ch2'))

  // ---- 3. Expired lease is reaped, staged lease is kept -----------------
  const expiredLease = (await acquireLease(root, { jobId, kbId: kb.kb_id, workerId: 'worker-b', chapterId: 'bk_un_ch1', bookId: 'bk_un', ttlMs: 60000 })).lease
  const expiredFile = path.join(leaseDir(root, jobId), 'bk_un_ch1.json')
  const expiredRecord = JSON.parse(await fs.readFile(expiredFile, 'utf8'))
  await fs.writeFile(expiredFile, JSON.stringify({ ...expiredRecord, lease_expires_at: new Date(Date.now() - 120000).toISOString() }, null, 2))
  const reaped = await reapExpiredLeases(root, jobId)
  check('an expired lease is reaped after the restart', reaped.some(lease => lease.chapter_id === 'bk_un_ch1' && lease.status === 'expired'), JSON.stringify(reaped.map(lease => lease.status)))
  const leases = await listLeases(root, jobId)
  check('the staged lease is never reaped', leases.some(lease => lease.chapter_id === 'bk_un_ch2' && lease.status === 'staged'))
  const reassert = await claimNextChapter(root, {
    jobId,
    kbId: kb.kb_id,
    workerId: 'worker-c',
    candidates: [{ book: { book_id: 'bk_un', title: 'unload' }, chapter: { chapter_id: 'bk_un_ch1', title: 'ch1', status: 'pending' } }],
    ttlMs: 60000,
  })
  check('the reaped chapter can be claimed again', reassert.ok === true && reassert.outcome === 'claimed', String(reassert.code ?? reassert.outcome))
  check('the staged chapter is still blocked from a second claim', (await claimNextChapter(root, {
    jobId,
    kbId: kb.kb_id,
    workerId: 'worker-d',
    candidates: [{ book: { book_id: 'bk_un', title: 'unload' }, chapter: { chapter_id: 'bk_un_ch2', title: 'ch2', status: 'pending' } }],
    ttlMs: 60000,
  })).code === 'waiting_for_lease')

  // ---- 4. Committing the staged result closes the recovery loop ---------
  await markCommitted(root, jobId, 'bk_un_ch2', { batch_id: 'recovered' })
  check('a committed staged result is no longer offered for recovery', (await pendingRecovery(root, jobId)).every(entry => entry.record.chapter_id !== 'bk_un_ch2'))

  // ---- 5. OCR job left running with a stale heartbeat -------------------
  const ocrCreated = await createOcrJob(root, { scope: 'all', book_ids: ['bk_un'] })
  const ocrJobId = ocrCreated.job.ocr_job_id
  await updateOcrJob(root, ocrJobId, { status: 'running', started_at: new Date(Date.now() - 600000).toISOString(), heartbeat_at: new Date(Date.now() - 600000).toISOString() })
  for (let page = 1; page <= 5; page += 1) {
    await appendOcrAttempt(root, ocrJobId, { page, page_id: `bk_un_p${page}`, status: page === 5 ? 'failed' : 'succeeded', attempt: 1, chars: 120 })
  }
  const interrupted = await recoverOcrJobs(root)
  const ocrAfter = JSON.parse(await fs.readFile(path.join(root, 'learning-state', 'ocr-jobs', `${ocrJobId}.json`), 'utf8'))
  check('a running OCR job with a stale heartbeat is marked interrupted', interrupted.length > 0 && ocrAfter.status === 'interrupted', ocrAfter.status)
  check('the interrupted OCR job is resumable', ocrAfter.finished_at === null || ocrAfter.status === 'interrupted')
  const manifest = await readOcrManifest(root, ocrJobId)
  check('every OCR page checkpoint survived the restart', manifest.size === 5, String(manifest.size))
  const manifestReport = await readJsonlReport(ocrManifestFile(root, ocrJobId))
  check('the OCR manifest has no torn tail', manifestReport.tail_quarantined === null && manifestReport.corrupt_lines.length === 0, JSON.stringify(manifestReport.tail_quarantined))

  // ---- 6. Cross-process writer lock: dead pid only ---------------------
  const acquired = await acquireProcessLock(root, { kbId: kb.kb_id })
  check('the writer lock is acquired', acquired.ok === true)
  const live = await inspectProcessLock(root)
  check('the writer lock records pid/host/start time', Number.isInteger(live?.pid) && typeof live?.host === 'string' && typeof live?.process_started_at === 'string')
  await releaseProcessLock(acquired.lock)
  check('releasing removes the lock file', (await inspectProcessLock(root)) === undefined)

  await ensureDir(path.dirname(lockFile(root)))
  await writeJson(lockFile(root), { pid: 999999, host: os.hostname(), process_started_at: new Date().toISOString(), acquired_at: new Date().toISOString(), heartbeat_at: new Date().toISOString(), kb_id: kb.kb_id, token: 'stale' })
  check('the stale pid is provably dead', pidAlive(999999) === false)
  const recoveredLock = await acquireProcessLock(root, { kbId: kb.kb_id })
  check('a lock whose pid is dead is recovered automatically', recoveredLock.ok === true && recoveredLock.recovered === true, JSON.stringify({ ok: recoveredLock.ok, recovered: recoveredLock.recovered, code: recoveredLock.code }))
  await releaseProcessLock(recoveredLock.lock)

  const liveLock = await acquireProcessLock(root, { kbId: kb.kb_id })
  const second = await acquireProcessLock(root, { kbId: kb.kb_id })
  check('a second acquisition in the same process is reentrant', second.ok === true && second.reentrant === true)
  await releaseProcessLock(liveLock.lock)
  check('the lock file is gone at the end of the drill', (await inspectProcessLock(root)) === undefined)

  await fs.rm(root, { recursive: true, force: true }).catch(() => {})
}

await main()
  .catch(error => check('host unload suite completed', false, String(error?.stack ?? error).slice(0, 800)))
  .finally(() => {
    const failed = results.filter(entry => !entry.ok)
    console.log(`\nHOST-UNLOAD-RECOVERY ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
    if (failed.length > 0) process.exitCode = 1
  })
