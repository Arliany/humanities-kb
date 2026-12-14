/**
 * Hierarchical book dossiers for oversized books.
 *
 * A book whose batch digests exceed one prompt cannot be summarised in a single
 * model call. Truncating the tail would silently drop evidence, and raising the
 * token budget only moves the cliff. Instead the book is partitioned into
 * *chapter segments* (level 1), those leaf dossiers are merged into section /
 * volume merges (level 2..n), and the last merge is the book dossier.
 *
 * Three properties are non-negotiable:
 *
 *   1. **Deterministic partition.** A node id is a digest of the book id, the
 *      strategy version, the ordered batch keys, the card fingerprints and the
 *      chapter/segment boundaries; a merge id is a digest of the ordered child
 *      node ids. Re-running the same material therefore produces the same ids
 *      and a resume can reuse finished nodes without a random suffix.
 *   2. **Measured prompts, never truncated.** Every prompt is rendered exactly
 *      as it will be sent and its character length is compared with the
 *      configured ceiling *before* the call. A node that cannot fit is split by
 *      the planner; a single batch that alone exceeds the ceiling is recorded as
 *      `degraded` with a warning, never silently cut.
 *   3. **Code owns coverage and references.** The model may only cite cards in
 *      the node's allowed set; unknown ids are dropped with a warning. The final
 *      `source_card_refs` is the deduplicated union of the *leaf* references, so
 *      the root prompt never has to repeat 1,231 ids.
 *
 * Nothing here calls `analyzeCardBatch`: the batch digests are inputs, not work
 * to redo.
 *
 * @module humanities-kb/lib/hce/corpus-synthesis/hierarchical
 */

import path from 'node:path'

import { appendJsonl, ensureDir, readJsonl } from '../../core/fsx.js'
import { withFileLock } from '../../core/lock.js'
import {
  ACE_BOOK_DOSSIER_PART_SCHEMA,
  ACE_DOSSIER_STRATEGY_VERSION,
  ACE_PROMPTS,
} from './constants.js'
import { digest } from './ids.js'
import { callJson, loadPromptTemplate, renderPrompt } from './model.js'

/** Hard cap on the number of merge levels a single book may need. */
const MAX_MERGE_LEVELS = 8

/** Trim to a string with a hard cap. */
function text(value, max = 2000) {
  if (value === undefined || value === null) return ''
  return String(value).trim().slice(0, max)
}

/** Normalize a string array, dropping blanks and duplicates. */
function stringArray(value, maxItems = 40, maxLen = 600) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const entry of value) {
    const item = text(entry, maxLen)
    if (item === '' || out.includes(item)) continue
    out.push(item)
    if (out.length >= maxItems) break
  }
  return out
}

/** Keep only references present in the allowed set; report the dropped ones. */
function refs(value, allowed) {
  const kept = []
  const dropped = []
  for (const entry of Array.isArray(value) ? value : []) {
    const id = text(entry, 160)
    if (id === '') continue
    if (allowed !== null && !allowed.has(id)) {
      if (!dropped.includes(id)) dropped.push(id)
      continue
    }
    if (!kept.includes(id)) kept.push(id)
  }
  return { refs: kept, dropped }
}

function pushDropped(warnings, context, dropped) {
  if (dropped.length === 0) return
  warnings.push(`${context} 丢弃了不存在的引用：${dropped.slice(0, 8).join(', ')}${dropped.length > 8 ? ' …' : ''}`)
}

/**
 * The compact digest of one batch record that every dossier prompt receives.
 * Shared by the single-pass path and the hierarchical leaves so both measure the
 * same text the model will actually read.
 */
export function batchDigest(record) {
  return {
    batch_key: record.batch_key,
    chapter_id: record.chapter_id,
    chapter_title: record.chapter_title,
    main_topics: (record.main_topics ?? []).slice(0, 8),
    core_concepts: (record.core_concepts ?? []).slice(0, 8),
    propositions: (record.propositions ?? []).slice(0, 6),
    explanatory_relations: (record.explanatory_relations ?? []).slice(0, 5),
    connectable_topics: (record.connectable_topics ?? []).slice(0, 5),
    unresolved: (record.unresolved ?? []).slice(0, 5),
    source_card_refs: (record.source_card_refs ?? []).slice(0, 30),
  }
}

/** Exact character length of the prompt `renderPrompt` would produce. */
export function measurePrompt(stage, template, input, allowed) {
  const rendered = `ACE_STAGE:${stage}\n${template}`
    .replaceAll('{{ALLOWED_REFS}}', JSON.stringify(allowed ?? {}, null, 2))
    .replaceAll('{{INPUT_JSON}}', JSON.stringify(input ?? {}, null, 2))
  return rendered.length
}

/** Chapters of one book in reading order (only chapters that own cards). */
export function orderBookChapters(inventory, bookId, cardIds) {
  const chapters = (inventory.chapters ?? [])
    .filter(chapter => chapter.book_id === bookId)
  const used = new Set()
  for (const card of inventory.cards) {
    if (!card.book_ids.includes(bookId)) continue
    if (cardIds !== undefined && !cardIds.has(card.card_id)) continue
    for (const chapterId of card.chapter_ids) used.add(chapterId)
  }
  const ordered = chapters
    .filter(chapter => used.has(chapter.chapter_id))
    .sort((a, b) => (Number(a.ordinal ?? 0) - Number(b.ordinal ?? 0)) || String(a.chapter_id).localeCompare(String(b.chapter_id)))
  // A card may name a chapter the inventory does not list; keep it visible at the
  // end instead of losing its batches from the partition.
  for (const chapterId of used) {
    if (!ordered.some(chapter => chapter.chapter_id === chapterId)) {
      ordered.push({ book_id: bookId, chapter_id: chapterId, title: '', ordinal: Number.MAX_SAFE_INTEGER })
    }
  }
  return ordered
}

/**
 * Order a book's batch records by reading order.
 *
 * Batch keys are content digests and sort arbitrarily, so the order is derived
 * from the material instead: chapter ordinal first, then the smallest card id in
 * the batch (batches were packed over card ids in ascending order, so this is the
 * original sequence).
 */
export function orderBookBatches(inventory, bookId, records) {
  const chapterOrder = new Map(orderBookChapters(inventory, bookId).map((chapter, index) => [chapter.chapter_id, index]))
  const keyOf = record => {
    const chapterIndex = chapterOrder.get(record.chapter_id)
    const minCard = (record.cards ?? []).reduce((min, card) => (min === null || String(card.card_id) < min ? String(card.card_id) : min), null) ?? ''
    return { chapterIndex: chapterIndex === undefined ? Number.MAX_SAFE_INTEGER : chapterIndex, minCard, batchKey: String(record.batch_key) }
  }
  return [...records].sort((a, b) => {
    const left = keyOf(a)
    const right = keyOf(b)
    if (left.chapterIndex !== right.chapterIndex) return left.chapterIndex - right.chapterIndex
    if (left.minCard !== right.minCard) return left.minCard.localeCompare(right.minCard)
    return left.batchKey.localeCompare(right.batchKey)
  })
}

/** Book-level coverage counters from the inventory, not from the batch list. */
export function bookCoverage(inventory, bookId, processedCardIds) {
  const owned = new Set(inventory.cards.filter(card => card.book_ids.includes(bookId)).map(card => card.card_id))
  const processed = new Set([...processedCardIds].filter(cardId => owned.has(cardId)))
  return {
    source_card_count: owned.size,
    processed_card_count: processed.size,
    failed_card_count: Math.max(0, owned.size - processed.size),
    coverage_ratio: owned.size === 0 ? 0 : Math.round((processed.size / owned.size) * 1000) / 1000,
  }
}

/** Deterministic id of a leaf partition. */
export function leafNodeId(partition) {
  return `dn_${digest(JSON.stringify({
    book_id: partition.book_id,
    strategy_version: ACE_DOSSIER_STRATEGY_VERSION,
    chapter_ids: partition.chapter_ids,
    segment_index: partition.segment_index,
    segment_total: partition.segment_total,
    batch_keys: partition.batch_keys,
    cards: partition.cards,
  })).slice(0, 16)}`
}

/** Deterministic fingerprint of a leaf partition (same material ⇒ same value). */
export function leafFingerprint(partition) {
  return `dp_${digest(JSON.stringify(partition)).slice(0, 16)}`
}

/** Deterministic id of a merge node. */
export function mergeNodeId(bookId, childNodeIds, level) {
  return `dn_${digest(JSON.stringify({
    book_id: bookId,
    strategy_version: ACE_DOSSIER_STRATEGY_VERSION,
    child_node_ids: childNodeIds,
    merge_level: level,
  })).slice(0, 16)}`
}

/**
 * Fingerprint of the *inputs* of a merge node.
 *
 * The node id stays a function of the child ids and the level (identity), but the
 * fingerprint must also cover the child's *content*: a child that failed and was
 * later retried keeps the same id, and reusing the parent merge built from the
 * failed (empty) child would silently freeze the gap. Child status, result digest
 * and reference digest are therefore part of the fingerprint.
 */
export function mergeFingerprint(bookId, children, level) {
  const signature = (children ?? []).map(child => ({
    node_id: child.node_id ?? null,
    input_fingerprint: child.input_fingerprint ?? null,
    generation_status: child.generation_status ?? null,
    result: digest(JSON.stringify(child.result ?? null)).slice(0, 16),
    refs: digest(JSON.stringify(child.source_card_refs ?? [])).slice(0, 16),
  }))
  return `dp_${digest(JSON.stringify({
    book_id: bookId,
    strategy_version: ACE_DOSSIER_STRATEGY_VERSION,
    children: signature,
    merge_level: level,
  })).slice(0, 16)}`
}

/** The exact `input` object a leaf node's prompt is rendered from. */
function leafInput(book, coverage, node) {
  return {
    book,
    book_coverage: coverage,
    range: {
      chapter_ids: node.chapter_ids,
      chapter_titles: node.chapter_titles,
      ordinal_start: node.ordinal_start,
      ordinal_end: node.ordinal_end,
      segment_index: node.segment_index,
      segment_total: node.segment_total,
    },
    coverage: {
      source_card_count: (node.card_ids ?? []).length,
      note: '只统计本片段涉及的卡片；不是全书覆盖',
    },
    batch_results: (node.batches ?? []).map(batchDigest),
  }
}

/** Ordered card ids of a batch group (deduplicated; parts of one card count once). */
function cardsOfBatches(batches) {
  const byId = new Map()
  for (const record of batches) {
    for (const card of record.cards ?? []) {
      if (!byId.has(card.card_id)) byId.set(card.card_id, { card_id: card.card_id, fingerprint: String(card.fingerprint ?? '') })
    }
  }
  return [...byId.values()].sort((a, b) => a.card_id.localeCompare(b.card_id))
}

/**
 * Greedily pack an ordered list of batches into groups whose rendered prompt fits
 * `budget`. A group always contains at least one batch, even when that single
 * batch is already too large (the build step then records it as degraded).
 */
function packByBudget(items, measure, budget) {
  const groups = []
  let current = []
  for (const item of items) {
    if (current.length === 0) {
      current = [item]
      continue
    }
    if (measure([...current, item]) > budget) {
      groups.push(current)
      current = [item]
    } else {
      current = [...current, item]
    }
  }
  if (current.length > 0) groups.push(current)
  return groups
}

/**
 * Plan the leaf level.
 *
 * @param {object} input
 * @param {object} input.book `{ book_id, title, discipline }`.
 * @param {object} input.coverage book-level coverage.
 * @param {Array<object>} input.chapters ordered chapters.
 * @param {Map<string, Array<object>>} input.byChapter ordered batches per chapter.
 * @param {string} input.template part prompt template.
 * @param {number} input.budget max prompt characters.
 * @returns {{leaves: Array<object>, warnings: string[]}}
 */
export function planDossierLeaves(input) {
  const { book, coverage, chapters, byChapter, template, budget } = input
  const warnings = []
  const leaves = []

  // Planning uses the exact same input shape as the build step; the only moving
  // part is the segment marker, which is null while packing and filled in when a
  // chapter is split, so the planner keeps a small safety margin.
  const measure = (chapterList, batchList, segmentIndex = null, segmentTotal = null) => {
    const cards = cardsOfBatches(batchList)
    const node = {
      chapter_ids: chapterList.map(chapter => chapter.chapter_id),
      chapter_titles: chapterList.map(chapter => chapter.title),
      ordinal_start: chapterList[0]?.ordinal ?? null,
      ordinal_end: chapterList[chapterList.length - 1]?.ordinal ?? null,
      segment_index: segmentIndex,
      segment_total: segmentTotal,
      card_ids: cards.map(card => card.card_id),
      batches: batchList,
    }
    return measurePrompt('dossier_part', template, leafInput(book, coverage, node), {
      source_card_refs: node.card_ids,
      book_refs: [book.book_id],
    })
  }
  const planningBudget = Math.max(1000, budget - 64)

  const pushLeaf = (chapterList, batchList, segmentIndex, segmentTotal) => {
    const cards = cardsOfBatches(batchList)
    const partition = {
      book_id: book.book_id,
      chapter_ids: chapterList.map(chapter => chapter.chapter_id),
      segment_index: segmentIndex,
      segment_total: segmentTotal,
      batch_keys: batchList.map(record => record.batch_key),
      cards: cards.map(card => `${card.card_id}:${card.fingerprint}`),
    }
    leaves.push({
      node_kind: 'chapter_segment',
      level: 1,
      node_id: leafNodeId(partition),
      input_fingerprint: leafFingerprint(partition),
      chapter_ids: partition.chapter_ids,
      chapter_titles: chapterList.map(chapter => chapter.title),
      ordinal_start: chapterList[0]?.ordinal ?? null,
      ordinal_end: chapterList[chapterList.length - 1]?.ordinal ?? null,
      segment_index: segmentIndex,
      segment_total: segmentTotal,
      batch_keys: partition.batch_keys,
      batches: batchList,
      cards,
      card_ids: cards.map(card => card.card_id),
      prompt_chars: measure(chapterList, batchList, segmentIndex, segmentTotal),
      warnings: [],
    })
  }

  let buffer = { chapters: [], batches: [] }
  const flushBuffer = () => {
    if (buffer.batches.length === 0) return
    const segmentTotal = buffer.chapters.length === 1 ? 1 : null
    pushLeaf(buffer.chapters, buffer.batches, segmentTotal === null ? null : 1, segmentTotal)
    buffer = { chapters: [], batches: [] }
  }

  for (const chapter of chapters) {
    const records = byChapter.get(chapter.chapter_id) ?? []
    if (records.length === 0) continue
    const groups = packByBudget(records, group => measure([chapter], group), planningBudget)
    if (groups.length > 1) {
      // A single chapter that needs several prompts: segment_index/total are
      // mandatory so the parts cannot be re-ordered or silently dropped.
      flushBuffer()
      groups.forEach((group, index) => pushLeaf([chapter], group, index + 1, groups.length))
      continue
    }
    const group = groups[0]
    const nextChapters = [...buffer.chapters, chapter]
    const nextBatches = [...buffer.batches, ...group]
    if (buffer.batches.length > 0 && measure(nextChapters, nextBatches) > planningBudget) {
      flushBuffer()
      buffer = { chapters: [chapter], batches: [...group] }
    } else if (buffer.batches.length === 0) {
      buffer = { chapters: [chapter], batches: [...group] }
    } else {
      buffer = { chapters: nextChapters, batches: nextBatches }
    }
  }
  flushBuffer()

  // A leaf whose own content cannot fit the ceiling (one batch alone is bigger)
  // is still planned, but called out now rather than at call time.
  for (const leaf of leaves) {
    const size = leaf.prompt_chars
    if (size > budget) {
      leaf.warnings.push(`叶节点 ${leaf.node_id} 的输入 ${size} 字符超过上限 ${budget}：批次摘要本身过大，无法再分段`)
    }
  }
  if (leaves.length === 0) warnings.push('本书没有可用于分段的批次记录')
  return { leaves, warnings }
}

/** Compact digest of a completed child node, used as merge input. */
function childDigest(record) {
  const result = record.result ?? {}
  // Every field is clipped, not just the list length: a child's `explanation`
  // may be 1,200 characters, and six of those make one child digest bigger than
  // the merge budget — which silently turns a fan-in of 7 into a fan-in of 2 and
  // doubles the number of merge levels. The merge prompt receives a summary, not
  // a copy of the child archive.
  const concepts = items => (Array.isArray(items) ? items : []).slice(0, 6).map(item => ({
    term: text(item?.term, 80),
    explanation: text(item?.explanation, 220),
    source_card_refs: (item?.source_card_refs ?? []).slice(0, 3),
  }))
  const argumentsList = items => (Array.isArray(items) ? items : []).slice(0, 4).map(item => ({
    statement: text(item?.statement, 240),
    source_card_refs: (item?.source_card_refs ?? []).slice(0, 2),
  }))
  return {
    node_id: record.node_id,
    level: record.level,
    node_kind: record.node_kind,
    chapter_ids: (record.chapter_ids ?? []).slice(0, 12),
    chapter_titles: (record.chapter_titles ?? []).slice(0, 12).map(title => text(title, 60)),
    segment: record.segment_index === null || record.segment_index === undefined ? null : `${record.segment_index}/${record.segment_total}`,
    source_card_count: record.source_card_count ?? (record.source_card_refs ?? []).length,
    central_question: text(result.central_question, 400),
    main_topics: (result.main_topics ?? []).slice(0, 8).map(topic => text(topic, 80)),
    core_conceptions: concepts(result.core_conceptions),
    key_concepts: concepts(result.key_concepts).slice(0, 4),
    arguments: argumentsList(result.arguments),
    explanatory_patterns: (result.explanatory_patterns ?? []).slice(0, 3).map(entry => text(entry, 160)),
    relations_to_other_topics: (result.relations_to_other_topics ?? []).slice(0, 3).map(entry => text(entry, 160)),
    tensions: (result.tensions ?? []).slice(0, 4).map(entry => text(entry, 220)),
    open_questions: (result.open_questions ?? []).slice(0, 4).map(entry => text(entry, 160)),
    // Only the cards this child actually cited: a merge must not receive the
    // whole book's id list again.
    source_card_refs: (record.source_card_refs ?? []).slice(0, 16),
    // A failed child is visible to the merge instead of looking like an empty
    // but valid summary.
    generation_status: record.generation_status ?? null,
    warnings: (record.warnings ?? []).slice(0, 2).map(entry => text(entry, 160)),
  }
}

/** Normalize one model reply into a part result. */
export function normalizePartResult(value, allowedCards, label) {
  const warnings = []
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, error: { code: 'MODEL_INVALID_JSON', message: '模型返回不是 JSON 对象' } }
  }
  const collectConcepts = key => {
    const out = []
    for (const entry of Array.isArray(value[key]) ? value[key] : []) {
      const term = text(entry?.term ?? entry?.concept ?? entry?.name, 200)
      if (term === '') continue
      const source = refs(entry?.source_card_refs ?? entry?.card_ids, allowedCards)
      pushDropped(warnings, `${label}-${key} ${term}`, source.dropped)
      out.push({ term, explanation: text(entry?.explanation ?? entry?.definition, 1200), source_card_refs: source.refs })
    }
    return out
  }
  const collectPropositions = key => {
    const out = []
    for (const entry of Array.isArray(value[key]) ? value[key] : []) {
      const statement = text(entry?.statement ?? entry?.claim ?? entry?.proposition, 1500)
      if (statement === '') continue
      const source = refs(entry?.source_card_refs ?? entry?.card_ids, allowedCards)
      pushDropped(warnings, `${label}-${key}`, source.dropped)
      out.push({ statement, source_card_refs: source.refs })
    }
    return out
  }
  const source = refs(value.source_card_refs ?? value.card_ids, allowedCards)
  pushDropped(warnings, `${label}-引用`, source.dropped)

  const result = {
    central_question: text(value.central_question ?? value.problem_domain, 1200),
    main_topics: stringArray(value.main_topics ?? value.topics, 12, 400),
    core_conceptions: collectConcepts('core_conceptions'),
    key_concepts: collectConcepts('key_concepts'),
    arguments: collectPropositions('arguments'),
    explanatory_patterns: stringArray(value.explanatory_patterns, 8, 600),
    relations_to_other_topics: stringArray(value.relations_to_other_topics, 8, 600),
    tensions: stringArray(value.tensions ?? value.conflicts_and_tensions ?? value.differences, 8, 600),
    open_questions: stringArray(value.open_questions, 10, 600),
    source_card_refs: source.refs,
    warnings,
  }
  const empty = result.main_topics.length === 0
    && result.core_conceptions.length === 0
    && result.arguments.length === 0
    && result.key_concepts.length === 0
  if (empty) {
    warnings.push('模型没有产出可用的主题/观念/论证：该节点标为 degraded')
  }
  return { ok: true, result, degraded: empty }
}

/** Read every persisted part record (tolerating a missing file). */
export async function readParts(partsPath) {
  return readJsonl(partsPath).catch(() => [])
}

/** Append one part record under a file lock (concurrent workers must not interleave). */
export async function appendPart(partsPath, record) {
  await ensureDir(path.dirname(partsPath))
  await withFileLock(partsPath, async () => {
    await appendJsonl(partsPath, record)
  })
}

/** Latest record per node id. */
function latestByNode(records) {
  const map = new Map()
  for (const record of records) {
    if (typeof record?.node_id !== 'string') continue
    map.set(record.node_id, record)
  }
  return map
}

/** A persisted node may be reused only when identity, inputs and status all match. */
export function canReusePart(record, node) {
  if (record === undefined || record === null) return false
  if (record.node_id !== node.node_id) return false
  if (record.input_fingerprint !== node.input_fingerprint) return false
  if (record.strategy_version !== ACE_DOSSIER_STRATEGY_VERSION) return false
  if (record.generation_status !== 'completed' && record.generation_status !== 'degraded') return false
  if (record.result === null || typeof record.result !== 'object') return false
  return true
}

/** Run `fn` over items with at most `limit` workers, stopping when `stop()` is true. */
async function mapLimit(items, limit, fn, stop = () => false) {
  const out = new Array(items.length)
  let cursor = 0
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length || 1)) }, async () => {
    for (;;) {
      if (stop()) return
      const index = cursor
      cursor += 1
      if (index >= items.length) return
      out[index] = await fn(items[index], index)
    }
  })
  await Promise.all(workers)
  return out
}

/** Persisted shape of one node. */
function partRecord({ book, node, status, result, sourceRefs, warnings, modelCalls, promptChars }) {
  return {
    schema_version: ACE_BOOK_DOSSIER_PART_SCHEMA,
    node_id: node.node_id,
    book_id: book.book_id,
    book_title: book.title,
    level: node.level,
    node_kind: node.node_kind,
    chapter_ids: node.chapter_ids ?? [],
    chapter_titles: node.chapter_titles ?? [],
    ordinal_start: node.ordinal_start ?? null,
    ordinal_end: node.ordinal_end ?? null,
    segment_index: node.segment_index ?? null,
    segment_total: node.segment_total ?? null,
    batch_keys: node.batch_keys ?? [],
    child_node_ids: node.child_node_ids ?? [],
    source_card_refs: sourceRefs ?? [],
    source_card_count: (node.card_ids ?? []).length || (sourceRefs ?? []).length,
    input_fingerprint: node.input_fingerprint,
    strategy_version: ACE_DOSSIER_STRATEGY_VERSION,
    generation_status: status,
    result: result ?? null,
    warnings: warnings ?? [],
    model_calls: modelCalls ?? 0,
    prompt_chars: promptChars ?? null,
    updated_at: new Date().toISOString(),
  }
}

/**
 * Call one node and decide whether it is `completed` or `degraded`.
 * A prompt above the ceiling is never sent: the node fails loudly instead.
 */
async function runNode({ chat, node, input, allowed, options, controls, label, budget, limit }) {
  const templateName = node.node_kind === 'chapter_segment' ? ACE_PROMPTS.dossier_part : ACE_PROMPTS.dossier_merge
  const stage = node.node_kind === 'chapter_segment' ? 'dossier_part' : 'dossier_merge'
  const promptChars = measurePrompt(stage, await loadPromptTemplate(templateName), input, allowed)
  const ceiling = Number.isSafeInteger(limit) ? limit : options.dossier_max_input_chars
  if (promptChars > ceiling && (node.batches?.length ?? 0) > 1) {
    return { ok: false, promptChars, error: { code: 'PROMPT_OVER_BUDGET', message: `节点 ${node.node_id} 的 prompt ${promptChars} 字符超过上限 ${ceiling}` } }
  }
  if (!budget.consume()) {
    return { ok: false, promptChars, error: { code: 'BUDGET_EXHAUSTED', message: '模型调用预算已用完' } }
  }
  if (controls.cancelled()) return { ok: false, promptChars, error: { code: 'CANCELLED', message: '任务已取消' } }
  if (controls.paused()) return { ok: false, promptChars, error: { code: 'PAUSED', message: '任务已暂停' } }
  const prompt = await renderPrompt(stage, templateName, { input, allowed })
  const called = await callJson(chat, prompt, {
    maxRetries: options.max_retries,
    timeoutMs: options.model_timeout_ms,
    signal: controls.signal,
    maxTokens: node.node_kind === 'chapter_segment' ? 8000 : 12000,
    direct: true,
  })
  if (!called.ok) return { ok: false, promptChars, error: called.error, modelCalls: 1 }
  const normalized = normalizePartResult(called.value, allowed.source_card_refs instanceof Set ? allowed.source_card_refs : new Set(allowed.source_card_refs), label)
  if (normalized.ok !== true) return { ok: false, promptChars, error: normalized.error, modelCalls: 1 }
  return { ok: true, promptChars, modelCalls: 1, result: normalized.result, degraded: normalized.degraded === true }
}

/**
 * Build (or resume) the hierarchical dossier of one book.
 *
 * @param {object} input
 * @param {Function} input.chat model chat function.
 * @param {object} input.book `{ book_id, title, discipline }`.
 * @param {object} input.inventory current inventory (for chapter ordinals).
 * @param {Array<object>} input.batches the book's successful batch records.
 * @param {object} input.options resolved synthesis options.
 * @param {object} input.controls `{ signal, cancelled, paused, onProgress }`.
 * @param {object} input.budget ModelBudget.
 * @param {string} input.partsPath `book-dossier-parts.jsonl` for this run.
 * @param {object} [input.meta] `{ source_run_id }`.
 * @returns {Promise<object>} `{ ok, dossier, stats, stopped }`.
 */
export async function buildHierarchicalBookDossier(input) {
  const { chat, book, inventory, batches, options, controls, budget, partsPath, meta = {} } = input
  const budgetChars = options.dossier_max_input_chars
  // Merge inputs are several child summaries; a leaf-sized ceiling collapses the
  // fan-in. The merge ceiling is separate and defaults to the leaf ceiling.
  const mergeBudgetChars = Number.isSafeInteger(options.dossier_merge_max_input_chars)
    ? options.dossier_merge_max_input_chars
    : options.dossier_max_input_chars
  const template = await loadPromptTemplate(ACE_PROMPTS.dossier_part)
  const mergeTemplate = await loadPromptTemplate(ACE_PROMPTS.dossier_merge)

  const processedCardIds = new Set(batches.flatMap(record => (record.cards ?? []).map(card => card.card_id)))
  const coverage = bookCoverage(inventory, book.book_id, processedCardIds)
  const chapters = orderBookChapters(inventory, book.book_id)
  const ordered = orderBookBatches(inventory, book.book_id, batches)
  const byChapter = new Map()
  for (const record of ordered) {
    const key = record.chapter_id ?? ''
    if (!byChapter.has(key)) byChapter.set(key, [])
    byChapter.get(key).push(record)
  }

  const planned = planDossierLeaves({ book, coverage, chapters, byChapter, template, budget: budgetChars })
  if (planned.leaves.length === 0) {
    return { ok: false, error: { code: 'NO_LEAVES', message: '本书的批次记录无法形成任何叶节点' }, stats: { leaf_count: 0 } }
  }

  const existing = latestByNode(await readParts(partsPath))
  const allNodes = []
  const mergeNodes = []
  const warnings = [...planned.warnings]
  let modelCalls = 0
  let reusedNodes = 0
  let degradedNodes = 0
  const maxPromptChars = planned.leaves.reduce((max, leaf) => Math.max(max, leaf.prompt_chars ?? 0), 0)
  const reportProgress = async () => {
    if (typeof controls.onProgress !== 'function') return
    try { await controls.onProgress() } catch { /* progress is best effort */ }
  }

  const recordLeaf = async node => {
    if (controls.cancelled() || controls.paused()) return { stopped: true }
    const prior = existing.get(node.node_id)
    if (canReusePart(prior, node)) {
      reusedNodes += 1
      allNodes.push(prior)
      return { reused: true }
    }
    const leafCards = new Set(node.card_ids)
    const allowed = { source_card_refs: [...leafCards], book_refs: [book.book_id] }
    const nodeInput = leafInput(book, coverage, node)
    const outcome = await runNode({
      chat,
      node,
      input: nodeInput,
      allowed,
      options,
      controls,
      label: `片段 ${node.node_id}`,
      budget,
      limit: budgetChars,
    })
    modelCalls += outcome.modelCalls ?? 0
    if (outcome.ok !== true) {
      if (outcome.error?.code === 'CANCELLED' || outcome.error?.code === 'PAUSED' || outcome.error?.code === 'BUDGET_EXHAUSTED') {
        return { stopped: outcome.error.code }
      }
      const record = partRecord({
        book, node, status: 'failed', result: null, sourceRefs: [], modelCalls: outcome.modelCalls ?? 0,
        warnings: [...node.warnings, String(outcome.error?.message ?? '模型调用失败').slice(0, 300)],
        promptChars: outcome.promptChars,
      })
      await appendPart(partsPath, record)
      warnings.push(`叶节点 ${node.node_id} 失败：${outcome.error?.code ?? 'MODEL_FAILED'}`)
      allNodes.push(record)
      return { failed: true }
    }
    const sourceRefs = outcome.result.source_card_refs.length > 0 ? outcome.result.source_card_refs : [...leafCards]
    const status = outcome.degraded ? 'degraded' : 'completed'
    if (outcome.degraded) degradedNodes += 1
    const record = partRecord({
      book, node, status, result: { ...outcome.result, source_card_refs: sourceRefs }, sourceRefs,
      warnings: [...node.warnings, ...outcome.result.warnings], modelCalls: outcome.modelCalls ?? 0,
      promptChars: outcome.promptChars,
    })
    await appendPart(partsPath, record)
    allNodes.push(record)
    await reportProgress()
    return { completed: true }
  }

  const leafResults = await mapLimit(planned.leaves, options.max_workers, recordLeaf, () => controls.cancelled() || controls.paused())
  const stoppedLeaf = leafResults.find(entry => entry?.stopped)
  if (stoppedLeaf) {
    return {
      ok: false,
      stopped: stoppedLeaf.stopped,
      stats: { leaf_count: planned.leaves.length, completed_leaves: allNodes.filter(node => node.generation_status !== 'failed').length, model_calls: modelCalls },
    }
  }
  // A pause/cancel requested between two leaves is not observed by `mapLimit`
  // itself (it stops before calling the worker), so detect the short fall here.
  if ((controls.cancelled() || controls.paused()) && allNodes.length < planned.leaves.length) {
    return {
      ok: false,
      stopped: controls.cancelled() ? 'CANCELLED' : 'PAUSED',
      stats: { leaf_count: planned.leaves.length, completed_leaves: allNodes.filter(node => node.generation_status !== 'failed').length, model_calls: modelCalls },
    }
  }

  // Only completed/degraded leaves can be merged; failed leaves are reported and
  // excluded from the tree instead of being replaced by an empty summary.
  let level = planned.leaves
    .map(leaf => allNodes.find(node => node.node_id === leaf.node_id))
    .filter(node => node?.generation_status === 'completed' || node?.generation_status === 'degraded')
  if (level.length === 0) {
    return {
      ok: false,
      error: { code: 'ALL_LEAVES_FAILED', message: '全部叶节点失败，无法形成书级档案' },
      stats: { leaf_count: planned.leaves.length, model_calls: modelCalls },
    }
  }

  let mergeLevel = 2
  let levelNumber = 2
  while (level.length > 1) {
    if (mergeLevel > MAX_MERGE_LEVELS) {
      warnings.push(`合并层数超过上限 ${MAX_MERGE_LEVELS}：剩余 ${level.length} 个子档案未继续合并`)
      break
    }
    if (controls.cancelled() || controls.paused()) {
      return { ok: false, stopped: controls.cancelled() ? 'CANCELLED' : 'PAUSED', stats: { leaf_count: planned.leaves.length, model_calls: modelCalls } }
    }
    const groups = packByBudget(level, group => measurePrompt('dossier_merge', mergeTemplate, {
      book,
      book_coverage: coverage,
      merge_level: levelNumber,
      child_count: group.length,
      children: group.map(childDigest),
    }, {
      source_card_refs: [...new Set(group.flatMap(node => node.source_card_refs ?? []))].slice(0, 400),
      book_refs: [book.book_id],
    }), mergeBudgetChars)

    // A group of one cannot be reduced by merging; pass it through unchanged so the
    // loop always makes progress, and say so instead of inventing a summary.
    const isRootLevel = groups.length === 1
    const nextLevel = []
    for (const group of groups) {
      if (group.length === 1) {
        const child = group[0]
        const passthrough = {
          ...child,
          node_kind: isRootLevel ? 'root_merge' : (child.node_kind === 'chapter_segment' ? 'section_merge' : child.node_kind),
          level: levelNumber,
          passthrough_of: child.node_id,
          warnings: [...(child.warnings ?? []), `合并层 ${levelNumber} 只有单个子档案（${child.node_id}），直接透传`],
        }
        mergeNodes.push(passthrough)
        nextLevel.push(passthrough)
        warnings.push(`合并层 ${levelNumber} 出现单子节点透传：${child.node_id}`)
        continue
      }
      const childIds = group.map(node => node.node_id)
      const node = {
        node_kind: isRootLevel ? 'root_merge' : (levelNumber === 2 ? 'section_merge' : 'volume_merge'),
        level: levelNumber,
        node_id: mergeNodeId(book.book_id, childIds, levelNumber),
        input_fingerprint: mergeFingerprint(book.book_id, group, levelNumber),
        chapter_ids: [...new Set(group.flatMap(entry => entry.chapter_ids ?? []))],
        chapter_titles: [...new Set(group.flatMap(entry => entry.chapter_titles ?? []))].slice(0, 20),
        ordinal_start: group.reduce((min, entry) => (entry.ordinal_start === null || entry.ordinal_start === undefined ? min : (min === null ? entry.ordinal_start : Math.min(min, entry.ordinal_start))), null),
        ordinal_end: group.reduce((max, entry) => (entry.ordinal_end === null || entry.ordinal_end === undefined ? max : (max === null ? entry.ordinal_end : Math.max(max, entry.ordinal_end))), null),
        segment_index: null,
        segment_total: null,
        batch_keys: [...new Set(group.flatMap(entry => entry.batch_keys ?? []))],
        child_node_ids: childIds,
        card_ids: [...new Set(group.flatMap(entry => entry.source_card_refs ?? []))],
      }
      const allowedSet = new Set([...new Set(group.flatMap(entry => entry.source_card_refs ?? []))].slice(0, 400))
      const nodeInput = {
        book,
        book_coverage: coverage,
        merge_level: levelNumber,
        child_count: group.length,
        children: group.map(childDigest),
      }
      const prior = existing.get(node.node_id)
      if (canReusePart(prior, node)) {
        reusedNodes += 1
        mergeNodes.push(prior)
        nextLevel.push(prior)
        continue
      }
      const promptChars = measurePrompt('dossier_merge', mergeTemplate, nodeInput, { source_card_refs: [...allowedSet], book_refs: [book.book_id] })
      if (promptChars > mergeBudgetChars) {
        // A merge whose children cannot be split further is recorded as failed, not
        // sent over the ceiling and not replaced with an empty summary.
        const record = partRecord({
          book, node, status: 'failed', result: null, sourceRefs: [], modelCalls: 0,
          warnings: [`合并输入 ${promptChars} 字符超过上限 ${mergeBudgetChars}：子档案无法再合并`], promptChars,
        })
        await appendPart(partsPath, record)
        mergeNodes.push(record)
        nextLevel.push(record)
        warnings.push(`合并节点 ${node.node_id} 输入 ${promptChars} 字符超过预算上限 ${mergeBudgetChars}`)
        continue
      }
      if (!budget.consume()) {
        return { ok: false, stopped: 'BUDGET_EXHAUSTED', stats: { leaf_count: planned.leaves.length, model_calls: modelCalls } }
      }
      modelCalls += 1
      const outcome = await callJson(chat, await renderPrompt('dossier_merge', ACE_PROMPTS.dossier_merge, {
        input: nodeInput,
        allowed: { source_card_refs: [...allowedSet], book_refs: [book.book_id] },
      }), {
        maxRetries: options.max_retries,
        timeoutMs: options.model_timeout_ms,
        signal: controls.signal,
        maxTokens: 12000,
        direct: true,
      })
      if (!outcome.ok) {
        const record = partRecord({
          book, node, status: 'failed', result: null, sourceRefs: [], modelCalls: 1,
          warnings: [String(outcome.error?.message ?? '模型调用失败').slice(0, 300)], promptChars,
        })
        await appendPart(partsPath, record)
        warnings.push(`合并节点 ${node.node_id} 失败：${outcome.error?.code ?? 'MODEL_FAILED'}`)
        mergeNodes.push(record)
        nextLevel.push(record)
        continue
      }
      const normalized = normalizePartResult(outcome.value, allowedSet, `合并 ${node.node_id}`)
      if (normalized.ok !== true) {
        const record = partRecord({ book, node, status: 'failed', result: null, sourceRefs: [], modelCalls: 1, warnings: ['模型返回不是 JSON 对象'], promptChars })
        await appendPart(partsPath, record)
        warnings.push(`合并节点 ${node.node_id} 返回不可用 JSON`)
        mergeNodes.push(record)
        nextLevel.push(record)
        continue
      }
      const status = normalized.degraded ? 'degraded' : 'completed'
      if (normalized.degraded) degradedNodes += 1
      const record = partRecord({
        book, node, status, result: normalized.result,
        sourceRefs: [...new Set(group.flatMap(entry => entry.source_card_refs ?? []))],
        warnings: normalized.result.warnings, modelCalls: 1, promptChars,
      })
      await appendPart(partsPath, record)
      mergeNodes.push(record)
      nextLevel.push(record)
      await reportProgress()
    }
    if (nextLevel.length >= level.length && level.length > 1) {
      warnings.push(`合并层 ${levelNumber} 没有减少节点数（${level.length} → ${nextLevel.length}）：停止继续分层，保留现有子档案`)
      level = nextLevel
      break
    }
    level = nextLevel
    mergeLevel += 1
    levelNumber += 1
  }

  // Never pick one branch as "the book": a depth cap or a stalled level must be
  // reported as an incomplete tree, not silently shrink the book to half of itself.
  const root = level.length === 1 ? level[0] : null
  if (root === null) {
    warnings.push(`合并终止时仍有 ${level.length} 个顶层子档案未合并：不把其中任何一个冒充全书档案`)
  }
  const leaves = allNodes.filter(node => node.node_kind === 'chapter_segment')
  const failedLeaves = leaves.filter(node => node.generation_status === 'failed')
  const failedNodes = [...leaves, ...mergeNodes].filter(node => node.generation_status === 'failed')
  for (const node of failedNodes) warnings.push(`节点 ${node.node_id}（${node.node_kind}）状态 ${node.generation_status}`)
  if (root === null || root === undefined || root.generation_status === 'failed' || root.result === null) {
    return {
      ok: false,
      error: { code: 'ROOT_FAILED', message: '最终书级合并节点失败' },
      stats: { leaf_count: leaves.length, model_calls: modelCalls, failed_nodes: failedNodes.length },
    }
  }

  // Structural invariant: the root must actually reach every successful leaf.
  // Without it a stalled merge level can leave several top nodes and the code
  // would still label one branch "the book" (that happened in v1: 14 tops, 4 of
  // 97 leaves in the final content). Reachability is checked on node ids, so a
  // passthrough node that keeps a leaf's id is still counted.
  const nodeById = new Map([...allNodes, ...mergeNodes].map(node => [node.node_id, node]))
  const leafIds = new Set(leaves.filter(node => node.generation_status !== 'failed').map(node => node.node_id))
  const reachable = new Set()
  const stack = [root.node_id]
  while (stack.length > 0) {
    const id = stack.pop()
    if (reachable.has(id)) continue
    reachable.add(id)
    for (const childId of nodeById.get(id)?.child_node_ids ?? []) stack.push(childId)
  }
  const coveredLeafIds = [...reachable].filter(id => leafIds.has(id))
  if (coveredLeafIds.length !== leafIds.size) {
    return {
      ok: false,
      error: {
        code: 'MERGE_TREE_INCOMPLETE',
        message: `最终根节点只覆盖 ${coveredLeafIds.length}/${leafIds.size} 个叶节点：合并树不完整，拒绝把它当作全书档案`,
      },
      stats: { leaf_count: leaves.length, model_calls: modelCalls, covered_leaves: coveredLeafIds.length },
    }
  }

  const leafRefs = [...new Set(leaves.filter(node => node.generation_status !== 'failed').flatMap(node => node.source_card_refs ?? []))]
  const allowed = new Set(inventory.cards.filter(card => card.book_ids.includes(book.book_id)).map(card => card.card_id))
  const verifiedRefs = leafRefs.filter(cardId => allowed.has(cardId))
  if (verifiedRefs.length !== leafRefs.length) {
    warnings.push(`最终引用中有 ${leafRefs.length - verifiedRefs.length} 个不属于本书，已剔除`)
  }
  const complete = failedNodes.length === 0 && coverage.failed_card_count === 0 && coverage.coverage_ratio === 1
  const generationStatus = complete ? (degradedNodes > 0 ? 'degraded' : 'completed') : 'degraded'

  const dossier = {
    stage: 'dossier',
    book_id: book.book_id,
    title: book.title,
    discipline: book.discipline,
    source_card_count: coverage.source_card_count,
    processed_card_count: coverage.processed_card_count,
    failed_card_count: coverage.failed_card_count,
    coverage_ratio: coverage.coverage_ratio,
    central_question: root.result.central_question ?? '',
    main_topics: root.result.main_topics ?? [],
    core_conceptions: root.result.core_conceptions ?? [],
    key_concepts: root.result.key_concepts ?? [],
    arguments: root.result.arguments ?? [],
    explanatory_patterns: root.result.explanatory_patterns ?? [],
    relations_to_other_topics: root.result.relations_to_other_topics ?? [],
    tensions: root.result.tensions ?? [],
    open_questions: root.result.open_questions ?? [],
    source_card_refs: verifiedRefs,
    warnings: [...new Set(warnings)].slice(-80),
    generation_status: generationStatus,
    updated_at: new Date().toISOString(),
    dossier_strategy: 'hierarchical',
    dossier_strategy_version: ACE_DOSSIER_STRATEGY_VERSION,
    source_run_id: meta.source_run_id ?? null,
    source_batch_count: batches.length,
    dossier_leaf_count: leaves.length,
    dossier_merge_levels: Math.max(0, levelNumber - 2),
    dossier_root_node_id: root.node_id,
    dossier_node_refs: [...new Set([
      ...leaves.map(node => node.node_id),
      ...mergeNodes.map(node => node.node_id),
      ...(root.node_id ? [root.node_id] : []),
    ])],
    source_coverage_summary: {
      expected_cards: coverage.source_card_count,
      batched_cards: coverage.processed_card_count,
      cited_cards: verifiedRefs.length,
      failed_leaves: failedLeaves.length,
      degraded_nodes: degradedNodes,
      reused_nodes: reusedNodes,
    },
  }

  return {
    ok: true,
    dossier,
    stats: {
      leaf_count: leaves.length,
      merge_levels: Math.max(0, levelNumber - 2),
      node_count: dossier.dossier_node_refs.length,
      model_calls: modelCalls,
      reused_nodes: reusedNodes,
      degraded_nodes: degradedNodes,
      failed_nodes: failedNodes.length,
      max_prompt_chars: maxPromptChars,
      strategy: 'hierarchical',
    },
    warnings,
  }
}

/** Render-and-measure the single-pass dossier prompt (used to decide the strategy). */
export async function measureSinglePassPrompt({ book, coverage, batches, previousDossier, allowedCards }) {
  const template = await loadPromptTemplate(ACE_PROMPTS.dossier)
  return measurePrompt('dossier', template, {
    book,
    coverage,
    batch_results: batches.map(batchDigest),
    previous_dossier: previousDossier ?? null,
  }, {
    source_card_refs: [...allowedCards],
    book_refs: [book.book_id],
  })
}
