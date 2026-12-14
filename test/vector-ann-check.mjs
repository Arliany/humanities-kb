/**
 * Vector index check: the SQLite `vec0` path against the exact JS scan.
 *
 * Covers the contract from the vector-index spec:
 *   - `vec0` results match the exact scan (ids and scores);
 *   - every filter still applies: model, profile fingerprint, owner kind, book;
 *   - deletes remove the derived vector rows (no ghost hits);
 *   - reset drops everything;
 *   - a missing extension degrades to the exact scan without throwing;
 *   - reopening an index backfills `vec_data` from `embeddings`.
 *
 *   node test/vector-ann-check.mjs
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

import { openIndex } from '../lib/search/index.js'
import { ensureKb } from '../lib/core/config.js'

const base = path.join(os.tmpdir(), `hkb-vec-${Date.now().toString(36)}`)
const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}
const key = hit => `${hit.owner_kind}:${hit.owner_id}:${hit.ordinal}`
const ids = hits => hits.map(key)

// Equal scores have no meaningful order; compare score bands, then tie sets.
const bands = hits => {
  const grouped = new Map()
  for (const hit of hits) {
    const band = hit.score.toFixed(4)
    if (!grouped.has(band)) grouped.set(band, [])
    grouped.get(band).push(key(hit))
  }
  return [...grouped.entries()].sort((a, b) => Number(b[0]) - Number(a[0])).map(([score, keys]) => `${score}:${keys.sort().join('|')}`)
}

// Hand-picked unit vectors make ordering deterministic (no float ties).
const V_A0 = [1, 0, 0, 0, 0, 0, 0, 0]
const V_A1 = [0, 1, 0, 0, 0, 0, 0, 0]
const V_B0 = [0, 0, 1, 0, 0, 0, 0, 0]
const V_ITEM = [0, 0, 0, 1, 0, 0, 0, 0]
const QUERY = [0.9, 0.1, 0, 0, 0, 0, 0, 0]
const MODEL = 'bge-m3'
const FP = 'fp_test'

const filters = { model: MODEL, limit: 10, fingerprint: FP }

async function main() {
  await ensureKb(base)
  const index = await openIndex(base)
  check('sqlite backend is active', index.backend === 'sqlite', index.backend)
  check('sqlite-vec extension is loaded', index.vecAvailable === true, index.vecError ?? '')

  index.upsertBook({ book_id: 'bk_a', title: 'A', primary_discipline: 'philosophy' })
  index.upsertBook({ book_id: 'bk_b', title: 'B', primary_discipline: 'literature' })
  index.upsertChapter('bk_a', { chapter_id: 'bk_a_ch1', ordinal: 1, title: '甲', status: 'analyzed' })
  index.upsertChapter('bk_b', { chapter_id: 'bk_b_ch1', ordinal: 1, title: '乙', status: 'analyzed' })
  index.replaceChunks('chapter', 'bk_a_ch1', [
    { text: 'a0', ordinal: 0, book_id: 'bk_a', chapter_id: 'bk_a_ch1' },
    { text: 'a1', ordinal: 1, book_id: 'bk_a', chapter_id: 'bk_a_ch1' },
  ])
  index.replaceChunks('chapter', 'bk_b_ch1', [{ text: 'b0', ordinal: 0, book_id: 'bk_b', chapter_id: 'bk_b_ch1' }])
  index.upsertItem({ id: 'k_1', type: 'concept', title: 'K', book_ids: ['bk_a'], chapter_ids: ['bk_a_ch1'] })
  index.replaceChunks('item', 'k_1', [{ text: 'item', ordinal: 0, book_id: 'bk_a', chapter_id: 'bk_a_ch1' }])

  const embed = (owner_kind, owner_id, ordinal, vector) =>
    index.upsertEmbedding({ owner_kind, owner_id, ordinal, model: MODEL, dim: 8, vector, profile_fingerprint: FP })
  embed('chapter', 'bk_a_ch1', 0, V_A0)
  embed('chapter', 'bk_a_ch1', 1, V_A1)
  embed('chapter', 'bk_b_ch1', 0, V_B0)
  embed('item', 'k_1', 0, V_ITEM)

  const exact = index.vectorSearch(QUERY, { ...filters, backend: 'bruteforce' })
  const viaVec = index.vectorSearch(QUERY, { ...filters, backend: 'ann' })
  check('vec path returns every match', viaVec.length === 4, `${viaVec.length} hits`)
  check('vec path preserves ordering', JSON.stringify(bands(viaVec)) === JSON.stringify(bands(exact)), `${ids(viaVec)} / ${ids(exact)}`)
  check(
    'vec path preserves scores',
    viaVec.length === exact.length && viaVec.every((hit, i) => Math.abs(hit.score - exact[i].score) < 1e-4),
    `${viaVec.map(hit => hit.score.toFixed(4))} / ${exact.map(hit => hit.score.toFixed(4))}`,
  )

  // Filters must behave exactly like the scan.
  const cases = [
    ['bookId', { ...filters, bookId: 'bk_a', backend: 'ann' }, { ...filters, bookId: 'bk_a', backend: 'bruteforce' }],
    ['ownerKind', { ...filters, ownerKind: 'chapter', backend: 'ann' }, { ...filters, ownerKind: 'chapter', backend: 'bruteforce' }],
    ['fingerprint', { ...filters, fingerprint: 'other', backend: 'ann' }, { ...filters, fingerprint: 'other', backend: 'bruteforce' }],
    ['model', { ...filters, model: 'other', backend: 'ann' }, { ...filters, model: 'other', backend: 'bruteforce' }],
  ]
  for (const [name, vecOptions, exactOptions] of cases) {
    const a = index.vectorSearch(QUERY, vecOptions)
    const b = index.vectorSearch(QUERY, exactOptions)
    check(`filter ${name} matches the exact scan`, JSON.stringify(ids(a)) === JSON.stringify(ids(b)), `${ids(a)} / ${ids(b)}`)
  }
  check('book filter keeps only that book', index.vectorSearch(QUERY, { ...filters, bookId: 'bk_a', backend: 'ann' }).every(hit => hit.owner_id !== 'bk_b_ch1'))

  // Replacing a vector must replace its vec row, not duplicate it.
  embed('chapter', 'bk_a_ch1', 0, V_B0)
  const replaced = index.vectorSearch(QUERY, { ...filters, backend: 'ann' })
  const replacedHit = replaced.find(hit => hit.owner_id === 'bk_a_ch1' && hit.ordinal === 0)
  check('upsert replaces the vec row', replaced.filter(hit => hit.owner_id === 'bk_a_ch1' && hit.ordinal === 0).length === 1 && replacedHit !== undefined && replacedHit.score < 0.2, replacedHit?.score?.toFixed(4))

  // Deletes must not leave ghost vectors.
  index.deleteItem('k_1')
  check('deleted item is not recalled', !index.vectorSearch(QUERY, { ...filters, backend: 'ann' }).some(hit => hit.owner_kind === 'item'))
  index.deleteEmbeddings('chapter', 'bk_b_ch1')
  check('deleted owner vector is not recalled', !index.vectorSearch(QUERY, { ...filters, backend: 'ann' }).some(hit => hit.owner_id === 'bk_b_ch1'))
  index.deleteChunksByBook('bk_a')
  check('book delete removes chapter vectors', index.vectorSearch(QUERY, { ...filters, backend: 'ann' }).length === 0)
  index.resetEmbeddings()
  check('reset clears every vector', index.vectorSearch(QUERY, { ...filters, backend: 'ann' }).length === 0)

  // A missing extension must degrade to the exact scan without throwing.
  index.vecAvailable = false
  embed('chapter', 'bk_a_ch1', 0, V_A0)
  const degraded = index.vectorSearch(QUERY, { ...filters, backend: 'auto', annMinRows: 1 })
  check('degradation falls back to the exact scan', degraded.length === 1 && key(degraded[0]) === 'chapter:bk_a_ch1:0', JSON.stringify(ids(degraded)))
  index.close?.()

  // Reopening must backfill the derived table from embeddings.
  const reopened = await openIndex(base)
  check('reopened index is vector-ready', reopened.vecReady === true, reopened.vecError ?? '')
  const backfilled = reopened.vectorSearch(QUERY, { ...filters, backend: 'ann' })
  check('reopen backfills vec rows', backfilled.length === 1 && key(backfilled[0]) === 'chapter:bk_a_ch1:0', JSON.stringify(ids(backfilled)))
  reopened.close?.()
}

await main()
  .catch(error => check('vector suite completed', false, String(error?.stack ?? error).slice(0, 400)))
  .finally(async () => {
    await fs.rm(base, { recursive: true, force: true }).catch(() => {})
    const failed = results.filter(entry => !entry.ok)
    console.log(`\nVECTOR-INDEX ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
    if (failed.length > 0) process.exitCode = 1
  })
