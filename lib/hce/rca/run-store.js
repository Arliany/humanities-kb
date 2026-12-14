/**
 * RCA run store: run.json, append-only checkpoints and candidate/validation logs.
 *
 * A run is an audit record, not a cognitive object: it never enters the HCE
 * object types and its corruption must never damage relations. All writes are
 * atomic, all read-modify-write on run.json is serialized, and status transitions
 * are validated so a completed run cannot silently restart.
 *
 * @module humanities-kb/lib/hce/rca/run-store
 */

import { HkbError } from '../../core/errors.js'
import { appendJsonl, ensureDir, listDir, readJson, readJsonl, writeJson, writeAtomic } from '../../core/fsx.js'
import { shortHash } from '../../core/ids.js'
import { layout } from '../../core/paths.js'
import { withFileLock } from '../../core/lock.js'
import {
  RCA_CODES,
  RUN_STATUSES,
  RUN_TRANSITIONS,
} from './constants.js'

/** Fresh run id; never reused after resume. */
export function newRunId() {
  return `rca_run_${shortHash(`${Date.now()}::${Math.random()}::${process.pid}`, 12)}`
}

function withRunLock(context, runId, fn) {
  return withFileLock(layout(context.root).rcaRunFile(runId), fn, { label: `rca:${runId}` })
}

/** Validate a status transition. */
export function assertTransition(from, to) {
  const allowed = RUN_TRANSITIONS[from] ?? []
  if (!allowed.includes(to)) {
    throw new HkbError(RCA_CODES.RUN_STATE_INVALID, `RCA run 状态不能从 ${from} 变为 ${to}`, { from, to, allowed })
  }
  return true
}

/** Create a queued run record. */
export async function createRun(context, input) {
  const runId = input.run_id ?? newRunId()
  const now = new Date().toISOString()
  const record = {
    protocol_version: input.protocol_version,
    run_id: runId,
    status: 'queued',
    request_id: input.request_id ?? null,
    request: input.request ?? null,
    scope_summary: input.scope_summary ?? null,
    limits: input.limits ?? null,
    policy: input.policy ?? null,
    focus_snapshot: input.focus_snapshot ?? null,
    model: input.model ?? null,
    counts: {
      sources_scanned: 0,
      candidates_proposed: 0,
      candidates_validated: 0,
      relations_created: 0,
      duplicates: 0,
      under_review: 0,
      blocked: 0,
      rejected: 0,
    },
    model_calls: 0,
    cancel_requested: false,
    warnings: [],
    errors: [],
    created_at: now,
    started_at: null,
    updated_at: now,
    finished_at: null,
  }
  await ensureDir(layout(context.root).rcaRunDir(runId))
  await withRunLock(context, runId, async () => writeJson(layout(context.root).rcaRunFile(runId), record))
  return record
}

/** Read one run record. */
export async function getRun(root, runId) {
  return readJson(layout(root).rcaRunFile(runId))
}

/** List run summaries (newest first). */
export async function listRuns(root) {
  const entries = await listDir(layout(root).rcaRunsDir)
  const out = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const record = await readJson(layout(root).rcaRunFile(entry.name))
    if (record !== undefined) out.push(record)
  }
  return out.sort((left, right) => String(right.created_at).localeCompare(String(left.created_at)))
}

/**
 * Update run.json under its lock. Status changes must be legal transitions.
 * @param {object} context `{ root }`.
 * @param {string} runId run id.
 * @param {object} patch fields to merge (status, counts, model_calls, errors...).
 */
export async function updateRun(context, runId, patch = {}) {
  return withRunLock(context, runId, async () => {
    const current = await readJson(layout(context.root).rcaRunFile(runId))
    if (current === undefined) throw new HkbError(RCA_CODES.RUN_STATE_INVALID, `RCA run 不存在：${runId}`)
    if (patch.status !== undefined && patch.status !== current.status) {
      assertTransition(current.status, patch.status)
    }
    const next = {
      ...current,
      ...patch,
      counts: { ...(current.counts ?? {}), ...(patch.counts ?? {}) },
      updated_at: new Date().toISOString(),
    }
    if (patch.status === 'running' && current.started_at === null) next.started_at = next.updated_at
    if (['completed', 'completed_with_warnings', 'failed', 'cancelled'].includes(patch.status)) next.finished_at = next.updated_at
    await writeJson(layout(context.root).rcaRunFile(runId), next)
    return next
  })
}

/** Set started_at and move queued → running (idempotent when already running). */
export async function startRun(context, runId) {
  const current = await getRun(context.root, runId)
  if (current === undefined) throw new HkbError(RCA_CODES.RUN_STATE_INVALID, `RCA run 不存在：${runId}`)
  if (current.status === 'running') return current
  return updateRun(context, runId, { status: 'running' })
}

/** Append one checkpoint atomically. */
export async function appendCheckpoint(context, runId, checkpoint) {
  const file = layout(context.root).rcaCheckpoints(runId)
  return withFileLock(file, async () => {
    await appendJsonl(file, { at: new Date().toISOString(), ...checkpoint })
  })
}

/** Append one candidate (raw model output + normalization metadata). */
export async function appendCandidate(context, runId, candidate) {
  const file = layout(context.root).rcaCandidates(runId)
  return withFileLock(file, async () => {
    await appendJsonl(file, { at: new Date().toISOString(), ...candidate })
  })
}

/** Append one validation result. */
export async function appendValidation(context, runId, validation) {
  const file = layout(context.root).rcaValidation(runId)
  return withFileLock(file, async () => {
    await appendJsonl(file, { at: new Date().toISOString(), ...validation })
  })
}

export async function readCandidates(root, runId) {
  const report = await readJsonl(layout(root).rcaCandidates(runId))
  return report
}

export async function readValidation(root, runId) {
  return readJsonl(layout(root).rcaValidation(runId))
}

export async function readCheckpoints(root, runId) {
  return readJsonl(layout(root).rcaCheckpoints(runId))
}

/** Request cancellation. The orchestrator observes this before each model call. */
export async function requestCancel(context, runId) {
  return updateRun(context, runId, { cancel_requested: true })
}

/** True when cancellation was requested. */
export async function isCancelRequested(root, runId) {
  const run = await getRun(root, runId)
  return run?.cancel_requested === true || run?.status === 'cancelled'
}

/** Mark a running run interrupted (used by resume / host recovery). */
export async function markInterrupted(context, runId) {
  const current = await getRun(context.root, runId)
  if (current === undefined) return undefined
  if (current.status === 'interrupted') return current
  if (current.status !== 'running') return current
  return updateRun(context, runId, { status: 'interrupted' })
}

/** Write the human-readable run summary. */
export async function writeSummary(context, runId, markdown) {
  const file = layout(context.root).rcaSummary(runId)
  await writeAtomic(file, `${String(markdown).trimEnd()}\n`)
  return file
}

/** True when a run directory exists. */
export async function runExists(root, runId) {
  return (await getRun(root, runId)) !== undefined
}

export const READABLE_RUN_STATUSES = RUN_STATUSES
