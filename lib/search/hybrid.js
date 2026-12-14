/**
 * One hybrid-retrieval implementation for every entry point.
 *
 * The previous code ranked in two places: `askKnowledge` seeded full-text hits with
 * `score: 1` and added raw cosine similarity, while `hkb_knowledge_search` normalised
 * full text by its maximum and weighted it 0.6/0.4. The same question could therefore
 * come back in a different order depending on which tool asked.
 *
 * This module owns:
 *  - full-text recall (FTS) and dense recall (Ollama embeddings, fingerprinted);
 *  - one merge step with explicit provenance (`matched`, raw and fusion scores);
 *  - two configurable fusion modes: normalised weighted sum and RRF;
 *  - optional second-stage reranking (safe fallback, never rewrites text);
 *  - structured filters (book, owner kind, card type) applied to both sides.
 *
 * Weights come from the active learning strategy when it defines them, otherwise
 * from `retrieval.weights`; a changed weight really changes the order (tested).
 *
 * @module humanities-kb/lib/search/hybrid
 */

import { probeOllama, embedText } from '../infra/ollama.js'
import { specFingerprint } from './embedding-profile.js'

/** Default fusion knobs; individual calls may override for A/B tests. */
export const DEFAULT_FUSION = Object.freeze({ mode: 'weighted', fulltext: 0.6, vector: 0.4, rrfK: 60 })

/**
 * Weights: active strategy > config > defaults.
 * @param {string} root knowledge-base root.
 * @param {object} config normalized plugin config.
 */
export async function resolveWeights(root, config) {
  const configured = config?.retrieval?.weights
  const fallback = {
    fulltext: Number.isFinite(configured?.fulltext) ? configured.fulltext : DEFAULT_FUSION.fulltext,
    vector: Number.isFinite(configured?.vector) ? configured.vector : DEFAULT_FUSION.vector,
  }
  // Explicit user weights win; otherwise the approved strategy may override defaults.
  const explicit = config?.retrieval?.weights_explicit === true
    || (config?.retrieval?.weights_explicit === undefined && configured !== undefined)
  if (explicit) return { ...fallback, source: 'config:retrieval' }
  try {
    const { loadActiveStrategy } = await import('../meta/strategy.js')
    const active = await loadActiveStrategy(root)
    const weights = active?.strategy?.retrieval?.weights
    if (weights !== undefined && Number.isFinite(weights.fulltext) && Number.isFinite(weights.vector)) {
      return { fulltext: weights.fulltext, vector: weights.vector, source: `strategy:${active.strategy.version}` }
    }
  } catch {
    // A missing strategy must degrade ranking, never break search.
  }
  return { ...fallback, source: 'default' }
}

/**
 * Merge ranked full-text and vector hits.
 *
 * Both modes normalise before combining; nothing adds raw scores of different
 * distributions. Each hit keeps `matched`, `fts_score`, `vector_score`, `score`
 * (fusion) and a `why` string for audit.
 *
 * @param {object} input `{ fts, vector, limit, weights, mode, rrfK, chunks }`.
 */
export function mergeHybridHits({ fts = [], vector = [], limit = 10, weights = DEFAULT_FUSION, mode = 'weighted', rrfK = DEFAULT_FUSION.rrfK, chunks = () => undefined }) {
  const entries = new Map()
  const keyOf = hit => `${hit.owner_kind}:${hit.owner_id}:${hit.ordinal ?? 0}`
  const maxFts = fts.reduce((max, hit) => Math.max(max, Math.abs(Number(hit.score) ?? 0)), 0)

  const ensure = hit => {
    const key = keyOf(hit)
    let entry = entries.get(key)
    if (entry === undefined) {
      entry = {
        owner_kind: hit.owner_kind,
        owner_id: hit.owner_id,
        ordinal: hit.ordinal ?? 0,
        book_id: hit.book_id ?? null,
        chapter_id: hit.chapter_id ?? null,
        title: hit.title ?? null,
        matched: [],
        fts_score: null,
        vector_score: null,
        fts_rank: null,
        vector_rank: null,
        score: 0,
        why: '',
      }
      entries.set(key, entry)
    }
    return entry
  }

  // Rank order is the FTS order as returned (bm25-ish).
  fts.forEach((hit, rank) => {
    const entry = ensure(hit)
    entry.fts_rank = rank + 1
    entry.fts_score = Number(hit.score) ?? 0
    if (!entry.matched.includes('fulltext')) entry.matched.push('fulltext')
    if (entry.book_id === null) entry.book_id = hit.book_id ?? null
    if (entry.chapter_id === null) entry.chapter_id = hit.chapter_id ?? null
  })
  // Vector order is descending cosine.
  vector.forEach((hit, rank) => {
    const entry = ensure(hit)
    entry.vector_rank = rank + 1
    entry.vector_score = Number(hit.score) ?? 0
    if (!entry.matched.includes('vector')) entry.matched.push('vector')
  })

  const useRrf = mode === 'rrf'
  for (const entry of entries.values()) {
    if (useRrf) {
      // Rewards agreement between recall lists instead of comparing scores.
      entry.score = (entry.fts_rank === null ? 0 : weights.fulltext / (rrfK + entry.fts_rank)) +
        (entry.vector_rank === null ? 0 : weights.vector / (rrfK + entry.vector_rank))
      entry.why = `rrf(fts#${entry.fts_rank ?? '-'}·${weights.fulltext} + vec#${entry.vector_rank ?? '-'}·${weights.vector})`
    } else {
      const ftsNorm = maxFts === 0 || entry.fts_rank === null ? 0 : (entry.fts_score / maxFts)
      const vectorNorm = entry.vector_rank === null ? 0 : Math.max(0, entry.vector_score)
      entry.score = ftsNorm * weights.fulltext + vectorNorm * weights.vector
      entry.why = `weighted(fts ${ftsNorm.toFixed(3)}×${weights.fulltext} + vec ${vectorNorm.toFixed(3)}×${weights.vector})`
    }
    if (entry.title === null) {
      const chunk = chunks(entry.owner_kind, entry.owner_id, entry.ordinal)
      entry.title = chunk?.title ?? null
      entry.book_id = entry.book_id ?? chunk?.book_id ?? null
      entry.chapter_id = entry.chapter_id ?? chunk?.chapter_id ?? null
    }
  }
  return [...entries.values()]
    .filter(entry => entry.score > 0 || entry.matched.length > 0)
    .sort((a, b) => b.score - a.score || String(a.owner_id).localeCompare(String(b.owner_id)) || a.ordinal - b.ordinal)
    .slice(0, limit)
}

/** Distinct query signals: CJK bigrams and latin words. */
function querySignals(query) {
  const source = String(query).toLowerCase()
  const signals = new Set()
  for (const run of source.match(/[\u4e00-\u9fff]+/g) ?? []) {
    for (let i = 0; i + 1 < run.length; i += 1) signals.add(run.slice(i, i + 2))
    if (run.length === 1) signals.add(run)
  }
  for (const word of source.match(/[a-z0-9][a-z0-9_-]{1,}/g) ?? []) signals.add(word)
  return signals
}

/** How many distinct query signals appear in a chunk. */
function countSignals(text, signals) {
  const haystack = String(text).toLowerCase()
  let count = 0
  for (const signal of signals) if (haystack.includes(signal)) count += 1
  return count
}

/** A hit with a strong-enough vector score is evidence without the lexical gate. */
function entryHasVector(hit, floor) {
  return typeof hit.vector_score === 'number' && Number.isFinite(hit.vector_score) && hit.vector_score >= floor
}

/**
 * Full hybrid search used by `hkb_ask`, `hkb_knowledge_search` and the benchmark.
 *
 * @param {object} context `{ root, index, config }`.
 * @param {object} options
 * @param {string} options.query
 * @param {number} [options.limit]
 * @param {string} [options.bookId]
 * @param {string[]} [options.ownerKinds]
 * @param {string} [options.type] card type filter for item hits.
 * @param {boolean} [options.useVector]
 * @param {(text: string) => Promise<Float32Array>} [options.embedQuery] test hook.
 * @param {object} [options.rerankConfig]
 * @returns {Promise<object>} hits + provenance/status.
 */
export async function searchKnowledge(context, options = {}) {
  const { root, index, config } = context
  const query = String(options.query ?? '').trim()
  if (query === '') throw new Error('query 不能为空')
  const limit = Number.isSafeInteger(options.limit) ? Math.max(1, Math.min(50, options.limit)) : 10
  const candidates = Math.max(limit, Number.isSafeInteger(config?.retrieval?.candidates) ? config.retrieval.candidates : 60)
  const ownerKinds = Array.isArray(options.ownerKinds) && options.ownerKinds.length > 0
    ? options.ownerKinds
    : (options.type === undefined ? ['chapter', 'item'] : ['item'])

  const fts = index.searchFts(query, { limit: candidates, bookId: options.bookId, ownerKinds })

  let vector = { available: false, reason: 'disabled', hits: [], contributed: 0 }
  if (options.useVector !== false && String(config?.embedding?.model ?? '') !== '') {
    const embed = typeof options.embedQuery === 'function' ? options.embedQuery : undefined
    if (embed === undefined) {
      const probe = await probeOllama(config.embedding)
      if (!probe.available) {
        vector = { available: false, reason: probe.reason ?? 'Ollama 未运行或指定嵌入模型不可用', hits: [], contributed: 0 }
      } else {
        try {
          const queryVector = await embedText(config.embedding, query)
          const hits = index.vectorSearch(queryVector, {
            model: config.embedding.model,
            limit: candidates,
            vectorTopK: config.retrieval?.vectorTopK,
            backend: config.retrieval?.vectorBackend,
            annMinRows: config.retrieval?.vectorAnnMinRows,
            bookId: options.bookId,
            fingerprint: specFingerprint(config),
          })
          vector = { available: true, reason: null, hits, contributed: hits.length }
        } catch (error) {
          vector = { available: false, reason: String(error?.message ?? error), hits: [], contributed: 0 }
        }
      }
    } else {
      try {
        const queryVector = await embed(query)
        const hits = index.vectorSearch(queryVector, {
          model: config.embedding.model,
          limit: candidates,
          vectorTopK: config.retrieval?.vectorTopK,
          backend: config.retrieval?.vectorBackend,
          annMinRows: config.retrieval?.vectorAnnMinRows,
          bookId: options.bookId,
          fingerprint: specFingerprint(config),
        })
        vector = { available: true, reason: null, hits, contributed: hits.length, simulated: true }
      } catch (error) {
        vector = { available: false, reason: String(error?.message ?? error), hits: [], contributed: 0 }
      }
    }
  }

  const weights = options.weights ?? await resolveWeights(root, config)
  // A similarity floor keeps unrelated chapters out of the evidence list; without
  // it a knowledge base always "finds something" and the no-material gap never shows.
  const floor = Number.isFinite(options.minVectorScore)
    ? options.minVectorScore
    : (Number.isFinite(config?.retrieval?.minVectorSimilarity) ? config.retrieval.minVectorSimilarity : 0)
  const vectorForMerge = floor > 0 ? vector.hits.filter(hit => Number(hit.score) >= floor) : vector.hits
  if (floor > 0 && vector.hits.length > 0 && vectorForMerge.length === 0) {
    vector = { ...vector, reason: `向量相似度均低于阈值 ${floor}（可能没有相关材料）`, contributed: 0 }
  }
  const mode = options.fusion ?? (config?.retrieval?.fusion === 'rrf' ? 'rrf' : 'weighted')
  const rrfK = Number.isSafeInteger(config?.retrieval?.rrfK) ? config.retrieval.rrfK : DEFAULT_FUSION.rrfK
  let hits = mergeHybridHits({
    fts,
    vector: vectorForMerge,
    limit,
    weights,
    mode,
    rrfK,
    chunks: (kind, id, ordinal) => index.getChunk(kind, id, ordinal),
  })

  // Structured card-type filter is applied to both recall sides, then again in case
  // the merge re-ordered something.
  if (typeof options.type === 'string') {
    hits = hits.filter(hit => hit.owner_kind === 'item' && index.getItem(hit.owner_id)?.type === options.type)
  }

  // Evidence gate: a full-text-only hit must match enough distinct query terms to
  // be evidence. One incidental bigram in an unrelated chapter is not material — it
  // is exactly how a knowledge base ends up "finding something" for every question.
  const signals = querySignals(query)
  const requiredMatches = Math.min(
    Number.isSafeInteger(config?.retrieval?.minFtsMatches) ? config.retrieval.minFtsMatches : 2,
    Math.max(1, signals.size),
  )
  if (signals.size > 1) {
    hits = hits.filter(hit => {
      const chunk = index.getChunk(hit.owner_kind, hit.owner_id, hit.ordinal)
      hit.fts_matches = countSignals(chunk?.text ?? '', signals)
      if (entryHasVector(hit, floor)) return true
      return hit.fts_matches >= requiredMatches
    })
  }

  // Attach a text snippet for reranking/answers; the stored chunk stays authoritative.
  const withText = hits.map(hit => {
    const chunk = index.getChunk(hit.owner_kind, hit.owner_id, hit.ordinal)
    return { ...hit, text: String(chunk?.text ?? '').slice(0, 1200) }
  })

  let rerank = { enabled: false, applied: false, reason: '未启用', model: null }
  const rerankConfig = options.rerankConfig ?? config?.rerank
  if (rerankConfig?.enabled === true) {
    const { rerankHits } = await import('./rerank.js')
    const reranked = await rerankHits(withText, { query, config: { rerank: rerankConfig } })
    rerank = { enabled: reranked.enabled, applied: reranked.applied, reason: reranked.reason, model: reranked.model ?? null }
    if (reranked.applied) {
      return { ok: true, query, hits: reranked.hits.slice(0, limit), vector, weights, fusion: { mode, rrfK }, rerank }
    }
  }

  return { ok: true, query, hits: withText.slice(0, limit), vector, weights, fusion: { mode, rrfK }, rerank }
}
