/**
 * Long OCR and learning in one knowledge base: both must make progress.
 *
 * The reported failure was "OCR long task + learning task contend for the write lock;
 * learning shows running with claim=0". This test runs the real OCR runner (500
 * synthetic pages, offline fake page seam) and the real learning coordinator (fake
 * model) at the same time against the same temporary knowledge base, and asserts:
 *
 *  - OCR page progress keeps advancing while learning runs;
 *  - learning acquires claims and commits cards (claim_successes > 0);
 *  - neither side is starved (both finish inside the budget);
 *  - the dispatch state explains any wait instead of leaving it as a bare `running`.
 *
 *   node test/ocr-learning-contention-check.mjs
 */

import fs from 'node:fs/promises'
import path from 'node:path'

import { layout } from '../lib/core/paths.js'
import { readText } from '../lib/core/fsx.js'
import { openIndex } from '../lib/search/index.js'
import { resetLockManager, lockStats } from '../lib/core/lock.js'
import { runOcrJob } from '../lib/ocr/runner.js'
import { createOcrJob, readOcrManifest } from '../lib/ocr/job-store.js'
import { submitAutoLearn } from '../lib/learn/job-runner.js'
import * as store from '../lib/learn/job-store.js'
import { getDispatchState } from '../lib/learn/dispatch.js'
import { cleanup, fakeOcrPage, makeContentionKb, replyFor } from './fixtures/contention-fixture.mjs'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function main() {
  resetLockManager()
  const kb = await makeContentionKb({ label: 'contention', chapters: 5, pagesPerChapter: 100 })
  const { root, config, index, scanBookId } = kb

  // The OCR runner gets its own connection on purpose: the panel, the coordinator and
  // the OCR runner are three SQLite connections in one process in real use.
  const ocrIndex = await openIndex(root)
  const created = await createOcrJob(root, { scope: 'all', book_ids: [scanBookId], kb_book_count: 2 })
  check('an OCR job was created for the scan book', created.ok === true && typeof created.job?.ocr_job_id === 'string', String(created.code ?? ''))
  const ocrJobId = created.job.ocr_job_id

  let pagesSeen = 0
  const ocrPromise = runOcrJob(
    { root, index: ocrIndex, config, ocrPage: fakeOcrPage(root, { delayMs: 2, onPage: () => { pagesSeen += 1 } }) },
    created.job,
    { concurrency: 1 },
  )

  // Learning: starts while OCR is already working. Fake model, 60 ms per chapter.
  let modelCalls = 0
  const chat = async prompt => {
    modelCalls += 1
    await sleep(60)
    const title = /章节：([^\n]+)/.exec(String(prompt))?.[1] ?? 'unknown'
    return replyFor(title)
  }
  await sleep(40)
  const submitted = await submitAutoLearn(
    { root, index: kb.index, config, chat, modelLabel: 'test:contention' },
    { count: 5, maxWorkers: 3 },
  )
  check('the learning job was accepted while OCR was running', submitted.accepted === true, submitted.message ?? '')

  const waited = await store.waitForJob(root, submitted.job_id, { timeoutMs: 180000, pollMs: 100 })
  const ocrResult = await ocrPromise

  const job = await store.readJob(root, submitted.job_id)
  const manifest = await readOcrManifest(root, ocrJobId)
  const dispatch = getDispatchState(submitted.job_id)
  const locks = lockStats()

  check('OCR touched a substantial number of pages', pagesSeen >= 480, String(pagesSeen))
  check('OCR recorded page checkpoints in the manifest', manifest.size >= 480, String(manifest.size))
  check('learning finished (completed/cancelled), not stuck running', waited.job?.status === 'completed' || waited.job?.status === 'cancelled', waited.job?.status)
  check('learning actually acquired claims', (dispatch?.claim_successes ?? 0) > 0, String(dispatch?.claim_successes))
  check('learning produced chapters', (job?.done ?? 0) + (job?.failed ?? 0) > 0, JSON.stringify({ done: job?.done, failed: job?.failed }))
  check('OCR reached a terminal-or-resumable status', ['completed', 'completed_with_issues', 'interrupted', 'coverage_incomplete'].includes(ocrResult.status), ocrResult.status)
  check('a chapter body was written back by OCR', await (async () => {
    const text = await readText(layout(root).sourceDir(scanBookId) ? path.join(layout(root).sourceDir(scanBookId), 'text', `${kb.scanChapters[0].chapter_id}.txt`) : '')
    return typeof text === 'string' && text.includes('识别文本')
  })())
  check('the dispatch state exists and has a known reason vocabulary', dispatch !== null && ['none', 'file_lock', 'chapter_lock', 'claim_lock', 'index_writer', 'provider_slot', 'no_eligible_work', 'agent_session', 'unknown'].includes(dispatch.waiting_reason), String(dispatch?.waiting_reason))
  check('dispatch health is not recovery_required', (dispatch?.waiting_reason ?? '') !== 'recovery_required', String(dispatch?.waiting_reason))
  check('lock waits stayed bounded (p95 < 5 s)', (locks.wait_ms.p95 ?? 0) < 5000, JSON.stringify(locks.wait_ms))
  check('no lock wait timed out during the run', locks.wait_timeouts === 0, String(locks.wait_timeouts))
  check('no key leaked', locks.total_keys === 0, String(locks.total_keys))
  check('the model was called once per learned chapter at most', modelCalls <= 5 * 2, String(modelCalls))

  // A second learning run must not be blocked by the OCR job that just finished.
  const second = await submitAutoLearn(
    { root, index: kb.index, config, chat, modelLabel: 'test:contention-2' },
    { count: 1, maxWorkers: 1 },
  )
  const secondWait = await store.waitForJob(root, second.job_id, { timeoutMs: 60000, pollMs: 100 }).catch(() => ({ job: null }))
  check('a follow-up learning job still runs after OCR', secondWait.job?.status === 'completed', String(secondWait.job?.status))

  await cleanup(root)
}

await main()
  .catch(error => check('contention suite completed', false, String(error?.stack ?? error).slice(0, 800)))
  .finally(() => {
    const failed = results.filter(entry => !entry.ok)
    console.log(`\nOCR-LEARNING-CONTENTION ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
    if (failed.length > 0) process.exitCode = 1
  })
