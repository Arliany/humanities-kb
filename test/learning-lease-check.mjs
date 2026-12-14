/**
 * Chapter-lease contract checks (Phase 1, Sprint 2).
 *
 * These checks guard the P0 defect: every worker used to call
 * `pickPendingChapters()` and start its own model request, so two workers could
 * claim the same chapter before either card existed. The lease store must make
 * "exactly one successful claim" true at the persistence layer, not by
 * fingerprinting results after the expensive call.
 *
 *   node --experimental-sqlite test/learning-lease-check.mjs
 */

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { ensureKb } from '../lib/core/config.js'
import {
  acquireLease,
  assertLeaseOwner,
  claimNextChapter,
  listLeases,
  markLease,
  reapExpiredLeases,
  releaseLease,
  renewLease,
  leaseDir,
} from '../lib/learn/lease-store.js'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

const KB = 'kb_lease'
const JOB = 'job_lease_test'

function candidate(bookId, chapterId, title = chapterId) {
  return {
    book: { book_id: bookId, title: `书 ${bookId}` },
    chapter: { chapter_id: chapterId, title, status: 'pending', pdf_pages: [1, 2], text_chars: 900 },
  }
}

async function main() {
  const root = path.join(os.tmpdir(), `hkb-lease-${Date.now().toString(36)}`)
  await fs.rm(root, { recursive: true, force: true })
  const kb = await ensureKb(root)
  check('temp knowledge base initialised away from production', kb.kb_id !== undefined && !root.includes('humanities-kb-live'), root)

  // ---- 1. 50 concurrent claims for one chapter: exactly one lease ----------
  const one = [candidate(KB, 'bk_lease_ch1', '第一章')]
  const claims = await Promise.all(Array.from({ length: 50 }, (_, index) =>
    claimNextChapter(root, {
      jobId: JOB,
      kbId: kb.kb_id,
      workerId: `worker-${String(index).padStart(2, '0')}`,
      candidates: one,
      ttlMs: 60000,
    })))

  const claimed = claims.filter(entry => entry.ok && entry.outcome === 'claimed')
  // v2.1 contract change: a candidate held by a live lease is reported as
  // `waiting_for_lease`, not the old ambiguous `no_work` (which read the same as
  // "the library has nothing to learn"). The old codes stay accepted so an older
  // caller is not broken.
  const explainable = claims.filter(entry => entry.ok
    ? entry.outcome !== 'claimed'
    : ['no_work', 'waiting_for_lease', 'lease_active', 'stopped'].includes(entry.code))
  check('50 concurrent claims produce exactly one lease', claimed.length === 1, `${claimed.length}`)
  check('the other 49 explain themselves as waiting_for_lease / already_learned', explainable.length === 49, JSON.stringify(claims.filter(entry => !claimed.includes(entry)).slice(0, 2)))
  check('one lease file exists for the chapter', (await listLeases(root, JOB)).filter(lease => lease.status === 'leased').length === 1, JSON.stringify((await listLeases(root, JOB)).map(l => l.status)))

  const lease = claimed[0].lease
  check('lease carries the required identity fields',
    lease.lease_id !== undefined && lease.kb_id === kb.kb_id && lease.job_id === JOB &&
    lease.book_id === KB && lease.chapter_id === 'bk_lease_ch1' && lease.worker_id !== undefined &&
    lease.input_fingerprint !== undefined && lease.claimed_at !== undefined &&
    lease.heartbeat_at !== undefined && lease.lease_expires_at !== undefined && lease.attempt_count === 1,
    JSON.stringify(lease))

  // ---- 2. Different chapters claim in parallel ----------------------------
  const many = Array.from({ length: 8 }, (_, index) => candidate(KB, `bk_lease_p${index}`, `并行章 ${index}`))
  const far = await Promise.all(many.map(entry => claimNextChapter(root, {
    jobId: JOB, kbId: kb.kb_id, workerId: 'worker-parallel', candidates: [entry], ttlMs: 60000,
  })))
  check('eight distinct chapters claim independently', far.every(entry => entry.ok && entry.outcome === 'claimed'), JSON.stringify(far.map(entry => entry.outcome)))
  check('each parallel chapter has its own lease', new Set(far.map(entry => entry.lease.chapter_id)).size === 8)

  // ---- 3. Renewal extends the lease and rejects a forged token ------------
  const before = lease.lease_expires_at
  await new Promise(resolve => setTimeout(resolve, 15))
  const renewed = await renewLease(root, lease, { ttlMs: 120000 })
  check('renew extends the expiry', renewed.ok === true && Date.parse(renewed.lease.lease_expires_at) > Date.parse(before), `${before} -> ${renewed.lease?.lease_expires_at}`)
  const forged = await renewLease(root, { ...lease, lease_token: 'forged-token' }, { ttlMs: 120000 })
  check('a forged token cannot renew', forged.ok === false && forged.code === 'fencing_mismatch', JSON.stringify(forged))

  // ---- 4. Release makes the chapter claimable again, with a new attempt ----
  const released = await releaseLease(root, lease, { status: 'released', reason: 'test release' })
  check('release succeeds for the owner', released.ok === true)
  const again = await claimNextChapter(root, {
    jobId: JOB, kbId: kb.kb_id, workerId: 'worker-retry', candidates: one, ttlMs: 60000,
  })
  check('a released chapter can be claimed again', again.ok === true && again.outcome === 'claimed')
  check('the re-claim is a second attempt with a fresh token',
    again.lease.attempt_count === 2 && again.lease.lease_token !== lease.lease_token,
    `${again.lease?.attempt_count}/${again.lease?.lease_token}`)

  // ---- 5. Stale worker (fencing) cannot write after takeover --------------
  const takeover = await claimNextChapter(root, {
    jobId: JOB, kbId: kb.kb_id, workerId: 'worker-takeover', candidates: one, ttlMs: 60000,
  })
  // v2.1: "blocked by a live lease" is `waiting_for_lease`; `no_work` is reserved for
  // "there is no eligible chapter at all".
  check('an active, unexpired lease blocks takeover', takeover.ok === false && ['waiting_for_lease', 'no_work'].includes(takeover.code), JSON.stringify(takeover))
  check('the blocked takeover created no second lease',
    (await listLeases(root, JOB)).filter(entry => entry.chapter_id === 'bk_lease_ch1' && entry.status === 'leased').length === 1)
  const staleCheck = await assertLeaseOwner(root, lease)
  check('the original token is no longer an owner after release/reclaim', staleCheck.ok === false, JSON.stringify(staleCheck))
  const liveCheck = await assertLeaseOwner(root, again.lease)
  check('the current owner passes the fencing check', liveCheck.ok === true, JSON.stringify(liveCheck))

  // ---- 6. Expired lease: reaped, then claimable; staged protects recovery --
  const expTarget = candidate(KB, 'bk_lease_exp', '过期章')
  const expLease = (await claimNextChapter(root, {
    jobId: JOB, kbId: kb.kb_id, workerId: 'worker-exp', candidates: [expTarget], ttlMs: 60000,
  })).lease
  const expFile = path.join(leaseDir(root, JOB), 'bk_lease_exp.json')
  const expCurrent = JSON.parse(await fs.readFile(expFile, 'utf8'))
  await fs.writeFile(expFile, JSON.stringify({ ...expCurrent, lease_expires_at: new Date(Date.now() - 60000).toISOString() }, null, 2))
  const reaped = await reapExpiredLeases(root, JOB)
  check('expired leases are reaped', reaped.some(entry => entry.chapter_id === 'bk_lease_exp' && entry.status === 'expired'), JSON.stringify(reaped.map(entry => `${entry.chapter_id}:${entry.status}`)))
  const afterReap = await claimNextChapter(root, {
    jobId: JOB, kbId: kb.kb_id, workerId: 'worker-after-reap', candidates: [expTarget], ttlMs: 60000,
  })
  check('an expired lease can be claimed again', afterReap.ok === true && afterReap.outcome === 'claimed', JSON.stringify(afterReap))
  check('the stale worker loses ownership after takeover', (await assertLeaseOwner(root, expLease)).ok === false)

  // A staged result is recoverable, so expiry must not let a reaper throw it away.
  await markLease(root, again.lease, 'staged')
  const stagedOwner = await assertLeaseOwner(root, again.lease)
  check('a staged lease still passes the ownership check', stagedOwner.ok === true)
  const stagedFile = path.join(leaseDir(root, JOB), 'bk_lease_ch1.json')
  const stagedCurrent = JSON.parse(await fs.readFile(stagedFile, 'utf8'))
  await fs.writeFile(stagedFile, JSON.stringify({ ...stagedCurrent, lease_expires_at: new Date(Date.now() - 60000).toISOString() }, null, 2))
  const reapedStaged = await reapExpiredLeases(root, JOB)
  check('a staged lease is never reaped away', reapedStaged.every(entry => entry.chapter_id !== 'bk_lease_ch1'), JSON.stringify(reapedStaged.map(entry => entry.chapter_id)))

  // ---- 7. Dedupe before the model call -----------------------------------
  let dedupeAsked = 0
  const dedupe = await claimNextChapter(root, {
    jobId: JOB,
    kbId: kb.kb_id,
    workerId: 'worker-dedupe',
    candidates: [candidate(KB, 'bk_lease_done')],
    isDone: async target => { dedupeAsked += 1; return target.chapter.chapter_id === 'bk_lease_done' },
  })
  check('a chapter with an existing result never receives a lease', dedupe.ok === true && dedupe.outcome === 'already_learned', JSON.stringify(dedupe))
  check('the dedupe probe ran before any lease was written', dedupeAsked === 1 && !(await listLeases(root, JOB)).some(entry => entry.chapter_id === 'bk_lease_done'), String(dedupeAsked))

  await fs.rm(root, { recursive: true, force: true }).catch(() => {})
}

await main()
  .catch(error => check('lease suite completed', false, String(error?.stack ?? error).slice(0, 600)))
  .finally(() => {
    const failed = results.filter(entry => !entry.ok)
    console.log(`\nLEASE ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
    if (failed.length > 0) process.exitCode = 1
  })
