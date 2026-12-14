/**
 * Lightweight retrieval over the overall-conception workspace.
 *
 * `hkb_ask` must be able to use the workspace without loading it into every
 * question's context. This module scores the current conceptions against the
 * question and returns only the few that actually match; a missing or corrupt
 * workspace yields `available:false` so the caller keeps its old behaviour.
 *
 * @module humanities-kb/lib/hce/corpus-synthesis/retrieval
 */

import { readWorkspaceSafe } from './workspace-store.js'

/** CJK bigrams + latin words (same shape as the knowledge-answer tokenizer). */
export function extractTokens(text) {
  const source = String(text ?? '').toLowerCase()
  const out = new Set()
  for (const run of source.match(/[\u4e00-\u9fff]+/g) ?? []) {
    for (let index = 0; index + 1 < run.length; index += 1) out.add(run.slice(index, index + 2))
    if (run.length === 1) out.add(run)
  }
  for (const word of source.match(/[a-z0-9][a-z0-9_-]{2,}/g) ?? []) out.add(word)
  return [...out]
}

/** Text of one conception used for matching. */
function conceptionText(conception) {
  return [
    conception?.title,
    conception?.statement,
    conception?.explanation,
    ...(Array.isArray(conception?.keywords) ? conception.keywords : []),
  ].filter(Boolean).join(' ')
}

/**
 * Score one conception against a question token set.
 * @returns {{score: number, hits: string[]}}
 */
export function scoreConception(questionTokens, conception) {
  const tokens = questionTokens instanceof Set ? questionTokens : new Set(questionTokens)
  if (tokens.size === 0) return { score: 0, hits: [] }
  const hits = []
  for (const token of new Set(extractTokens(conceptionText(conception)))) {
    if (tokens.has(token)) hits.push(token)
  }
  return { score: hits.length / Math.sqrt(tokens.size + 1), hits }
}

/**
 * Retrieve the most relevant current conceptions for a question.
 *
 * @param {string} root knowledge-base root.
 * @param {string} question user question.
 * @param {object} [options] `{ limit }` (default 4, max 5).
 * @returns {Promise<object>} `{ available, reason, version, items, updated_at }`.
 */
export async function retrieveConceptions(root, question, options = {}) {
  const safe = await readWorkspaceSafe(root)
  if (safe.available !== true) {
    return { available: false, reason: safe.reason, version: null, updated_at: null, items: [] }
  }
  const current = safe.current ?? {}
  const limit = Number.isSafeInteger(options.limit) ? Math.max(0, Math.min(5, options.limit)) : 4
  const questionTokens = new Set(extractTokens(question))
  const working = (current.conceptions ?? []).filter(conception => conception?.status !== 'archived')
  const scored = working
    .map(conception => ({ conception, ...scoreConception(questionTokens, conception) }))
    .filter(entry => entry.score > 0)
    .sort((a, b) => b.score - a.score)
  // One incidental bigram is noise: require two distinct hits for a normal-length
  // question, and never let a hit-less question pull conceptions into the answer.
  const minimumHits = questionTokens.size >= 4 ? 2 : 1
  const selected = scored.filter(entry => entry.hits.length >= minimumHits).slice(0, limit)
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
      score: Math.round(entry.score * 1000) / 1000,
      matched_tokens: entry.hits.slice(0, 6),
    })),
  }
}
