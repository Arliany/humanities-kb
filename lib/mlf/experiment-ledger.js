/**
 * Scoped experimental-method usage ledger.
 *
 * An experiment is a *bounded trial*, not a second formal library. This module makes
 * the bound executable:
 *
 *  - scope semantics are AND across the dimensions the experiment declares, OR within
 *    one dimension's values (§3.2). A job/book/chapter/discipline dimension that is not
 *    declared does not constrain; an empty array is not "match anything" — it is
 *    normalized away and validation requires at least one real dimension;
 *  - `max_chapters` caps how many *different* chapter ids may ever consume the
 *    experiment. The reservation is atomic (single in-process MLF write chain), so two
 *    concurrent Workers cannot both take the last slot;
 *  - a retry/resume of the same chapter reuses its own ledger entry and does not spend
 *    a second slot;
 *  - a slot can only be released when the model request has not started. Once a model
 *    call may have been sent, the slot stays consumed: a crash must not let another
 *    chapter reuse it;
 *  - the ledger is on disk, so a process restart does not reset the used count;
 *  - exhausting or leaving scope only removes the experimental method; the formal
 *    Active methods keep working for the same chapter (§3.3.7).
 *
 * The ledger is governance data, not a knowledge card, and it never enters the index.
 *
 * @module humanities-kb/lib/mlf/experiment-ledger
 */

import { ensureDir, readJson, writeJson } from '../core/fsx.js'
import { appendAudit, ensureMlf, mlfPath, withMlfWriteLock } from './store.js'
import { stableId } from './records.js'

/** Ledger schema version. */
export const EXPERIMENT_LEDGER_SCHEMA_VERSION = 'mlf-experiment-ledger/1.0'

/** Scope dimensions that may constrain an experiment. */
export const SCOPE_DIMENSIONS = Object.freeze(['job_ids', 'book_ids', 'chapter_ids', 'disciplines'])

/** A reserved slot that was never settled still counts: after a crash we cannot prove
 * the model was never called, so freeing it could exceed the declared cap. */
const CONSUMING_STATES = new Set(['reserved', 'model_started', 'committed', 'failed'])

/** Normalize one scope object: empty arrays become "dimension not declared". */
export function normalizeScope(scope) {
  const source = scope !== null && typeof scope === 'object' ? scope : {}
  const out = {}
  for (const dimension of SCOPE_DIMENSIONS) {
    const values = Array.isArray(source[dimension])
      ? [...new Set(source[dimension].map(value => String(value ?? '').trim()).filter(value => value !== ''))]
      : []
    out[dimension] = values
  }
  out.max_chapters = Number.isSafeInteger(source.max_chapters) && source.max_chapters > 0 ? source.max_chapters : null
  return out
}

/**
 * Validate an experiment scope.
 *
 * The repair spec requires: at least one effective dimension and a positive integer
 * `max_chapters` for every newly started experiment. Returning errors instead of
 * silently widening is the whole point of the check.
 * @param {object} scope raw scope.
 * @returns {{ ok: boolean, errors: string[], scope: object }}
 */
export function validateExperimentScope(scope) {
  const normalized = normalizeScope(scope)
  const errors = []
  const dimensions = SCOPE_DIMENSIONS.filter(dimension => normalized[dimension].length > 0)
  if (dimensions.length === 0) errors.push('scope 至少需要一个有效范围维度（job_ids/book_ids/chapter_ids/disciplines），空数组不等于任意匹配')
  if (normalized.max_chapters === null) errors.push('scope.max_chapters 必须是正整数：2.0 不允许无限额度的实验方法进入真实 Worker')
  return { ok: errors.length === 0, errors, scope: normalized }
}

/**
 * Does one task fall inside an experiment's scope?
 *
 * AND across declared dimensions, OR inside each dimension. `max_chapters` is a usage
 * quota, not a scope dimension, and is enforced by the ledger instead.
 * @param {object} experiment experiment record (has `.scope`).
 * @param {object} target `{ job_id, book_id, chapter_id, discipline }`.
 * @returns {boolean}
 */
export function experimentInScope(experiment, target) {
  const scope = normalizeScope(experiment?.scope ?? {})
  const declared = SCOPE_DIMENSIONS.filter(dimension => scope[dimension].length > 0)
  if (declared.length === 0) return false
  const actual = {
    job_ids: String(target?.job_id ?? ''),
    book_ids: String(target?.book_id ?? ''),
    chapter_ids: String(target?.chapter_id ?? ''),
    disciplines: String(target?.discipline ?? ''),
  }
  return declared.every(dimension => scope[dimension].includes(actual[dimension]))
}

/** Path of one experiment's usage ledger. */
export function ledgerPath(root, experimentId) {
  return mlfPath(root, 'experiments', 'usage', `${experimentId}.json`)
}

/** Empty ledger shape. */
function emptyLedger(experimentId, experiment) {
  return {
    schema_version: EXPERIMENT_LEDGER_SCHEMA_VERSION,
    experiment_id: experimentId,
    method_id: experiment?.method_id ?? '',
    scope: normalizeScope(experiment?.scope ?? {}),
    max_chapters: normalizeScope(experiment?.scope ?? {}).max_chapters,
    usage: {},
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  }
}

/** Read a ledger; missing file returns an empty ledger, never an error. */
export async function readLedger(root, experimentId, experiment = undefined) {
  const stored = await readJson(ledgerPath(root, experimentId)).catch(() => undefined)
  if (stored === undefined || stored === null) return emptyLedger(experimentId, experiment)
  return {
    ...emptyLedger(experimentId, experiment),
    ...stored,
    usage: stored.usage ?? {},
  }
}

/** Count chapters that consume a slot (settled releases do not). */
function consumedCount(ledger) {
  return Object.values(ledger.usage ?? {}).filter(entry => CONSUMING_STATES.has(entry?.state)).length
}

/**
 * Atomically reserve one chapter slot for an experiment.
 *
 * @param {string} root knowledge-base root.
 * @param {object} input `{ experimentId, chapterId, jobId, bookId, discipline }`.
 * @returns {Promise<{ ok: boolean, granted: boolean, reason: string, reused: boolean, used: number, max_chapters: number|null, ledger: object }>}
 */
export async function reserveExperimentSlot(root, input = {}) {
  const experimentId = String(input.experimentId ?? '')
  const chapterId = String(input.chapterId ?? '')
  if (experimentId === '' || chapterId === '') return { ok: false, granted: false, reason: 'missing_experiment_or_chapter', used: 0, max_chapters: null }
  await ensureMlf(root)
  return withMlfWriteLock(root, async () => {
    const experiment = await readJson(mlfPath(root, 'experiments', 'runs', `${experimentId}.json`)).catch(() => undefined)
    if (experiment === undefined) return { ok: false, granted: false, reason: 'experiment_not_found', used: 0, max_chapters: null }
    if (experiment.status !== 'running') return { ok: false, granted: false, reason: `experiment_${String(experiment.status)}`, used: 0, max_chapters: null }
    if (!experimentInScope(experiment, { job_id: input.jobId, book_id: input.bookId, chapter_id: chapterId, discipline: input.discipline })) {
      return { ok: true, granted: false, reason: 'out_of_scope', used: consumedCount(await readLedger(root, experimentId, experiment)), max_chapters: normalizeScope(experiment.scope).max_chapters }
    }
    const ledger = await readLedger(root, experimentId, experiment)
    const max = normalizeScope(experiment.scope).max_chapters
    ledger.max_chapters = max
    const existing = ledger.usage?.[chapterId]
    if (existing !== undefined) {
      // Same chapter retrying/resuming: reuse the slot. A previously released slot may
      // be taken again by that same chapter; it may not be taken by another one.
      if (existing.state === 'released') {
        existing.state = 'reserved'
        existing.reopened_at = new Date().toISOString()
        existing.reason = 'same_chapter_reopened_after_release'
        ledger.updated_at = new Date().toISOString()
        await writeJson(ledgerPath(root, experimentId), ledger)
        return { ok: true, granted: true, reason: 'reused', reused: true, used: consumedCount(ledger), max_chapters: max, ledger }
      }
      return { ok: true, granted: true, reason: 'reused', reused: true, used: consumedCount(ledger), max_chapters: max, ledger }
    }
    const used = consumedCount(ledger)
    if (max === null || used >= max) {
      return { ok: true, granted: false, reason: max === null ? 'max_chapters_missing' : 'quota_exhausted', used, max_chapters: max, ledger }
    }
    ledger.usage[chapterId] = {
      chapter_id: chapterId,
      job_id: String(input.jobId ?? ''),
      book_id: String(input.bookId ?? ''),
      discipline: String(input.discipline ?? ''),
      reservation_id: stableId('mler', [experimentId, chapterId, String(input.jobId ?? '')]),
      method_id: String(input.methodId ?? experiment.method_id ?? ''),
      state: 'reserved',
      first_reserved_at: new Date().toISOString(),
      model_started_at: null,
      settled_at: null,
      reason: '',
    }
    ledger.updated_at = new Date().toISOString()
    await writeJson(ledgerPath(root, experimentId), ledger)
    await appendAudit(root, 'experiment_slot_reserved', { experiment_id: experimentId, chapter_id: chapterId, job_id: input.jobId ?? null, reservation_id: ledger.usage[chapterId].reservation_id })
    return { ok: true, granted: true, reason: 'reserved', reused: false, used: consumedCount(ledger), max_chapters: max, ledger }
  })
}

/**
 * Mark that the model request for a reserved slot is about to start / may have started.
 * From this point a release can no longer free the slot.
 * @returns {Promise<{ok:boolean, reason:string}>}
 */
export async function markExperimentModelStarted(root, input = {}) {
  const experimentId = String(input.experimentId ?? '')
  const chapterId = String(input.chapterId ?? '')
  if (experimentId === '' || chapterId === '') return { ok: false, reason: 'missing_experiment_or_chapter' }
  return withMlfWriteLock(root, async () => {
    const ledger = await readLedger(root, experimentId)
    const entry = ledger.usage?.[chapterId]
    if (entry === undefined) return { ok: false, reason: 'no_reservation' }
    if (entry.state === 'released') return { ok: false, reason: 'reservation_released' }
    if (entry.state === 'reserved') {
      entry.state = 'model_started'
      entry.model_started_at = new Date().toISOString()
      ledger.updated_at = new Date().toISOString()
      await writeJson(ledgerPath(root, experimentId), ledger)
    }
    return { ok: true, reason: entry.state }
  })
}

/**
 * Settle a reservation after the chapter attempt.
 *
 * `released` is honored only when the model call never started; otherwise the slot stays
 * consumed (`model_started`) so retries in another chapter cannot exceed the cap.
 * @param {string} root knowledge base root.
 * @param {object} input `{ experimentId, chapterId, outcome, note }` where outcome is
 *   `committed | failed | released | cancelled`.
 */
export async function settleExperimentReservation(root, input = {}) {
  const experimentId = String(input.experimentId ?? '')
  const chapterId = String(input.chapterId ?? '')
  if (experimentId === '' || chapterId === '') return { ok: false, reason: 'missing_experiment_or_chapter' }
  const outcome = ['committed', 'failed', 'released', 'cancelled'].includes(input.outcome) ? input.outcome : 'failed'
  return withMlfWriteLock(root, async () => {
    const ledger = await readLedger(root, experimentId)
    const entry = ledger.usage?.[chapterId]
    if (entry === undefined) return { ok: false, reason: 'no_reservation' }
    if (entry.state === 'released' || entry.state === 'committed') return { ok: true, reason: `already_${entry.state}`, state: entry.state }
    if (outcome === 'released' && entry.state !== 'reserved') {
      // The model may have run; do not make this slot reusable.
      entry.reason = String(input.note ?? 'release_refused_model_may_have_started')
      ledger.updated_at = new Date().toISOString()
      await writeJson(ledgerPath(root, experimentId), ledger)
      return { ok: true, reason: 'release_refused_model_may_have_started', state: entry.state }
    }
    entry.state = outcome === 'released' ? 'released' : outcome === 'committed' ? 'committed' : 'failed'
    entry.settled_at = new Date().toISOString()
    entry.reason = String(input.note ?? '')
    ledger.updated_at = new Date().toISOString()
    await writeJson(ledgerPath(root, experimentId), ledger)
    await appendAudit(root, 'experiment_slot_settled', { experiment_id: experimentId, chapter_id: chapterId, outcome, state: entry.state })
    return { ok: true, reason: entry.state, state: entry.state }
  })
}

/** Usage summary for one experiment. */
export async function experimentUsage(root, experimentId) {
  const experiment = await readJson(mlfPath(root, 'experiments', 'runs', `${experimentId}.json`)).catch(() => undefined)
  const ledger = await readLedger(root, experimentId, experiment)
  const entries = Object.values(ledger.usage ?? {})
  return {
    ok: true,
    experiment_id: experimentId,
    max_chapters: ledger.max_chapters ?? null,
    used: consumedCount(ledger),
    reservations: entries.length,
    states: entries.reduce((acc, entry) => {
      acc[entry.state] = (acc[entry.state] ?? 0) + 1
      return acc
    }, {}),
    chapters: entries.map(entry => ({ chapter_id: entry.chapter_id, job_id: entry.job_id, state: entry.state, model_started_at: entry.model_started_at, settled_at: entry.settled_at })),
  }
}

/** Usage ledgers for every experiment (panel/diagnostic summary). */
export async function experimentUsageSummary(root) {
  const { listExperiments } = await import('./governance.js')
  const experiments = await listExperiments(root)
  return Promise.all(experiments.map(experiment => experimentUsage(root, experiment.experiment_id)))
}

/** Close a ledger: no new reservations are possible after completion/cancel. */
export async function closeLedger(root, experimentId, reason = '') {
  return withMlfWriteLock(root, async () => {
    const ledger = await readLedger(root, experimentId)
    ledger.closed_at = new Date().toISOString()
    ledger.close_reason = String(reason)
    ledger.updated_at = new Date().toISOString()
    await ensureDir(mlfPath(root, 'experiments', 'usage'))
    await writeJson(ledgerPath(root, experimentId), ledger)
    return { ok: true, ledger }
  })
}
