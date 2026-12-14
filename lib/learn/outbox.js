/**
 * Durable staging (outbox) for validated chapter results.
 *
 * A worker may finish a model call and then crash, or the process may die between
 * the card file write and the SQLite commit. Re-calling the model in those cases
 * wastes the most expensive part of the pipeline. The outbox makes the validated
 * result durable before any write, and records a commit marker only after the card
 * files, index rows and progress are all in place.
 *
 * Layout (inside the knowledge base, so it travels with the library):
 *   learning-state/outbox/<job_id>/staged/<chapter>.<lease_token>.json
 *   learning-state/outbox/<job_id>/committed/<chapter>.json
 *
 * Recovery order: staged file without a committed marker → commit it (idempotent
 * index writes; card files are recognised by the same fingerprint); committed
 * marker without staged file → nothing to do; stale staged from a dead lease →
 * still committed, because the model result is valid regardless of who waits.
 *
 * @module humanities-kb/lib/learn/outbox
 */

import fs from 'node:fs/promises'
import path from 'node:path'

import { ensureDir, listDir, readJson, writeAtomic } from '../core/fsx.js'
import { layout } from '../core/paths.js'

const MAX_STAGED_BYTES = 2 * 1024 * 1024

export function outboxDir(root, jobId) {
  return path.join(layout(root).root, 'learning-state', 'outbox', String(jobId))
}

export function stagedDir(root, jobId) {
  return path.join(outboxDir(root, jobId), 'staged')
}

export function committedDir(root, jobId) {
  return path.join(outboxDir(root, jobId), 'committed')
}

function stagedFileName(chapterId, leaseToken) {
  return `${chapterId}.${leaseToken}.json`
}

/** Write one validated result to durable staging. */
export async function stageResult(root, jobId, input) {
  const chapterId = String(input.chapterId)
  const leaseToken = String(input.leaseToken ?? '')
  const payload = JSON.stringify({
    schema_version: 1,
    job_id: String(jobId),
    chapter_id: chapterId,
    lease_token: leaseToken,
    staged_at: new Date().toISOString(),
    ...input.payload,
  })
  if (Buffer.byteLength(payload) > MAX_STAGED_BYTES) {
    return { ok: false, code: 'STAGED_TOO_LARGE', bytes: Buffer.byteLength(payload) }
  }
  await ensureDir(stagedDir(root, jobId))
  await writeAtomic(path.join(stagedDir(root, jobId), stagedFileName(chapterId, leaseToken)), payload)
  return { ok: true, file: stagedFileName(chapterId, leaseToken), bytes: Buffer.byteLength(payload) }
}

/** Every staged result of a job, oldest first. */
export async function listStaged(root, jobId) {
  const entries = await listDir(stagedDir(root, jobId)).catch(() => [])
  const staged = []
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue
    const file = path.join(stagedDir(root, jobId), entry.name)
    const record = await readJson(file).catch(() => undefined)
    if (record !== undefined) staged.push({ file, name: entry.name, record })
  }
  return staged.sort((a, b) => String(a.record.staged_at).localeCompare(String(b.record.staged_at)))
}

/** Write the commit marker for one chapter (idempotent). */
export async function markCommitted(root, jobId, chapterId, extra = {}) {
  await ensureDir(committedDir(root, jobId))
  const record = { chapter_id: String(chapterId), committed_at: new Date().toISOString(), ...extra }
  await writeAtomic(path.join(committedDir(root, jobId), `${chapterId}.json`), JSON.stringify(record, null, 2))
  return record
}

/** Read the commit marker of one chapter, or undefined. */
export async function readCommitted(root, jobId, chapterId) {
  return readJson(path.join(committedDir(root, jobId), `${chapterId}.json`)).catch(() => undefined)
}

/** Every commit marker of a job, oldest first (recovery reconciler). */
export async function listCommitted(root, jobId) {
  const entries = await listDir(committedDir(root, jobId)).catch(() => [])
  const markers = []
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue
    const marker = await readJson(path.join(committedDir(root, jobId), entry.name)).catch(() => undefined)
    if (marker !== undefined) markers.push(marker)
  }
  return markers.sort((a, b) => String(a.committed_at).localeCompare(String(b.committed_at)))
}

/** True when the chapter already has a commit marker. */
export async function isCommitted(root, jobId, chapterId) {
  const marker = await readCommitted(root, jobId, chapterId)
  return marker !== undefined
}

/** Remove a staged file after its commit (best effort). */
export async function clearStaged(root, jobId, chapterId, leaseToken) {
  const file = path.join(stagedDir(root, jobId), stagedFileName(String(chapterId), String(leaseToken ?? '')))
  await fs.rm(file, { force: true }).catch(() => {})
  return true
}

/**
 * Staged results that still need committing: no commit marker for the chapter.
 * One staged record per chapter is kept (the newest); older attempts of the same
 * chapter are superseded, not re-committed.
 */
export async function pendingRecovery(root, jobId) {
  const staged = await listStaged(root, jobId)
  const newest = new Map()
  for (const entry of staged) {
    const chapterId = entry.record.chapter_id
    const previous = newest.get(chapterId)
    if (previous === undefined || String(entry.record.staged_at) > String(previous.record.staged_at)) newest.set(chapterId, entry)
  }
  const pending = []
  for (const [chapterId, entry] of newest) {
    if (await isCommitted(root, jobId, chapterId)) continue
    pending.push(entry)
  }
  return pending
}

/**
 * Prune old commit markers and superseded staged files. Bounded by count only; the
 * caller decides the retention window. Never touches knowledge data.
 */
export async function pruneOutbox(root, jobId, options = {}) {
  const keepCommitted = Number.isSafeInteger(options.keepCommitted) ? Math.max(1, options.keepCommitted) : 200
  const committed = await listDir(committedDir(root, jobId)).catch(() => [])
  const files = committed.filter(entry => entry.isFile() && entry.name.endsWith('.json'))
  if (files.length <= keepCommitted) return 0
  const withTime = []
  for (const entry of files) {
    const file = path.join(committedDir(root, jobId), entry.name)
    const stat = await fs.stat(file).catch(() => undefined)
    withTime.push({ file, at: stat?.mtimeMs ?? 0 })
  }
  withTime.sort((a, b) => a.at - b.at)
  let removed = 0
  for (const entry of withTime.slice(0, withTime.length - keepCommitted)) {
    await fs.rm(entry.file, { force: true }).catch(() => {})
    removed += 1
  }
  return removed
}
