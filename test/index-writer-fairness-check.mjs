/**
 * Index-writer fairness: one slow writer must not starve the other side.
 *
 * The index is the only resource OCR and learning genuinely share, and in production
 * three connections live in one process (panel, coordinator, OCR runner). Two things
 * must hold:
 *
 *  - the in-process write queue is FIFO, so a burst of page-checkpoint writes cannot
 *    jump ahead of a batch card commit (and vice versa);
 *  - a wait is bounded: busy_timeout is configured, and every transaction either
 *    commits or raises a diagnosable SQLITE_BUSY — never an unbounded spin.
 *
 *   node test/index-writer-fairness-check.mjs
 */

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { ensureKb, normalizeConfig } from '../lib/core/config.js'
import { openIndex } from '../lib/search/index.js'
import { lockStats, resetLockManager, withFileLock } from '../lib/core/lock.js'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function main() {
  resetLockManager()
  const root = path.join(os.tmpdir(), `hkb-indexfair-${Date.now().toString(36)}`)
  await fs.rm(root, { recursive: true, force: true })
  await ensureKb(root)
  const config = normalizeConfig({})
  config.embedding = { ...config.embedding, model: '' }
  const index = await openIndex(root)
  const indexKey = path.join(root, 'indexes', 'index.sqlite')

  // ---- 1. FIFO: a late OCR checkpoint cannot jump a queued batch commit ----
  const order = []
  // A slow owner stands in for the SQLite write transaction held by the other side.
  const slow = withFileLock(indexKey, async () => {
    order.push('slow-start')
    await sleep(80)
    order.push('slow-end')
  }, { owner: { type: 'ocr', id: 'ocr_job_1' } })
  await sleep(5)
  const batch = withFileLock(indexKey, async () => { order.push('batch-commit') }, { owner: { type: 'learning', id: 'job_1' } })
  const checkpoint = withFileLock(indexKey, async () => { order.push('ocr-checkpoint') }, { owner: { type: 'ocr', id: 'ocr_job_1' } })
  await Promise.all([slow, batch, checkpoint])
  check('writers are served in submission order', order.join(',') === 'slow-start,slow-end,batch-commit,ocr-checkpoint', order.join(','))
  check('the batch commit is not starved by page checkpoints', order.indexOf('batch-commit') < order.indexOf('ocr-checkpoint'))

  // ---- 2. A long transaction does not hold the lock forever ---------------
  const started = Date.now()
  for (let at = 0; at < 40; at += 1) {
    await withFileLock(indexKey, async () => {
      index.upsertItem({ id: `k_fair_${at}`, type: 'chapter_note', title: `公平性 ${at}`, review_status: 'draft', book_ids: [] })
    })
  }
  const perWrite = (Date.now() - started) / 40
  check('a card write is a short critical section (< 100 ms average)', perWrite < 100, `${perWrite.toFixed(1)}ms`)

  // ---- 3. Transactions commit or fail, never hang ------------------------
  let failed = null
  const txStarted = Date.now()
  try {
    index.transaction(() => {
      for (let at = 0; at < 200; at += 1) {
        index.upsertItem({ id: `k_batch_${at}`, type: 'chapter_note', title: `批量 ${at}`, review_status: 'draft', book_ids: [] })
        index.replaceChunks('item', `k_batch_${at}`, [{ text: `批量检索块 ${at}`, title: `批量 ${at}`, ordinal: 0, meta: {} }])
      }
    })
  } catch (error) {
    failed = error
  }
  const txMs = Date.now() - txStarted
  check('a 200-item index transaction completes or fails, never hangs', failed === null || /SQLITE_BUSY|database is locked/i.test(String(failed?.message)), `${txMs}ms ${String(failed?.message ?? '')}`)
  check('the batch transaction is fast enough for a short critical section', txMs < 5000, `${txMs}ms`)
  check('all 200 items are visible after the commit', index.listItems({}).filter(item => String(item.id).startsWith('k_batch_')).length === 200, String(index.listItems({}).filter(item => String(item.id).startsWith('k_batch_')).length))

  // ---- 4. Rollback leaves the previous state intact ---------------------
  const before = index.listItems({}).length
  try {
    index.transaction(() => {
      index.upsertItem({ id: 'k_fair_rollback', type: 'chapter_note', title: '回滚', review_status: 'draft', book_ids: [] })
      throw new Error('rollback please')
    })
  } catch {
    // expected
  }
  check('a failed transaction does not change the item count', index.listItems({}).length === before, `${index.listItems({}).length} vs ${before}`)

  // ---- 5. Wait distribution stays bounded -------------------------------
  const locks = lockStats()
  check('index waits were sampled in FIFO mode', locks.wait_ms.count >= 2, JSON.stringify(locks.wait_ms))
  check('no index wait exceeded 5 s', (locks.wait_ms.max ?? 0) < 5000, JSON.stringify(locks.wait_ms))
  check('no wait timed out (a timeout here would be an error, not a slow disk)', locks.wait_timeouts === 0, String(locks.wait_timeouts))

  index.close?.()
  await fs.rm(root, { recursive: true, force: true }).catch(() => {})
}

await main()
  .catch(error => check('index fairness suite completed', false, String(error?.stack ?? error).slice(0, 800)))
  .finally(() => {
    const failed = results.filter(entry => !entry.ok)
    console.log(`\nINDEX-WRITER-FAIRNESS ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
    if (failed.length > 0) process.exitCode = 1
  })
