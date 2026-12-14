/**
 * Durable ACE synthesis-job storage.
 *
 * Same contract as the learning job store — one writer per knowledge base, atomic
 * transitions, restart recovery marks a dead run `interrupted` instead of
 * pretending it completed — but a different payload: this job reports pipeline
 * stages, batch counters and coverage, not chapters.
 *
 * @module humanities-kb/lib/hce/corpus-synthesis/job-store
 */

import os from 'node:os'

import { ensureDir, listDir, readJson, writeAtomic } from '../../core/fsx.js'
import { withFileLock } from '../../core/lock.js'
import { layout } from '../../core/paths.js'
import { newJobId } from './ids.js'
import { ACE_ACTIVE_STATUSES, ACE_JOB_STATUSES, ACE_RESUMABLE_STATUSES, ACE_STAGES } from './constants.js'

const HOST = (() => {
  try {
    return os.hostname()
  } catch {
    return 'unknown-host'
  }
})()

export function jobsDir(root) {
  return layout(root).aceJobsDir
}

export function jobFile(root, jobId) {
  return layout(root).aceJob(jobId)
}

export function activeFile(root) {
  return layout(root).aceActive
}

export function hostName() {
  return HOST
}

/** True when `pid` names a live process on this host. */
export function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

export async function readJob(root, jobId) {
  return readJson(jobFile(root, jobId)).catch(() => undefined)
}

export async function listJobs(root) {
  const entries = await listDir(jobsDir(root)).catch(() => [])
  const jobs = []
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name === 'active.json') continue
    const job = await readJson(`${jobsDir(root)}/${entry.name}`).catch(() => undefined)
    if (job !== undefined) jobs.push(job)
  }
  return jobs.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
}

async function writeJob(root, job) {
  await ensureDir(jobsDir(root))
  const next = { ...job, updated_at: new Date().toISOString() }
  await writeAtomic(jobFile(root, job.job_id), JSON.stringify(next, null, 2))
  return next
}

export async function readActive(root) {
  return readJson(activeFile(root)).catch(() => undefined)
}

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

export async function releaseActive(root, jobId) {
  const active = await readActive(root)
  if (active !== undefined && active.job_id !== jobId) return false
  try {
    const fs = await import('node:fs/promises')
    await fs.rm(activeFile(root), { force: true })
  } catch {
    // Best effort: a stale marker is recoverable on the next call.
  }
  return true
}

/** Progress counters shared by create and update paths. */
function emptyProgress(input = {}) {
  return {
    books_total: 0,
    books_processed: 0,
    cards_total: 0,
    cards_processed: 0,
    cards_failed: 0,
    cards_skipped: 0,
    batches_total: 0,
    batches_completed: 0,
    batches_failed: 0,
    dossiers_completed: 0,
    discipline_maps_completed: 0,
    conceptions_generated: 0,
    model_calls: 0,
    model_call_budget: Number.isSafeInteger(input.model_call_budget) ? input.model_call_budget : null,
  }
}

/**
 * Create a job if no live writer exists.
 * @returns {Promise<{ok: boolean, job?: object, existing?: object}>}
 */
export async function createJob(root, input = {}) {
  const recovered = await recoverJobs(root)
  const active = await readActive(root)
  if (active !== undefined) {
    const running = await readJob(root, active.job_id)
    if (running !== undefined && ACE_ACTIVE_STATUSES.includes(running.status) && running.host === HOST && pidAlive(running.pid)) {
      return { ok: false, existing: running, recovered }
    }
    await releaseActive(root, active.job_id).catch(() => {})
  }
  const now = new Date().toISOString()
  const job = {
    schema_version: 'ace-job/1.0.0',
    job_id: newJobId(),
    kb_id: input.kb_id ?? null,
    root: input.root ?? null,
    mode: input.mode ?? 'auto',
    request: input.request ?? {},
    status: 'queued',
    stage: 'inventory',
    stage_index: 0,
    run_id: input.run_id ?? null,
    progress: { ...emptyProgress(input), ...(input.progress ?? {}) },
    coverage: input.coverage ?? null,
    warnings: [],
    pid: process.pid,
    host: HOST,
    created_at: now,
    started_at: null,
    updated_at: now,
    heartbeat_at: now,
    finished_at: null,
    cancel_requested: false,
    pause_requested: false,
    needs_recovery: false,
    resumable: false,
    last_error: null,
    summary_ref: null,
    recovered_jobs: recovered.length,
  }
  await writeJob(root, job)
  await writeActive(root, job)
  return { ok: true, job }
}

/** Merge a patch under a per-file lock. */
export async function updateJob(root, jobId, patch) {
  const file = jobFile(root, jobId)
  return withFileLock(file, async () => {
    const current = await readJson(file)
    if (current === undefined) return undefined
    const progress = patch.progress === undefined ? current.progress : { ...(current.progress ?? {}), ...patch.progress }
    const next = {
      ...current,
      ...patch,
      progress,
      heartbeat_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    }
    await writeAtomic(file, JSON.stringify(next, null, 2))
    return next
  })
}

/** Append warnings without duplicates, bounded. */
export async function addWarnings(root, jobId, warnings) {
  const current = await readJob(root, jobId)
  if (current === undefined) return undefined
  const merged = [...(current.warnings ?? [])]
  for (const warning of warnings ?? []) {
    const text = String(warning ?? '').trim()
    if (text === '' || merged.includes(text)) continue
    merged.push(text)
  }
  return updateJob(root, jobId, { warnings: merged.slice(-200) })
}

/** Re-claim an existing job for continuation. */
export async function claimJob(root, jobId) {
  await recoverJobs(root)
  const active = await readActive(root)
  if (active !== undefined) {
    const other = await readJob(root, active.job_id)
    if (other !== undefined && other.job_id !== jobId && ACE_ACTIVE_STATUSES.includes(other.status) && other.host === HOST && pidAlive(other.pid)) {
      return { ok: false, message: `已有综合任务 ${other.job_id} 在写同一工作区`, existing: other }
    }
    await releaseActive(root, active.job_id).catch(() => {})
  }
  const job = await readJob(root, jobId)
  if (job === undefined) return { ok: false, message: '找不到这个任务' }
  const next = await updateJob(root, jobId, {
    status: 'queued',
    cancel_requested: false,
    pause_requested: false,
    needs_recovery: false,
    finished_at: null,
    last_error: null,
    pid: process.pid,
    host: HOST,
  })
  await writeActive(root, next)
  return { ok: true, job: next }
}

/** Ask a running job to pause at the next safe checkpoint. */
export async function requestPause(root, jobId) {
  const job = await readJob(root, jobId)
  if (job === undefined) return { ok: false, message: '找不到这个任务' }
  if (!ACE_ACTIVE_STATUSES.includes(job.status)) return { ok: false, message: `任务当前状态 ${job.status} 不能暂停`, job }
  const next = await updateJob(root, jobId, { pause_requested: true })
  return { ok: true, job: next }
}

/** Ask a running job to stop and keep completed batches. */
export async function requestCancel(root, jobId) {
  const job = await readJob(root, jobId)
  if (job === undefined) return { ok: false, message: '找不到这个任务' }
  if (ACE_ACTIVE_STATUSES.includes(job.status)) {
    const next = await updateJob(root, jobId, { cancel_requested: true })
    return { ok: true, job: next }
  }
  if (ACE_RESUMABLE_STATUSES.includes(job.status)) {
    const next = await updateJob(root, jobId, { status: 'cancelled', finished_at: new Date().toISOString(), resumable: true, last_error: job.last_error ?? null })
    await releaseActive(root, jobId).catch(() => {})
    return { ok: true, job: next }
  }
  return { ok: false, message: `任务已结束（${job.status}）`, job }
}

export async function cancelRequested(root, jobId) {
  const job = await readJob(root, jobId)
  return job?.cancel_requested === true
}

export async function pauseRequested(root, jobId) {
  const job = await readJob(root, jobId)
  return job?.pause_requested === true
}

/**
 * Mark unfinished jobs whose writer is gone as interrupted.
 * @returns {Promise<Array<object>>} interrupted jobs.
 */
export async function recoverJobs(root, options = {}) {
  const staleMs = Number.isSafeInteger(options.staleMs) ? options.staleMs : 120000
  const interrupted = []
  for (const job of await listJobs(root)) {
    if (!ACE_ACTIVE_STATUSES.includes(job.status)) continue
    const alive = job.host === HOST && pidAlive(job.pid)
    const age = Date.now() - Date.parse(job.heartbeat_at ?? job.updated_at ?? job.created_at ?? 0)
    if (alive && age <= staleMs) continue
    const next = await updateJob(root, job.job_id, {
      status: 'interrupted',
      needs_recovery: true,
      resumable: true,
      finished_at: new Date().toISOString(),
      last_error: alive ? '进程心跳超时' : `写入进程已不在（pid=${job.pid}，host=${job.host}）`,
    })
    await releaseActive(root, job.job_id).catch(() => {})
    if (next !== undefined) interrupted.push(next)
  }
  return interrupted
}

/** Mark the active job interrupted from the plugin unload effect. */
export async function markActiveInterrupted(root) {
  const active = await readActive(root)
  if (active === undefined) return null
  const job = await readJob(root, active.job_id)
  if (job === undefined || !ACE_ACTIVE_STATUSES.includes(job.status)) return null
  const next = await updateJob(root, job.job_id, {
    status: 'interrupted',
    needs_recovery: true,
    resumable: true,
    finished_at: new Date().toISOString(),
    last_error: '宿主卸载插件时综合任务仍在运行',
  })
  await releaseActive(root, job.job_id).catch(() => {})
  return next
}

/** Stage weights used for an honest progress percentage (counts, not model vibes). */
const STAGE_WEIGHTS = { inventory: 5, batch_analysis: 45, book_dossiers: 20, discipline_maps: 10, cross_disciplinary: 10, overall_conceptions: 8, workspace_commit: 2 }

export function progressPercent(job) {
  if (job === undefined || job === null) return 0
  const progress = job.progress ?? {}
  if (job.status === 'completed') return 100
  if (job.status === 'completed_with_warnings') {
    // A run that stopped early is "finished" but not complete. Judge it by the work
    // it actually finished (batches) when there is no committed coverage document;
    // otherwise by the committed analysis coverage.
    const total = Number(progress.batches_total ?? 0)
    const finished = Number(progress.batches_completed ?? 0) + Number(progress.batches_failed ?? 0)
    const cardTotal = Number(progress.cards_total ?? 0)
    const cardProcessed = Number(progress.cards_processed ?? 0)
    const ratio = Number(job.coverage?.coverage_ratio
      ?? (total > 0 ? finished / total : (cardTotal > 0 ? cardProcessed / cardTotal : Number.NaN)))
    if (Number.isFinite(ratio) && ratio < 1) return Math.max(1, Math.min(99, Math.round(ratio * 100)))
    return 100
  }
  let done = 0
  for (const stage of ACE_STAGES) {
    const weight = STAGE_WEIGHTS[stage] ?? 0
    const index = ACE_STAGES.indexOf(stage)
    const currentIndex = ACE_STAGES.indexOf(job.stage)
    if (currentIndex === -1 || index < currentIndex) {
      done += weight
      continue
    }
    if (index > currentIndex) continue
    if (stage === 'batch_analysis') {
      const total = Number(progress.batches_total ?? 0)
      const completed = Number(progress.batches_completed ?? 0) + Number(progress.batches_failed ?? 0)
      done += total > 0 ? weight * Math.min(1, completed / total) : 0
    }
  }
  return Math.max(0, Math.min(99, Math.round(done)))
}

/** Compact view used by tools, panel and tests. */
export function jobSummary(job) {
  if (job === undefined || job === null) return null
  const progress = job.progress ?? {}
  return {
    ok: true,
    job_id: job.job_id,
    kb_id: job.kb_id ?? null,
    mode: job.mode ?? null,
    status: job.status,
    current_stage: job.stage ?? null,
    stage_index: job.stage_index ?? 0,
    progress_percent: progressPercent(job),
    run_id: job.run_id ?? null,
    books_total: progress.books_total ?? 0,
    books_processed: progress.books_processed ?? 0,
    cards_total: progress.cards_total ?? 0,
    cards_processed: progress.cards_processed ?? 0,
    cards_failed: progress.cards_failed ?? 0,
    cards_skipped: progress.cards_skipped ?? 0,
    batches_total: progress.batches_total ?? 0,
    batches_completed: progress.batches_completed ?? 0,
    batches_failed: progress.batches_failed ?? 0,
    dossiers_completed: progress.dossiers_completed ?? 0,
    discipline_maps_completed: progress.discipline_maps_completed ?? 0,
    conceptions_generated: progress.conceptions_generated ?? 0,
    model_calls: progress.model_calls ?? 0,
    model_call_budget: progress.model_call_budget ?? null,
    started_at: job.started_at ?? null,
    updated_at: job.updated_at ?? null,
    finished_at: job.finished_at ?? null,
    last_error: job.last_error ?? null,
    warnings: (job.warnings ?? []).slice(-20),
    resumable: job.resumable === true,
    needs_recovery: job.needs_recovery === true,
    cancel_requested: job.cancel_requested === true,
    pause_requested: job.pause_requested === true,
    coverage: job.coverage ?? null,
    dossier_strategies: progress.dossier_strategies ?? {},
    summary_ref: job.summary_ref ?? null,
    request: job.request ?? {},
  }
}

export async function latestJob(root) {
  const jobs = await listJobs(root)
  return jobs.find(job => ACE_ACTIVE_STATUSES.includes(job.status)) ?? jobs[0] ?? null
}

/** Poll until the job leaves the active statuses. */
export async function waitForJob(root, jobId, options = {}) {
  const timeoutMs = Number.isSafeInteger(options.timeoutMs) ? Math.max(100, options.timeoutMs) : 60000
  const pollMs = Number.isSafeInteger(options.pollMs) ? Math.max(20, options.pollMs) : 100
  const started = Date.now()
  for (;;) {
    const job = await readJob(root, jobId)
    if (job === undefined) return { ok: false, message: '找不到这个任务' }
    if (!ACE_ACTIVE_STATUSES.includes(job.status)) return { ok: true, job, timedOut: false }
    if (Date.now() - started >= timeoutMs) return { ok: true, job, timedOut: true }
    await new Promise(resolve => setTimeout(resolve, pollMs))
  }
}

/** Statuses accepted by the public API (used for argument checks). */
export const ALL_STATUSES = ACE_JOB_STATUSES
