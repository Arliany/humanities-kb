/**
 * Authoritative per-card analysis ledger for ACE.
 *
 * Why this exists: `source-map` records what a card *looks like*, and batch results
 * record what a run *did*, but neither answers "has this exact card content ever
 * been analysed successfully?". Without that answer an incremental or repair run can
 * only compare fingerprints, and a card whose batch failed in a previous run looks
 * identical to a card that succeeded — so it gets carried over and the workspace
 * reports 100% coverage for material that was never analysed (audit V17).
 *
 * The ledger is append-only JSONL. The **latest record per card wins**, and a record
 * only proves success when:
 *   - status === 'succeeded',
 *   - its fingerprint equals the current inventory fingerprint,
 *   - it belongs to an existing run.
 * Everything else is failed / skipped / unverified and must not be counted as
 * covered.
 *
 * Legacy libraries (no ledger file yet) are backfilled by scanning existing run
 * artefacts — `batch-results.jsonl` for successes and `errors.jsonl` for failures.
 * Backfill never invents a success: a card with no artefact is `unverified`.
 *
 * @module humanities-kb/lib/hce/corpus-synthesis/analysis-ledger
 */

import path from 'node:path'

import { appendJsonl, ensureDir, readJson, readJsonl } from '../../core/fsx.js'
import { withFileLock } from '../../core/lock.js'
import { layout } from '../../core/paths.js'

/** Schema written into every ledger record. */
export const ACE_ANALYSIS_LEDGER_SCHEMA = 'ace-card-analysis/1.0.0'

/** Per-card analysis outcomes. */
export const ACE_CARD_STATUSES = Object.freeze(['succeeded', 'failed', 'skipped', 'pending'])

/** Ledger file: derived data next to the run directories, never inside a version. */
export function analysisLedgerPath(root) {
  return path.join(path.dirname(layout(root).aceRunsDir), 'card-analysis-ledger.jsonl')
}

/** Runs directory for one knowledge base. */
export function runsDir(root) {
  return layout(root).aceRunsDir
}

/** Append records under a file lock (concurrent batches must not interleave). */
export async function appendAnalysisRecords(root, records) {
  const list = (records ?? []).filter(record => typeof record?.card_id === 'string' && record.card_id !== '')
  if (list.length === 0) return { written: 0 }
  const file = analysisLedgerPath(root)
  await ensureDir(path.dirname(file))
  const at = new Date().toISOString()
  await withFileLock(file, async () => {
    for (const record of list) {
      await appendJsonl(file, {
        schema_version: ACE_ANALYSIS_LEDGER_SCHEMA,
        card_id: record.card_id,
        fingerprint: record.fingerprint ?? null,
        status: ACE_CARD_STATUSES.includes(record.status) ? record.status : 'failed',
        batch_key: record.batch_key ?? null,
        run_id: record.run_id ?? null,
        source_run_id: record.source_run_id ?? null,
        reason: record.reason ?? null,
        message: record.message ? String(record.message).slice(0, 300) : null,
        at,
      })
    }
  })
  return { written: list.length }
}

/** Read every ledger record (tolerating a missing file). */
export async function readAnalysisRecords(root) {
  return readJsonl(analysisLedgerPath(root)).catch(() => [])
}

/** Latest record per card id (append order is the authority, not timestamps). */
export function latestByCard(records) {
  const map = new Map()
  for (const record of records ?? []) {
    if (typeof record?.card_id !== 'string' || record.card_id === '') continue
    if (!ACE_CARD_STATUSES.includes(record.status)) continue
    map.set(record.card_id, record)
  }
  return map
}

/**
 * Backfill the ledger from existing run artefacts.
 *
 * Order matters: runs are replayed oldest → newest so the newest run's outcome is
 * the latest record. A failed batch is recorded from `errors.jsonl`; a successful
 * one from `batch-results.jsonl`. Batches that are neither are left unknown.
 */
export async function rebuildAnalysisLedgerFromRuns(root) {
  const dirs = await import('node:fs/promises').then(fs => fs.readdir(runsDir(root)).catch(() => []))
  const runs = dirs.filter(name => /^ace_run_/.test(name)).sort()
  const records = []
  for (const run of runs) {
    const runDir = path.join(runsDir(root), run)
    const runRecord = await readJson(path.join(runDir, 'run.json')).catch(() => undefined)
    const runId = runRecord?.run_id ?? run
    const batches = await readJsonl(path.join(runDir, 'batch-results.jsonl')).catch(() => [])
    for (const batch of batches) {
      for (const card of batch.cards ?? []) {
        records.push({
          card_id: card.card_id,
          fingerprint: card.fingerprint ?? null,
          status: 'succeeded',
          batch_key: batch.batch_key ?? null,
          run_id: runId,
        })
      }
    }
    const errors = await readJsonl(path.join(runDir, 'errors.jsonl')).catch(() => [])
    for (const error of errors) {
      if (error?.stage !== 'batch_analysis') continue
      for (const cardId of error.cards ?? []) {
        records.push({
          card_id: cardId,
          fingerprint: null,
          status: 'failed',
          batch_key: error.batch_key ?? null,
          run_id: runId,
          reason: error.error?.code ?? error.error?.message ?? 'MODEL_FAILED',
          message: error.error?.message ?? null,
        })
      }
    }
  }
  if (records.length > 0) {
    await ensureDir(path.dirname(analysisLedgerPath(root)))
    await appendAnalysisRecords(root, records)
  }
  return { runs: runs.length, records: records.length }
}

/** Ensure a ledger exists; legacy libraries get one backfilled from run artefacts. */
export async function ensureAnalysisLedger(root) {
  const file = analysisLedgerPath(root)
  const existing = await import('node:fs/promises').then(fs => fs.stat(file).then(() => true).catch(() => false))
  if (existing) return { rebuilt: false, records: await readAnalysisRecords(root) }
  const rebuilt = await rebuildAnalysisLedgerFromRuns(root)
  return { rebuilt: true, ...rebuilt, records: await readAnalysisRecords(root) }
}

/** Record the outcome of one batch (success or failure) for every card it held. */
export async function recordBatchOutcome(root, { runId, batch, ok, error }) {
  const seen = new Set()
  const records = []
  for (const card of batch?.cards ?? []) {
    if (seen.has(card.card_id)) continue
    seen.add(card.card_id)
    records.push(ok === true
      ? { card_id: card.card_id, fingerprint: card.fingerprint ?? null, status: 'succeeded', batch_key: batch.batch_key, run_id: runId }
      : { card_id: card.card_id, fingerprint: card.fingerprint ?? null, status: 'failed', batch_key: batch.batch_key, run_id: runId, reason: error?.code ?? 'MODEL_FAILED', message: error?.message ?? null })
  }
  return appendAnalysisRecords(root, records)
}

/** Record cards intentionally not sent to the model (empty body). */
export async function recordSkippedCards(root, { runId, cards, reason }) {
  const records = []
  const seen = new Set()
  for (const card of cards ?? []) {
    if (seen.has(card.card_id)) continue
    seen.add(card.card_id)
    records.push({ card_id: card.card_id, fingerprint: card.fingerprint ?? null, status: 'skipped', run_id: runId, reason: reason ?? 'EMPTY_BODY' })
  }
  return appendAnalysisRecords(root, records)
}

/**
 * Resolve the effective analysis state of every inventory card.
 *
 * @param {string} root knowledge-base root.
 * @param {object} inventory inventory from `buildInventory`.
 * @param {object} [options] `{ runId }` marks records produced by the current run.
 * @returns {Promise<object>} `{ byCard, counts, retry }`.
 */
export async function resolveCardAnalysis(root, inventory, options = {}) {
  await ensureAnalysisLedger(root)
  const latest = latestByCard(await readAnalysisRecords(root))
  const runId = options.runId ?? null
  const byCard = new Map()
  const counts = {
    total: 0,
    succeeded: 0,
    reprocessed: 0,
    carried_over: 0,
    failed: 0,
    skipped: 0,
    pending: 0,
    unverified: 0,
  }
  const retry = []
  for (const card of inventory?.cards ?? []) {
    counts.total += 1
    const record = latest.get(card.card_id)
    let effective
    if (record === undefined) effective = 'unverified'
    else if (record.fingerprint !== null && record.fingerprint !== card.fingerprint) effective = 'unverified'
    else if (record.status === 'succeeded') effective = runId !== null && record.run_id === runId ? 'reprocessed' : 'carried_over'
    else effective = record.status === 'pending' ? 'pending' : record.status
    byCard.set(card.card_id, { effective, record: record ?? null, card })
    if (effective === 'reprocessed') { counts.succeeded += 1; counts.reprocessed += 1; continue }
    if (effective === 'carried_over') { counts.succeeded += 1; counts.carried_over += 1; continue }
    if (effective === 'failed') counts.failed += 1
    else if (effective === 'skipped') counts.skipped += 1
    else if (effective === 'pending') counts.pending += 1
    else counts.unverified += 1
    retry.push({
      card_id: card.card_id,
      status: effective,
      reason: record?.reason ?? (record === undefined ? 'NO_SUCCESS_RECORD' : 'FINGERPRINT_CHANGED'),
      run_id: record?.run_id ?? null,
      book_ids: card.book_ids ?? [],
    })
  }
  return { byCard, counts, retry }
}

/** Counts restricted to a set of cards (one book or one unassigned group). */
export function summarizeCards(resolution, cardIds) {
  const ids = cardIds instanceof Set ? cardIds : new Set(cardIds ?? [])
  const stats = { total: 0, succeeded: 0, reprocessed: 0, carried_over: 0, failed: 0, skipped: 0, pending: 0, unverified: 0 }
  for (const cardId of ids) {
    const entry = resolution.byCard.get(cardId)
    if (entry === undefined) continue
    stats.total += 1
    if (entry.effective === 'reprocessed' || entry.effective === 'carried_over') stats[entry.effective] += 1
    else stats[entry.effective] += 1
  }
  stats.succeeded = stats.reprocessed + stats.carried_over
  stats.coverage_ratio = stats.total === 0 ? 0 : Math.round((stats.succeeded / stats.total) * 1000) / 1000
  stats.complete = stats.total > 0 && stats.succeeded === stats.total
  return stats
}

/**
 * Overwrite a dossier's coverage fields from the ledger and decide its status.
 *
 * The model never decides how many cards it processed; local code does. A dossier
 * with a partial input is kept (its content is still reviewable) but labelled
 * `degraded`, never `completed`.
 */
export function applyLedgerCoverage(dossier, stats) {
  const next = {
    ...dossier,
    source_card_count: stats.total,
    processed_card_count: stats.succeeded,
    failed_card_count: stats.failed,
    skipped_card_count: stats.skipped,
    unverified_card_count: stats.unverified,
    coverage_ratio: stats.coverage_ratio,
  }
  if (stats.total === 0 || stats.succeeded === 0) {
    next.generation_status = 'failed'
    return next
  }
  if (stats.complete) {
    next.generation_status = dossier?.generation_status === 'degraded' ? 'degraded' : 'completed'
    return next
  }
  next.generation_status = 'degraded'
  return next
}

/** Human-readable reason list for the retry queue (bounded for reports). */
export function describeRetryQueue(retry, limit = 50) {
  return {
    total: retry.length,
    items: retry.slice(0, limit),
    truncated: retry.length > limit,
  }
}
