/**
 * PCD run audit store (reports only; no second fact store).
 *
 * @module humanities-kb/lib/hce/pcd/run-store
 */

import { appendJsonl, ensureDir, readJson, readJsonl, writeAtomic, writeJson } from '../../core/fsx.js'
import { shortHash } from '../../core/ids.js'
import { layout } from '../../core/paths.js'
import { withFileLock } from '../../core/lock.js'
import { PCD_CODES } from './constants.js'

export function newPcdRunId() { return `pcd_run_${shortHash(`${Date.now()}::${Math.random()}::${process.pid}`, 12)}` }

export async function createPcdRun(context, input) {
  const runId = input.run_id ?? newPcdRunId()
  const now = new Date().toISOString()
  const record = {
    protocol_version: input.protocol_version,
    run_id: runId,
    status: 'queued',
    request: input.request ?? null,
    scope_snapshot: input.scope_snapshot ?? null,
    focus_snapshot: input.focus_snapshot ?? null,
    source_policy: input.source_policy ?? null,
    limits: input.limits ?? null,
    policy: input.policy ?? null,
    model: input.model ?? null,
    counts: { sources: 0, clues: 0, gaps: 0, coverage_requests: 0, focus_proposals: 0 },
    model_calls: 0,
    warnings: [],
    errors: [],
    created_at: now,
    started_at: null,
    updated_at: now,
    finished_at: null,
  }
  await ensureDir(layout(context.root).pcdRunDir(runId))
  await withFileLock(layout(context.root).pcdRunFile(runId), async () => writeJson(layout(context.root).pcdRunFile(runId), record))
  return record
}

export async function getPcdRun(root, runId) { return readJson(layout(root).pcdRunFile(runId)) }

export async function listPcdRuns(root) {
  const out = []
  for (const entry of await readDirSafe(layout(root).pcdRunsDir)) {
    const record = await readJson(layout(root).pcdRunFile(entry))
    if (record !== undefined) out.push(record)
  }
  return out.sort((left, right) => String(right.created_at).localeCompare(String(left.created_at)))
}

async function readDirSafe(dir) {
  try { return (await import('node:fs/promises')).readdir(dir) } catch { return [] }
}

export async function updatePcdRun(context, runId, patch = {}) {
  return withFileLock(layout(context.root).pcdRunFile(runId), async () => {
    const current = await readJson(layout(context.root).pcdRunFile(runId))
    if (current === undefined) throw Object.assign(new Error(`PCD run 不存在：${runId}`), { code: PCD_CODES.RUN_STATE_INVALID })
    const next = { ...current, ...patch, counts: { ...(current.counts ?? {}), ...(patch.counts ?? {}) }, updated_at: new Date().toISOString() }
    if (patch.status === 'running' && current.started_at === null) next.started_at = next.updated_at
    if (['completed', 'completed_with_warnings', 'failed', 'cancelled', 'blocked'].includes(patch.status)) next.finished_at = next.updated_at
    await writeJson(layout(context.root).pcdRunFile(runId), next)
    return next
  })
}

export async function appendPcdClue(context, runId, record) { await appendJsonl(layout(context.root).pcdClues(runId), { at: new Date().toISOString(), ...record }) }
export async function appendPcdGap(context, runId, record) { await appendJsonl(layout(context.root).pcdGaps(runId), { at: new Date().toISOString(), ...record }) }
export async function appendPcdDecision(context, runId, record) { await appendJsonl(layout(context.root).pcdDecisions(runId), { at: new Date().toISOString(), ...record }) }
export async function appendPcdFocusProposal(context, runId, record) { await appendJsonl(layout(context.root).pcdFocusProposals(runId), { at: new Date().toISOString(), ...record }) }
export async function appendPcdFocusApproval(context, runId, record) { await appendJsonl(layout(context.root).pcdFocusApprovals(runId), { at: new Date().toISOString(), ...record }) }
export async function appendPcdCheckpoint(context, runId, record) { await appendJsonl(layout(context.root).pcdCheckpoints(runId), { at: new Date().toISOString(), ...record }) }
export async function writePcdSourceManifest(context, runId, value) { await writeJson(layout(context.root).pcdSourceManifest(runId), value) }
export async function writePcdCoverageManifest(context, runId, value) { await writeJson(layout(context.root).pcdCoverageManifest(runId), value) }
export async function writePcdSummary(context, runId, markdown) { await writeAtomic(layout(context.root).pcdSummary(runId), `${String(markdown).trimEnd()}\n`) }
export async function readPcdGaps(root, runId) { return readJsonl(layout(root).pcdGaps(runId)) }
export async function readPcdDecisions(root, runId) { return readJsonl(layout(root).pcdDecisions(runId)) }
export async function readPcdFocusProposals(root, runId) { return readJsonl(layout(root).pcdFocusProposals(runId)) }
