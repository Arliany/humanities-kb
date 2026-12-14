/**
 * Retrieval benchmark (task §5.4).
 *
 * Runs a fixed humanities fixture through four pipelines and reports Recall@5,
 * Recall@10, MRR, nDCG@10 and confusable-hit rate. When the real Ollama model is
 * available the vectors are real (REAL); otherwise a deterministic hashing embedding
 * is used and every number is labelled SIMULATED. A mock reranker exercises the
 * optional interface; the report states that it is a test double.
 *
 *   node test/retrieval-benchmark.mjs
 */

import http from 'node:http'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

import { openIndex } from '../lib/search/index.js'
import { ensureKb, normalizeConfig } from '../lib/core/config.js'
import { searchKnowledge } from '../lib/search/hybrid.js'
import { askKnowledge } from '../lib/knowledge/ask.js'
import { probeEmbedding, embedText } from '../lib/infra/ollama.js'
import { specFingerprint } from '../lib/search/embedding-profile.js'

const FIXTURES = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), 'fixtures', 'retrieval-benchmark')
const REPORT = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', 'reports', 'retrieval-benchmark-report.md')
const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

/** Deterministic hashing embedding used only when Ollama/bge-m3 is unavailable. */
function hashEmbed(text, dims = 128) {
  const vector = new Array(dims).fill(0)
  const source = String(text).toLowerCase()
  const tokens = []
  for (const run of source.match(/[\u4e00-\u9fff]+/g) ?? []) {
    for (let i = 0; i + 1 < run.length; i += 1) tokens.push(run.slice(i, i + 2))
    if (run.length === 1) tokens.push(run)
  }
  for (const word of source.match(/[a-z0-9][a-z0-9_-]{2,}/g) ?? []) tokens.push(word)
  for (const token of tokens) {
    let hash = 0
    for (const char of token) hash = (hash * 31 + char.codePointAt(0)) >>> 0
    vector[hash % dims] += 1
  }
  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0)) || 1
  return Float32Array.from(vector.map(value => value / norm))
}

/** Token overlap reranker used as a TEST DOUBLE for the optional interface. */
function createRerankDouble() {
  const server = http.createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
    const queryTokens = new Set(String(body.query ?? '').toLowerCase().match(/[\u4e00-\u9fff]{2,}|[a-z0-9]{3,}/g) ?? [])
    const documents = Array.isArray(body.documents) ? body.documents : []
    const scored = documents.map((document, index) => {
      const text = String(document).toLowerCase()
      let overlap = 0
      for (const token of queryTokens) if (text.includes(token)) overlap += 1
      return { index, relevance_score: overlap / Math.max(queryTokens.size, 1) }
    })
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ results: scored }))
  })
  return server
}

function metricsFor(rankedIds, relevant, confusable) {
  const relevantSet = new Set(relevant)
  const confusableSet = new Set(confusable)
  const recallAt = k => {
    if (relevant.length === 0) return null
    const hits = rankedIds.slice(0, k).filter(id => relevantSet.has(id)).length
    return hits / relevant.length
  }
  const mrr = (() => {
    if (relevant.length === 0) return null
    const position = rankedIds.findIndex(id => relevantSet.has(id))
    return position === -1 ? 0 : 1 / (position + 1)
  })()
  const dcg = (() => {
    let sum = 0
    rankedIds.slice(0, 10).forEach((id, index) => {
      if (relevantSet.has(id)) sum += 1 / Math.log2(index + 2)
    })
    let ideal = 0
    for (let i = 0; i < Math.min(relevant.length, 10); i += 1) ideal += 1 / Math.log2(i + 2)
    return ideal === 0 ? null : sum / ideal
  })()
  const confusion = confusableSet.size === 0 ? null : rankedIds.slice(0, 5).filter(id => confusableSet.has(id)).length
  return { recall5: recallAt(5), recall10: recallAt(10), mrr, ndcg10: dcg, confusion }
}

function aggregate(rows) {
  const pick = key => rows.map(row => row.metrics[key]).filter(value => value !== null && Number.isFinite(value))
  const mean = values => values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0) / values.length
  const confusions = rows.map(row => row.metrics.confusion).filter(value => value !== null)
  return {
    recall5: mean(pick('recall5')),
    recall10: mean(pick('recall10')),
    mrr: mean(pick('mrr')),
    ndcg10: mean(pick('ndcg10')),
    confusionAvg: mean(confusions),
    cases: rows.length,
  }
}

const format = value => value === null || value === undefined ? '—' : value.toFixed(3)

async function main() {
  const documents = JSON.parse(await fs.readFile(path.join(FIXTURES, 'documents.json'), 'utf8')).documents
  const cases = JSON.parse(await fs.readFile(path.join(FIXTURES, 'cases.json'), 'utf8')).cases
  const root = path.join(os.tmpdir(), `hkb-bench-${Date.now().toString(36)}`)
  await ensureKb(root)
  const index = await openIndex(root)
  for (const document of documents) {
    index.upsertItem({ id: document.id, type: document.type, title: document.title, book_ids: ['bk_bench'], chapter_ids: [`${document.id}_ch`], review_status: 'passed', updated_at: new Date().toISOString() })
    index.replaceChunks('item', document.id, [{
      text: `${document.title}\n${document.text}`,
      ordinal: 0,
      book_id: 'bk_bench',
      chapter_id: `${document.id}_ch`,
      title: document.title,
    }])
  }

  // Real model when available; otherwise a labelled deterministic fallback.
  const realProbe = await probeEmbedding({ baseURL: 'http://127.0.0.1:11434', model: 'bge-m3', dim: 1024, timeoutMs: 4000 })
  const mode = realProbe.status === 'ready' ? 'REAL' : 'SIMULATED'
  const config = normalizeConfig({
    embedding: mode === 'REAL'
      ? { baseURL: 'http://127.0.0.1:11434', model: 'bge-m3', dim: 1024 }
      : { baseURL: 'http://127.0.0.1:11434', model: 'sim-hash', dim: 128 },
    retrieval: { minVectorSimilarity: mode === 'REAL' ? 0.45 : 0 },
  })
  const fingerprint = specFingerprint(config)
  const embedQuery = mode === 'REAL' ? undefined : async text => hashEmbed(text)
  for (const document of documents) {
    const vector = mode === 'REAL'
      ? await embedText(config.embedding, `${document.title}\n${document.text}`)
      : hashEmbed(`${document.title}\n${document.text}`)
    index.upsertEmbedding({
      owner_kind: 'item', owner_id: document.id, ordinal: 0,
      model: config.embedding.model, dim: vector.length, vector, profile_fingerprint: fingerprint,
    })
  }

  const rerankServer = createRerankDouble()
  await new Promise(resolve => rerankServer.listen(0, '127.0.0.1', resolve))
  const rerankEndpoint = `http://127.0.0.1:${rerankServer.address().port}`

  const modes = {
    fulltext: { useVector: false },
    vector: { useVector: true, weights: { fulltext: 0, vector: 1 } },
    hybrid: { useVector: true },
    'hybrid+rerank': { useVector: true, rerankConfig: { enabled: true, baseURL: rerankEndpoint, model: 'rerank-double', timeoutMs: 2000, topN: 20 } },
  }
  const runs = {}
  for (const [name, options] of Object.entries(modes)) {
    const rows = []
    for (const testCase of cases) {
      const search = await searchKnowledge({ root, index, config }, { query: testCase.query, limit: 10, embedQuery, ...options })
      const rankedIds = search.hits.map(hit => hit.owner_id)
      rows.push({ case: testCase, rankedIds, metrics: metricsFor(rankedIds, testCase.relevant, testCase.confusable), rerank: search.rerank })
    }
    runs[name] = { rows, summary: aggregate(rows) }
  }

  // Vector backend comparison (spec §8.2): the SQLite `vec0` path against the
  // exact JS scan. vec0 0.1.x is an exact full scan in C, so recall is expected
  // to stay 1.0; the numbers show where the scan runs, not an approximation.
  const comparisons = []
  for (const testCase of cases) {
    const queryVector = mode === 'REAL' ? await embedText(config.embedding, testCase.query) : hashEmbed(testCase.query)
    const vectorOptions = { model: config.embedding.model, limit: 10, fingerprint }
    const exactHits = index.vectorSearch(queryVector, { ...vectorOptions, backend: 'bruteforce' })
    let viaVec = []
    const vecTimes = []
    const exactTimes = []
    for (let rep = 0; rep < 5; rep += 1) {
      const vecStart = performance.now()
      viaVec = index.vectorSearch(queryVector, { ...vectorOptions, backend: 'ann' })
      vecTimes.push(performance.now() - vecStart)
      const exactStart = performance.now()
      index.vectorSearch(queryVector, { ...vectorOptions, backend: 'bruteforce' })
      exactTimes.push(performance.now() - exactStart)
    }
    const exactIds = new Set(exactHits.map(hit => hit.owner_id))
    const matched = viaVec.filter(hit => exactIds.has(hit.owner_id)).length
    const overlap = Math.min(viaVec.length, exactHits.length) === 0 ? 1 : matched / Math.min(viaVec.length, exactHits.length)
    comparisons.push({ query: testCase.query, overlap, vecTimes, exactTimes })
  }
  const percentile = (values, q) => {
    const sorted = [...values].sort((a, b) => a - b)
    return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]
  }
  const allVec = comparisons.flatMap(entry => entry.vecTimes)
  const allExact = comparisons.flatMap(entry => entry.exactTimes)
  const vectorBackend = {
    queries: comparisons.length,
    recall10: comparisons.reduce((sum, entry) => sum + entry.overlap, 0) / Math.max(1, comparisons.length),
    vecP50: percentile(allVec, 0.5),
    vecP95: percentile(allVec, 0.95),
    exactP50: percentile(allExact, 0.5),
    exactP95: percentile(allExact, 0.95),
  }
  console.log(`[vector-backend] ${JSON.stringify(vectorBackend)}`)

  // Same ordering from the two public entry points.
  const orderHits = []
  for (const caseId of ['c1', 'c5', 'c9']) {
    const testCase = cases.find(entry => entry.id === caseId)
    const search = await searchKnowledge({ root, index, config }, { query: testCase.query, limit: 5, embedQuery })
    const asked = await askKnowledge({ root, index, config }, { question: testCase.query, limit: 5, synthesize: false, useVector: true, embedQuery })
    const left = search.hits.map(hit => hit.owner_id)
    const right = asked.evidence.map(entry => entry.owner_id)
    orderHits.push({ caseId, same: JSON.stringify(left) === JSON.stringify(right), left, right })
  }
  check('hkb_ask and hkb_knowledge_search share one ordering', orderHits.every(entry => entry.same), orderHits.map(entry => `${entry.caseId}:${entry.same}`).join(','))

  // No-material honesty: with the similarity floor, an unrelated question must not
  // produce evidence. This is only asserted in REAL mode (the simulated embeddings
  // have no meaningful similarity distribution).
  const noAnswerCase = cases.find(entry => entry.category === '无材料问题')
  let noAnswer = 'NOT RUN'
  if (mode === 'REAL') {
    const asked = await askKnowledge({ root, index, config }, { question: noAnswerCase.query, limit: 8, synthesize: false, useVector: true })
    noAnswer = asked.coverage === 'none' ? 'PASS' : 'FAIL'
    check('no-material question reports a gap', asked.coverage === 'none', `coverage=${asked.coverage}`)
  } else {
    console.log(`NOT RUN [REAL] no-material honesty (${mode} embeddings have no meaningful similarity floor)`)
  }

  // Reranker failure must fall back to hybrid order without pretending to rerank.
  const before = runs.hybrid.rows[0].rankedIds
  const fallback = await searchKnowledge({ root, index, config }, { query: cases[0].query, limit: 10, embedQuery, rerankConfig: { enabled: true, baseURL: 'http://127.0.0.1:1', model: 'x', timeoutMs: 500 } })
  check('reranker failure falls back with an honest status', fallback.rerank.enabled === true && fallback.rerank.applied === false && JSON.stringify(fallback.hits.map(hit => hit.owner_id)) === JSON.stringify(before), JSON.stringify(fallback.rerank))

  // The new chain must not underperform the full-text baseline.
  const baseline = runs.fulltext.summary
  const hybrid = runs.hybrid.summary
  check(`${mode}: hybrid Recall@5 >= fulltext baseline`, hybrid.recall5 !== null && baseline.recall5 !== null && hybrid.recall5 + 1e-9 >= baseline.recall5, `${hybrid.recall5?.toFixed(3)} vs ${baseline.recall5?.toFixed(3)}`)
  check(`${mode}: hybrid nDCG@10 >= fulltext baseline`, hybrid.ndcg10 !== null && baseline.ndcg10 !== null && hybrid.ndcg10 + 1e-9 >= baseline.ndcg10, `${hybrid.ndcg10?.toFixed(3)} vs ${baseline.ndcg10?.toFixed(3)}`)

  // Report.
  const lines = [
    '# 检索基准报告',
    '',
    `> 模式：**${mode}**（${mode === 'REAL' ? '真实 bge-m3 嵌入' : '模拟哈希嵌入，仅验证机制'}）；rerank 列为 **测试替身**（token overlap），不是真实 reranker。`,
    `> 生成时间：${new Date().toISOString()}`,
    '',
    '## 汇总',
    '',
    '| 方法 | Recall@5 | Recall@10 | MRR | nDCG@10 | 易混淆命中@5 |',
    '|---|---|---|---|---|---|',
  ]
  for (const [name, run] of Object.entries(runs)) {
    lines.push(`| ${name} | ${format(run.summary.recall5)} | ${format(run.summary.recall10)} | ${format(run.summary.mrr)} | ${format(run.summary.ndcg10)} | ${format(run.summary.confusionAvg)} |`)
  }
  lines.push('', '## 分类结果（hybrid+rerank 之外的 hybrid）', '', '| 类别 | 用例 | Recall@5 | MRR | 易混淆命中 |', '|---|---|---|---|---|')
  const categories = new Map()
  for (const row of runs.hybrid.rows) {
    const list = categories.get(row.case.category) ?? []
    list.push(row)
    categories.set(row.case.category, list)
  }
  for (const [category, rows] of categories) {
    const summary = aggregate(rows)
    lines.push(`| ${category} | ${rows.length} | ${format(summary.recall5)} | ${format(summary.mrr)} | ${format(summary.confusionAvg)} |`)
  }
  lines.push('', '## 逐例（hybrid）', '', '| 用例 | 类别 | 相关 | 返回前 5 | Recall@5 | 易混淆命中 |', '|---|---|---|---|---|---|')
  for (const row of runs.hybrid.rows) {
    lines.push(`| ${row.case.id} | ${row.case.category} | ${row.case.relevant.join(',') || '—'} | ${row.rankedIds.slice(0, 5).join(',') || '—'} | ${format(row.metrics.recall5)} | ${format(row.metrics.confusion)} |`)
  }
  lines.push('', '## 向量后端对照（vec0 vs 精确扫描）', '', '| 指标 | vec0 | 精确扫描 |', '|---|---|---|',
    `| Recall@10 | ${format(vectorBackend.recall10)} | 1.000（基准） |`,
    `| p50 (ms) | ${vectorBackend.vecP50.toFixed(3)} | ${vectorBackend.exactP50.toFixed(3)} |`,
    `| p95 (ms) | ${vectorBackend.vecP95.toFixed(3)} | ${vectorBackend.exactP95.toFixed(3)} |`,
    `| 查询数（每例 5 次重复） | ${vectorBackend.queries} | ${vectorBackend.queries} |`,
    '', '> 夹具库只有 14 篇文档，毫秒数用于确认「两条路给出同一答案」；规模曲线见 `reports/vec-index-report.md`。', '')
  lines.push('', '## 说明与限制', '',
    '- 本轮为夹具库（14 篇文档），不是完整知识库；指标用于管线对照，不宣称通用语义能力。',
    `- 嵌入：${mode === 'REAL' ? '本机 Ollama bge-m3（1024 维）' : '模拟哈希（128 维）'}；两种模式的数字不可互比。`,
    '- rerank 使用测试替身（token overlap）验证接口与回退；真实 reranker 未安装，真实排序效果未评估。',
    `- 无材料诚实性：${noAnswer}（仅 REAL 模式断言）。`,
    '- 易混淆命中：confusable 集合中出现在前 5 的条数均值；越小越好。',
    '', '## 复跑', '', '```bash\nnode test/retrieval-benchmark.mjs\n```', '')
  await fs.writeFile(REPORT, lines.join('\n'), 'utf8')

  console.log(`\n${mode} summary:`, JSON.stringify(Object.fromEntries(Object.entries(runs).map(([name, run]) => [name, run.summary]))))
  console.log(`report: ${REPORT}`)
  await new Promise(resolve => rerankServer.close(resolve))
  index.close?.()
  await fs.rm(root, { recursive: true, force: true }).catch(() => {})
}

await main()
  .catch(error => check('benchmark completed', false, String(error?.stack ?? error).slice(0, 500)))
  .finally(() => {
    const failed = results.filter(entry => !entry.ok)
    console.log(`\nBENCH ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} assertions)`)
    if (failed.length > 0) process.exitCode = 1
  })
