/**
 * Migration to a device without Ollama (task §4.5 / §7 场景 C).
 *
 * Exports a real knowledge base, restores it into a fresh root whose embedding
 * endpoint is unreachable, and checks: data intact, profile identity preserved,
 * semantic search honestly reported unavailable, full-text retrieval still working.
 * Then a mock compatible runtime is started to prove the index can be reused.
 *
 *   node test/migration-no-ollama-check.mjs
 */

import http from 'node:http'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

import { openIndex } from '../lib/search/index.js'
import { rebuildIndex } from '../lib/ingest/rebuild.js'
import { ensureKb, normalizeConfig } from '../lib/core/config.js'
import { layout } from '../lib/core/paths.js'
import { ensureDir, writeJson } from '../lib/core/fsx.js'
import { saveCard } from '../lib/knowledge/store.js'
import { saveClaim, listClaims } from '../lib/epistemic/store.js'
import { exportKnowledgeBase } from '../lib/export/pack.js'
import { importArchive } from '../lib/ingest/import-package.js'
import { probeEmbedding } from '../lib/infra/ollama.js'
import { detectEmbeddingState, ensureProfile, specFingerprint, readProfile } from '../lib/search/embedding-profile.js'
import { askKnowledge } from '../lib/knowledge/ask.js'

const base = path.join(os.tmpdir(), `hkb-migrate-${Date.now().toString(36)}`)
const source = path.join(base, 'source')
const target = path.join(base, 'target')
const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

const bookId = 'bk_mig'
const chapterId = 'bk_mig_ch1'
const VECTOR = Array.from({ length: 1024 }, (_, i) => (i === 0 ? 1 : 0))

/** Minimal compatible Ollama used only for the "runtime installed" case. */
function mockOllama() {
  const server = http.createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const send = payload => { response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify(payload)) }
    if (request.url === '/api/tags') { send({ models: [{ name: 'bge-m3:latest', digest: 'sha256:mock', capabilities: ['embedding'] }] }); return }
    if (request.url === '/api/show') { send({ capabilities: ['embedding'], details: { family: 'bert' } }); return }
    if (request.url === '/api/embed') { send({ model: 'bge-m3:latest', embeddings: [VECTOR] }); return }
    response.writeHead(404); response.end()
  })
  return server
}

async function seedSource() {
  await ensureKb(source)
  await writeJson(layout(source).metadata(bookId), { book_id: bookId, title: '迁移测试书', primary_discipline: 'philosophy', file: { source_path: 'C:/nope.pdf' } })
  await writeJson(layout(source).chapterMap(bookId), { book_id: bookId, chapters: [{ chapter_id: chapterId, ordinal: 1, title: '第一章', level: 1, pdf_pages: [1, 5], status: 'analyzed' }] })
  await ensureDir(path.join(layout(source).sourceDir(bookId), 'text'))
  await fs.writeFile(path.join(layout(source).sourceDir(bookId), 'text', `${chapterId}.txt`), '知识边界不是自然事实，而是由制度与语言实践共同维持的产物。'.repeat(15), 'utf8')
  const config = normalizeConfig({})
  const index = await openIndex(source)
  await rebuildIndex({ root: source, index, config }, { embed: false })
  await saveCard({ root: source, index, config }, {
    type: 'concept', title: '知识边界', body: '## 语境定义\n知识边界指共同体承认的陈述范围，随制度与语言实践变化。\n## 概念边界\n它不是逻辑边界，也不是个人信念的集合。\n## 理论功能\n用来分析分类实践如何排除某些陈述。\n## 适用范围\n适用于科学与制度研究。\n',
    book_ids: [bookId], chapter_ids: [chapterId], evidence: [{ book_id: bookId, chapter_id: chapterId, pdf_page: 1 }],
    confidence: 'medium', review_status: 'needs_review', tags: ['manual'],
  })
  await saveClaim({ root: source }, {
    claim_text: '知识边界由制度实践与语言实践共同维持', claim_type: 'causal', speaker_status: 'author_explicit',
    epistemic_status: 'provisionally_supported', modality: 'probabilistic', confidence: 'medium', confidence_reason: '迁移测试',
    evidence_links: [{ book_id: bookId, chapter_id: chapterId, pdf_page: 1 }],
  })
  const profileProbe = { status: 'ready', configured_model: 'bge-m3', actual_tag: 'bge-m3:latest', digest: 'sha256:mock', capabilities: ['embedding'], dimension: 1024, checked_at: new Date().toISOString() }
  await ensureProfile(source, config, profileProbe, { pluginVersion: 'test' })
  const fingerprint = specFingerprint(config)
  index.upsertEmbedding({ owner_kind: 'item', owner_id: 'k_source', ordinal: 0, model: config.embedding.model, dim: 1024, vector: VECTOR, profile_fingerprint: fingerprint })
  index.upsertEmbedding({ owner_kind: 'chapter', owner_id: chapterId, ordinal: 0, model: config.embedding.model, dim: 1024, vector: VECTOR, profile_fingerprint: fingerprint })
  const report = await exportKnowledgeBase({ root: source, index, config }, { profile: 'knowledge_only', outputDir: path.join(source, 'exports') })
  index.close?.()
  return { report, config }
}

async function main() {
  const { report } = await seedSource()
  check('source exports a migration package', report.ok === true, `${report.file_count} files`)

  const targetConfig = normalizeConfig({ embedding: { baseURL: 'http://127.0.0.1:1', model: 'bge-m3', dim: 1024, timeoutMs: 1500 } })
  const targetIndex = await openIndex(target)
  try {
    const restored = await importArchive({ root: target, index: targetIndex, config: targetConfig }, { archive: report.archive, mode: 'new' })
    check('package restores into a fresh root', restored.ok === true)
    await rebuildIndex({ root: target, index: targetIndex, config: targetConfig }, { embed: false })
    const cards = targetIndex.listItems({}).length
    const claims = (await listClaims(target)).length
    check('cards and claims survive migration', cards === 1 && claims === 1, `cards=${cards} claims=${claims}`)
    const sourceKb = JSON.parse(await fs.readFile(layout(source).config, 'utf8'))
    const targetKb = JSON.parse(await fs.readFile(layout(target).config, 'utf8'))
    check('stable kb_id survives restore', targetKb.kb_id === sourceKb.kb_id, targetKb.kb_id)
    const profile = await readProfile(target)
    check('embedding profile travels with the package', profile?.model?.configured === 'bge-m3' && profile?.model?.digest === 'sha256:mock', JSON.stringify(profile?.model ?? null))

    // No runtime at all: data readable, semantic search reported unavailable.
    const downProbe = await probeEmbedding(targetConfig.embedding)
    check('unreachable runtime is detected', ['runtime_unavailable', 'probe_failed'].includes(downProbe.status), downProbe.status)
    let state = await detectEmbeddingState({ root: target, index: targetIndex, config: targetConfig, probe: downProbe })
    check('no-vector restore reports full-text only', state.retrieval === 'fulltext_only', `${state.status}/${state.retrieval}`)
    const asked = await askKnowledge({ root: target, index: targetIndex, config: targetConfig }, { question: '知识边界 制度实践 语言实践', synthesize: false, useVector: true })
    check('full-text evidence still answers without a runtime', asked.evidence.length > 0 && asked.vector.available === false, `${asked.evidence.length}/${asked.vector.available}`)

    // Folder-style migration with the derived index copied across: vectors exist but
    // cannot be queried without the query model. Close the connection first, because
    // WAL data only reaches the .sqlite file on checkpoint.
    targetIndex.close?.()
    await fs.rm(path.join(target, 'indexes'), { recursive: true, force: true })
    await fs.mkdir(path.join(target, 'indexes'), { recursive: true })
    await fs.copyFile(path.join(source, 'indexes', 'hkb.sqlite'), path.join(target, 'indexes', 'hkb.sqlite'))
    const targetIndex2 = await openIndex(target)
    try {
      const copiedVectors = targetIndex2.embeddingStats().total
      check('copied index carries the vectors', copiedVectors >= 2, String(copiedVectors))
      state = await detectEmbeddingState({ root: target, index: targetIndex2, config: targetConfig, probe: downProbe })
      check('historical vectors without a runtime are reported honestly', state.status === 'runtime_missing_but_index_present' && state.retrieval === 'fulltext_only', `${state.status}/${state.retrieval}`)
      const asked2 = await askKnowledge({ root: target, index: targetIndex2, config: targetConfig }, { question: '知识边界 制度实践 语言实践', synthesize: false })
      check('ask degrades to full text instead of failing', asked2.evidence.length > 0 && asked2.vector.available === false, `${asked2.evidence.length}`)

      // A compatible runtime appears: same profile fingerprint means reuse.
      const server = mockOllama()
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
      const mockConfig = normalizeConfig({ embedding: { baseURL: `http://127.0.0.1:${server.address().port}`, model: 'bge-m3', dim: 1024 } })
      try {
        const upProbe = await probeEmbedding(mockConfig.embedding)
        check('compatible runtime probes ready', upProbe.status === 'ready' && upProbe.dimension === 1024, `${upProbe.status}/${upProbe.dimension}`)
        state = await detectEmbeddingState({ root: target, index: targetIndex2, config: mockConfig, probe: upProbe })
        check('same fingerprint reuses the migrated index', state.status === 'index_ready' && state.retrieval === 'semantic', `${state.status}/${state.index.coverage}`)
        const asked3 = await askKnowledge({ root: target, index: targetIndex2, config: mockConfig }, { question: '知识边界 制度实践', synthesize: false })
        check('semantic evidence returns once the runtime exists', asked3.vector.available === true && asked3.evidence.length > 0, `${asked3.evidence.length}`)
      } finally {
        await new Promise(resolve => server.close(resolve))
      }
    } finally {
      targetIndex2.close?.()
    }
  } finally {
    // targetIndex was closed above before the index copy.
  }
}

await main()
  .catch(error => check('migration suite completed', false, String(error?.stack ?? error).slice(0, 500)))
  .finally(async () => {
    await fs.rm(base, { recursive: true, force: true }).catch(() => {})
    const failed = results.filter(entry => !entry.ok)
    console.log(`\nMIGRATION-NO-OLLAMA ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
    if (failed.length > 0) process.exitCode = 1
  })
