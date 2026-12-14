/**
 * Fusion mechanics check (task §5.1).
 *
 * The benchmark measures quality; this file proves the ranking contract: weights
 * really change the order, both fusion modes are available, provenance is kept, and
 * an unavailable vector tier degrades to full text instead of failing.
 *
 *   node test/hybrid-check.mjs
 */

import { mergeHybridHits, resolveWeights, DEFAULT_FUSION } from '../lib/search/hybrid.js'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

// Two chunks: one favoured by full text, one by vectors.
const fts = [
  { owner_kind: 'item', owner_id: 'a', ordinal: 0, book_id: 'b1', chapter_id: 'c1', score: 10 },
  { owner_kind: 'item', owner_id: 'b', ordinal: 0, book_id: 'b1', chapter_id: 'c2', score: 4 },
]
const vector = [
  { owner_kind: 'item', owner_id: 'b', ordinal: 0, score: 0.9 },
  { owner_kind: 'item', owner_id: 'a', ordinal: 0, score: 0.3 },
]

const ftsOnly = mergeHybridHits({ fts, vector: [], limit: 5, weights: { fulltext: 1, vector: 0 } })
check('weights 1/0 ranks by full text', ftsOnly[0]?.owner_id === 'a', ftsOnly.map(hit => hit.owner_id).join(','))

const vectorOnly = mergeHybridHits({ fts: [], vector, limit: 5, weights: { fulltext: 0, vector: 1 } })
check('weights 0/1 ranks by vector', vectorOnly[0]?.owner_id === 'b', vectorOnly.map(hit => hit.owner_id).join(','))

const balanced = mergeHybridHits({ fts, vector, limit: 5, weights: { fulltext: 0.6, vector: 0.4 } })
check('fusion keeps both recall sources', balanced.length === 2 && balanced.every(hit => hit.matched.length === 2), balanced.map(hit => `${hit.owner_id}:${hit.score.toFixed(2)}`).join(' '))
check('hits expose raw and fusion scores plus a reason', balanced.every(hit => typeof hit.fts_score === 'number' && typeof hit.vector_score === 'number' && typeof hit.score === 'number' && /weighted/.test(hit.why)))

const rrf = mergeHybridHits({ fts, vector, limit: 5, weights: { fulltext: 0.5, vector: 0.5 }, mode: 'rrf', rrfK: 60 })
check('RRF mode is selectable', rrf.length === 2 && rrf.every(hit => /rrf\(/.test(hit.why)), rrf.map(hit => hit.owner_id).join(','))
check('RRF scores differ from weighted scores', Math.abs(rrf[0].score - balanced[0].score) > 1e-9)

const noVector = mergeHybridHits({ fts, vector: [], limit: 5, weights: DEFAULT_FUSION })
check('missing vector tier still returns full-text hits', noVector.length === 2 && noVector.every(hit => hit.matched.join(',') === 'fulltext'))

// resolveWeights: defaults from config, strategy override when present.
const weightsConfig = { retrieval: { weights: { fulltext: 0.7, vector: 0.3 } } }
const resolved = await resolveWeights('/nonexistent-kb-for-weights', weightsConfig)
check('weights come from config when no strategy exists', resolved.fulltext === 0.7 && resolved.vector === 0.3, JSON.stringify(resolved))

const fallback = await resolveWeights('/nonexistent-kb-for-weights', { retrieval: {} })
check('weights fall back to documented defaults', fallback.fulltext === DEFAULT_FUSION.fulltext && fallback.vector === DEFAULT_FUSION.vector, JSON.stringify(fallback))

const failed = results.filter(entry => !entry.ok)
console.log(`\nHYBRID ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
if (failed.length > 0) process.exitCode = 1
