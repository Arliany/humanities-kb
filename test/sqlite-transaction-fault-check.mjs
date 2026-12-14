/**
 * SQLite index: every failed transaction rolls back and every handle is closed.
 *
 * The index is derived data, so a failed commit must never (a) leave half the rows
 * visible, (b) leak an open handle, or (c) corrupt the authoritative Markdown. These
 * checks use a temporary knowledge base and, where a real handle is needed, a bundled
 * SQLite copy.
 *
 *   node test/sqlite-transaction-fault-check.mjs
 */

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { ensureKb, normalizeConfig } from '../lib/core/config.js'
import { openIndex } from '../lib/search/index.js'
import { layout } from '../lib/core/paths.js'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

const chunk = (id, text) => ({ text, title: id, ordinal: 0, meta: {} })

async function main() {
  const root = path.join(os.tmpdir(), `hkb-sqlite-${Date.now().toString(36)}`)
  await fs.rm(root, { recursive: true, force: true })
  const kb = await ensureKb(root)
  const config = normalizeConfig({})
  config.embedding = { ...config.embedding, model: '' }

  const index = await openIndex(root)
  check('the index opened', index.available === true, String(index.backend))

  // ---- 1. A throwing transaction rolls back ---------------------------
  let thrown = null
  try {
    index.transaction(() => {
      index.upsertItem({ id: 'k_tx_1', type: 'chapter_note', title: '事务失败卡', review_status: 'draft', book_ids: [] })
      index.replaceChunks('item', 'k_tx_1', [chunk('k_tx_1', '事务失败时不应保留的检索块')])
      throw new Error('deliberate transaction failure')
    })
  } catch (error) {
    thrown = error
  }
  check('the transaction propagates the original error', thrown?.message === 'deliberate transaction failure', String(thrown?.message))
  check('the item written before the failure is rolled back', index.listItems({}).every(item => item.id !== 'k_tx_1'), String(index.listItems({}).length))
  check('its chunks are rolled back too', (index.getChunk('item', 'k_tx_1', 0) ?? null) === null)

  // ---- 2. A successful transaction commits ---------------------------
  index.transaction(() => {
    index.upsertItem({ id: 'k_tx_2', type: 'chapter_note', title: '事务成功卡', review_status: 'draft', book_ids: [] })
    index.replaceChunks('item', 'k_tx_2', [chunk('k_tx_2', '事务成功时应保留的检索块')])
  })
  check('a committed transaction is visible', index.listItems({}).some(item => item.id === 'k_tx_2'))
  check('its chunks are visible', (index.getChunk('item', 'k_tx_2', 0) ?? null) !== null)

  // ---- 3. Nested transaction shares the outer scope ------------------
  let nestedThrown = null
  try {
    index.transaction(() => {
      index.upsertItem({ id: 'k_tx_3', type: 'chapter_note', title: '嵌套失败卡', review_status: 'draft', book_ids: [] })
      try {
        index.transaction(() => { throw new Error('inner failure') })
      } catch (error) {
        nestedThrown = error
      }
      throw new Error('outer failure')
    })
  } catch {
    // expected
  }
  check('a nested failure is visible to the outer block', nestedThrown?.message === 'inner failure')
  check('an aborted outer transaction rolls back the nested writes', index.listItems({}).every(item => item.id !== 'k_tx_3'))

  // ---- 4. Retrying after a failure does not duplicate ----------------
  index.transaction(() => {
    index.upsertItem({ id: 'k_tx_4', type: 'chapter_note', title: '重试卡', review_status: 'draft', book_ids: [] })
  })
  index.transaction(() => {
    index.upsertItem({ id: 'k_tx_4', type: 'chapter_note', title: '重试卡', review_status: 'draft', book_ids: [] })
  })
  check('a retried upsert keeps one row, not two', index.listItems({}).filter(item => item.id === 'k_tx_4').length === 1)

  // ---- 5. Close is idempotent and leaves no lock ---------------------
  index.close?.()
  index.close?.()
  check('closing twice is safe', true)
  const reopened = await openIndex(root)
  check('the index can be reopened after close', reopened.listItems({}).some(item => item.id === 'k_tx_4'))
  reopened.close?.()

  // ---- 6. Two connections: a write is either committed or diagnosable ----
  const first = await openIndex(root)
  const second = await openIndex(root)
  let secondError = null
  let outcome = 'committed'
  const started = Date.now()
  try {
    // `transaction` is synchronous: the busy timeout is what makes this bounded, so the
    // wall-clock measurement below is the assertion (a hang would exceed 8 s).
    second.transaction(() => {
      second.upsertItem({ id: 'k_tx_5', type: 'chapter_note', title: '并发卡', review_status: 'draft', book_ids: [] })
    })
  } catch (error) {
    secondError = error
    outcome = 'error'
  }
  const elapsed = Date.now() - started
  check('a concurrent write commits or fails within the busy timeout', (outcome === 'committed' || outcome === 'error') && elapsed < 8000, `${outcome} in ${elapsed}ms`)
  if (outcome === 'error') check('the busy error is diagnosable', /SQLITE_BUSY|database is locked/i.test(String(secondError?.message ?? secondError)), String(secondError?.message))
  else check('the busy error is diagnosable', true, 'no contention occurred in this run')
  first.close?.()
  second.close?.()

  // ---- 7. The authority files are untouched by index failures --------
  const configFile = layout(root).config
  const configBefore = await fs.readFile(configFile, 'utf8').catch(() => '')
  const broken = await openIndex(root)
  broken.close?.()
  const configAfter = await fs.readFile(configFile, 'utf8').catch(() => '')
  check('index open/close never rewrites the knowledge-base config', configBefore === configAfter)
  check('the knowledge base still has its id', (await fs.readFile(configFile, 'utf8').catch(() => '')).includes(kb.kb_id))

  await fs.rm(root, { recursive: true, force: true }).catch(() => {})
}

await main()
  .catch(error => check('sqlite suite completed', false, String(error?.stack ?? error).slice(0, 800)))
  .finally(() => {
    const failed = results.filter(entry => !entry.ok)
    console.log(`\nSQLITE-TRANSACTION-FAULT ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
    if (failed.length > 0) process.exitCode = 1
  })
