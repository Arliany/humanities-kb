/**
 * Repair one book's dossier from a previous run's batch results.
 *
 * The 2026-12-01 whole-library run finished every card batch of
 * 《文学理论学习参考资料新编（上中下）》 (326 batches / 1,231 cards) and then
 * failed only at the book-dossier roll-up: the single prompt carried ~1.4M
 * characters. Re-learning those cards would be waste, so this module rebuilds
 * the dossier from the *historical* batch results under a strict preflight:
 *
 *   run id format → historical run metadata → book identity (normalized exact
 *   title) → current inventory exists with the same book id → every historical
 *   card is still present with an identical fingerprint → every batch belongs to
 *   the book and every cited card resolves.
 *
 * Any mismatch is reported and blocks the repair. Nothing here calls
 * `analyzeCardBatch`: reused batches are copied, not recomputed.
 *
 * @module humanities-kb/lib/hce/corpus-synthesis/repair
 */

import { readJson, readJsonl, writeJsonl } from '../../core/fsx.js'
import { layout } from '../../core/paths.js'
import { loadKb } from '../../core/config.js'
import { openIndex } from '../../search/index.js'
import { buildInventory } from './inventory.js'
import { ACE_DOSSIER_STRATEGY_VERSION, ACE_PROMPTS } from './constants.js'
import { digest, dossierFingerprint } from './ids.js'
import { loadPromptTemplate } from './model.js'
import {
  buildHierarchicalBookDossier,
  measureSinglePassPrompt,
  orderBookBatches,
  planDossierLeaves,
  bookCoverage,
  batchDigest,
} from './hierarchical.js'
import { applyLedgerCoverage, resolveCardAnalysis, summarizeCards } from './analysis-ledger.js'
import { buildBookDossier } from './builders.js'

/** Job mode of a repair (kept distinct from full/incremental on purpose). */
export const REPAIR_MODE = 'repair_book_dossier'

/** A run id is a name, never a path: reject anything that is not `ace_run_...`. */
const RUN_ID_PATTERN = /^ace_run_\d{8}T\d{6}_[a-z0-9]{6}$/

/**
 * Normalize a book title for exact matching.
 *
 * Library titles carry trailing bibliographic noise — `(童庆炳、马新国主编)`,
 * `(Z-Library)`, `(z-library.sk, 1lib.sk, z-lib.sk)` — that a member never
 * types. Only trailing *ASCII* parenthetical groups are removed; full-width
 * parentheses inside the title (`（上中下）`) are part of the title and stay.
 * Two different books that normalize to the same string are reported as
 * ambiguous instead of guessed.
 */
export function normalizeBookTitle(value) {
  let title = String(value ?? '').trim()
  for (;;) {
    const next = title.replace(/\s*\([^()]*\)\s*$/, '').trim()
    if (next === title) break
    title = next
  }
  return title.replace(/\s+/g, ' ')
}

/** Candidate titles that could be what the caller meant (for a useful error). */
function candidateBooks(books, wanted) {
  const normalized = normalizeBookTitle(wanted)
  const needles = normalized.split('').filter(char => /[\u4e00-\u9fff]/.test(char))
  return books
    .filter(book => {
      const title = String(book.title ?? '')
      return needles.length === 0 || needles.some(char => title.includes(char))
    })
    .slice(0, 8)
    .map(book => ({ book_id: book.book_id, title: book.title, normalized_title: normalizeBookTitle(book.title) }))
}

/**
 * Reject a batch list that cannot be trusted.
 * @returns {Array<object>} blocking findings (empty when usable).
 */
function validateHistoricalBatches(batches, bookId, currentCards) {
  const blocking = []
  const seenBatchKeys = new Set()
  const duplicates = []
  for (const record of batches) {
    if (record.book_id !== bookId) {
      blocking.push({ code: 'BATCH_BOOK_MISMATCH', batch_key: record.batch_key, book_id: record.book_id })
      continue
    }
    if (seenBatchKeys.has(record.batch_key)) duplicates.push(record.batch_key)
    seenBatchKeys.add(record.batch_key)
    for (const card of record.cards ?? []) {
      if (!currentCards.has(card.card_id)) {
        blocking.push({ code: 'BATCH_CARD_UNKNOWN', batch_key: record.batch_key, card_id: card.card_id })
      }
    }
  }
  return { blocking, duplicates }
}

/**
 * Read-only preflight for a book-dossier repair.
 *
 * @param {object} input
 * @param {string} input.root knowledge-base root.
 * @param {object} [input.config] plugin config.
 * @param {string} input.bookTitle title as the member wrote it.
 * @param {string} [input.bookId] explicit id when the title is ambiguous.
 * @param {string} input.sourceRunId historical `ace_run_...` id.
 * @param {object} [input.options] resolved synthesis options (for the segment budget).
 * @returns {Promise<object>} report; `ok === false` means the repair must not start.
 */
export async function preflightBookRepair(input) {
  const { root, bookTitle, bookId, sourceRunId } = input
  const blocking = []
  const notes = []
  const base = { ok: false, source_run_id: String(sourceRunId ?? ''), book_title: String(bookTitle ?? '') }

  if (!RUN_ID_PATTERN.test(String(sourceRunId ?? ''))) {
    return { ...base, ok: false, code: 'BAD_SOURCE_RUN_ID', blocking: [{ code: 'BAD_SOURCE_RUN_ID', message: 'source_run_id 必须是 ace_run_<时间戳>_<6位> 形式，不接受路径' }] }
  }
  const sourcePaths = {
    run: layout(root).aceRunFile(sourceRunId),
    inventory: layout(root).aceInventory(sourceRunId),
    batchResults: layout(root).aceBatchResults(sourceRunId),
  }
  const runRecord = await readJson(sourcePaths.run).catch(() => undefined)
  if (runRecord === undefined) {
    return { ...base, ok: false, code: 'SOURCE_RUN_NOT_FOUND', blocking: [{ code: 'SOURCE_RUN_NOT_FOUND', message: `找不到历史运行 ${sourceRunId}` }] }
  }
  if (runRecord.run_id !== sourceRunId) {
    blocking.push({ code: 'SOURCE_RUN_MISMATCH', message: `run.json 的 run_id=${runRecord.run_id} 与请求不一致` })
  }
  const historicalInventory = await readJson(sourcePaths.inventory).catch(() => undefined)
  if (historicalInventory === undefined || !Array.isArray(historicalInventory.cards)) {
    return { ...base, ok: false, code: 'SOURCE_INVENTORY_MISSING', blocking: [{ code: 'SOURCE_INVENTORY_MISSING', message: `历史运行缺少可读的 inventory.json` }] }
  }
  const kb = await loadKb(root).catch(() => undefined)
  if (kb === undefined) {
    return { ...base, ok: false, code: 'NOT_INITIALIZED', blocking: [{ code: 'NOT_INITIALIZED', message: `知识库尚未初始化：${root}` }] }
  }
  if (historicalInventory.kb_id !== undefined && historicalInventory.kb_id !== null && historicalInventory.kb_id !== kb.kb_id) {
    blocking.push({ code: 'KB_ID_MISMATCH', message: `历史运行属于知识库 ${historicalInventory.kb_id}，当前库是 ${kb.kb_id}` })
  }
  // run.json has no kb_id field in schema 1.0.0; the inventory is the authority.
  notes.push('run.json 不含 kb_id 字段：知识库身份按历史 inventory.json 的 kb_id 与当前 loadKb 比对')

  const historicalBooks = historicalInventory.books ?? []
  let target = null
  if (typeof bookId === 'string' && bookId.trim() !== '') {
    target = historicalBooks.find(book => book.book_id === bookId.trim()) ?? null
    if (target === null) {
      return { ...base, ok: false, code: 'BOOK_NOT_FOUND', blocking: [{ code: 'BOOK_NOT_FOUND', message: `历史 inventory 中没有 book_id=${bookId}` }], candidates: candidateBooks(historicalBooks, bookTitle) }
    }
  } else {
    const wanted = normalizeBookTitle(bookTitle)
    const matches = historicalBooks.filter(book => normalizeBookTitle(book.title) === wanted)
    if (matches.length === 0) {
      return { ...base, ok: false, code: 'BOOK_NOT_FOUND', blocking: [{ code: 'BOOK_NOT_FOUND', message: `历史 inventory 中没有与「${bookTitle}」匹配的书（规范化后：${wanted}）` }], candidates: candidateBooks(historicalBooks, bookTitle) }
    }
    if (matches.length > 1) {
      return { ...base, ok: false, code: 'BOOK_AMBIGUOUS', blocking: [{ code: 'BOOK_AMBIGUOUS', message: `「${bookTitle}」匹配到 ${matches.length} 本书：请提供 book_id` }], candidates: matches.map(book => ({ book_id: book.book_id, title: book.title })) }
    }
    target = matches[0]
  }
  base.book_id = target.book_id
  base.matched_title = target.title
  base.title_normalized = normalizeBookTitle(target.title) !== String(bookTitle ?? '').trim()

  // Current library: same book, same unique card set, same fingerprints.
  const index = input.index ?? await openIndex(root)
  const ownsIndex = input.index === undefined
  let currentInventory
  try {
    currentInventory = await buildInventory({ root, index, config: input.config ?? {} }, { concurrency: 8 })
  } finally {
    if (ownsIndex) {
      try { index.close?.() } catch { /* read-only index */ }
    }
  }
  const currentBook = (currentInventory.books ?? []).find(book => book.book_id === target.book_id)
  if (currentBook === undefined) {
    return { ...base, ok: false, code: 'BOOK_MISSING_IN_CURRENT', blocking: [{ code: 'BOOK_MISSING_IN_CURRENT', message: `当前知识库中已没有 ${target.book_id}` }] }
  }

  const historicalCards = new Map(
    historicalInventory.cards
      .filter(card => Array.isArray(card.book_ids) && card.book_ids.includes(target.book_id))
      .map(card => [card.card_id, card]),
  )
  const currentCards = new Map(
    currentInventory.cards
      .filter(card => Array.isArray(card.book_ids) && card.book_ids.includes(target.book_id))
      .map(card => [card.card_id, card]),
  )
  const changed = []
  const missing = []
  const added = []
  for (const [cardId, card] of historicalCards) {
    const current = currentCards.get(cardId)
    if (current === undefined) missing.push(cardId)
    else if (current.fingerprint !== card.fingerprint) changed.push({ card_id: cardId, historical: card.fingerprint, current: current.fingerprint })
  }
  for (const cardId of currentCards.keys()) if (!historicalCards.has(cardId)) added.push(cardId)
  if (changed.length > 0 || missing.length > 0 || added.length > 0) {
    blocking.push({
      code: 'CARD_SET_CHANGED',
      message: `目标书卡片与历史运行不一致：变化 ${changed.length}、消失 ${missing.length}、新增 ${added.length}；必须先重新评估变化的卡片，不能复用旧批次`,
      changed: changed.slice(0, 20),
      missing: missing.slice(0, 20),
      added: added.slice(0, 20),
    })
  }

  const allHistoricalBatches = await readJsonl(sourcePaths.batchResults).catch(() => [])
  const bookBatches = allHistoricalBatches.filter(record => record.book_id === target.book_id)
  const { blocking: batchBlocking, duplicates } = validateHistoricalBatches(bookBatches, target.book_id, currentCards)
  blocking.push(...batchBlocking)
  if (duplicates.length > 0) {
    blocking.push({ code: 'DUPLICATE_BATCH_KEYS', message: `历史批次有重复 batch_key：${duplicates.slice(0, 5).join(', ')}` })
  }

  const coveredCardIds = new Set()
  const partRows = new Map()
  for (const record of bookBatches) {
    for (const card of record.cards ?? []) {
      coveredCardIds.add(card.card_id)
      const key = card.card_id
      if (!partRows.has(key)) partRows.set(key, new Set())
      partRows.get(key).add(`${card.part_index ?? 1}/${card.part_total ?? 1}`)
    }
  }
  const missingCards = [...currentCards.keys()].filter(cardId => !coveredCardIds.has(cardId))
  if (missingCards.length > 0) {
    blocking.push({ code: 'MISSING_CARDS', message: `有 ${missingCards.length} 张卡片没有成功批次结果，不能声称 100% 覆盖`, missing: missingCards.slice(0, 20) })
  }

  // Segment plan and budget estimate, computed on the *historical* batches.
  const options = input.options ?? {}
  const budget = Number.isSafeInteger(options.dossier_max_input_chars) ? options.dossier_max_input_chars : 20000
  const template = await loadPromptTemplate(ACE_PROMPTS.dossier_part)
  const coverage = bookCoverage(currentInventory, target.book_id, coveredCardIds)
  const ordered = orderBookBatches(currentInventory, target.book_id, bookBatches)
  const byChapter = new Map()
  for (const record of ordered) {
    const key = record.chapter_id ?? ''
    if (!byChapter.has(key)) byChapter.set(key, [])
    byChapter.get(key).push(record)
  }
  const chapters = (currentInventory.chapters ?? []).filter(chapter => chapter.book_id === target.book_id)
  const planned = planDossierLeaves({
    book: { book_id: target.book_id, title: currentBook.title, discipline: currentBook.discipline },
    coverage,
    chapters,
    byChapter,
    template,
    budget,
  })
  const leafCount = planned.leaves.length
  // Conservative merge estimate: child digests are ~2.2k chars, so a 20k prompt
  // holds ~7 children. The real count is measured at build time and recorded.
  const childrenPerMerge = Math.max(2, Math.floor(budget / 2200))
  let nodes = leafCount
  let mergeLevels = 0
  let mergeNodes = 0
  while (nodes > 1) {
    nodes = Math.ceil(nodes / childrenPerMerge)
    mergeNodes += nodes
    mergeLevels += 1
    if (mergeLevels > 12) break
  }

  const singlePassChars = await measureSinglePassPrompt({
    book: { book_id: target.book_id, title: currentBook.title, discipline: currentBook.discipline },
    coverage,
    batches: ordered,
    previousDossier: null,
    allowedCards: new Set(currentCards.keys()),
  })

  const ok = blocking.length === 0
  return {
    ...base,
    ok,
    // A blocked preflight keeps the first blocking code so callers can branch on
    // it (`CARD_SET_CHANGED`, `MISSING_CARDS`, …) without parsing messages.
    code: ok ? undefined : (blocking[0]?.code ?? 'PREFLIGHT_FAILED'),
    kb_id: kb.kb_id,
    book_id: target.book_id,
    title: currentBook.title,
    discipline: currentBook.discipline,
    source_run: {
      run_id: runRecord.run_id,
      job_id: runRecord.job_id ?? null,
      mode: runRecord.mode ?? null,
      status: runRecord.status ?? null,
      workspace_version: runRecord.workspace_version ?? null,
      batch_results_total: allHistoricalBatches.length,
    },
    counts: {
      target_cards: currentCards.size,
      historical_cards: historicalCards.size,
      successful_batches: bookBatches.length,
      unique_analyzed_cards: coveredCardIds.size,
      missing_cards: missingCards.length,
      duplicate_batches: duplicates.length,
      changed_cards: changed.length,
      added_cards: added.length,
      removed_cards: missing.length,
      parts_total: [...partRows.values()].reduce((sum, set) => sum + set.size, 0),
    },
    coverage,
    plan: {
      chapter_count: chapters.length,
      batches: bookBatches.length,
      leaf_nodes: leafCount,
      merge_levels_estimated: mergeLevels,
      merge_nodes_estimated: mergeNodes,
      estimated_model_calls: leafCount + mergeNodes,
      model_call_budget_recommended: Math.max(60, Math.ceil((leafCount + mergeNodes) * 1.15)),
      single_pass_prompt_chars: singlePassChars,
      dossier_max_input_chars: budget,
      strategy: singlePassChars <= budget ? 'single_pass' : 'hierarchical',
      largest_leaf_prompt_chars: planned.leaves.reduce((max, leaf) => Math.max(max, leaf.prompt_chars ?? 0), 0),
      segmentation_note: '预计分段数为叶节点数；实际合并层数在运行时按真实子档案长度测量',
      strategy_version: ACE_DOSSIER_STRATEGY_VERSION,
    },
    warnings: planned.warnings,
    blocking,
    notes,
  }
}

/**
 * Load the historical batches of the target book into a repair run's state.
 *
 * The records are copied verbatim into this run's `batch-results.jsonl` and the
 * provenance is recorded on the run, so the new run is auditable on its own
 * without pretending it re-analysed those cards.
 */
export async function prepareRepairState(state, job) {
  const request = job.request ?? {}
  const sourceRunId = String(request.source_run_id ?? '')
  const bookId = String(request.book_id ?? '')
  if (!RUN_ID_PATTERN.test(sourceRunId)) throw Object.assign(new Error('修复任务缺少合法的 source_run_id'), { code: 'BAD_SOURCE_RUN_ID' })
  if (bookId === '') throw Object.assign(new Error('修复任务缺少 book_id'), { code: 'BAD_BOOK_ID' })

  const sourceBatches = await readJsonl(layout(state.root).aceBatchResults(sourceRunId)).catch(() => [])
  const bookBatches = sourceBatches.filter(record => record.book_id === bookId)
  if (bookBatches.length === 0) throw Object.assign(new Error(`历史运行 ${sourceRunId} 中没有 ${bookId} 的批次结果`), { code: 'SOURCE_BATCHES_MISSING' })

  const targetPath = layout(state.root).aceBatchResults(state.runId)
  await writeJsonl(targetPath, bookBatches)

  state.batchResults = new Map(bookBatches.map(record => [record.batch_key, record]))
  state.repair = {
    mode: REPAIR_MODE,
    source_run_id: sourceRunId,
    book_id: bookId,
    book_title: String(request.book_title ?? ''),
    reused_source_batches: bookBatches.length,
    reused_source_cards: new Set(bookBatches.flatMap(record => (record.cards ?? []).map(card => card.card_id))).size,
  }

  const previousDossiers = state.previous.current?.book_dossiers ?? []
  state.dossiers = new Map(previousDossiers.map(dossier => [dossier.book_id, dossier]))
  if (!state.dossiers.has(bookId)) state.warnings.push(`上一版工作区没有 ${bookId} 的档案：本次修复将新建`)

  const bookCards = new Set(state.inventory.cards.filter(card => card.book_ids.includes(bookId)).map(card => card.card_id))
  const unchanged = state.inventory.cards.map(card => card.card_id).filter(cardId => !bookCards.has(cardId))
  state.selection = { kind: 'repair', changed: bookCards, removed: [], unchanged: new Set(unchanged) }
  state.counters.books_total = state.inventory.books.length
  state.counters.books_processed = [...state.dossiers.keys()].filter(id => id !== '__unassigned__').length
  state.counters.batches_total = bookBatches.length
  state.counters.batches_completed = bookBatches.length
  return { batches: bookBatches.length, cards: state.repair.reused_source_cards }
}

/** Fingerprint of a repaired dossier: it must include the strategy version. */
export function repairDossierFingerprint(bookId, batchKeys, cardFingerprints) {
  const base = dossierFingerprint(bookId, batchKeys, cardFingerprints)
  return `${base}_${digest(`${ACE_DOSSIER_STRATEGY_VERSION}\n${base}`).slice(0, 8)}`
}

/**
 * Rebuild exactly one book's dossier (hierarchical when it does not fit) and
 * replace it in the state's dossier map. Every other book keeps its dossier.
 */
export async function stageRepairDossier(state, controls) {
  const bookId = state.repair?.book_id
  const book = state.inventory.books.find(entry => entry.book_id === bookId)
  if (book === undefined) {
    return { ok: false, error: { code: 'BOOK_MISSING_IN_CURRENT', message: `当前知识库中没有 ${bookId}` } }
  }
  const batches = [...state.batchResults.values()]
  if (batches.length === 0) return { ok: false, error: { code: 'SOURCE_BATCHES_MISSING', message: '没有可用的历史批次' } }
  const partsPath = layout(state.root).aceBookDossierParts(state.runId)
  const bookMeta = { book_id: book.book_id, title: book.title, discipline: book.discipline }
  const bookCards = new Set(state.inventory.cards.filter(card => card.book_ids.includes(book.book_id)).map(card => card.card_id))
  // Coverage for the rebuilt book comes from the per-card ledger, not from "the
  // batches this run happened to copy": a repaired book whose historical batch
  // failed must still report the uncovered cards even when its dossier prompt
  // succeeds.
  const analysis = await resolveCardAnalysis(state.root, state.inventory, { runId: state.runId })
  state.analysis = analysis
  const ledgerStats = summarizeCards(analysis, bookCards)
  const coverage = {
    source_card_count: ledgerStats.total,
    processed_card_count: ledgerStats.succeeded,
    failed_card_count: ledgerStats.failed,
    skipped_card_count: ledgerStats.skipped,
    unverified_card_count: ledgerStats.unverified,
    coverage_ratio: ledgerStats.coverage_ratio,
  }
  const dossierPath = layout(state.root).aceBookDossiers(state.runId)

  // A repair does not have to be hierarchical. If the whole book still fits one
  // measured prompt, the single-pass path is both cheaper and merges nothing that
  // could lose information; the layered path is chosen only for books that cannot
  // fit — and a book whose two children cannot fit one *merge* prompt is exactly
  // the case where forcing the tree would fail.
  const singlePassChars = await measureSinglePassPrompt({
    book: bookMeta,
    coverage,
    batches,
    previousDossier: null,
    allowedCards: bookCards,
  })
  const strategy = singlePassChars > state.options.dossier_max_input_chars ? 'hierarchical' : 'single_pass'

  let dossier
  let stats
  let warnings = []
  if (strategy === 'single_pass') {
    if (!state.budget.consume()) return { ok: false, stopped: 'BUDGET_EXHAUSTED', stats: { strategy, model_calls: 0 } }
    const built = await buildBookDossier(state.chat, {
      book: bookMeta,
      coverage,
      batch_results: batches.map(batchDigest),
      previous_dossier: null,
      allowed_cards: bookCards,
    }, {
      maxRetries: state.options.max_retries,
      timeoutMs: state.options.model_timeout_ms,
      signal: controls.signal,
      maxTokens: 12000,
      direct: true,
    })
    if (!built.ok) {
      await writeJsonl(dossierPath, [...state.dossiers.values()])
      return { ok: false, error: built.error ?? { code: 'MODEL_FAILED' }, stats: { strategy, model_calls: 1 } }
    }
    dossier = {
      ...built.result,
      dossier_strategy: 'single_pass',
      dossier_strategy_version: null,
      source_run_id: state.repair.source_run_id,
      source_batch_count: batches.length,
      dossier_leaf_count: 1,
      dossier_merge_levels: 0,
      dossier_node_refs: [],
      source_coverage_summary: {
        expected_cards: coverage.source_card_count,
        batched_cards: coverage.processed_card_count,
        cited_cards: (built.result.source_card_refs ?? []).length,
        failed_leaves: 0,
        degraded_nodes: 0,
        reused_nodes: 0,
      },
    }
    stats = { strategy, leaf_count: 1, merge_levels: 0, node_count: 0, model_calls: 1, reused_nodes: 0, max_prompt_chars: singlePassChars }
    warnings = built.result.warnings ?? []
  } else {
    const outcome = await buildHierarchicalBookDossier({
      chat: state.chat,
      book: bookMeta,
      inventory: state.inventory,
      batches,
      options: state.options,
      controls,
      budget: state.budget,
      partsPath,
      meta: { source_run_id: state.repair.source_run_id },
    })
    if (outcome.ok !== true) {
      // Keep the previous dossier (still marked as it was) and persist the other
      // books' records so the run directory is not half-empty.
      await writeJsonl(dossierPath, [...state.dossiers.values()])
      return { ok: false, stopped: outcome.stopped ?? null, error: outcome.error ?? null, stats: outcome.stats ?? null }
    }
    dossier = outcome.dossier
    stats = outcome.stats
    warnings = outcome.warnings ?? []
  }

  const batchKeys = batches.map(record => record.batch_key)
  const cardFingerprints = batches.flatMap(record => (record.cards ?? []).map(card => `${card.card_id}:${card.fingerprint ?? ''}`))
  dossier = applyLedgerCoverage({
    ...dossier,
    fingerprint: repairDossierFingerprint(book.book_id, batchKeys, cardFingerprints),
  }, ledgerStats)
  state.dossiers.set(book.book_id, dossier)
  state.counters.books_processed = [...state.dossiers.keys()].filter(id => id !== '__unassigned__').length
  state.counters.dossiers_completed += 1
  state.dossierStrategies = {
    ...(state.dossierStrategies ?? {}),
    [book.book_id]: {
      strategy,
      strategy_version: strategy === 'hierarchical' ? ACE_DOSSIER_STRATEGY_VERSION : null,
      single_pass_prompt_chars: singlePassChars,
      max_input_chars: state.options.dossier_max_input_chars,
      leaf_count: stats.leaf_count ?? 1,
      merge_levels: stats.merge_levels ?? 0,
      node_count: stats.node_count ?? 0,
      model_calls: stats.model_calls ?? 0,
      reused_nodes: stats.reused_nodes ?? 0,
      max_prompt_chars: stats.max_prompt_chars ?? null,
    },
  }
  state.repair.dossier_model_calls = stats.model_calls ?? 0
  for (const warning of warnings) state.warnings.push(warning)
  await writeJsonl(dossierPath, [...state.dossiers.values()])
  return { ok: true, dossier, stats }
}
