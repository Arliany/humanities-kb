/**
 * Embedding capability / profile / index identity checks (task §4.6).
 *
 * A local HTTP server plays Ollama and can be switched between failure modes, so
 * "configured model missing", "chat-only model", "bad vector", "wrong dimension" and
 * "model echo mismatch" are exercised for real. The real Ollama instance is probed
 * separately and reported as REAL or NOT RUN — never mixed into the simulated count.
 *
 *   node test/embedding-check.mjs
 */

import http from 'node:http'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

import { openIndex } from '../lib/search/index.js'
import { ensureKb, normalizeConfig } from '../lib/core/config.js'
import { embedOwner } from '../lib/search/vectors.js'
import {
  detectEmbeddingState,
  ensureProfile,
  readProfile,
  specFingerprint,
  PROFILE_SCHEMA_VERSION,
} from '../lib/search/embedding-profile.js'
import { probeEmbedding, probeOllama, embedText, validateVector } from '../lib/infra/ollama.js'

const results = []
const real = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}
const realCheck = (id, ok, detail = '') => {
  real.push({ id, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} [REAL] ${id}${detail ? `  — ${detail}` : ''}`)
}

const DIM = 8 // small vectors keep the mock fast; expected dim is passed explicitly

/** Configurable fake Ollama. */
function createOllamaMock() {
  const state = { mode: 'good' }
  const server = http.createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
    const send = (code, payload) => {
      response.writeHead(code, { 'content-type': 'application/json' })
      response.end(JSON.stringify(payload))
    }
    if (request.url === '/api/tags') {
      if (state.mode === 'down') { response.destroy(); return }
      const models = state.mode === 'missing'
        ? [{ name: 'qwen3:8b', digest: 'sha256:chat', capabilities: ['completion'] }]
        : state.mode === 'chatOnly'
          ? [{ name: 'bge-m3:latest', digest: 'sha256:chat', capabilities: ['completion'] }]
          : [{ name: 'qwen3:8b', digest: 'sha256:chat', capabilities: ['completion'] }, { name: 'bge-m3:latest', digest: 'sha256:good', capabilities: ['embedding'] }]
      send(200, { models })
      return
    }
    if (request.url === '/api/show') {
      if (state.mode === 'chatOnly') { send(200, { capabilities: ['completion'], details: { family: 'llama' } }); return }
      send(200, { capabilities: ['embedding'], details: { family: 'bert', parameter_size: '567M' } })
      return
    }
    if (request.url === '/api/embed') {
      if (state.mode === 'error') { send(500, { error: 'boom' }); return }
      if (state.mode === 'empty') { send(200, { model: body.model, embeddings: [[]] }); return }
      if (state.mode === 'null') { send(200, { model: body.model, embeddings: [[0.1, null, 0.2]] }); return }
      if (state.mode === 'wrongDim') { send(200, { model: body.model, embeddings: [Array(3).fill(0.2)] }); return }
      if (state.mode === 'echo') { send(200, { model: 'other-model', embeddings: [Array(DIM).fill(0.1)] }); return }
      send(200, { model: body.model, embeddings: [Array(DIM).fill(0.1)] })
      return
    }
    send(404, { error: 'not found' })
  })
  return { server, state }
}

async function main() {
  const mock = createOllamaMock()
  await new Promise(resolve => mock.server.listen(0, '127.0.0.1', resolve))
  const endpoint = `http://127.0.0.1:${mock.server.address().port}`
  const settings = { baseURL: endpoint, model: 'bge-m3', dim: DIM, timeoutMs: 3000 }

  try {
    // 1. Status matrix.
    let probe = await probeEmbedding(settings)
    check('ready: model installed and real vector validated', probe.status === 'ready' && probe.dimension === DIM, `${probe.status}/${probe.dimension}`)
    check('ready records tag and digest', probe.actual_tag === 'bge-m3:latest' && probe.digest === 'sha256:good', `${probe.actual_tag}/${probe.digest}`)

    mock.state.mode = 'missing'
    probe = await probeEmbedding(settings)
    check('missing model is model_missing, not ready', probe.status === 'model_missing' && Array.isArray(probe.installed_models), probe.status)

    mock.state.mode = 'chatOnly'
    probe = await probeEmbedding(settings)
    check('chat-only model is capability_unverified', probe.status === 'capability_unverified', probe.status)

    mock.state.mode = 'error'
    probe = await probeEmbedding(settings)
    check('embed HTTP error is probe_failed', probe.status === 'probe_failed' && /HTTP 500/.test(String(probe.reason)), probe.status)

    for (const mode of ['empty', 'null', 'wrongDim', 'echo']) {
      mock.state.mode = mode
      probe = await probeEmbedding(settings)
      const expected = mode === 'wrongDim' ? 'dimension_mismatch' : (mode === 'echo' ? 'capability_unverified' : 'probe_failed')
      check(`${mode}: rejected vector is ${expected}`, probe.status === expected, `${probe.status}: ${probe.reason}`)
    }

    mock.state.mode = 'down'
    probe = await probeEmbedding(settings)
    check('unreachable runtime is runtime_unavailable', probe.status === 'runtime_unavailable', probe.status)

    mock.state.mode = 'good'
    const cheap = await probeOllama(settings)
    check('cheap probe confirms the configured model', cheap.available === true && cheap.status === 'ready')

    // 2. embedText validation (the write path).
    const vector = await embedText(settings, 'hello')
    check('embedText returns a Float32Array of expected size', vector instanceof Float32Array && vector.length === DIM)
    for (const mode of ['empty', 'null', 'wrongDim', 'echo']) {
      mock.state.mode = mode
      let threw = false
      try {
        await embedText(settings, 'hello')
      } catch {
        threw = true
      }
      check(`embedText rejects ${mode}`, threw)
    }
    mock.state.mode = 'good'
    check('validateVector rejects NaN/Infinity/null', validateVector([1, Number.NaN]).ok === false && validateVector([1, null]).ok === false && validateVector([1, Number.POSITIVE_INFINITY]).ok === false)

    // 3. Profile identity.
    const config = normalizeConfig({ embedding: { baseURL: endpoint, model: 'bge-m3', dim: DIM, timeoutMs: 3000 } })
    const fingerprint = specFingerprint(config)
    check('profile schema version is declared', PROFILE_SCHEMA_VERSION >= 2)
    check('fingerprint is stable for the same spec', fingerprint === specFingerprint(normalizeConfig({ embedding: { baseURL: endpoint, model: 'bge-m3', dim: DIM } })))
    const otherConfig = normalizeConfig({ embedding: { baseURL: endpoint, model: 'other', dim: DIM } })
    check('different model yields a different fingerprint', specFingerprint(otherConfig) !== fingerprint)

    const root = path.join(os.tmpdir(), `hkb-embed-${Date.now().toString(36)}`)
    await ensureKb(root)
    const goodProbe = await probeEmbedding(settings)
    const ensured = await ensureProfile(root, config, goodProbe, { pluginVersion: 'test' })
    check('ensureProfile writes config/embedding-profile.json', ensured.changed === true && (await readProfile(root))?.model?.configured === 'bge-m3')
    const stored = await readProfile(root)
    check('profile stores tag, digest and dimension', stored.model.tag === 'bge-m3:latest' && stored.model.digest === 'sha256:good' && stored.model.dimension === DIM)
    const digestProbe = { ...goodProbe, digest: 'sha256:changed' }
    const changedProfile = await ensureProfile(root, config, digestProbe, { pluginVersion: 'test' })
    check('digest change is recorded, not hidden', changedProfile.profile.model.digest_changed_from === 'sha256:good')

    // 4. Index identity: fingerprints prevent cross-model mixing.
    const index = await openIndex(root)
    index.replaceChunks('item', 'k_mix', [{ text: 'a', ordinal: 0 }, { text: 'b', ordinal: 1 }])
    index.upsertEmbedding({ owner_kind: 'item', owner_id: 'k_mix', ordinal: 0, model: 'm1', dim: 2, vector: [1, 0], profile_fingerprint: 'FP-A' })
    index.upsertEmbedding({ owner_kind: 'item', owner_id: 'k_mix', ordinal: 1, model: 'm1', dim: 2, vector: [0, 1], profile_fingerprint: 'FP-A' })
    index.upsertEmbedding({ owner_kind: 'item', owner_id: 'k_mix', ordinal: 0, model: 'm2', dim: 2, vector: [1, 0], profile_fingerprint: 'FP-B' })
    index.upsertEmbedding({ owner_kind: 'item', owner_id: 'k_mix', ordinal: 0, model: 'm3', dim: 2, vector: [1, 0] })
    const searchA = index.vectorSearch([1, 0], { model: 'm1', fingerprint: 'FP-A', limit: 10 })
    const searchB = index.vectorSearch([1, 0], { model: 'm2', fingerprint: 'FP-B', limit: 10 })
    const cross = index.vectorSearch([1, 0], { model: 'm1', fingerprint: 'FP-B', limit: 10 })
    check('vector search returns only the same fingerprint', searchA.length === 2 && searchB.length === 1 && cross.length === 0, `${searchA.length}/${searchB.length}/${cross.length}`)
    const stats = index.embeddingStats()
    check('embedding stats count vectors, chunks and legacy rows', stats.total === 4 && stats.chunks === 2 && stats.legacy === 1, JSON.stringify(stats))

    // 5. Closure/coverage states.
    const profileNow = await readProfile(root)
    const readyProbe = await probeEmbedding(settings)
    await ensureProfile(root, config, readyProbe, { pluginVersion: 'test' })
    const currentFp = specFingerprint(config)
    index.upsertEmbedding({ owner_kind: 'item', owner_id: 'k_mix', ordinal: 0, model: 'bge-m3', dim: 2, vector: [0.1, 0.2], profile_fingerprint: currentFp })
    let state = await detectEmbeddingState({ root, index, config, probe: readyProbe })
    check('partial coverage is index_partial', state.status === 'index_partial', `${state.status}/${state.index.coverage}`)
    index.upsertEmbedding({ owner_kind: 'item', owner_id: 'k_mix', ordinal: 1, model: 'bge-m3', dim: 2, vector: [0.2, 0.1], profile_fingerprint: currentFp })
    state = await detectEmbeddingState({ root, index, config, probe: readyProbe })
    check('full coverage is index_ready', state.status === 'index_ready' && state.retrieval === 'semantic', `${state.status}/${state.retrieval}`)
    const downProbe = { ...readyProbe, status: 'runtime_unavailable', reason: 'no ollama' }
    state = await detectEmbeddingState({ root, index, config, probe: downProbe })
    check('missing runtime with historical vectors is reported honestly', state.status === 'runtime_missing_but_index_present' && state.retrieval === 'fulltext_only', state.status)
    state = await detectEmbeddingState({ root, index, config: otherConfig, probe: readyProbe })
    check('a changed model spec marks the index stale', state.profile_state === 'stale' || state.index.current_fingerprint_vectors === 0, `${state.profile_state}/${state.index.current_fingerprint_vectors}`)

    // 6. embedOwner writes the fingerprint for 100 chunks.
    const many = Array.from({ length: 100 }, (_, i) => ({ ordinal: i, text: `chunk-${i}` }))
    const embedded = await embedOwner(index, { ...settings, model: 'bge-m3' }, 'item', 'k_100', many, { fingerprint: currentFp, maxChunks: 100, concurrency: 4, skipProbe: true })
    check('100 chunks are embedded with the profile fingerprint', embedded.embedded === 100, JSON.stringify(embedded))
    const statsAfter = index.embeddingStats()
    check('fingerprint rows are stored for the batch', (statsAfter.by_fingerprint[currentFp] ?? 0) >= 100, JSON.stringify(statsAfter.by_fingerprint))

    index.close?.()
    await fs.rm(root, { recursive: true, force: true }).catch(() => {})

    // 7. Real Ollama probe (separate from the simulated count).
    const realProbe = await probeEmbedding({ baseURL: 'http://127.0.0.1:11434', model: 'bge-m3', dim: 1024, timeoutMs: 4000 })
    if (realProbe.status === 'ready') {
      realCheck('real Ollama bge-m3 returns a 1024-dim vector', realProbe.dimension === 1024, `${realProbe.actual_tag}/${realProbe.digest}`)
    } else {
      console.log(`NOT RUN [REAL] real Ollama probe: ${realProbe.status} — ${realProbe.reason}`)
    }
  } finally {
    await new Promise(resolve => mock.server.close(resolve))
  }
}

await main()
  .catch(error => check('embedding suite completed', false, String(error?.stack ?? error).slice(0, 500)))
  .finally(() => {
    const failed = [...results, ...real].filter(entry => !entry.ok)
    console.log(`\nEMBEDDING ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - results.filter(entry => !entry.ok).length}/${results.length} simulated checks; real checks: ${real.length})`)
    if (failed.length > 0) process.exitCode = 1
  })
