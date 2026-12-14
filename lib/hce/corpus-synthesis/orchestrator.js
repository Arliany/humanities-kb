/**
 * Pipeline stages for one ACE run.
 *
 * Each stage is idempotent and reads its own persisted product back on resume:
 *
 *   inventory      -> inventory.json + source-manifest.json
 *   batch analysis -> batch-results.jsonl (append per finished batch)
 *   dossiers       -> book-dossiers.jsonl (rewritten atomically per completed book)
 *   discipline     -> discipline-maps.jsonl
 *   cross          -> cross-disciplinary-results.jsonl
 *   overall        -> overall-conceptions.jsonl
 *   commit         -> workspace version (current.json + versions/vNNNN.json)
 *
 * Nothing here trusts a "completed" flag alone: a product without a matching
 * fingerprint is redone, and a product that is already on disk with the same
 * fingerprint is never paid for twice.
 *
 * @module humanities-kb/lib/hce/corpus-synthesis/orchestrator
 */

import fs from 'node:fs/promises'
import path from 'node:path'

import { appendJsonl, ensureDir, readJson, readJsonl, sha256, writeJson, writeJsonl } from '../../core/fsx.js'
import { withFileLock } from '../../core/lock.js'
import { layout } from '../../core/paths.js'
import { loadKb } from '../../core/config.js'
import { listClaims } from '../../epistemic/store.js'
import {
  ACE_UNASSIGNED,
  ACE_UNKNOWN_DISCIPLINE,
  ACE_WORKSPACE_SCHEMA,
  ACE_STAGE_LABELS,
  ACE_DOSSIER_STRATEGY_VERSION,
} from './constants.js'
import { batchSummary, planBatches } from './batching.js'
import { buildInventory, inventorySnapshot } from './inventory.js'
import {
  analyzeCardBatch,
  buildBookDossier,
  buildCrossDisciplinary,
  buildDisciplineMap,
  buildOverallConceptions,
} from './builders.js'
import {
  batchDigest,
  buildHierarchicalBookDossier,
  measureSinglePassPrompt,
} from './hierarchical.js'
import {
  applyLedgerCoverage,
  describeRetryQueue,
  recordBatchOutcome,
  recordSkippedCards,
  resolveCardAnalysis,
  summarizeCards,
} from './analysis-ledger.js'
import {
  crossFingerprint,
  digest,
  disciplineFingerprint,
  dossierFingerprint,
  relationId,
} from './ids.js'
import { commitWorkspace, readCurrent, readSourceMap, readWorkspaceSafe } from './workspace-store.js'

/** Paths for one run directory. */
export function runPaths(root, runId) {
  const paths = layout(root)
  return {
    runFile: paths.aceRunFile(runId),
    inventory: paths.aceInventory(runId),
    sourceManifest: paths.aceSourceManifest(runId),
    batchResults: paths.aceBatchResults(runId),
    bookDossiers: paths.aceBookDossiers(runId),
    bookDossierParts: paths.aceBookDossierParts(runId),
    disciplineMaps: paths.aceDisciplineMaps(runId),
    crossResults: paths.aceCrossResults(runId),
    overall: paths.aceOverallConceptions(runId),
    checkpoints: paths.aceCheckpoints(runId),
    errors: paths.aceErrors(runId),
    summary: paths.aceSummary(runId),
  }
}

/** Append one JSONL record safely (one writer, even with concurrent workers). */
async function appendSafe(file, record) {
  await withFileLock(file, async () => {
    await appendJsonl(file, record)
  })
}

/** Append one audit checkpoint. */
export async function writeCheckpoint(root, runId, record) {
  await appendSafe(runPaths(root, runId).checkpoints, { at: new Date().toISOString(), ...record })
}

/** Append one error record. */
export async function writeError(root, runId, record) {
  await appendSafe(runPaths(root, runId).errors, { at: new Date().toISOString(), ...record })
}

/** Read a JSONL product into memory, tolerating a missing file. */
async function readProduct(file) {
  return readJsonl(file).catch(() => [])
}

/** Build a lookup map from records. */
function mapBy(records, keyOf) {
  const map = new Map()
  for (const record of records) map.set(keyOf(record), record)
  return map
}

/** Fingerprint of the whole inventory used to detect corpus changes. */
function inventoryFingerprint(inventory) {
  const cards = inventory.cards.map(card => `${card.card_id}:${card.fingerprint}`).sort().join('|')
  return `inv_${digest(cards).slice(0, 16)}`
}

/**
 * Stage A — corpus inventory.
 * Loads the persisted snapshot on resume; otherwise reads the library.
 */
export async function stageInventory(state) {
  const paths = runPaths(state.root, state.runId)
  const existing = await readJson(paths.inventory).catch(() => undefined)
  if (existing !== undefined && Array.isArray(existing.cards) && existing.schema_version === 'ace-inventory/1.0.0') {
    // The snapshot has no bodies; rebuild the in-memory card bodies from the index
    // so a resumed run does not have to trust a stale or hand-edited file.
    const fresh = await buildInventory(state.context, { concurrency: 8 })
    if (inventoryFingerprint(fresh) === inventoryFingerprint({ cards: existing.cards })) {
      state.inventory = fresh
      state.inventoryReused = true
      state.fingerprint.inventory = inventoryFingerprint(fresh)
      return { reused: true, counts: fresh.counts }
    }
    state.warnings.push('恢复时发现知识库内容与上次清点不一致：按最新内容重新清点')
  }
  const inventory = await buildInventory(state.context, { concurrency: 8 })
  state.inventory = inventory
  await ensureDir(layout(state.root).aceRunDir(state.runId))
  await writeJson(paths.inventory, inventorySnapshot(inventory))
  await writeJson(paths.sourceManifest, inventory.source_manifest)
  state.fingerprint.inventory = inventoryFingerprint(inventory)
  return { reused: false, counts: inventory.counts }
}

/**
 * Decide which cards this run must (re)process.
 *
 * Content change is the first reason; the second is that a card has **no provable
 * successful analysis** in the ledger (a failed batch that was never retried, or a
 * card that appeared while a run was interrupted). Retrying those is what turns
 * `failed` / `unverified` back into `succeeded` without waiting for the content to
 * change — and it is why a repair or incremental run can eventually reach 100%
 * instead of freezing the gap forever.
 */
export async function selectCards(state) {
  const previousMap = state.previousSourceMap ?? {}
  const current = new Map(state.inventory.cards.map(card => [card.card_id, card]))
  const analysis = await resolveCardAnalysis(state.root, state.inventory, { runId: state.runId })
  state.analysis = analysis
  if (state.mode === 'full' || state.previous.current === undefined) {
    state.selection = { kind: 'full', changed: new Set(current.keys()), removed: [], unchanged: new Set() }
    return state.selection
  }
  const changed = new Set()
  const unchanged = new Set()
  for (const card of current.values()) {
    const previous = previousMap[card.card_id]
    if (previous === undefined || previous.fingerprint !== card.fingerprint) changed.add(card.card_id)
    else unchanged.add(card.card_id)
  }
  for (const [cardId, entry] of analysis.byCard) {
    if (entry.effective === 'skipped') continue
    if (entry.effective === 'carried_over' || entry.effective === 'reprocessed') continue
    changed.add(cardId)
    unchanged.delete(cardId)
  }
  const removed = Object.keys(previousMap).filter(cardId => !current.has(cardId))
  state.selection = { kind: 'incremental', changed, removed, unchanged }
  return state.selection
}

/** Stage B — batch analysis with a bounded worker pool. */
export async function stageBatches(state, controls) {
  const paths = runPaths(state.root, state.runId)
  const existingRecords = await readProduct(paths.batchResults)
  const existing = mapBy(existingRecords, record => record.batch_key)
  state.batchResults = existing

  const plan = planBatches(state.inventory, state.options, state.selection.kind === 'incremental'
    ? { cardIds: state.selection.changed, countSkipped: false }
    : {})
  state.batchPlan = plan
  // Cards without body text are deliberately not sent to the model. Record the skip
  // so they stay visible as `skipped` instead of silently vanishing from the
  // denominator; a skipped card never counts as covered.
  await recordSkippedCards(state.root, {
    runId: state.runId,
    cards: state.inventory.cards.filter(card => card.has_body !== true),
    reason: 'EMPTY_BODY',
  })
  for (const warning of plan.warnings) state.warnings.push(warning)
  state.counters.batches_total = plan.batches.length
  state.counters.batches_completed = plan.batches.filter(batch => existing.has(batch.batch_key)).length
  state.counters.batches_failed = 0
  state.counters.cards_planned = plan.stats.cards_planned
  state.counters.cards_skipped += plan.stats.cards_skipped
  state.counters.cards_split = plan.stats.cards_split

  // Batches to run now: planned and not already successful on disk.
  const pending = plan.batches.filter(batch => !existing.has(batch.batch_key))
  let cursor = 0
  let stopped = null
  const workerCount = Math.max(1, Math.min(state.options.max_workers, pending.length || 1))

  const runOne = async batch => {
    if (stopped !== null) return
    if (controls.cancelled()) {
      stopped = 'cancelled'
      return
    }
    if (controls.paused()) {
      stopped = 'paused'
      return
    }
    if (!state.budget.consume()) {
      stopped = 'budget'
      return
    }
    const outcome = await analyzeCardBatch(state.chat, {
      batch,
      allowed_cards: batch.cards.map(card => card.card_id),
    }, {
      maxRetries: state.options.max_retries,
      timeoutMs: state.options.model_timeout_ms,
      signal: controls.signal,
      maxTokens: 5000,
    })
    if (outcome.ok) {
      const record = { ...outcome.result, fingerprint: sha256(JSON.stringify(outcome.result.cards)) }
      await appendSafe(paths.batchResults, record)
      await recordBatchOutcome(state.root, { runId: state.runId, batch, ok: true })
      // One durable checkpoint per finished batch, not only per stage: a crash
      // between batches must still be explainable from the audit trail.
      await writeCheckpoint(state.root, state.runId, {
        stage: 'batch_analysis',
        status: 'batch_complete',
        batch_key: batch.batch_key,
        cards: batch.cards.map(card => card.card_id),
        attempts: outcome.result.model_attempts ?? null,
        model_ms: outcome.result.model_ms ?? null,
      })
      state.batchResults.set(batch.batch_key, record)
      state.counters.batches_completed += 1
      await controls.onProgress()
      return
    }
    state.counters.batches_failed += 1
    await recordBatchOutcome(state.root, { runId: state.runId, batch, ok: false, error: outcome.error })
    // `cards_failed` is a card count, not the number of failed batches: a failed
    // batch usually carries several cards, and reporting "1" hid four uncovered cards.
    state.counters.cards_failed += new Set((batch.cards ?? []).map(card => card.card_id)).size
    await writeError(state.root, state.runId, {
      stage: 'batch_analysis',
      batch_key: batch.batch_key,
      book_id: batch.book_id,
      chapter_id: batch.chapter_id,
      cards: batch.cards.map(card => card.card_id),
      error: outcome.error,
    })
    state.warnings.push(`批次 ${batch.batch_key} 失败：${outcome.error?.code ?? 'MODEL_FAILED'} ${String(outcome.error?.message ?? '').slice(0, 160)}`)
    await controls.onProgress()
  }

  const workers = Array.from({ length: workerCount }, async () => {
    for (;;) {
      if (stopped !== null) return
      const index = cursor
      cursor += 1
      if (index >= pending.length) return
      await runOne(pending[index])
    }
  })
  await Promise.all(workers)

  state.batchStopped = stopped
  if (stopped === 'budget') state.warnings.push(`模型调用预算 ${state.options.max_model_calls} 已用完：未完成的批次保留待续跑`)
  return { planned: plan.batches.length, pending: pending.length, stopped }
}

/** Cards covered by a set of batch results, scoped to one book. */
function cardIdsForBook(inventory, bookId) {
  if (bookId === ACE_UNASSIGNED) return new Set(inventory.cards.filter(card => card.book_ids.length === 0).map(card => card.card_id))
  return new Set(inventory.cards.filter(card => card.book_ids.includes(bookId)).map(card => card.card_id))
}

/** Stage C — one dossier per book. */
export async function stageDossiers(state, controls) {
  const paths = runPaths(state.root, state.runId)
  const existing = mapBy(await readProduct(paths.bookDossiers), record => record.book_id)
  const previousDossiers = mapBy(state.previous.current?.book_dossiers ?? [], record => record.book_id)
  const results = [...state.batchResults.values()]
  const dossiers = new Map()
  state.counters.books_total = state.inventory.books.length
  state.counters.books_processed = 0

  const groups = [...state.inventory.books.map(book => ({ book_id: book.book_id, title: book.title, discipline: book.discipline, cards: cardIdsForBook(state.inventory, book.book_id) }))]
  if (state.inventory.cards.some(card => card.book_ids.length === 0)) {
    groups.push({ book_id: ACE_UNASSIGNED, title: '未归属书籍的卡片', discipline: ACE_UNKNOWN_DISCIPLINE, cards: cardIdsForBook(state.inventory, ACE_UNASSIGNED) })
  }

  const removedByBook = new Map()
  for (const cardId of state.selection?.removed ?? []) {
    const record = state.previousSourceMap?.[cardId]
    for (const bookId of record?.book_ids ?? []) {
      if (!removedByBook.has(bookId)) removedByBook.set(bookId, new Set())
      removedByBook.get(bookId).add(cardId)
    }
  }

  // Every coverage number below comes from the per-card analysis ledger, never from
  // "how many records this run happened to produce". A book may contain cards that
  // were analysed successfully in an earlier run; it may also contain cards whose
  // batch failed and was never retried — those must stay visible as failed.
  const analysis = await resolveCardAnalysis(state.root, state.inventory, { runId: state.runId })
  state.analysis = analysis

  for (const group of groups) {
    if (controls.cancelled()) {
      state.dossiers = dossiers
      await writeJsonl(paths.bookDossiers, [...dossiers.values()])
      return { stopped: 'cancelled' }
    }
    if (controls.paused()) {
      state.dossiers = dossiers
      await writeJsonl(paths.bookDossiers, [...dossiers.values()])
      return { stopped: 'paused' }
    }
    const bookResults = results.filter(record => (record.cards ?? []).some(card => group.cards.has(card.card_id)))
    const stats = summarizeCards(analysis, group.cards)
    const successfulCards = new Set([...group.cards].filter(cardId => ['reprocessed', 'carried_over'].includes(analysis.byCard.get(cardId)?.effective)))
    const batchKeys = bookResults.map(record => record.batch_key)
    const cardFingerprints = bookResults.flatMap(record => (record.cards ?? []).filter(card => group.cards.has(card.card_id)).map(card => `${card.card_id}:${card.fingerprint ?? ''}`))
    const fingerprint = dossierFingerprint(group.book_id, batchKeys, cardFingerprints)
    const previous = previousDossiers.get(group.book_id) ?? existing.get(group.book_id)
    const bookChanged = new Set([...(state.selection?.changed ?? [])].filter(cardId => group.cards.has(cardId)))
    for (const cardId of removedByBook.get(group.book_id) ?? []) bookChanged.add(cardId)
    // Incremental: a book whose cards did not change keeps its dossier verbatim.
    if (state.selection?.kind === 'incremental' && bookChanged.size === 0 && previous !== undefined
      && (previous.generation_status === 'completed' || previous.generation_status === 'degraded')) {
      dossiers.set(group.book_id, applyLedgerCoverage(previous, stats))
      if (group.book_id !== ACE_UNASSIGNED) state.counters.books_processed += 1
      state.counters.dossiers_reused += 1
      continue
    }
    if (previous !== undefined && previous.fingerprint === fingerprint && (previous.generation_status === 'completed' || previous.generation_status === 'degraded')) {
      dossiers.set(group.book_id, applyLedgerCoverage(previous, stats))
      if (group.book_id !== ACE_UNASSIGNED) state.counters.books_processed += 1
      state.counters.dossiers_reused += 1
      continue
    }
    if (bookResults.length === 0) {
      if (previous !== undefined) {
        dossiers.set(group.book_id, applyLedgerCoverage({ ...previous, stale: true, fingerprint: `${previous.fingerprint ?? fingerprint}:stale` }, stats))
        if (group.book_id !== ACE_UNASSIGNED) state.counters.books_processed += 1
        state.warnings.push(`书籍 ${group.book_id} 本轮没有成功批次或来源已变化：沿用上一版档案并标记 stale`)
      } else {
        dossiers.set(group.book_id, {
          stage: 'dossier',
          book_id: group.book_id,
          title: group.title,
          discipline: group.discipline,
          central_question: '',
          main_topics: [],
          core_conceptions: [],
          key_concepts: [],
          arguments: [],
          explanatory_patterns: [],
          relations_to_other_topics: [],
          open_questions: [],
          source_card_refs: [],
          fingerprint,
          warnings: ['没有成功的批次结果'],
          updated_at: new Date().toISOString(),
          ...applyLedgerCoverage({}, stats),
        })
        state.warnings.push(`书籍 ${group.book_id} 没有可用的批次结果，档案标记 failed`)
      }
      await writeJsonl(paths.bookDossiers, [...dossiers.values()])
      continue
    }
    const coverage = {
      source_card_count: stats.total,
      processed_card_count: stats.succeeded,
      failed_card_count: stats.failed,
      skipped_card_count: stats.skipped,
      unverified_card_count: stats.unverified,
      coverage_ratio: stats.coverage_ratio,
    }
    const bookMeta = { book_id: group.book_id, title: group.title, discipline: group.discipline }
    // Strategy is decided by the *rendered* prompt length, not by card count: a
    // 40-batch book of short digests fits, a 326-batch one does not.
    const singlePassChars = await measureSinglePassPrompt({
      book: bookMeta,
      coverage,
      batches: bookResults,
      previousDossier: previous ?? null,
      allowedCards: group.cards,
    })
    const strategy = singlePassChars > state.options.dossier_max_input_chars ? 'hierarchical' : 'single_pass'
    if (strategy === 'hierarchical') {
      const hierarchical = await buildHierarchicalBookDossier({
        chat: state.chat,
        book: bookMeta,
        inventory: state.inventory,
        batches: bookResults,
        options: state.options,
        controls,
        budget: state.budget,
        partsPath: paths.bookDossierParts,
      })
      state.dossierStrategies[group.book_id] = {
        strategy,
        strategy_version: ACE_DOSSIER_STRATEGY_VERSION,
        single_pass_prompt_chars: singlePassChars,
        max_input_chars: state.options.dossier_max_input_chars,
        leaves: hierarchical.stats?.leaf_count ?? 0,
        merge_levels: hierarchical.stats?.merge_levels ?? 0,
        nodes: hierarchical.stats?.node_count ?? 0,
        model_calls: hierarchical.stats?.model_calls ?? 0,
        reused_nodes: hierarchical.stats?.reused_nodes ?? 0,
        max_prompt_chars: hierarchical.stats?.max_prompt_chars ?? null,
      }
      if (hierarchical.ok === true) {
        dossiers.set(group.book_id, applyLedgerCoverage({ ...hierarchical.dossier, fingerprint }, stats))
        if (group.book_id !== ACE_UNASSIGNED) state.counters.books_processed += 1
        state.counters.dossiers_completed += 1
      } else if (hierarchical.stopped !== null && hierarchical.stopped !== undefined) {
        state.dossiers = dossiers
        await writeJsonl(paths.bookDossiers, [...dossiers.values()])
        const stopped = String(hierarchical.stopped).toUpperCase()
        return { stopped: stopped === 'PAUSED' ? 'paused' : stopped === 'CANCELLED' ? 'cancelled' : 'budget' }
      } else {
        await writeError(state.root, state.runId, {
          stage: 'book_dossiers',
          book_id: group.book_id,
          error: hierarchical.error ?? { code: 'HIERARCHICAL_FAILED', message: '分层档案构建失败' },
        })
        if (previous !== undefined) {
          dossiers.set(group.book_id, applyLedgerCoverage({ ...previous, stale: true, warnings: [...(previous.warnings ?? []), `本轮分层重建失败：${hierarchical.error?.code ?? 'HIERARCHICAL_FAILED'}`] }, stats))
          if (group.book_id !== ACE_UNASSIGNED) state.counters.books_processed += 1
          state.warnings.push(`书籍 ${group.book_id} 分层档案重建失败：沿用上一版并标记 stale`)
        } else {
          dossiers.set(group.book_id, {
            stage: 'dossier', book_id: group.book_id, title: group.title, discipline: group.discipline,
            central_question: '', main_topics: [], core_conceptions: [],
            key_concepts: [], arguments: [], explanatory_patterns: [], relations_to_other_topics: [], open_questions: [],
            source_card_refs: [...successfulCards], fingerprint,
            warnings: [hierarchical.error?.message ?? '分层档案失败'],
            updated_at: new Date().toISOString(),
            ...applyLedgerCoverage({}, stats),
          })
          state.warnings.push(`书籍 ${group.book_id} 分层档案生成失败`)
        }
      }
      await writeJsonl(paths.bookDossiers, [...dossiers.values()])
      await controls.onProgress()
      continue
    }

    if (!state.budget.consume()) {
      state.warnings.push('模型调用预算已用完：单书档案阶段提前停止')
      state.dossiers = dossiers
      await writeJsonl(paths.bookDossiers, [...dossiers.values()])
      return { stopped: 'budget' }
    }
    state.dossierStrategies[group.book_id] = {
      strategy,
      strategy_version: null,
      single_pass_prompt_chars: singlePassChars,
      max_input_chars: state.options.dossier_max_input_chars,
      leaves: 1,
      merge_levels: 0,
      nodes: 1,
    }
    const outcome = await buildBookDossier(state.chat, {
      book: bookMeta,
      coverage,
      // Compact digest: a 40-batch book must not produce a prompt larger than the
      // model's context. Each batch contributes bounded lists, not its whole record.
      batch_results: bookResults.map(batchDigest),
      previous_dossier: previous ?? null,
      allowed_cards: group.cards,
    }, {
      maxRetries: state.options.max_retries,
      timeoutMs: state.options.model_timeout_ms,
      signal: controls.signal,
      // A book answer is long and the account route spends tokens on hidden
      // reasoning first: 4000 left the reply empty (0/37 books on 2026-12-01),
      // and 8000/16000 still truncated some books mid-object. Ask for the JSON
      // directly and give it room up front.
      maxTokens: 12000,
      direct: true,
    })
    if (outcome.ok) {
      const record = applyLedgerCoverage({ ...outcome.result, fingerprint }, stats)
      dossiers.set(group.book_id, record)
      if (group.book_id !== ACE_UNASSIGNED) state.counters.books_processed += 1
      state.counters.dossiers_completed += 1
    } else {
      await writeError(state.root, state.runId, { stage: 'book_dossiers', book_id: group.book_id, error: outcome.error })
      if (previous !== undefined) {
        dossiers.set(group.book_id, applyLedgerCoverage({ ...previous, stale: true, warnings: [...(previous.warnings ?? []), `本轮重建失败：${outcome.error?.code ?? 'MODEL_FAILED'}`] }, stats))
        if (group.book_id !== ACE_UNASSIGNED) state.counters.books_processed += 1
        state.warnings.push(`书籍 ${group.book_id} 档案重建失败：沿用上一版并标记 stale`)
      } else {
        dossiers.set(group.book_id, {
          stage: 'dossier', book_id: group.book_id, title: group.title, discipline: group.discipline,
          central_question: '', main_topics: [], core_conceptions: [],
          key_concepts: [], arguments: [], explanatory_patterns: [], relations_to_other_topics: [], open_questions: [],
          source_card_refs: [...successfulCards], fingerprint, warnings: [outcome.error?.message ?? '模型调用失败'],
          updated_at: new Date().toISOString(),
          ...applyLedgerCoverage({}, stats),
        })
        state.warnings.push(`书籍 ${group.book_id} 档案生成失败`)
      }
    }
    await writeJsonl(paths.bookDossiers, [...dossiers.values()])
    await controls.onProgress()
  }
  state.dossiers = dossiers
  await writeJsonl(paths.bookDossiers, [...dossiers.values()])
  return { stopped: null, dossiers: dossiers.size }
}

/** Stage D — one discipline map per discipline. */
export async function stageDisciplines(state, controls) {
  const paths = runPaths(state.root, state.runId)
  const existing = mapBy(await readProduct(paths.disciplineMaps), record => record.discipline_id)
  const previousMaps = mapBy(state.previous.current?.discipline_maps ?? [], record => record.discipline_id)
  const dossiers = [...(state.dossiers?.values() ?? [])]
  const byDiscipline = new Map()
  for (const dossier of dossiers) {
    const discipline = dossier.discipline ?? ACE_UNKNOWN_DISCIPLINE
    if (!byDiscipline.has(discipline)) byDiscipline.set(discipline, [])
    byDiscipline.get(discipline).push(dossier)
  }
  const maps = new Map()
  state.counters.discipline_maps_completed = 0

  for (const [discipline, group] of [...byDiscipline.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (controls.cancelled()) {
      state.disciplineMaps = maps
      await writeJsonl(paths.disciplineMaps, [...maps.values()])
      return { stopped: 'cancelled' }
    }
    if (controls.paused()) {
      state.disciplineMaps = maps
      await writeJsonl(paths.disciplineMaps, [...maps.values()])
      return { stopped: 'paused' }
    }
    const fingerprints = group.map(dossier => dossier.fingerprint ?? '')
    const fingerprint = disciplineFingerprint(discipline, fingerprints)
    const previous = previousMaps.get(discipline) ?? existing.get(discipline)
    // A fingerprint covers only the *inputs* (book + batch + card keys), never the
    // answer. A map built when the dossiers were still empty therefore matches the
    // fingerprint of a rebuild and was silently reused — on 2026-12-01 that left
    // 6 of 7 maps describing empty dossiers. Reuse only when the map is newer than
    // every dossier it summarises.
    const newestDossierAt = group.reduce((newest, dossier) => {
      const at = String(dossier.updated_at ?? '')
      return at > newest ? at : newest
    }, '')
    const mapIsFresh = String(previous?.updated_at ?? '') >= newestDossierAt
    if (previous !== undefined && previous.fingerprint === fingerprint && mapIsFresh
      && (previous.generation_status === 'completed' || previous.generation_status === 'degraded')) {
      maps.set(discipline, previous)
      state.counters.discipline_maps_completed += 1
      state.counters.discipline_maps_reused += 1
      continue
    }
    if (!state.budget.consume()) {
      state.warnings.push('模型调用预算已用完：学科地图阶段提前停止')
      state.disciplineMaps = maps
      await writeJsonl(paths.disciplineMaps, [...maps.values()])
      return { stopped: 'budget' }
    }
    const allowedBooks = new Set(group.map(dossier => dossier.book_id))
    const allowedCards = new Set(group.flatMap(dossier => dossier.source_card_refs ?? []))
    const outcome = await buildDisciplineMap(state.chat, {
      discipline_id: discipline,
      books: group.map(dossier => ({ book_id: dossier.book_id, title: dossier.title, card_count: dossier.source_card_count })),
      dossiers: group.map(dossier => ({
        book_id: dossier.book_id,
        title: dossier.title,
        central_question: dossier.central_question,
        main_topics: dossier.main_topics,
        core_conceptions: dossier.core_conceptions,
        key_concepts: dossier.key_concepts,
        arguments: dossier.arguments,
        explanatory_patterns: dossier.explanatory_patterns,
        relations_to_other_topics: dossier.relations_to_other_topics,
        open_questions: dossier.open_questions,
        coverage_ratio: dossier.coverage_ratio,
      })),
      allowed_books: allowedBooks,
      allowed_cards: allowedCards,
    }, {
      maxRetries: state.options.max_retries,
      timeoutMs: state.options.model_timeout_ms,
      signal: controls.signal,
      // With real dossiers this answer is long; the empty-input run only passed
      // because there was nothing to say. Same budget discipline as dossiers.
      maxTokens: 12000,
      direct: true,
    })
    if (outcome.ok) {
      maps.set(discipline, { ...outcome.result, fingerprint })
      state.counters.discipline_maps_completed += 1
    } else {
      await writeError(state.root, state.runId, { stage: 'discipline_maps', discipline_id: discipline, error: outcome.error })
      if (previous !== undefined) {
        maps.set(discipline, { ...previous, stale: true })
        state.counters.discipline_maps_completed += 1
        state.warnings.push(`学科 ${discipline} 地图重建失败：沿用上一版并标记 stale`)
      } else {
        state.warnings.push(`学科 ${discipline} 地图生成失败：本轮没有该学科地图`)
      }
    }
    await writeJsonl(paths.disciplineMaps, [...maps.values()])
    await controls.onProgress()
  }
  state.disciplineMaps = maps
  await writeJsonl(paths.disciplineMaps, [...maps.values()])
  return { stopped: null, maps: maps.size }
}

/** Stage E — cross-disciplinary synthesis. */
export async function stageCross(state, controls) {
  const paths = runPaths(state.root, state.runId)
  const maps = [...(state.disciplineMaps?.values() ?? [])]
  const fingerprints = maps.map(map => map.fingerprint ?? '')
  const fingerprint = crossFingerprint(fingerprints)
  const existing = (await readProduct(paths.crossResults)).at(-1)
  const previous = state.previous.current?.cross_disciplinary
  // Same trap as the discipline maps: the fingerprint only covers map inputs, so a
  // cross stage that ran on empty maps looked identical to a rebuild. Require the
  // stored result to be newer than the maps it summarises.
  const newestMapAt = maps.reduce((newest, map) => {
    const at = String(map.updated_at ?? '')
    return at > newest ? at : newest
  }, '')
  const fromRun = existing !== undefined && existing.fingerprint === fingerprint
  const fromPrevious = previous !== undefined && previous?.fingerprint === fingerprint
  const reusable = (fromRun || fromPrevious)
    && String((fromRun ? existing : previous)?.updated_at ?? '') >= newestMapAt
  if (reusable) {
    state.cross = (existing !== undefined && existing.fingerprint === fingerprint) ? existing : previous
    state.counters.cross_reused = true
    return { reused: true }
  }
  if (maps.length === 0) {
    state.cross = { stage: 'cross', fingerprint, shared_questions: [], complementary_conceptions: [], competing_explanations: [], connective_concepts: [], candidate_conceptions: [], needs_verification: [], warnings: ['没有学科地图可综合'], updated_at: new Date().toISOString() }
    await writeJsonl(paths.crossResults, [state.cross])
    return { reused: false, empty: true }
  }
  if (!state.budget.consume()) {
    state.warnings.push('模型调用预算已用完：跨学科综合未执行')
    return { stopped: 'budget' }
  }
  const allowedDisciplines = new Set(maps.map(map => map.discipline_id))
  const allowedCards = new Set(maps.flatMap(map => (map.recurring_conceptions ?? []).flatMap(conception => conception.source_card_refs ?? [])))
  const outcome = await buildCrossDisciplinary(state.chat, {
    discipline_maps: maps.map(map => ({
      discipline_id: map.discipline_id,
      discipline_label: map.discipline_label,
      book_refs: (map.book_refs ?? []).slice(0, 30),
      recurring_topics: (map.recurring_topics ?? []).slice(0, 12),
      recurring_conceptions: (map.recurring_conceptions ?? []).slice(0, 10),
      core_questions: (map.core_questions ?? []).slice(0, 8),
      explanatory_patterns: (map.explanatory_patterns ?? []).slice(0, 8),
      differences_and_tensions: (map.differences_and_tensions ?? []).slice(0, 8),
      open_questions: (map.open_questions ?? []).slice(0, 6),
    })),
    allowed_disciplines: allowedDisciplines,
    allowed_cards: allowedCards,
  }, {
    maxRetries: state.options.max_retries,
    timeoutMs: state.options.model_timeout_ms,
    signal: controls.signal,
    // Same failure mode as book dossiers: 4000 returned an empty reply.
    maxTokens: 12000,
    direct: true,
  })
  if (outcome.ok) {
    state.cross = { ...outcome.result, fingerprint }
    await writeJsonl(paths.crossResults, [state.cross])
    return { reused: false }
  }
  await writeError(state.root, state.runId, { stage: 'cross_disciplinary', error: outcome.error })
  state.warnings.push(`跨学科综合失败：${outcome.error?.code ?? 'MODEL_FAILED'}`)
  state.cross = previous ?? { stage: 'cross', fingerprint, shared_questions: [], complementary_conceptions: [], competing_explanations: [], connective_concepts: [], candidate_conceptions: [], needs_verification: [], warnings: ['跨学科综合失败'], updated_at: new Date().toISOString() }
  await writeJsonl(paths.crossResults, [state.cross])
  return { failed: true }
}

/** Stage F — overall conceptions. */
export async function stageOverall(state, controls) {
  const paths = runPaths(state.root, state.runId)
  const maps = [...(state.disciplineMaps?.values() ?? [])]
  const cross = state.cross ?? {}
  const overallFingerprint = digest(JSON.stringify({
    disciplines: maps.map(map => map.fingerprint ?? '').sort(),
    cross: cross.fingerprint ?? '',
  })).slice(0, 16)
  const existing = (await readProduct(paths.overall)).at(-1)
  const previous = state.previous.current
  const previousFingerprint = previous?.run_fingerprints?.overall ?? null
  // And once more at the top: the overall layer may only be carried over when it is
  // newer than every map and the cross result it was distilled from, otherwise a
  // rebuild of the lower layers would silently keep the old top-level framework.
  const newestInputAt = [...maps.map(map => String(map.updated_at ?? '')), String(cross.updated_at ?? '')]
    .reduce((newest, at) => (at > newest ? at : newest), '')
  const recordIsFresh = String(existing?.result?.updated_at ?? existing?.updated_at ?? '') >= newestInputAt
  const previousIsFresh = String(previous?.updated_at ?? '') >= newestInputAt
  const reusableRecord = existing !== undefined && existing.fingerprint === overallFingerprint && recordIsFresh && Array.isArray(existing.result?.conceptions)
  const reusablePrevious = previous !== undefined && previousFingerprint === overallFingerprint && previousIsFresh && Array.isArray(previous.conceptions) && previous.conceptions.length > 0
  if (reusableRecord) {
    state.overall = existing.result
    state.overallFingerprint = overallFingerprint
    state.counters.overall_reused = true
    return { reused: true, source: 'run' }
  }
  if (reusablePrevious) {
    state.overall = {
      conceptions: previous.conceptions,
      conception_relations: previous.conception_relations ?? [],
      overall_framework: previous.overall_framework ?? {},
      open_questions: previous.open_questions ?? [],
      coverage_notes: previous.coverage_notes ?? [],
      warnings: [],
    }
    state.overallFingerprint = overallFingerprint
    state.counters.overall_reused = true
    return { reused: true, source: 'workspace' }
  }
  if (!state.budget.consume()) {
    state.warnings.push('模型调用预算已用完：整体观念未重新生成')
    if (previous !== undefined && Array.isArray(previous.conceptions) && previous.conceptions.length > 0) {
      state.overall = {
        conceptions: previous.conceptions,
        conception_relations: previous.conception_relations ?? [],
        overall_framework: previous.overall_framework ?? {},
        open_questions: previous.open_questions ?? [],
        coverage_notes: previous.coverage_notes ?? [],
        warnings: [],
      }
      state.overallFingerprint = previousFingerprint
      return { reused: true, source: 'workspace_budget' }
    }
    return { stopped: 'budget' }
  }
  const allowedCards = new Set(state.inventory.cards.map(card => card.card_id))
  const allowedBooks = new Set(state.inventory.books.map(book => book.book_id))
  const allowedDisciplines = new Set([...state.inventory.books.map(book => book.discipline), ...maps.map(map => map.discipline_id)])
  const outcome = await buildOverallConceptions(state.chat, {
    discipline_maps: maps.map(map => ({
      discipline_id: map.discipline_id,
      discipline_label: map.discipline_label,
      book_refs: (map.book_refs ?? []).slice(0, 30),
      recurring_topics: (map.recurring_topics ?? []).slice(0, 10),
      recurring_conceptions: (map.recurring_conceptions ?? []).slice(0, 8),
      core_questions: (map.core_questions ?? []).slice(0, 8),
      explanatory_patterns: (map.explanatory_patterns ?? []).slice(0, 6),
      differences_and_tensions: (map.differences_and_tensions ?? []).slice(0, 6),
      open_questions: (map.open_questions ?? []).slice(0, 6),
      generation_status: map.generation_status,
    })),
    cross_disciplinary: cross,
    book_dossiers: [...(state.dossiers?.values() ?? [])].slice(0, 60).map(dossier => ({
      book_id: dossier.book_id,
      title: dossier.title,
      discipline: dossier.discipline,
      central_question: String(dossier.central_question ?? '').slice(0, 600),
      main_topics: (dossier.main_topics ?? []).slice(0, 5),
      core_conceptions: (dossier.core_conceptions ?? []).slice(0, 3),
      coverage_ratio: dossier.coverage_ratio,
      generation_status: dossier.generation_status,
    })),
    previous_conceptions: (previous?.conceptions ?? []).slice(0, 120).map(conception => ({
      conception_id: conception.conception_id,
      title: conception.title,
      statement: conception.statement,
      status: conception.status,
    })),
    allowed_cards: allowedCards,
    allowed_books: allowedBooks,
    allowed_disciplines: allowedDisciplines,
  }, {
    maxRetries: state.options.max_retries,
    timeoutMs: state.options.model_timeout_ms,
    signal: controls.signal,
    // The terminal synthesis answers with many conceptions + a framework: give it
    // the same room and the same "no preamble" instruction as the stages below it.
    maxTokens: 12000,
    direct: true,
  })
  if (!outcome.ok) {
    await writeError(state.root, state.runId, { stage: 'overall_conceptions', error: outcome.error })
    state.warnings.push(`整体观念生成失败：${outcome.error?.code ?? 'MODEL_FAILED'}`)
    if (previous !== undefined && Array.isArray(previous.conceptions) && previous.conceptions.length > 0) {
      state.overall = {
        conceptions: previous.conceptions,
        conception_relations: previous.conception_relations ?? [],
        overall_framework: previous.overall_framework ?? {},
        open_questions: previous.open_questions ?? [],
        coverage_notes: previous.coverage_notes ?? [],
        warnings: [],
      }
      state.overallFingerprint = previousFingerprint
      return { failed: true, fell_back: true }
    }
    return { failed: true, fell_back: false }
  }
  const record = { stage: 'overall', fingerprint: overallFingerprint, result: outcome.result, updated_at: new Date().toISOString() }
  await writeJsonl(paths.overall, [record])
  state.overall = outcome.result
  state.overallFingerprint = overallFingerprint
  return { reused: false }
}

/**
 * Merge a newly generated conception list with the previous workspace.
 *
 * Rules that protect user work:
 *  - same id or same title keeps the previous id (stable feedback target);
 *  - a previous `revised` conception keeps its user-corrected text unless the
 *    model produced exactly the same text (a regeneration must not undo feedback);
 *  - archived conceptions are never resurrected and never dropped from history.
 */
export function mergeConceptionIdentity(generated, previous) {
  const previousById = new Map((previous ?? []).map(conception => [conception.conception_id, conception]))
  const previousByTitle = new Map((previous ?? []).map(conception => [String(conception.title ?? '').trim(), conception]))
  const out = []
  const seen = new Set()
  for (const entry of generated) {
    const candidates = [previousById.get(entry.conception_id), previousByTitle.get(String(entry.title ?? '').trim())].filter(Boolean)
    const match = candidates.find(conception => previousById.get(conception.conception_id) === conception) ?? candidates[0]
    if (match !== undefined && match.status === 'archived') continue
    const merged = {
      ...entry,
      conception_id: match?.conception_id ?? entry.conception_id,
      created_at: match?.created_at ?? entry.created_at,
      status: match?.status === 'revised' ? 'revised' : (entry.status ?? 'working'),
      version: Number.isSafeInteger(match?.version) ? match.version : 1,
      updated_at: new Date().toISOString(),
      preserved_revision: false,
      // Provenance survives a regeneration: a merged conception must keep the ids it
      // was merged from, and a revised one must keep why it was revised. Without
      // this, the next full run silently forgets that a member ever touched it.
      merged_from: match?.merged_from ?? entry.merged_from ?? null,
      last_feedback: match?.last_feedback ?? entry.last_feedback ?? null,
    }
    if (match !== undefined && match.status === 'revised') {
      const sameText = String(match.statement ?? '') === String(entry.statement ?? '') && String(match.title ?? '') === String(entry.title ?? '')
      if (!sameText) {
        merged.title = match.title
        merged.statement = match.statement
        merged.explanation = match.explanation ?? entry.explanation
        merged.keywords = match.keywords ?? entry.keywords
        merged.preserved_revision = true
      }
    } else if (match !== undefined) {
      const changed = String(match.statement ?? '') !== String(entry.statement ?? '')
      merged.version = match.version + (changed ? 1 : 0)
    }
    if (seen.has(merged.conception_id)) continue
    seen.add(merged.conception_id)
    out.push(merged)
  }
  // Member-created content must outlive a regeneration even when the model stops
  // emitting it: a revised conception, a merged one, or one carrying feedback is not
  // the model's to delete. (Archived history is handled separately below.)
  for (const conception of previous ?? []) {
    if (seen.has(conception.conception_id) || conception.status === 'archived') continue
    const memberOwned = conception.status === 'revised'
      || (conception.merged_from ?? []).length > 0
      || Boolean(conception.last_feedback)
    if (!memberOwned) continue
    seen.add(conception.conception_id)
    out.push(conception)
  }
  // Keep archived history visible; it must not vanish because a regenerated list omitted it.
  for (const conception of previous ?? []) {
    if (conception.status === 'archived' && !seen.has(conception.conception_id)) {
      seen.add(conception.conception_id)
      out.push(conception)
    }
  }
  return out
}

/**
 * Incremental run with nothing changed: reuse the previous workspace wholesale.
 * The run still commits a new version (history must show the incremental pass),
 * but no model call is made and no dossier is rebuilt.
 */
export function reuseAllFromPrevious(state) {
  const previous = state.previous.current
  if (previous === undefined || previous === null) return false
  state.selection = { kind: 'incremental', changed: new Set(), unchanged: new Set(state.inventory.cards.map(card => card.card_id)), removed: [] }
  state.batchResults = new Map()
  state.dossiers = new Map((previous.book_dossiers ?? []).map(dossier => [dossier.book_id, dossier]))
  state.disciplineMaps = new Map((previous.discipline_maps ?? []).map(map => [map.discipline_id, map]))
  state.cross = previous.cross_disciplinary ?? null
  state.overall = {
    conceptions: previous.conceptions ?? [],
    conception_relations: previous.conception_relations ?? [],
    overall_framework: previous.overall_framework ?? {},
    open_questions: previous.open_questions ?? [],
    coverage_notes: previous.coverage_notes ?? [],
    warnings: [],
  }
  state.overallFingerprint = previous.run_fingerprints?.overall ?? null
  state.counters.books_processed = [...state.dossiers.values()].filter(dossier => dossier.book_id !== ACE_UNASSIGNED).length
  state.counters.books_total = state.inventory.books.length
  state.counters.dossiers_reused = state.dossiers.size
  state.counters.discipline_maps_completed = state.disciplineMaps.size
  state.counters.discipline_maps_reused = state.disciplineMaps.size
  state.counters.overall_reused = true
  state.warnings.push('增量检查：知识库没有新增或变化的卡片，本轮未调用模型，仅创建新版本记录')
  return true
}

/** Stage G — assemble and persist a new workspace version. */
export async function stageCommit(state) {
  const paths = runPaths(state.root, state.runId)
  const previous = state.previous.current
  const kb = await loadKb(state.root).catch(() => undefined)
  const generated = state.overall?.conceptions ?? []
  const merged = mergeConceptionIdentity(generated, previous?.conceptions ?? [])
  // Referential integrity of the committed document. A conception may only cite a
  // discipline that this version actually maps, and a book that this version (or the
  // current inventory) actually has. Without this a partial rebuild leaves
  // `discipline_refs: ['economics']` on a workspace with no economics map, and every
  // later reader chases an id that resolves to nothing.
  const presentBooks = new Set([...(state.dossiers?.keys() ?? []), ...(state.inventory?.books ?? []).map(book => book.book_id)])
  const presentDisciplines = new Set(state.disciplineMaps?.keys() ?? [])
  let droppedBookRefs = 0
  let droppedDisciplineRefs = 0
  const conceptions = merged.map(conception => {
    const bookRefs = (conception.book_refs ?? []).filter(id => presentBooks.has(id))
    const disciplineRefs = (conception.discipline_refs ?? []).filter(id => presentDisciplines.has(id))
    droppedBookRefs += (conception.book_refs ?? []).length - bookRefs.length
    droppedDisciplineRefs += (conception.discipline_refs ?? []).length - disciplineRefs.length
    if (bookRefs.length === (conception.book_refs ?? []).length && disciplineRefs.length === (conception.discipline_refs ?? []).length) return conception
    return { ...conception, book_refs: bookRefs, discipline_refs: disciplineRefs }
  })
  const surviving = new Set(conceptions.map(conception => conception.conception_id))

  const relations = []
  const seenRelations = new Set()
  for (const relation of state.overall?.conception_relations ?? []) {
    if (!surviving.has(relation.from) || !surviving.has(relation.to) || relation.from === relation.to) continue
    const id = relationId(relation.from, relation.to, relation.type)
    if (seenRelations.has(id)) continue
    seenRelations.add(id)
    relations.push({ relation_id: id, from: relation.from, to: relation.to, type: relation.type, note: relation.note ?? null })
  }
  // `derived_from` edges are written by `hce_synthesis_feedback operation=merge`, never
  // by the model. Rebuilding the relation list from the model's answer alone would
  // erase the merge graph on the next synthesis, so carry those edges over while both
  // endpoints still exist.
  for (const relation of previous?.conception_relations ?? []) {
    if (relation.type !== 'derived_from') continue
    if (!surviving.has(relation.from) || !surviving.has(relation.to)) continue
    const id = relationId(relation.from, relation.to, relation.type)
    if (seenRelations.has(id)) continue
    seenRelations.add(id)
    relations.push({ relation_id: id, from: relation.from, to: relation.to, type: relation.type, note: relation.note ?? null })
  }

  // Coverage is a ledger question, not a counter question: `successful` means "the
  // per-card ledger proves this exact content was analysed successfully", whether
  // that happened in this run or in an earlier one. A card whose batch failed and was
  // never retried stays failed/unverified even when it belongs to another book and
  // its content did not change (audit V17).
  const analysis = await resolveCardAnalysis(state.root, state.inventory, { runId: state.runId })
  state.analysis = analysis
  const stats = analysis.counts
  const cardsAccounted = stats.succeeded + stats.failed + stats.skipped + stats.pending + stats.unverified
  if (cardsAccounted !== stats.total) {
    state.warnings.push(`账本不一致：清点 ${stats.total} 张卡片，但账本只解释了 ${cardsAccounted} 张`)
  }
  // Re-derive every dossier from the ledger before committing. A reused dossier may
  // still say `completed` while the ledger proves one of its cards was never analysed.
  const bookCardIds = new Map((state.inventory.books ?? []).map(book => [book.book_id, cardIdsForBook(state.inventory, book.book_id)]))
  if ((state.inventory.cards ?? []).some(card => card.book_ids.length === 0)) {
    bookCardIds.set(ACE_UNASSIGNED, cardIdsForBook(state.inventory, ACE_UNASSIGNED))
  }
  const finalizedDossiers = new Map()
  for (const [bookId, dossier] of state.dossiers ?? []) {
    const ids = bookCardIds.get(bookId)
    finalizedDossiers.set(bookId, ids === undefined ? dossier : applyLedgerCoverage(dossier, summarizeCards(analysis, ids)))
  }
  state.dossiers = finalizedDossiers
  const degradedDossiers = [...finalizedDossiers.values()].filter(dossier => dossier.generation_status === 'degraded').length
  const failedDossiers = [...finalizedDossiers.values()].filter(dossier => dossier.generation_status === 'failed').length
  const coverage = {
    books_total: state.inventory.books.length,
    books_processed: state.counters.books_processed ?? 0,
    books_degraded: degradedDossiers,
    books_failed: failedDossiers,
    cards_total: stats.total,
    cards_successful: stats.succeeded,
    // Legacy alias kept for older readers: equals cards_successful, never a raw
    // "records produced by this run" count.
    cards_processed: stats.succeeded,
    cards_reprocessed: stats.reprocessed,
    cards_carried_over: stats.carried_over,
    cards_failed: stats.failed,
    cards_skipped: stats.skipped,
    cards_unverified: stats.unverified,
    cards_pending: stats.pending,
    cards_accounted: cardsAccounted,
    cards_split: state.counters.cards_split ?? 0,
    batches_total: state.counters.batches_total ?? 0,
    batches_completed: state.counters.batches_completed ?? 0,
    batches_failed: state.counters.batches_failed ?? 0,
    model_calls: state.budget.used,
    model_call_budget: state.options.max_model_calls,
    mode: state.selection?.kind ?? state.mode,
    reused_dossiers: state.counters.dossiers_reused ?? 0,
    reused_discipline_maps: state.counters.discipline_maps_reused ?? 0,
    overall_reused: state.counters.overall_reused === true,
    // Cards that must be retried before this library can claim full coverage.
    retry_candidates: describeRetryQueue(analysis.retry),
  }
  coverage.analysis_coverage_ratio = coverage.cards_total === 0 ? 0 : Math.round((coverage.cards_successful / coverage.cards_total) * 1000) / 1000
  coverage.coverage_ratio = coverage.analysis_coverage_ratio
  // Which books needed the hierarchical path, and how many nodes each produced.
  coverage.dossier_strategies = state.dossierStrategies ?? {}
  if (state.repair !== null && state.repair !== undefined) {
    coverage.repair = {
      mode: state.repair.mode ?? null,
      source_run_id: state.repair.source_run_id ?? null,
      book_id: state.repair.book_id ?? null,
      reused_source_batches: state.repair.reused_source_batches ?? 0,
      reused_source_cards: state.repair.reused_source_cards ?? 0,
      card_analysis_calls: 0,
      dossier_model_calls: state.repair.dossier_model_calls ?? 0,
      discipline_model_calls: state.counters.model_calls_discipline ?? 0,
      cross_model_calls: state.counters.model_calls_cross ?? 0,
      overall_model_calls: state.counters.model_calls_overall ?? 0,
    }
  }

  // `completed` is a claim about the whole corpus, so every unaccounted card is a
  // reason to say `completed_with_warnings`: failed batches, cards that were never
  // analysed, skipped (empty-body) cards, a degraded/failed dossier, or a ledger that
  // does not explain every inventory card.
  const anyFailure = (coverage.batches_failed ?? 0) > 0
    || (state.counters.books_processed ?? 0) < (state.inventory.books.length)
    || droppedBookRefs > 0 || droppedDisciplineRefs > 0
    || (coverage.cards_failed ?? 0) > 0
    || (coverage.cards_unverified ?? 0) > 0
    || (coverage.cards_skipped ?? 0) > 0
    || (coverage.cards_pending ?? 0) > 0
    || cardsAccounted !== stats.total
    || degradedDossiers > 0 || failedDossiers > 0
    || state.warnings.some(warning => /失败|预算/.test(warning))
  const generationStatus = conceptions.length === 0 ? 'working' : anyFailure ? 'completed_with_warnings' : 'completed'
  if ((coverage.cards_unverified ?? 0) > 0) {
    state.warnings.push(`${coverage.cards_unverified} 张卡片没有可证明的成功分析记录（未验证），不计入覆盖率；可用全量/增量任务重试`)
  }
  if ((coverage.cards_skipped ?? 0) > 0) {
    state.warnings.push(`${coverage.cards_skipped} 张卡片因正文为空被跳过（skipped），不计入成功覆盖`)
  }

  const warnings = [...new Set(state.warnings)].slice(-100)
  if (droppedBookRefs > 0 || droppedDisciplineRefs > 0) {
    warnings.push(`引用完整性：剔除 ${droppedBookRefs} 个不属于本版本的书籍引用、${droppedDisciplineRefs} 个没有对应学科地图的学科引用`)
  }
  if ((state.selection?.removed ?? []).length > 0) {
    warnings.push(`来源中有 ${state.selection.removed.length} 张卡片已不存在或不可解析：既有观念保留，相关来源标记 stale`)
  }
  const now = new Date().toISOString()
  const current = {
    schema_version: ACE_WORKSPACE_SCHEMA,
    workspace_id: previous?.workspace_id ?? `ace_ws_${digest(String(kb?.kb_id ?? 'unknown')).slice(0, 12)}`,
    kb_id: kb?.kb_id ?? previous?.kb_id ?? null,
    generated_at: previous?.generated_at ?? now,
    updated_at: now,
    generation_status: generationStatus,
    inventory_ref: `reports/hce/corpus-synthesis/runs/${state.runId}/inventory.json`,
    source_manifest_ref: `reports/hce/corpus-synthesis/runs/${state.runId}/source-manifest.json`,
    run_id: state.runId,
    mode: state.selection?.kind ?? state.mode,
    coverage,
    book_dossiers: [...(state.dossiers?.values() ?? [])],
    discipline_maps: [...(state.disciplineMaps?.values() ?? [])],
    cross_disciplinary: state.cross ?? null,
    conceptions,
    conception_relations: relations,
    overall_framework: state.overall?.overall_framework ?? {},
    open_questions: state.overall?.open_questions ?? [],
    coverage_notes: state.overall?.coverage_notes ?? [],
    warnings,
    stale_source_refs: state.selection?.removed ?? [],
    run_fingerprints: {
      inventory: state.fingerprint.inventory ?? null,
      overall: state.overallFingerprint ?? null,
      cross: state.cross?.fingerprint ?? null,
      disciplines: [...(state.disciplineMaps?.values() ?? [])].map(map => map.fingerprint ?? null),
    },
  }

  const sourceMap = {}
  for (const card of state.inventory.cards) sourceMap[card.card_id] = { fingerprint: card.fingerprint, book_ids: card.book_ids, chapter_ids: card.chapter_ids }
  const committed = await commitWorkspace(state.root, {
    current,
    run_id: state.runId,
    mode: state.mode,
    note: `${ACE_STAGE_LABELS.overall_conceptions}：${conceptions.length} 条观念`,
    source_map: sourceMap,
  })

  const summary = buildSummaryMarkdown(state, current, committed.version)
  await writeJsonl(paths.overall, [{
    stage: 'overall',
    fingerprint: state.overallFingerprint ?? null,
    result: state.overall ?? null,
    workspace_version: committed.version,
    updated_at: now,
  }])
  await writeSummary(state, summary)
  return { version: committed.version, generation_status: generationStatus, coverage, conceptions: conceptions.length, warnings }
}

/** Write the human-readable run summary. */
export async function writeSummary(state, text) {
  const file = runPaths(state.root, state.runId).summary
  await ensureDir(path.dirname(file))
  await fs.writeFile(file, text, 'utf8')
}

/** Markdown report for one run (never the only copy of the results). */
export function buildSummaryMarkdown(state, current, version) {
  const coverage = current.coverage ?? {}
  const lines = [
    '# ACE 全库综合运行报告',
    '',
    `- run_id: \`${state.runId}\``,
    `- job_id: \`${state.jobId}\``,
    `- 模式: ${current.mode}`,
    `- 生成状态: ${current.generation_status}`,
    `- 工作区版本: v${String(version).padStart(4, '0')}`,
    `- 完成时间: ${new Date().toISOString()}`,
    '',
    '## 覆盖',
    '',
    `- 书籍: ${coverage.books_processed}/${coverage.books_total}`,
    `- 卡片: ${coverage.cards_processed}/${coverage.cards_total}（本轮重算 ${coverage.cards_reprocessed ?? 0}，沿用 ${coverage.cards_carried_over ?? 0}）`,
    `- 批次: ${coverage.batches_completed}/${coverage.batches_total}（失败 ${coverage.batches_failed}）`,
    `- 模型调用: ${coverage.model_calls}/${coverage.model_call_budget ?? '不限'}`,
    '',
    '## 成果',
    '',
    `- 单书档案: ${(current.book_dossiers ?? []).length}`,
    `- 档案策略: ${Object.entries(coverage.dossier_strategies ?? {}).map(([bookId, info]) => `${bookId}=${info.strategy}(${info.leaves ?? 1}叶/${info.merge_levels ?? 0}层)`).join('；') || '（未记录）'}`,
    `- 学科地图: ${(current.discipline_maps ?? []).length}`,
    `- 整体观念: ${(current.conceptions ?? []).length}`,
    `- 观念关系: ${(current.conception_relations ?? []).length}`,
    '',
    '## 警告',
    '',
    ...((current.warnings ?? []).length === 0 ? ['（无）'] : (current.warnings ?? []).map(warning => `- ${warning}`)),
    '',
    '## 说明',
    '',
    '本报告由 AI 根据当前知识卡与认知档案综合生成，属于工作性成果，不是作者原话，也不是正式 HCE Theory/Lens/Framework。',
  ]
  return `${lines.join('\n')}\n`
}

/** Read existing run counter state for a resume summary. */
export async function readRunRecord(root, runId) {
  return readJson(runPaths(root, runId).runFile).catch(() => undefined)
}

/** Persist/merge the run record. */
export async function writeRunRecord(root, runId, patch) {
  const file = runPaths(root, runId).runFile
  await ensureDir(path.dirname(file))
  const previous = await readJson(file).catch(() => undefined)
  const next = { ...(previous ?? {}), ...patch, updated_at: new Date().toISOString() }
  await writeJson(file, next)
  return next
}

/** Read the claims count as a cheap supplementary fact for the summary (no model). */
export async function supplementaryCounts(root) {
  const claims = await listClaims(root, {}).catch(() => [])
  return { claims: claims.length }
}

/** Build the state object a run needs; exported for tests. */
export async function createRunState(input) {
  const root = input.root
  const safe = await readWorkspaceSafe(root)
  const previousSourceMap = await readSourceMap(root).catch(() => undefined)
  return {
    root,
    runId: input.runId,
    jobId: input.jobId,
    mode: input.mode,
    options: input.options,
    context: input.context,
    chat: input.chat,
    modelLabel: input.modelLabel,
    budget: input.budget,
    inventory: null,
    selection: null,
    /** Per-card ledger resolution for this run (set after inventory / batches). */
    analysis: null,
    batchResults: new Map(),
    batchPlan: null,
    batchStopped: null,
    dossiers: new Map(),
    /** Per-book dossier strategy actually used in this run (single_pass / hierarchical). */
    dossierStrategies: {},
    /** Set only by `repair_book_dossier` runs. */
    repair: null,
    disciplineMaps: new Map(),
    cross: null,
    overall: null,
    overallFingerprint: null,
    previous: { available: safe.available, current: safe.available ? safe.current : undefined },
    previousSourceMap: previousSourceMap ?? {},
    warnings: [],
    fingerprint: {},
    inventoryReused: false,
    counters: {
      batches_total: 0,
      batches_completed: 0,
      batches_failed: 0,
      cards_failed: 0,
      cards_planned: 0,
      cards_skipped: 0,
      cards_split: 0,
      books_total: 0,
      books_processed: 0,
      dossiers_completed: 0,
      dossiers_reused: 0,
      discipline_maps_completed: 0,
      discipline_maps_reused: 0,
      overall_reused: false,
      cross_reused: false,
      model_calls_discipline: 0,
      model_calls_cross: 0,
      model_calls_overall: 0,
    },
  }
}

/** Read batch results already persisted under a run id (used by resume tests). */
export async function readBatchResults(root, runId) {
  return readProduct(runPaths(root, runId).batchResults)
}

/** The batch metadata a caller can inspect without model text. */
export function summarizeBatchPlan(state) {
  return (state.batchPlan?.batches ?? []).map(batchSummary)
}
