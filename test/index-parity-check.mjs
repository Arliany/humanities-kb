/**
 * SQLite / JSON backend parity (task §7.1).
 *
 * Exercises the same operations on both index backends and compares observable
 * results. JSON is the fallback used when the host has no `node:sqlite`; tool
 * behaviour must not silently change when that fallback is active.
 *
 *   node test/index-parity-check.mjs
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

import { openIndex } from '../lib/search/index.js'
import { ensureKb } from '../lib/core/config.js'

const base = path.join(os.tmpdir(), `hkb-parity-${Date.now().toString(36)}`)
const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}
const VECTOR = Array.from({ length: 8 }, (_, i) => (i === 0 ? 1 : 0))

async function exercise(root, forceJson) {
  await ensureKb(root)
  const index = await openIndex(root, forceJson ? { forceJson: true } : undefined)
  index.upsertBook({ book_id: 'bk_p', title: 'Parity', primary_discipline: 'philosophy' })
  index.upsertChapter('bk_p', { chapter_id: 'bk_p_ch1', ordinal: 1, title: '第一章', status: 'analyzed', text_chars: 500 })
  index.replaceChunks('chapter', 'bk_p_ch1', [{ text: '知识边界不是自然事实，而是制度实践与语言实践共同维持的产物。', ordinal: 0, book_id: 'bk_p', chapter_id: 'bk_p_ch1' }])
  index.upsertItem({ id: 'k_p1', type: 'concept', title: '知识边界', book_ids: ['bk_p'], chapter_ids: ['bk_p_ch1'], review_status: 'passed' })
  index.replaceChunks('item', 'k_p1', [{ text: '知识边界：共同体承认的陈述范围。', ordinal: 0, book_id: 'bk_p', chapter_id: 'bk_p_ch1', title: '知识边界' }])
  index.upsertEmbedding({ owner_kind: 'item', owner_id: 'k_p1', ordinal: 0, model: 'parity', dim: 8, vector: VECTOR, profile_fingerprint: 'fp_parity' })
  const fts = index.searchFts('知识边界', { limit: 5, ownerKinds: ['chapter', 'item'] }).map(hit => `${hit.owner_kind}:${hit.owner_id}`)
  const vectorHits = index.vectorSearch(VECTOR, { model: 'parity', limit: 5, fingerprint: 'fp_parity' }).map(hit => `${hit.owner_kind}:${hit.owner_id}`)
  const snapshot = {
    backend: index.backend,
    items: index.listItems({}).map(item => item.id).sort(),
    chunks: index.getChunk('item', 'k_p1', 0)?.text ?? null,
    fts,
    vectorHits,
    hasEmbedding: index.hasEmbedding('item', 'k_p1', 0, 'parity', 'fp_parity'),
    statsTotal: index.embeddingStats().total,
  }
  index.close?.()
  return snapshot
}

async function main() {
  const sqlite = await exercise(path.join(base, 'sqlite'), false)
  const json = await exercise(path.join(base, 'json'), true)
  check('SQLite backend is available', sqlite.backend === 'sqlite', sqlite.backend)
  check('JSON fallback backend is available', json.backend === 'json', json.backend)
  check('both backends list the same items', JSON.stringify(sqlite.items) === JSON.stringify(json.items), `${sqlite.items} / ${json.items}`)
  check('both backends return the same chunk text', sqlite.chunks === json.chunks)
  check('full-text ordering matches', JSON.stringify(sqlite.fts) === JSON.stringify(json.fts), `${sqlite.fts} / ${json.fts}`)
  check('vector ordering and fingerprint filter match', JSON.stringify(sqlite.vectorHits) === JSON.stringify(json.vectorHits), `${sqlite.vectorHits} / ${json.vectorHits}`)
  check('embedding presence matches', sqlite.hasEmbedding === json.hasEmbedding && sqlite.hasEmbedding === true)
  check('embedding stats match', sqlite.statsTotal === json.statsTotal && json.statsTotal === 1, `${sqlite.statsTotal}/${json.statsTotal}`)
}

await main()
  .catch(error => check('parity suite completed', false, String(error?.stack ?? error).slice(0, 400)))
  .finally(async () => {
    await fs.rm(base, { recursive: true, force: true }).catch(() => {})
    const failed = results.filter(entry => !entry.ok)
    console.log(`\nINDEX-PARITY ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
    if (failed.length > 0) process.exitCode = 1
  })
