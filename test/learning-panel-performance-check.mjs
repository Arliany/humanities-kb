/**
 * Panel performance section + job-guard contract checks (Phase 1, Sprint 5).
 *
 * The panel must expose the real worker/perf numbers (not static text), read the
 * in-memory snapshot instead of re-scanning JSONL on every poll, and refuse a second
 * learning job or a purge while one is active (the old `JOB` constant was never set).
 *
 *   node --experimental-sqlite test/learning-panel-performance-check.mjs
 */

import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

import { ensureKb } from '../lib/core/config.js'
import { layout } from '../lib/core/paths.js'
import { writeJson } from '../lib/core/fsx.js'
import { startPanelServer } from '../panel/server.mjs'
import { createJobTrace } from '../lib/learn/perf-trace.js'
import * as store from '../lib/learn/job-store.js'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

async function freePort() {
  const server = http.createServer()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  await new Promise(resolve => server.close(resolve))
  return port
}

async function main() {
  const root = path.join(os.tmpdir(), `hkb-panelperf-${Date.now().toString(36)}`)
  await fs.rm(root, { recursive: true, force: true })
  const kb = await ensureKb(root)
  // Panel override: 5 workers (plugin default stays 4).
  await writeJson(path.join(root, 'config', 'panel.json'), { provider: 'ollama', model: 'qwen3:8b', learning: { max_workers: 5 } })

  const job = (await store.createJob(root, {
    kb_id: kb.kb_id,
    request: { count: 3, modelLabel: 'test:perf', ocr: false, max_workers: 5 },
    total: 3,
    planned: [],
    timeout_ms: 30000,
    deadline_at: new Date(Date.now() + 60000).toISOString(),
  })).job

  const trace = await createJobTrace({ root, jobId: job.job_id, kbId: kb.kb_id, provider: 'openai', model: 'deepseek-flash', maxWorkers: 5 })
  for (const [index, duration] of [10, 300, 100].entries()) {
    await trace.record({
      kind: 'chapter',
      chapter_id: `bk_perf_ch${index + 1}`,
      book_id: 'bk_perf',
      worker_id: `worker-0${index + 1}`,
      input_fingerprint: `fp${index}`,
      llm_request_count: 1,
      input_tokens: 1000,
      output_tokens: 500,
      llm_latency_ms: duration,
      evidence_validation_ms: 2,
      card_file_write_ms: 3,
      sqlite_index_ms: 4,
      total_duration_ms: duration,
      card_count: 2,
      evidence_verified: 2,
      outcome: 'committed',
    })
  }
  await trace.record({ kind: 'batch', batch_id: 'b1', cards: 6, chapters: 3, duration_ms: 20 })
  await trace.record({ kind: 'embedding', new: 4, cached: 2, failed_pending: 0, duration_ms: 30 })
  await trace.finish({ status: 'completed' })

  const port = await freePort()
  const started = await startPanelServer({ kb: root, port, skipProcessLock: true })
  const base = `http://127.0.0.1:${started.server.address().port}`
  try {
    const status = await fetch(`${base}/api/status`).then(response => response.json())
    check('status exposes the effective worker setting', status.learning?.max_workers === 5, JSON.stringify(status.learning?.max_workers))
    check('status carries the live perf snapshot', status.learning?.perf?.job_id === job.job_id && status.learning?.perf?.committed_chapters === 3, JSON.stringify({ job: status.learning?.perf?.job_id, c: status.learning?.perf?.committed_chapters }))
    check('status carries lease counters', status.learning?.leases !== undefined && status.learning.leases !== null)

    const perf = await fetch(`${base}/api/learning/perf?job_id=${encodeURIComponent(job.job_id)}&limit=10`).then(response => response.json())
    check('perf API returns the in-memory snapshot', perf.ok === true && perf.job_id === job.job_id && perf.source === 'memory', perf.source)
    check('chapters are ordered by duration (slowest first)', (perf.chapters ?? []).length === 3 && perf.chapters[0].total_duration_ms === 300 && perf.chapters[2].total_duration_ms === 10, JSON.stringify(perf.chapters?.map(chapter => chapter.total_duration_ms)))
    check('chapter rows carry the stage timings', perf.chapters[0].llm_latency_ms === 300 && perf.chapters[0].card_count === 2)
    check('tokens are present when known', perf.chapters[0].input_tokens === 1000 && perf.chapters[0].output_tokens === 500)
    check('batch and embedding aggregates are exposed', perf.batches === 1 && perf.embedding.new === 4 && perf.embedding.cached === 2, JSON.stringify({ b: perf.batches, e: perf.embedding }))
    const raw = JSON.stringify(perf)
    check('perf payload contains no prompt, key or absolute path', !/prompt|api[_-]?key|authorization|C:\\\\|\/Users\//i.test(raw))

    // No job id → current job's snapshot, still lightweight.
    const current = await fetch(`${base}/api/learning/perf`).then(response => response.json())
    check('perf API defaults to the current job', current.ok === true && current.job_id === job.job_id)

    // Job uniqueness guard: an active job blocks a second submission.
    const second = await fetch(`${base}/api/learn`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ count: 1 }) })
    const secondBody = await second.json()
    check('a second panel submission is refused with the active job id', second.status === 409 && secondBody.job_id === job.job_id, JSON.stringify({ status: second.status, job_id: secondBody.job_id }))

    // Busy guard: purge planning must refuse while a learning job is active.
    const purge = await fetch(`${base}/api/purge/plan`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ modules: ['cards'], scope: { all: true } }) }).then(response => response.json())
    check('purge is blocked while a learning job is active', purge.ok === false && (purge.plan?.blockers ?? []).length > 0, JSON.stringify(purge.plan?.blockers?.map(blocker => blocker.code ?? blocker.message)))

    const html = await fetch(`${base}/`).then(response => response.text())
    check('panel has the performance section', html.includes('学习性能监控') && html.includes('perfWorkers') && html.includes('perfLoad') && html.includes('perfStats'))
    check('panel no longer exposes the dead JOB guard text', !html.includes('JOB.running'))
  } finally {
    await new Promise(resolve => started.server.close(resolve))
    await fs.rm(root, { recursive: true, force: true }).catch(() => {})
  }
}

await main()
  .catch(error => check('panel performance suite completed', false, String(error?.stack ?? error).slice(0, 600)))
  .finally(() => {
    const failed = results.filter(entry => !entry.ok)
    console.log(`\nPANEL-PERF ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
    if (failed.length > 0) process.exitCode = 1
  })
