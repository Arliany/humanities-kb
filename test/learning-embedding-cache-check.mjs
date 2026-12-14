/**
 * Embedding cache + batch contract checks (Phase 1, Sprint 4).
 *
 * Re-embedding unchanged text is pure waste: the same chunk text under the same
 * model, dimension and profile fingerprint must reuse its stored vector. A changed
 * text, a changed model or a changed profile must NOT reuse it. A failed embedding
 * must stay recoverable (pending) without re-learning the chapter.
 *
 *   node --experimental-sqlite test/learning-embedding-cache-check.mjs
 */

import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

import { ensureKb } from '../lib/core/config.js'
import { openIndex } from '../lib/search/index.js'
import { backfillOwner, embedOwner, embedOwnersBatch } from '../lib/search/vectors.js'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

const DIM = 4
const MODEL = 'mock-embed:latest'

function vectorFor(text) {
  const sum = [...String(text)].reduce((total, char) => total + char.charCodeAt(0), 0)
  return [1, (sum % 7) / 7, String(text).length / 100, 1]
}

async function main() {
  let embedRequests = []
  let failText = null
  const server = http.createServer((request, response) => {
    let body = ''
    request.on('data', chunk => { body += chunk })
    request.on('end', () => {
      if (request.url === '/api/tags') {
        response.writeHead(200, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({ models: [{ name: MODEL, capabilities: ['embedding'], digest: 'sha256:mock', details: { family: 'bert' } }] }))
        return
      }
      if (request.url === '/api/show') {
        response.writeHead(200, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({ capabilities: ['embedding'], details: { family: 'bert' } }))
        return
      }
      if (request.url === '/api/embed') {
        const payload = JSON.parse(body || '{}')
        const text = String(payload.input ?? '')
        embedRequests.push(text)
        if (failText !== null && text.includes(failText)) {
          response.writeHead(500, { 'Content-Type': 'application/json' })
          response.end(JSON.stringify({ error: 'mock embed failure' }))
          return
        }
        response.writeHead(200, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({ model: MODEL, embeddings: [vectorFor(text)] }))
        return
      }
      response.writeHead(404)
      response.end('{}')
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const settings = { baseURL: `http://127.0.0.1:${server.address().port}`, model: MODEL, dim: DIM, timeoutMs: 5000 }
  const root = path.join(os.tmpdir(), `hkb-embed-${Date.now().toString(36)}`)
  await fs.rm(root, { recursive: true, force: true })
  await ensureKb(root)
  const index = await openIndex(root)
  const fingerprintA = 'fp-profile-a'

  try {
    // ---- 1. Identical text within one batch is embedded once --------------
    embedRequests = []
    const owners = [
      { owner_kind: 'item', owner_id: 'k_same_a', chunks: [{ ordinal: 0, text: '完全相同的一段正文' }] },
      { owner_kind: 'item', owner_id: 'k_same_b', chunks: [{ ordinal: 0, text: '完全相同的一段正文' }] },
    ]
    const first = await embedOwnersBatch(index, settings, owners, { fingerprint: fingerprintA, skipProbe: true })
    check('identical text is embedded once and reused for the second owner', embedRequests.length === 1 && first.embedded === 1 && first.reused === 1, JSON.stringify({ requests: embedRequests.length, ...first }))
    check('both owners have a vector', index.hasEmbedding('item', 'k_same_a', 0, MODEL, fingerprintA) && index.hasEmbedding('item', 'k_same_b', 0, MODEL, fingerprintA))

    // ---- 2. Re-running with skipExisting does no work ---------------------
    embedRequests = []
    const second = await embedOwnersBatch(index, settings, owners, { fingerprint: fingerprintA, skipProbe: true })
    check('existing owners are skipped without an embedding request', embedRequests.length === 0 && second.skipped === 2, JSON.stringify({ requests: embedRequests.length, ...second }))

    // ---- 3. A new owner with cached text reuses the vector ----------------
    embedRequests = []
    const third = await embedOwnersBatch(index, settings, [
      { owner_kind: 'item', owner_id: 'k_same_c', chunks: [{ ordinal: 0, text: '完全相同的一段正文' }] },
    ], { fingerprint: fingerprintA, skipProbe: true })
    check('new owner with cached text is reused, not re-embedded', embedRequests.length === 0 && third.reused === 1 && third.embedded === 0, JSON.stringify(third))

    // ---- 4. Changed text is embedded -------------------------------------
    embedRequests = []
    await embedOwnersBatch(index, settings, [
      { owner_kind: 'item', owner_id: 'k_changed', chunks: [{ ordinal: 0, text: '改过的一段正文' }] },
    ], { fingerprint: fingerprintA, skipProbe: true })
    check('changed text is embedded again', embedRequests.length === 1 && index.hasEmbedding('item', 'k_changed', 0, MODEL, fingerprintA), JSON.stringify(embedRequests))

    // ---- 5. A different profile must not reuse the old vector ------------
    embedRequests = []
    const otherProfile = await embedOwnersBatch(index, settings, [
      { owner_kind: 'item', owner_id: 'k_profile_b', chunks: [{ ordinal: 0, text: '完全相同的一段正文' }] },
    ], { fingerprint: 'fp-profile-b', skipProbe: true })
    check('a changed profile fingerprint forces a new embedding', embedRequests.length === 1 && otherProfile.reused === 0 && otherProfile.embedded === 1, JSON.stringify(otherProfile))
    check('old-profile rows are not reported as the new profile', index.hasEmbedding('item', 'k_same_a', 0, MODEL, 'fp-profile-b') === false)

    // ---- 6. Embedding failure degrades, never throws ----------------------
    failText = '会失败的一段正文'
    embedRequests = []
    const failing = await embedOwnersBatch(index, settings, [
      { owner_kind: 'item', owner_id: 'k_fail', chunks: [{ ordinal: 0, text: '会失败的一段正文' }, { ordinal: 1, text: '正常的一段正文' }] },
    ], { fingerprint: fingerprintA, skipProbe: true })
    check('a failed embedding is counted, not thrown', failing.failed === 1 && failing.embedded === 1 && failing.pending >= 1, JSON.stringify(failing))
    check('the healthy chunk of the same owner is still stored', index.hasEmbedding('item', 'k_fail', 1, MODEL, fingerprintA))

    // ---- 7. The failed chunk can be backfilled without re-learning --------
    failText = null
    embedRequests = []
    const backfilled = await backfillOwner(index, settings, 'item', 'k_fail', [{ ordinal: 0, text: '会失败的一段正文' }, { ordinal: 1, text: '正常的一段正文' }], { fingerprint: fingerprintA, skipProbe: true })
    check('backfill computes only the missing chunk', embedRequests.length === 1 && backfilled.embedded === 1, JSON.stringify({ requests: embedRequests.length, ...backfilled }))
    check('the backfilled chunk now has a vector', index.hasEmbedding('item', 'k_fail', 0, MODEL, fingerprintA))

    // ---- 8. Single-owner path still works --------------------------------
    embedRequests = []
    const single = await embedOwner(index, settings, 'chapter', 'bk_embed_ch1', [{ ordinal: 0, text: '章节正文段落' }], { fingerprint: fingerprintA, skipProbe: true })
    check('single-owner embedOwner still writes a vector', single.embedded === 1 && index.hasEmbedding('chapter', 'bk_embed_ch1', 0, MODEL, fingerprintA), JSON.stringify(single))

    // ---- 9. Unavailable runtime degrades with a reason -------------------
    const down = await embedOwnersBatch(index, { baseURL: 'http://127.0.0.1:1', model: MODEL, dim: DIM, timeoutMs: 500 }, [
      { owner_kind: 'item', owner_id: 'k_down', chunks: [{ ordinal: 0, text: '离线时的一段正文' }] },
    ], { fingerprint: fingerprintA })
    check('an unavailable runtime reports a reason instead of failing the batch', down.embedded === 0 && typeof down.reason === 'string', JSON.stringify(down))
  } finally {
    index.close?.()
    await new Promise(resolve => server.close(resolve))
    await fs.rm(root, { recursive: true, force: true }).catch(() => {})
  }
}

await main()
  .catch(error => check('embedding cache suite completed', false, String(error?.stack ?? error).slice(0, 600)))
  .finally(() => {
    const failed = results.filter(entry => !entry.ok)
    console.log(`\nEMBEDDING-CACHE ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
    if (failed.length > 0) process.exitCode = 1
  })
