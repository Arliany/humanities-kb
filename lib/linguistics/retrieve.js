/**
 * Recall linguistic annotations **through the existing hybrid search**.
 *
 * This module makes no index of its own and never scans the knowledge root. It
 * asks `search/hybrid.js` for candidate cards (full text + vector when available),
 * then reads only those cards and parses their annotation blocks. A similarity
 * score is reported as a **retrieval reason**, never translated into a semantic
 * relation.
 *
 * @module humanities-kb/lib/linguistics/retrieve
 */

import { getCard } from '../knowledge/store.js'
import { searchKnowledge } from '../search/hybrid.js'
import { tokenize } from '../search/tokenize.js'
import {
  KNOWLEDGE_KINDS,
  MECHANISMS,
  UNIT_TYPES,
  parseLinguisticAnnotations,
} from './annotation.js'
import { mapLinguisticAnalysisToSchemaLayers } from './map-schema.js'

/** Card types that may carry a linguistics annotation. */
export const ANNOTATABLE_CARD_TYPES = Object.freeze(['concept', 'argument', 'close_reading', 'chapter_note', 'book_overview'])

/** Clamp a requested candidate limit. */
function clampLimit(value) {
  if (!Number.isSafeInteger(value)) return 6
  return Math.max(1, Math.min(20, value))
}

/** True when a value is a non-empty string. */
function text(value) {
  return typeof value === 'string' && value.trim() !== ''
}

/** Keep the stored unit shape while making the payload tool-friendly. */
function compactUnit(unit) {
  return {
    unit_id: unit.unit_id ?? null,
    unit_type: unit.unit_type ?? null,
    mechanism: unit.mechanism ?? 'undetermined',
    knowledge_kind: unit.knowledge_kind ?? null,
    support_status: unit.support_status ?? 'undetermined',
    confidence_label: unit.confidence_label ?? null,
    analysis_origin: unit.analysis_origin ?? null,
    expression: unit.expression ?? '',
    language: unit.language ?? null,
    context_summary: unit.context_summary ?? null,
    basic_sense: unit.basic_sense ?? null,
    contextual_sense: unit.contextual_sense ?? null,
    source_domain: unit.source_domain ?? null,
    target_domain: unit.target_domain ?? null,
    mapping_pairs: Array.isArray(unit.mapping_pairs) ? unit.mapping_pairs : [],
    inferences: Array.isArray(unit.inferences) ? unit.inferences : [],
    non_projected_features: Array.isArray(unit.non_projected_features) ? unit.non_projected_features : [],
    context_conditions: Array.isArray(unit.context_conditions) ? unit.context_conditions : [],
    alternative_analyses: Array.isArray(unit.alternative_analyses) ? unit.alternative_analyses : [],
    limitations: Array.isArray(unit.limitations) ? unit.limitations : [],
    theory_refs: Array.isArray(unit.theory_refs) ? unit.theory_refs : [],
    evidence_refs: Array.isArray(unit.evidence_refs) ? unit.evidence_refs : [],
  }
}

/** How many query tokens a unit's own text contains. */
function unitTermHits(unit, queryTokens) {
  if (queryTokens.size === 0) return 0
  const haystack = new Set(tokenize([
    unit.expression,
    unit.contextual_sense,
    unit.context_summary,
    unit.source_domain,
    unit.target_domain,
  ].filter(Boolean).join(' ')))
  let hits = 0
  for (const token of queryTokens) if (haystack.has(token)) hits += 1
  return hits
}

/**
 * Recall candidate annotated cards for one question.
 *
 * @param {object} context `{ root, index, config }`.
 * @param {object} options
 * @param {string} options.question query text.
 * @param {number} [options.limit] max cards (1–20, default 6).
 * @param {string} [options.unit_type] filter one `UNIT_TYPES` value.
 * @param {string} [options.mechanism] filter one `MECHANISMS` value.
 * @param {string} [options.knowledge_kind] filter one `KNOWLEDGE_KINDS` value.
 * @param {boolean} [options.useVector] default true; degrades when unavailable.
 * @param {string[]} [options.excludeItemIds] ids already present elsewhere.
 * @returns {Promise<object>} candidates with retrieval provenance; never throws for
 *   a parsing problem inside one card.
 */
export async function recallLinguisticCandidates(context, options = {}) {
  const question = String(options.question ?? '').trim()
  if (question === '') {
    return { ok: false, code: 'BAD_ARGUMENT', message: 'question 不能为空', candidates: [] }
  }
  const limit = clampLimit(options.limit)
  if (options.unit_type !== undefined && !UNIT_TYPES.includes(options.unit_type)) {
    return { ok: false, code: 'BAD_ARGUMENT', message: `未知 unit_type：${options.unit_type}`, allowed: UNIT_TYPES, candidates: [] }
  }
  if (options.mechanism !== undefined && !MECHANISMS.includes(options.mechanism)) {
    return { ok: false, code: 'BAD_ARGUMENT', message: `未知 mechanism：${options.mechanism}`, allowed: MECHANISMS, candidates: [] }
  }
  if (options.knowledge_kind !== undefined && !KNOWLEDGE_KINDS.includes(options.knowledge_kind)) {
    return { ok: false, code: 'BAD_ARGUMENT', message: `未知 knowledge_kind：${options.knowledge_kind}`, allowed: KNOWLEDGE_KINDS, candidates: [] }
  }
  const excluded = new Set(Array.isArray(options.excludeItemIds) ? options.excludeItemIds.map(String) : [])
  const queryTokens = new Set(tokenize(question))
  let search
  try {
    search = await searchKnowledge(context, {
      query: question,
      // Card-level candidates first; a card can hold several units.
      limit: Math.max(limit * 3, limit),
      ownerKinds: ['item'],
      useVector: options.useVector !== false,
    })
  } catch (error) {
    return {
      ok: false,
      degraded: true,
      code: 'LINGUISTICS_RETRIEVAL_UNAVAILABLE',
      message: `语言学候选召回不可用：${String(error?.message ?? error).slice(0, 180)}`,
      candidates: [],
    }
  }
  const candidates = []
  const skipped = { no_annotation: 0, filtered_out: 0, not_card: 0, unreadable: 0 }
  for (const hit of search.hits ?? []) {
    if (candidates.length >= limit) break
    if (hit.owner_kind !== 'item') {
      skipped.not_card += 1
      continue
    }
    const itemId = String(hit.owner_id ?? '')
    if (itemId === '' || excluded.has(itemId)) continue
    const item = context.index?.getItem?.(itemId)
    if (item === undefined || item === null) {
      skipped.not_card += 1
      continue
    }
    if (!ANNOTATABLE_CARD_TYPES.includes(item.type)) {
      skipped.not_card += 1
      continue
    }
    let card
    try {
      card = await getCard(context, itemId)
    } catch {
      skipped.unreadable += 1
      continue
    }
    const parsed = parseLinguisticAnnotations(card.body)
    if (!parsed.present) {
      skipped.no_annotation += 1
      continue
    }
    const units = parsed.units.filter(unit => (
      (options.unit_type === undefined || unit.unit_type === options.unit_type)
      && (options.mechanism === undefined || unit.mechanism === options.mechanism)
      && (options.knowledge_kind === undefined || unit.knowledge_kind === options.knowledge_kind)
    ))
    if (units.length === 0) {
      skipped.filtered_out += 1
      continue
    }
    const compact = units.map(unit => {
      const base = compactUnit(unit)
      base.recall_unit_term_hits = unitTermHits(unit, queryTokens)
      return base
    })
    candidates.push({
      item_id: itemId,
      title: item.title ?? card.meta?.title ?? null,
      card_type: item.type,
      book_ids: Array.isArray(item.book_ids) ? item.book_ids : [],
      chapter_ids: Array.isArray(item.chapter_ids) ? item.chapter_ids : [],
      review_status: item.review_status ?? null,
      confidence: item.confidence ?? null,
      recall: {
        score: Number.isFinite(hit.score) ? Math.round(hit.score * 1000) / 1000 : null,
        matched: hit.matched ?? [],
        fts_score: hit.fts_score ?? null,
        vector_score: hit.vector_score ?? null,
        why: hit.why ?? null,
        unit_term_hits: compact.reduce((sum, unit) => sum + unit.recall_unit_term_hits, 0),
      },
      annotation: {
        schema_version: parsed.annotations?.schema_version ?? null,
        unit_count: units.length,
        warnings: parsed.warnings,
      },
      schema_layer_hint: mapLinguisticAnalysisToSchemaLayers({ units }),
      units: compact,
    })
  }
  return {
    ok: true,
    query: question,
    candidates,
    count: candidates.length,
    scanned_hits: (search.hits ?? []).length,
    skipped,
    vector: { available: search.vector?.available === true, reason: search.vector?.reason ?? null, contributed: search.vector?.contributed ?? 0 },
    weights: search.weights ?? null,
    fusion: search.fusion ?? null,
    candidate_policy: '全文/向量相似度只用于召回候选；隐喻映射、同义、因果与谱系关系必须由语言学分析另行判定并保留证据，不得由分数自动生成',
    gap: candidates.length === 0
      ? '没有卡片携带符合过滤条件的语言学注释：先按协议学习并在卡片正文写入注释区块，或去掉过滤条件'
      : null,
  }
}

/** Expose the enums a tool schema can quote. */
export const LINGUISTIC_FILTERS = Object.freeze({
  unit_types: UNIT_TYPES,
  mechanisms: MECHANISMS,
  knowledge_kinds: KNOWLEDGE_KINDS,
})
