/**
 * Durable OCR job records and the page-level manifest.
 *
 * A "全部待解锁" click used to be an in-memory boolean plus a promise: restarting
 * the host lost it, and nothing on disk could answer "how many pages are done".
 * This module makes the job a file:
 *
 *   learning-state/ocr-jobs/<ocr_job_id>.json        job record (status, totals, cursor)
 *   learning-state/ocr-jobs/<ocr_job_id>.manifest.jsonl  one line per page attempt
 *   learning-state/ocr-jobs/active.json              single-active-task guard
 *
 * The manifest is append-only and last-wins per `page_id`, so a page's current
 * attempt is its last line while every earlier attempt stays auditable. Folding it
 * gives the exact coverable state of every target page after a crash — which is
 * what makes resume "continue where the last page succeeded" instead of "start
 * the chapter again".
 *
 * @module humanities-kb/lib/ocr/job-store
 */

import path from 'node:path'

import { appendJsonl, ensureDir, exists, readJson, readJsonl, writeJson } from '../core/fsx.js'
import { layout } from '../core/paths.js'
import { withFileLock } from '../core/lock.js'
import { pageIdOf } from '../pages/state.js'

/** Job statuses. Terminal ones never resume on their own. */
export const OCR_JOB_STATUSES = Object.freeze([
  'queued',
  'running',
  'paused',
  'cancel_requested',
  'cancelled',
  'interrupted',
  'completed',
  'completed_with_issues',
  'coverage_incomplete',
  'failed',
])

/** Statuses that mean "work may still be resumed". */
export const ACTIVE_OCR_STATUSES = Object.freeze(['queued', 'running', 'paused', 'interrupted', 'cancel_requested'])

/** Page attempt statuses stored in the manifest. */
export const PAGE_ATTEMPT_STATUSES = Object.freeze(['succeeded', 'low_quality', 'failed', 'manual_attention', 'skipped'])

/** Runtime directory (safe to delete: the job is reconstruction from sources + manifest). */
export function ocrJobsDir(root) {
  return path.join(layout(root).root, 'learning-state', 'ocr-jobs')
}

export function ocrJobFile(root, jobId) {
  return path.join(ocrJobsDir(root), `${jobId}.json`)
}

export function ocrManifestFile(root, jobId) {
  return path.join(ocrJobsDir(root), `${jobId}.manifest.jsonl`)
}

function activeFile(root) {
  return path.join(ocrJobsDir(root), 'active.json')
}

/** New job id: sortable timestamp + short random suffix. */
export function newOcrJobId(now = new Date()) {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', 'T')
  return `ocr_${stamp}_${Math.random().toString(36).slice(2, 8)}`
}

/**
 * Create a job, refusing a second active job with the same scope and engine.
 *
 * Two `scope=all` runs at once would OCR the same pages twice, spend the same disk
 * and memory twice, and produce two ledgers that disagree. The guard is durable
 * (`active.json`), not a process boolean, so a restart cannot double-start.
 *
 * @param {string} root knowledge base root.
 * @param {object} input job fields.
 * @returns {Promise<{ok: boolean, code?: string, job?: object, existing?: object}>}
 */
export async function createOcrJob(root, input) {
  const dir = ocrJobsDir(root)
  await ensureDir(dir)
  const marker = activeFile(root)
  return withFileLock(marker, async () => {
    await recoverOcrJobs(root).catch(() => {})
    const active = await readJson(marker).catch(() => undefined)
    if (active?.job_id) {
      const existing = await readOcrJob(root, active.job_id)
      if (existing !== undefined && ACTIVE_OCR_STATUSES.includes(existing.status)) {
        const sameScope = (existing.scope ?? 'all') === (input.scope ?? 'all')
        const sameEngine = (existing.engine ?? 'windows') === (input.engine ?? 'windows')
        if (sameScope && sameEngine) return { ok: false, code: 'duplicate', existing }
        return { ok: false, code: 'busy', existing }
      }
    }
    const now = new Date().toISOString()
    const jobId = input.job_id ?? newOcrJobId()
    const job = {
      schema_version: 1,
      ocr_job_id: jobId,
      kb_id: input.kb_id ?? null,
      scope: input.scope === 'batch' ? 'batch' : 'all',
      engine: input.engine ?? 'windows',
      requested_engine: input.requested_engine ?? input.engine ?? 'windows',
      lang: input.lang ?? null,
      dpi: Number.isSafeInteger(input.dpi) ? input.dpi : null,
      privacy_ack: input.privacy_ack === true,
      status: 'queued',
      created_at: now,
      started_at: null,
      updated_at: now,
      finished_at: null,
      heartbeat_at: null,
      // Scan snapshot: the book list is frozen at creation so a later import cannot
      // silently widen the denominator of a submitted task.
      snapshot: {
        captured_at: now,
        book_ids: Array.isArray(input.book_ids) ? input.book_ids.slice(0, 5000) : [],
        kb_book_count: Number.isSafeInteger(input.kb_book_count) ? input.kb_book_count : null,
      },
      totals: {
        total_pdf_pages: 0,
        target_pages: 0,
        buckets: {},
        target_state: {},
      },
      cursor: null,
      attempts: { pages: 0, pages_ocr_succeeded: 0, pages_low_quality: 0, pages_failed: 0, pages_manual: 0, retries: 0 },
      issues: { failed_pages: [], sync_failures: [], index_failures: [] },
      cancel_requested: false,
      pause_requested: false,
      manifest_path: path.basename(ocrManifestFile(root, jobId)),
      report_path: null,
      last_error: null,
      note: null,
    }
    await writeJson(ocrJobFile(root, jobId), job)
    await writeJson(marker, { job_id: jobId, at: now })
    return { ok: true, job }
  })
}

/** Read one job record. */
export async function readOcrJob(root, jobId) {
  return readJson(ocrJobFile(root, String(jobId))).catch(() => undefined)
}

/**
 * Update a job record under its own lock (read-modify-write).
 * @returns {Promise<object|undefined>} the stored record.
 */
export async function updateOcrJob(root, jobId, patch) {
  const file = ocrJobFile(root, jobId)
  return withFileLock(file, async () => {
    const current = await readJson(file)
    if (current === undefined) return undefined
    const next = { ...current, ...patch, updated_at: new Date().toISOString() }
    await writeJson(file, next)
    return next
  })
}

/** Merge counters into the job's attempt totals. */
export async function bumpOcrCounters(root, jobId, delta) {
  const job = await readOcrJob(root, jobId)
  if (job === undefined) return undefined
  const attempts = { ...(job.attempts ?? {}) }
  for (const [key, value] of Object.entries(delta ?? {})) {
    attempts[key] = (attempts[key] ?? 0) + (Number.isFinite(value) ? value : 0)
  }
  return updateOcrJob(root, jobId, { attempts })
}

/** Append one page attempt to the manifest (durable checkpoint). */
export async function appendOcrAttempt(root, jobId, entry) {
  await appendJsonl(ocrManifestFile(root, jobId), { ts: new Date().toISOString(), ocr_job_id: jobId, ...entry })
}

/**
 * Fold the manifest into the current state of every touched page.
 * @returns {Promise<Map<string, object>>} page id → last attempt entry.
 */
export async function readOcrManifest(root, jobId) {
  const records = await readJsonl(ocrManifestFile(root, jobId)).catch(() => [])
  const byPage = new Map()
  for (const record of records) {
    if (record?.page_id === undefined) continue
    if (PAGE_ATTEMPT_STATUSES.includes(record.status) !== true) continue
    byPage.set(record.page_id, record)
  }
  return byPage
}

/**
 * Attempt count for one page across the whole job (not just the last attempt).
 * @returns {Promise<number>}
 */
export async function pageAttemptCount(root, jobId, pageId) {
  const records = await readJsonl(ocrManifestFile(root, jobId)).catch(() => [])
  return records.filter(record => record?.page_id === pageId).length
}

/** List jobs, newest first. */
export async function listOcrJobs(root, options = {}) {
  const dir = ocrJobsDir(root)
  const fs = await import('node:fs/promises')
  const entries = await fs.readdir(dir).catch(() => [])
  const jobs = []
  for (const entry of entries) {
    if (!entry.endsWith('.json') || entry === 'active.json' || entry.endsWith('.manifest.jsonl')) continue
    const job = await readJson(path.join(dir, entry)).catch(() => undefined)
    if (job?.ocr_job_id === undefined) continue
    jobs.push(job)
  }
  jobs.sort((a, b) => String(b.created_at ?? '').localeCompare(String(a.created_at ?? '')))
  const offset = Number.isSafeInteger(options.offset) ? Math.max(0, options.offset) : 0
  if (options.all === true) return { items: jobs, total: jobs.length, offset: 0, limit: jobs.length }
  const limit = Number.isSafeInteger(options.limit) ? Math.max(1, Math.min(200, options.limit)) : 12
  return { items: jobs.slice(offset, offset + limit), total: jobs.length, offset, limit }
}

/** Mark a running job interrupted when its heartbeat is stale. */
export async function recoverOcrJobs(root) {
  const active = await readJson(activeFile(root)).catch(() => undefined)
  if (active?.job_id === undefined) return []
  const job = await readOcrJob(root, active.job_id)
  if (job === undefined) return []
  if (!ACTIVE_OCR_STATUSES.includes(job.status)) return []
  const heartbeat = Date.parse(job.heartbeat_at ?? job.started_at ?? job.created_at ?? '')
  const stale = !Number.isFinite(heartbeat) || Date.now() - heartbeat > 120_000
  // A paused job is intentionally idle: only running/queued jobs are stale.
  if (job.status === 'paused' || stale !== true) return []
  const next = await updateOcrJob(root, job.ocr_job_id, {
    status: 'interrupted',
    note: '进程中断：已成功的页保留在 manifest 中，可恢复继续',
    finished_at: null,
  })
  return next === undefined ? [] : [next]
}

/**
 * Request pause/resume/cancel. The runner reads these flags between pages.
 *
 * Read and write happen inside one file lock. The former read-then-update pair
 * took two locks, so a controller could read `running`, the runner could write
 * `failed`, and the controller could then overwrite that terminal record with
 * `cancel_requested` — a status nothing was left to settle.
 */
export async function setOcrControl(root, jobId, action) {
  const file = ocrJobFile(root, jobId)
  return withFileLock(file, async () => {
    const job = await readJson(file)
    if (job === undefined) return { ok: false, code: 'not_found' }
    if (action === 'cancel') {
      if (!ACTIVE_OCR_STATUSES.includes(job.status)) return { ok: false, code: 'not_active', job }
      const next = await writeControl(file, job, { cancel_requested: true, status: 'cancel_requested' })
      return { ok: true, job: next }
    }
    if (action === 'pause') {
      if (!['queued', 'running'].includes(job.status)) return { ok: false, code: 'not_running', job }
      return { ok: true, job: await writeControl(file, job, { pause_requested: true, status: 'paused' }) }
    }
    if (action === 'resume') {
      if (!['paused', 'interrupted', 'queued', 'failed', 'cancelled'].includes(job.status)) {
        return { ok: false, code: 'not_resumable', job }
      }
      const next = await writeControl(file, job, { pause_requested: false, cancel_requested: false, status: 'queued', finished_at: null })
      return { ok: true, job: next }
    }
    return { ok: false, code: 'unknown_action' }
  })
}

/** Merge one control patch into the record already read under the lock. */
async function writeControl(file, job, patch) {
  const next = { ...job, ...patch, updated_at: new Date().toISOString() }
  await writeJson(file, next)
  return next
}

/**
 * Move a job into `running` without discarding a control request that arrived
 * while it was still queued.
 *
 * The runner used to clear `pause_requested` / `cancel_requested` when it woke
 * up, so a cancel issued in the window between "job created" and "runner starts"
 * was silently dropped and OCR kept running. Reading, deciding and writing under
 * one lock lets the controller's flag win against a late start.
 *
 * @returns {Promise<{ok: true, job: object} | {ok: false, code: string, job: object}>}
 */
export async function beginOcrRun(root, jobId, patch = {}) {
  const file = ocrJobFile(root, jobId)
  return withFileLock(file, async () => {
    const job = await readJson(file)
    if (job === undefined) return { ok: false, code: 'not_found' }
    if (job.cancel_requested === true || job.status === 'cancelled') return { ok: false, code: 'cancelled', job }
    if (job.pause_requested === true) return { ok: false, code: 'paused', job }
    const next = { ...job, ...patch, status: 'running', pause_requested: false, cancel_requested: false, updated_at: new Date().toISOString() }
    await writeJson(file, next)
    return { ok: true, job: next }
  })
}

/** True when a terminal status has been reached. */
export function isTerminalOcrStatus(status) {
  return ['completed', 'completed_with_issues', 'coverage_incomplete', 'cancelled', 'failed'].includes(status)
}

/** Page id helper (kept here so callers do not import the whole page-state module). */
export { pageIdOf }
