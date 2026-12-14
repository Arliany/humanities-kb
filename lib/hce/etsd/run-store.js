/**
 * ETSD run storage. Derived audit files only; never a cognitive object.
 *
 * @module humanities-kb/lib/hce/etsd/run-store
 */

import { HkbError } from '../../core/errors.js'
import { appendJsonl, ensureDir, listDir, readJson, readJsonl, writeAtomic, writeJson } from '../../core/fsx.js'
import { shortHash } from '../../core/ids.js'
import { layout } from '../../core/paths.js'
import { withFileLock } from '../../core/lock.js'
import { RUN_STATUSES, RUN_TRANSITIONS } from '../rca/constants.js'
import { ETSD_CODES } from './constants.js'

export function newEtsdRunId() {
  return `etsd_run_${shortHash(`${Date.now()}::${Math.random()}::${process.pid}`, 12)}`
}

function withRunLock(context, runId, fn) {
  return withFileLock(layout(context.root).etsdRunFile(runId), fn, { label: `etsd:${runId}` })
}

export function assertEtsdTransition(from, to) {
  const allowed = RUN_TRANSITIONS[from] ?? []
  if (!allowed.includes(to)) throw new HkbError(ETSD_CODES.RUN_STATE_INVALID, `ETSD run 状态不能从 ${from} 变为 ${to}`, { from, to, allowed })
  return true
}

export async function createEtsdRun(context, input) {
  const runId = input.run_id ?? newEtsdRunId()
  const now = new Date().toISOString()
  const record = {
    protocol_version: input.protocol_version,
    run_id: runId,
    status: 'queued',
    request_id: input.request_id ?? null,
    request: input.request ?? null,
    scope_summary: input.scope_summary ?? null,
    focus_snapshot: input.focus_snapshot ?? null,
    limits: input.limits ?? null,
    policy: input.policy ?? null,
    pattern_types: input.pattern_types ?? null,
    model: input.model ?? null,
    counts: {
      relations_scanned: 0,
      relations_eligible: 0,
      nodes: 0,
      edges: 0,
      hyperedges: 0,
      patterns_detected: 0,
      structures_created: 0,
      mechanisms_created: 0,
      blocked: 0,
      duplicates: 0,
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
  await ensureDir(layout(context.root).etsdRunDir(runId))
  await withRunLock(context, runId, async () => writeJson(layout(context.root).etsdRunFile(runId), record))
  return record
}

export async function getEtsdRun(root, runId) {
  return readJson(layout(root).etsdRunFile(runId))
}

export async function listEtsdRuns(root) {
  const entries = await listDir(layout(root).etsdRunsDir)
  const out = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const record = await readJson(layout(root).etsdRunFile(entry.name))
    if (record !== undefined) out.push(record)
  }
  return out.sort((left, right) => String(right.created_at).localeCompare(String(left.created_at)))
}

export async function updateEtsdRun(context, runId, patch = {}) {
  return withRunLock(context, runId, async () => {
    const current = await readJson(layout(context.root).etsdRunFile(runId))
    if (current === undefined) throw new HkbError(ETSD_CODES.RUN_STATE_INVALID, `ETSD run 不存在：${runId}`)
    if (patch.status !== undefined && patch.status !== current.status) assertEtsdTransition(current.status, patch.status)
    const next = { ...current, ...patch, counts: { ...(current.counts ?? {}), ...(patch.counts ?? {}) }, updated_at: new Date().toISOString() }
    if (patch.status === 'running' && current.started_at === null) next.started_at = next.updated_at
    if (['completed', 'completed_with_warnings', 'failed', 'cancelled'].includes(patch.status)) next.finished_at = next.updated_at
    await writeJson(layout(context.root).etsdRunFile(runId), next)
    return next
  })
}

export async function startEtsdRun(context, runId) {
  const current = await getEtsdRun(context.root, runId)
  if (current === undefined) throw new HkbError(ETSD_CODES.RUN_STATE_INVALID, `ETSD run 不存在：${runId}`)
  if (current.status === 'running') return current
  return updateEtsdRun(context, runId, { status: 'running' })
}

async function append(context, file, record) {
  return withFileLock(file, async () => appendJsonl(file, { at: new Date().toISOString(), ...record }))
}

export async function appendEtsdGraph(context, runId, graph) {
  await writeJson(layout(context.root).etsdGraphManifest(runId), graph.graph_manifest)
  for (const node of graph.nodes) await append(context, layout(context.root).etsdGraphNodes(runId), node)
  for (const edge of graph.edges) await append(context, layout(context.root).etsdGraphEdges(runId), edge)
  for (const hyperedge of graph.hyperedges) await append(context, layout(context.root).etsdGraphEdges(runId), { ...hyperedge, hyperedge: true })
}

export async function appendEtsdPattern(context, runId, pattern) {
  return append(context, layout(context.root).etsdPatterns(runId), pattern)
}

export async function appendEtsdCandidate(context, runId, candidate) {
  return append(context, layout(context.root).etsdCandidates(runId), candidate)
}

export async function appendEtsdValidation(context, runId, validation) {
  return append(context, layout(context.root).etsdValidations(runId), validation)
}

export async function appendEtsdCheckpoint(context, runId, checkpoint) {
  return append(context, layout(context.root).etsdCheckpoints(runId), checkpoint)
}

export async function readEtsdCandidates(root, runId) {
  return readJsonl(layout(root).etsdCandidates(runId))
}

export async function readEtsdValidations(root, runId) {
  return readJsonl(layout(root).etsdValidations(runId))
}

export async function requestEtsdCancel(context, runId) {
  return updateEtsdRun(context, runId, { cancel_requested: true })
}

export async function isEtsdCancelRequested(root, runId) {
  const run = await getEtsdRun(root, runId)
  return run?.cancel_requested === true || run?.status === 'cancelled'
}

export async function markEtsdInterrupted(context, runId) {
  const current = await getEtsdRun(context.root, runId)
  if (current === undefined || current.status === 'interrupted') return current
  if (current.status !== 'running') return current
  return updateEtsdRun(context, runId, { status: 'interrupted' })
}

export async function writeEtsdSummary(context, runId, markdown) {
  const file = layout(context.root).etsdSummary(runId)
  await writeAtomic(file, `${String(markdown).trimEnd()}\n`)
  return file
}

export { RUN_STATUSES }
