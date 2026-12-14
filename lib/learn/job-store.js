/**
 * Durable learning-job storage.
 *
 * The old design kept a learning run inside one tool call and its progress in the
 * panel's in-memory `JOB` object. A crashed host lost the run; a second caller could
 * not see that one was already writing; a tool timeout left the state unknown.
 *
 * A job lives in `<kb>/learning-state/jobs/<job_id>.json` with an `active.json`
 * marker that names the one writer. Every state transition is written atomically.
 * Restart recovery marks unfinished runs `interrupted` instead of pretending they
 * completed, and completed chapters stay completed.
 *
 * @module humanities-kb/lib/learn/job-store
 */

import path from 'node:path'
import os from 'node:os'

import { ensureDir, listDir, readJson, readText, writeAtomic } from '../core/fsx.js'
import { withFileLock } from '../core/lock.js'
import { layout } from '../core/paths.js'
import { canonicalPath } from '../core/root.js'

export const ACTIVE_STATUSES = Object.freeze(['queued', 'running', 'checkpointing', 'cancel_requested'])
export const ALL_STATUSES = Object.freeze(['queued', 'running', 'checkpointing', 'completed', 'failed', 'cancel_requested', 'cancelled', 'interrupted', 'needs_recovery'])
export const CHAPTER_STATUSES = Object.freeze(['pending', 'running', 'completed', 'failed', 'skipped', 'already_learned', 'cancelled'])

const HOST = (() => {
  try {
    return os.hostname()
  } catch {
    return 'unknown-host'
  }
})()

export function jobsDir(root) {
  return path.join(layout(root).root, 'learning-state', 'jobs')
}

export function jobFile(root, jobId) {
  return path.join(jobsDir(root), `${jobId}.json`)
}

export function activeFile(root) {
  return path.join(jobsDir(root), 'active.json')
}

/** A job id that sorts by time and stays readable. */
export function newJobId(now = new Date()) {
  const stamp = now.toISOString().replace(/[-:.]/g, '').slice(0, 15)
  const rand = Math.random().toString(36).slice(2, 8)
  return `job_${stamp}_${rand}`
}

/** True when `pid` currently exists on this host. */
export function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

export function hostName() {
  return HOST
}

/** Read one job file. */
export async function readJob(root, jobId) {
  return readJson(jobFile(root, jobId)).catch(() => undefined)
}

/** All jobs, newest first. */
export async function listJobs(root) {
  const entries = await listDir(jobsDir(root)).catch(() => [])
  const jobs = []
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name === 'active.json') continue
    const job = await readJson(path.join(jobsDir(root), entry.name))
    if (job !== undefined) jobs.push(job)
  }
  return jobs.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
}

/** Write a job record atomically. */
async function writeJob(root, job) {
  await ensureDir(jobsDir(root))
  const next = { ...job, updated_at: new Date().toISOString() }
  await writeAtomic(jobFile(root, job.job_id), JSON.stringify(next, null, 2))
  return next
}

/** Read the active-writer marker. */
export async function readActive(root) {
  return readJson(activeFile(root)).catch(() => undefined)
}

/** Write the active-writer marker. */
async function writeActive(root, job) {
  await ensureDir(jobsDir(root))
  await writeAtomic(activeFile(root), JSON.stringify({
    job_id: job.job_id,
    kb_id: job.kb_id ?? null,
    pid: process.pid,
    host: HOST,
    started_at: job.started_at ?? new Date().toISOString(),
    heartbeat_at: new Date().toISOString(),
  }, null, 2))
}

/** Remove the active marker when it belongs to this job. */
export async function releaseActive(root, jobId) {
  const active = await readActive(root)
  if (active !== undefined && active.job_id !== jobId) return false
  try {
    const fs = await import('node:fs/promises')
    await fs.rm(activeFile(root), { force: true })
  } catch {
    // Marker removal is best effort; a stale marker is recoverable.
  }
  return true
}

/**
 * Create a job if no live writer exists.
 * @param {string} root knowledge-base root.
 * @param {object} input `{ kb_id, request, total, planned, timeout_ms, deadline_at }`.
 * @returns {Promise<{ok: boolean, job?: object, existing?: object}>}
 */
export async function createJob(root, input = {}) {
  const recovered = await recoverJobs(root)
  const active = await readActive(root)
  if (active !== undefined) {
    const running = await readJob(root, active.job_id)
    if (running !== undefined && ACTIVE_STATUSES.includes(running.status) && running.host === HOST && pidAlive(running.pid)) {
      return { ok: false, existing: running, recovered }
    }
    // Stale marker: clear it; its job was already marked interrupted by recoverJobs.
    await releaseActive(root, active.job_id).catch(() => {})
  }
  const now = new Date().toISOString()
  const job = {
    job_id: newJobId(),
    kb_id: input.kb_id ?? null,
    root: canonicalPath(root),
    request: input.request ?? {},
    // Protocol text is kept out of `request` (jobSummary echoes it): the snapshot
    // lives here and only its hash/id/source are published.
    protocol_snapshot: input.protocol_snapshot ?? null,
    // v2.0: the cognitive-rules snapshot. A running job must keep the rules it started
    // with even if a human publishes a new Active method bundle mid-run (§21).
    mlf_snapshot: input.mlf_snapshot ?? null,
    general_protocol_snapshot: input.general_protocol_snapshot ?? null,
    planned: Array.isArray(input.planned) ? input.planned : [],
    status: 'queued',
    total: Number.isSafeInteger(input.total) ? input.total : 0,
    done: 0,
    failed: 0,
    skipped: 0,
    chapters: [],
    current: null,
    pid: process.pid,
    host: HOST,
    created_at: now,
    started_at: null,
    heartbeat_at: now,
    finished_at: null,
    timeout_ms: Number.isSafeInteger(input.timeout_ms) ? input.timeout_ms : 300000,
    deadline_at: input.deadline_at ?? null,
    cancel_requested: false,
    needs_recovery: false,
    last_error: null,
    log: [],
  }
  await writeJob(root, job)
  await writeActive(root, job)
  return { ok: true, job }
}

/** Merge a patch into a job under a per-file lock. */
export async function updateJob(root, jobId, patch) {  const file = jobFile(root, jobId)
  return withFileLock(file, async () => {
    const current = await readJson(file)
    if (current === undefined) return undefined
    const next = { ...current, ...patch, updated_at: new Date().toISOString() }
    await writeAtomic(file, JSON.stringify(next, null, 2))
    return next
  })
}

/** Append a log line and refresh heartbeat. */
export async function logJob(root, jobId, message) {
  return withFileLock(jobFile(root, jobId), async () => {
    const job = await readJson(jobFile(root, jobId))
    if (job === undefined) return undefined
    const log = [...(job.log ?? []), `${new Date().toISOString()} ${String(message).slice(0, 500)}`].slice(-300)
    const next = { ...job, log, heartbeat_at: new Date().toISOString(), updated_at: new Date().toISOString() }
    await writeAtomic(jobFile(root, jobId), JSON.stringify(next, null, 2))
    return next
  })
}

/** Upsert one chapter entry and recompute counters. */
export async function patchChapter(root, jobId, chapterId, patch) {
  return withFileLock(jobFile(root, jobId), async () => {
    const job = await readJson(jobFile(root, jobId))
    if (job === undefined) return undefined
    const chapters = Array.isArray(job.chapters) ? [...job.chapters] : []
    const index = chapters.findIndex(entry => entry.chapter_id === chapterId)
    const merged = index === -1
      ? { chapter_id: chapterId, book_id: null, status: 'pending', attempts: 0, ...patch }
      : { ...chapters[index], ...patch }
    if (index === -1) chapters.push(merged)
    else chapters[index] = merged
    const counts = chapters.reduce((acc, entry) => {
      if (entry.status === 'completed') acc.done += 1
      else if (entry.status === 'failed') acc.failed += 1
      else if (entry.status === 'skipped') acc.skipped += 1
      return acc
    }, { done: 0, failed: 0, skipped: 0 })
    const next = {
      ...job,
      chapters,
      done: counts.done,
      failed: counts.failed,
      skipped: counts.skipped,
      heartbeat_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    }
    await writeAtomic(jobFile(root, jobId), JSON.stringify(next, null, 2))
    return next
  })
}

/**
 * Re-claim an existing job for continuation (resume after interrupt/cancel/failure).
 * @returns {Promise<{ok: boolean, job?: object, message?: string}>}
 */
export async function claimJob(root, jobId) {
  await recoverJobs(root)
  const active = await readActive(root)
  if (active !== undefined) {
    const other = await readJob(root, active.job_id)
    if (other !== undefined && other.job_id !== jobId && ACTIVE_STATUSES.includes(other.status) && other.host === HOST && pidAlive(other.pid)) {
      return { ok: false, message: `已有任务 ${other.job_id} 在写同一知识库`, existing: other }
    }
    await releaseActive(root, active.job_id).catch(() => {})
  }
  const job = await readJob(root, jobId)
  if (job === undefined) return { ok: false, message: '找不到这个任务' }
  const next = await updateJob(root, jobId, {
    status: 'queued',
    cancel_requested: false,
    needs_recovery: false,
    finished_at: null,
    last_error: null,
    pid: process.pid,
    host: HOST,
  })
  await writeActive(root, next)
  return { ok: true, job: next }
}

/** Ask a running job to stop; the worker checks between chapters and during calls. */export async function requestCancel(root, jobId) {
  const job = await readJob(root, jobId)
  if (job === undefined) return { ok: false, message: '找不到这个任务' }
  if (!ACTIVE_STATUSES.includes(job.status)) return { ok: false, message: `任务已结束（${job.status}）`, job }
  const next = await updateJob(root, jobId, { cancel_requested: true, status: 'cancel_requested' })
  await logJob(root, jobId, '收到取消请求：当前章完成后停止')
  return { ok: true, job: next }
}

/** True when cancellation was requested. */
export async function cancelRequested(root, jobId) {
  const job = await readJob(root, jobId)
  return job?.cancel_requested === true || job?.status === 'cancel_requested'
}

/**
 * Mark unfinished jobs whose writer is gone as interrupted.
 * @param {string} root knowledge-base root.
 * @param {{staleMs?: number}} [options] heartbeat age that counts as dead.
 * @returns {Promise<Array<object>>} interrupted jobs.
 */
export async function recoverJobs(root, options = {}) {
  const staleMs = Number.isSafeInteger(options.staleMs) ? options.staleMs : 120000
  const interrupted = []
  for (const job of await listJobs(root)) {
    if (!ACTIVE_STATUSES.includes(job.status)) continue
    const alive = job.host === HOST && pidAlive(job.pid)
    const age = Date.now() - Date.parse(job.heartbeat_at ?? job.updated_at ?? job.created_at ?? 0)
    if (alive && age <= staleMs) continue
    const next = await updateJob(root, job.job_id, {
      status: 'interrupted',
      needs_recovery: true,
      finished_at: new Date().toISOString(),
      last_error: alive ? '进程心跳超时' : `写入进程已不在（pid=${job.pid}，host=${job.host}）`,
    })
    await releaseActive(root, job.job_id).catch(() => {})
    if (next !== undefined) interrupted.push(next)
  }
  return interrupted
}

/** Mark the active job interrupted (called from the plugin unload effect). */
export async function markActiveInterrupted(root) {
  const active = await readActive(root)
  if (active === undefined) return null
  const job = await readJob(root, active.job_id)
  if (job === undefined || !ACTIVE_STATUSES.includes(job.status)) return null
  const next = await updateJob(root, job.job_id, {
    status: 'interrupted',
    needs_recovery: true,
    finished_at: new Date().toISOString(),
    last_error: '宿主卸载插件时任务仍在运行',
  })
  await releaseActive(root, job.job_id).catch(() => {})
  return next
}

/** Compact view used by tools, panel and tests. */
export function jobSummary(job) {
  if (job === undefined || job === null) return null
  return {
    job_id: job.job_id,
    kb_id: job.kb_id ?? null,
    status: job.status,
    total: job.total,
    done: job.done ?? 0,
    failed: job.failed ?? 0,
    skipped: job.skipped ?? 0,
    current: job.current ?? null,
    needs_recovery: job.needs_recovery === true,
    cancel_requested: job.cancel_requested === true,
    created_at: job.created_at,
    started_at: job.started_at,
    finished_at: job.finished_at,
    last_error: job.last_error ?? null,
    request: job.request ?? {},
    protocol: job.request?.protocol ?? null,
    chapters: (job.chapters ?? []).slice(-30),
    log: (job.log ?? []).slice(-30),
    timeout_ms: job.timeout_ms ?? null,
    deadline_at: job.deadline_at ?? null,
  }
}

/** Poll a job until it leaves the active statuses or the wait expires. */
export async function waitForJob(root, jobId, options = {}) {
  const timeoutMs = Number.isSafeInteger(options.timeoutMs) ? Math.max(100, options.timeoutMs) : 60000
  const pollMs = Number.isSafeInteger(options.pollMs) ? Math.max(20, options.pollMs) : 200
  const started = Date.now()
  for (;;) {
    const job = await readJob(root, jobId)
    if (job === undefined) return { ok: false, message: '找不到这个任务' }
    if (!ACTIVE_STATUSES.includes(job.status)) return { ok: true, job, timedOut: false }
    if (Date.now() - started >= timeoutMs) return { ok: true, job, timedOut: true }
    await new Promise(resolve => setTimeout(resolve, pollMs))
  }
}

/** Read the newest job (active one preferred). */
export async function latestJob(root) {
  const jobs = await listJobs(root)
  return jobs.find(job => ACTIVE_STATUSES.includes(job.status)) ?? jobs[0] ?? null
}

/** Exposed for diagnostics: raw job file size guard. */
export async function jobFileSize(root, jobId) {
  const text = await readText(jobFile(root, jobId))
  return text === undefined ? 0 : Buffer.byteLength(text)
}
