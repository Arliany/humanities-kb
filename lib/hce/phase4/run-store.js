/**
 * Phase 4 run store. Reports are audit data, never HCE objects.
 *
 * @module humanities-kb/lib/hce/phase4/run-store
 */

import { HkbError } from '../../core/errors.js'
import { appendJsonl, ensureDir, listDir, readJson, readJsonl, writeAtomic, writeJson } from '../../core/fsx.js'
import { shortHash } from '../../core/ids.js'
import { layout } from '../../core/paths.js'
import { withFileLock } from '../../core/lock.js'
import { RUN_TRANSITIONS } from '../rca/constants.js'
import { PHASE4_CODES } from './constants.js'

export function newPhase4RunId() {
  return `phase4_run_${shortHash(`${Date.now()}::${Math.random()}::${process.pid}`, 12)}`
}

function lock(context, runId, fn) {
  return withFileLock(layout(context.root).phase4RunFile(runId), fn, { label: `phase4:${runId}` })
}

export function assertPhase4Transition(from, to) {
  const allowed = RUN_TRANSITIONS[from] ?? []
  if (!allowed.includes(to)) throw new HkbError(PHASE4_CODES.RUN_STATE_INVALID, `Phase4 run 状态不能从 ${from} 变为 ${to}`, { from, to })
  return true
}

export async function createPhase4Run(context, input) {
  const runId = input.run_id ?? newPhase4RunId()
  const now = new Date().toISOString()
  const record = {
    protocol_version: input.protocol_version,
    run_id: runId,
    status: 'queued',
    request_id: input.request_id ?? null,
    request: input.request ?? null,
    scope_snapshot: input.scope_snapshot ?? null,
    focus_snapshot: input.focus_snapshot ?? null,
    limits: input.limits ?? null,
    policy: input.policy ?? null,
    stages: input.stages ?? null,
    execution_strategy: 'sequential',
    model: input.model ?? null,
    counts: { theories: 0, lenses: 0, applications: 0, bridges: 0, frameworks: 0, committed_theories: 0, committed_lenses: 0, committed_frameworks: 0, blocked: 0, duplicates: 0 },
    model_calls: 0,
    cancel_requested: false,
    warnings: [],
    errors: [],
    created_at: now,
    started_at: null,
    updated_at: now,
    finished_at: null,
  }
  await ensureDir(layout(context.root).phase4RunDir(runId))
  await lock(context, runId, async () => writeJson(layout(context.root).phase4RunFile(runId), record))
  return record
}

export async function getPhase4Run(root, runId) { return readJson(layout(root).phase4RunFile(runId)) }

export async function listPhase4Runs(root) {
  const entries = await listDir(layout(root).phase4RunsDir)
  const out = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const record = await readJson(layout(root).phase4RunFile(entry.name))
    if (record !== undefined) out.push(record)
  }
  return out.sort((left, right) => String(right.created_at).localeCompare(String(left.created_at)))
}

export async function updatePhase4Run(context, runId, patch = {}) {
  return lock(context, runId, async () => {
    const current = await readJson(layout(context.root).phase4RunFile(runId))
    if (current === undefined) throw new HkbError(PHASE4_CODES.RUN_STATE_INVALID, `Phase4 run 不存在：${runId}`)
    if (patch.status !== undefined && patch.status !== current.status) assertPhase4Transition(current.status, patch.status)
    const next = { ...current, ...patch, counts: { ...(current.counts ?? {}), ...(patch.counts ?? {}) }, updated_at: new Date().toISOString() }
    if (patch.status === 'running' && current.started_at === null) next.started_at = next.updated_at
    if (['completed', 'completed_with_warnings', 'failed', 'cancelled'].includes(patch.status)) next.finished_at = next.updated_at
    await writeJson(layout(context.root).phase4RunFile(runId), next)
    return next
  })
}

export async function startPhase4Run(context, runId) {
  const current = await getPhase4Run(context.root, runId)
  if (current === undefined) throw new HkbError(PHASE4_CODES.RUN_STATE_INVALID, `Phase4 run 不存在：${runId}`)
  if (current.status === 'running') return current
  return updatePhase4Run(context, runId, { status: 'running' })
}

async function append(file, record) {
  return withFileLock(file, async () => appendJsonl(file, { at: new Date().toISOString(), ...record }))
}

async function appendUnique(file, keyField, record) {
  return withFileLock(file, async () => {
    const existing = await readJsonl(file)
    const key = record[keyField]
    if (key !== undefined && existing.some(entry => entry[keyField] === key)) return
    await appendJsonl(file, { at: new Date().toISOString(), ...record })
  })
}

export async function appendPhase4Checkpoint(context, runId, record) { return append(layout(context.root).phase4Checkpoints(runId), record) }
export async function appendPhase4Theory(context, runId, record) { return appendUnique(layout(context.root).phase4Theories(runId), 'candidate_key', record) }
export async function appendPhase4Lens(context, runId, record) { return appendUnique(layout(context.root).phase4Lenses(runId), 'candidate_key', record) }
export async function appendPhase4Application(context, runId, record) { return appendUnique(layout(context.root).phase4Applications(runId), 'application_key', record) }
export async function appendPhase4Comparison(context, runId, record) { return appendUnique(layout(context.root).phase4Comparisons(runId), 'comparison_key', { comparison_key: 'latest', ...record }) }
export async function appendPhase4Bridge(context, runId, record) { return appendUnique(layout(context.root).phase4Bridges(runId), 'bridge_id', record) }
export async function appendPhase4Framework(context, runId, record) { return appendUnique(layout(context.root).phase4Frameworks(runId), 'candidate_key', record) }
export async function appendPhase4Validation(context, runId, record) { return append(layout(context.root).phase4Validations(runId), record) }
export async function appendPhase4Review(context, runId, record) { return append(layout(context.root).phase4Reviews(runId), record) }

export async function writePhase4ScopeSnapshot(context, runId, value) { await writeJson(layout(context.root).phase4ScopeSnapshot(runId), value) }
export async function writePhase4SourceManifest(context, runId, value) { await writeJson(layout(context.root).phase4SourceManifest(runId), value) }
export async function writePhase4ContextManifest(context, runId, value) { await writeJson(layout(context.root).phase4ContextManifest(runId), value) }
export async function writePhase4Summary(context, runId, markdown) { await writeAtomic(layout(context.root).phase4Summary(runId), `${String(markdown).trimEnd()}\n`) }

export async function readPhase4Candidates(root, runId, kind) {
  const file = kind === 'theory' ? layout(root).phase4Theories(runId)
    : kind === 'lens' ? layout(root).phase4Lenses(runId)
      : layout(root).phase4Frameworks(runId)
  return readJsonl(file)
}
export async function readPhase4Validations(root, runId) { return readJsonl(layout(root).phase4Validations(runId)) }

export async function requestPhase4Cancel(context, runId) { return updatePhase4Run(context, runId, { cancel_requested: true }) }
export async function isPhase4CancelRequested(root, runId) {
  const run = await getPhase4Run(root, runId)
  return run?.cancel_requested === true || run?.status === 'cancelled'
}
export async function markPhase4Interrupted(context, runId) {
  const current = await getPhase4Run(context.root, runId)
  if (current === undefined || current.status === 'interrupted' || current.status !== 'running') return current
  return updatePhase4Run(context, runId, { status: 'interrupted' })
}
