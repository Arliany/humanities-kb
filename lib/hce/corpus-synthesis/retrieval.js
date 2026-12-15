/**
 * Lightweight retrieval over the overall-conception workspace.
 *
 * `hkb_ask` must be able to use the workspace without loading it into every
 * question's context. This module scores the current conceptions against the
 * question and returns only the few that actually match; a missing or corrupt
 * workspace yields `available:false` so the caller keeps its old behaviour.
 *
 * Generic question words ("如何 / 解释 / 关系 / 影响 …") carry almost no topical
 * signal. Matching on them used to pull unrelated working conceptions into the
 * answer prompt. Content tokens are filtered, weighted by field (title/keywords
 * outrank statement/explanation) and by rarity across the workspace, and a
 * conception must clear a minimum effective-hit and topic-relevance gate before
 * it can enter the answer context. Rejected candidates stay visible in
 * `diagnostics` for inspection, never as prompt material.
 *
 * @module humanities-kb/lib/hce/corpus-synthesis/retrieval
 */

import { readWorkspaceSafe } from './workspace-store.js'
import { tokens } from '../../knowledge/tokenize.js'
import { GENERIC_TOKENS, isContentToken, extractContentTokens } from '../../knowledge/content-tokens.js'

export { GENERIC_TOKENS, isContentToken, extractContentTokens }

/** CJK bigrams + latin words (same shape as the knowledge-answer tokenizer). */
export function extractTokens(text) {
  return tokens(text)
}

/** Text of one conception used for matching (kept for compatibility/diagnostics). */
function conceptionText(conception) {
  return [
    conception?.title,
    conception?.statement,
    conception?.explanation,
    ...(Array.isArray(conception?.keywords) ? conception.keywords : []),
  ].filter(Boolean).join(' ')
}

/** Weighted fields of one conception: title and keywords carry the topic. */
function conceptionFields(conception) {
  const keywords = Array.isArray(conception?.keywords) ? conception.keywords.join(' ') : ''
  return [
    { field: 'title', weight: 3, text: String(conception?.title ?? '') },
    { field: 'keywords', weight: 2.5, text: keywords },
    { field: 'statement', weight: 1.2, text: String(conception?.statement ?? '') },
    { field: 'explanation', weight: 0.8, text: String(conception?.explanation ?? '') },
  ].filter(entry => entry.text.trim() !== '')
}

/**
 * Score one conception against a question token set.
 *
 * `options.tokenWeights` may carry rarity weights (lower for tokens shared by
 * many conceptions); absent that, every content token has weight 1.
 *
 * @returns {{score: number, hits: string[], field_hits: string[], topical: boolean}}
 */
export function scoreConception(questionTokens, conception, options = {}) {
  const all = questionTokens instanceof Set ? questionTokens : new Set(questionTokens)
  const effective = [...all].filter(isContentToken)
  if (effective.length === 0) return { score: 0, hits: [], field_hits: [], topical: false }
  const querySet = new Set(effective)
  const weights = options?.tokenWeights instanceof Map ? options.tokenWeights : null
  const tokenBest = new Map()
  const fields = new Set()
  for (const entry of conceptionFields(conception)) {
    for (const token of new Set(extractContentTokens(entry.text))) {
      if (!querySet.has(token)) continue
      const rarity = weights === null ? 1 : Math.max(0.2, weights.get(token) ?? 1)
      const weight = entry.weight * rarity
      tokenBest.set(token, Math.max(tokenBest.get(token) ?? 0, weight))
      fields.add(entry.field)
    }
  }
  if (tokenBest.size === 0) return { score: 0, hits: [], field_hits: [], topical: false }
  const sum = [...tokenBest.values()].reduce((total, value) => total + value, 0)
  const score = sum / Math.sqrt(effective.length + 1)
  const hits = [...tokenBest.keys()]
  const fieldHits = [...fields]
  // Topic relevance: at least one hit in the title/keywords, or a broad set of
  // distinct content hits. A couple of incidental statement bigrams is not enough.
  const topical = fieldHits.includes('title') || fieldHits.includes('keywords') || hits.length >= 3
  return { score: Math.round(score * 1000) / 1000, hits, field_hits: fieldHits, topical }
}

/** Inverse-document-frequency style token weights over the current workspace. */
function buildTokenWeights(conceptions) {
  const df = new Map()
  for (const conception of conceptions) {
    for (const token of new Set(extractContentTokens(conceptionText(conception)))) {
      df.set(token, (df.get(token) ?? 0) + 1)
    }
  }
  const n = Math.max(1, conceptions.length)
  const weights = new Map()
  for (const [token, count] of df) {
    // Shared tokens are discounted but never zeroed; unique tokens get ~1.0.
    const idf = Math.log((n + 1) / (count + 1)) / Math.log(n + 1)
    weights.set(token, Math.round((0.35 + 0.65 * idf) * 1000) / 1000)
  }
  return weights
}

/**
 * Retrieve the most relevant current conceptions for a question.
 *
 * @param {string} root knowledge-base root.
 * @param {string} question user question.
 * @param {object} [options] `{ limit, minScore, minimumHits }` (limit default 4, max 5).
 * @returns {Promise<object>} `{ available, reason, version, items, updated_at, diagnostics }`.
 */
export async function retrieveConceptions(root, question, options = {}) {
  const safe = await readWorkspaceSafe(root)
  if (safe.available !== true) {
    return { available: false, reason: safe.reason, version: null, updated_at: null, items: [], diagnostics: null }
  }
  const current = safe.current ?? {}
  const limit = Number.isSafeInteger(options.limit) ? Math.max(0, Math.min(5, options.limit)) : 4
  const questionTokens = new Set(extractTokens(question))
  const effectiveTokens = [...questionTokens].filter(isContentToken)
  const working = (current.conceptions ?? []).filter(conception => conception?.status !== 'archived')
  const tokenWeights = buildTokenWeights(working)
  const minimumHits = Number.isSafeInteger(options.minimumHits)
    ? Math.max(1, options.minimumHits)
    : (effectiveTokens.length >= 4 ? 2 : 1)
  const minScore = Number.isFinite(options.minScore) ? options.minScore : 0.25

  const scored = working
    .map(conception => ({ conception, ...scoreConception(questionTokens, conception, { tokenWeights }) }))
    .sort((a, b) => b.score - a.score || b.hits.length - a.hits.length)
  const rejected = scored
    .filter(entry => !(
      effectiveTokens.length > 0
      && entry.hits.length >= minimumHits
      && entry.topical === true
      && entry.score >= minScore
    ))
    .map(entry => ({
      conception_id: entry.conception.conception_id ?? null,
      title: entry.conception.title ?? null,
      score: entry.score,
      hits: entry.hits.slice(0, 6),
      field_hits: entry.field_hits,
      reason: effectiveTokens.length === 0
        ? 'no_effective_query_tokens'
        : entry.hits.length < minimumHits
          ? 'below_minimum_hits'
          : entry.topical !== true
            ? 'no_topic_field_hit'
            : 'below_min_score',
    }))
  const selected = scored
    .filter(entry => (
      effectiveTokens.length > 0
      && entry.hits.length >= minimumHits
      && entry.topical === true
      && entry.score >= minScore
    ))
    .slice(0, limit)
  return {
    available: true,
    reason: null,
    version: current.workspace_version ?? null,
    updated_at: current.updated_at ?? null,
    workspace_id: current.workspace_id ?? null,
    generation_status: current.generation_status ?? null,
    items: selected.map(entry => ({
      conception_id: entry.conception.conception_id,
      title: entry.conception.title,
      statement: entry.conception.statement,
      explanation: entry.conception.explanation ?? '',
      category: entry.conception.category ?? null,
      keywords: entry.conception.keywords ?? [],
      status: entry.conception.status ?? 'working',
      version: Number.isSafeInteger(entry.conception.version) ? entry.conception.version : 1,
      source_card_refs: entry.conception.source_card_refs ?? [],
      score: entry.score,
      matched_tokens: entry.hits.slice(0, 6),
      matched_fields: entry.field_hits,
    })),
    diagnostics: {
      query_effective_tokens: effectiveTokens.slice(0, 12),
      filtered_generic_tokens: [...questionTokens].filter(token => !isContentToken(token)).slice(0, 12),
      minimum_hits: minimumHits,
      min_score: minScore,
      considered: working.length,
      selected: selected.length,
      rejected: rejected.slice(0, 12),
    },
  }
}
