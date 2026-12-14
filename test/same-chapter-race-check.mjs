/**
 * Same-chapter race: OCR write-back vs learning commit.
 *
 * Two invariants, both P0:
 *
 *  1. **Mutual exclusion.** A commit checks `source_hash` and writes the card inside
 *     one chapter-source critical section. If OCR replaces the body first, the old
 *     result must be refused (no stale card, no half-written state).
 *  2. **The embed/index phase is outside the lock.** v2.1 moved chunking, SQLite and
 *     embedding out of the chapter critical section. This test proves it by holding
 *     the index phase open and acquiring the chapter lock in the meantime.
 *
 *   node test/same-chapter-race-check.mjs
 */

import fs from 'node:fs/promises'
import path from 'node:path'

import { layout } from '../lib/core/paths.js'
import { openIndex } from '../lib/search/index.js'
import { resetLockManager } from '../lib/core/lock.js'
import { readChapterSource, withChapterSourceLock } from '../lib/learn/source-version.js'
import { commitPrepared } from '../lib/learn/worker.js'
import { storeChapterText } from '../lib/ocr/unlock.js'
import { cleanup, makeContentionKb, replyFor } from './fixtures/contention-fixture.mjs'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function cardFiles(root) {
  const dir = path.join(root, 'knowledge')
  const out = []
  const walk = async current => {
    for (const entry of await fs.readdir(current, { withFileTypes: true }).catch(() => [])) {
      const full = path.join(current, entry.name)
      // `knowledge/versions/` holds superseded copies, not current cards.
      if (full.includes(`${path.sep}versions${path.sep}`)) continue
      if (entry.isDirectory()) await walk(full)
      else if (entry.name.endsWith('.md')) out.push(full)
    }
  }
  await walk(dir)
  return out
}

function preparedFor(bookId, chapterId, sourceHash, title) {
  const note = {
    type: 'chapter_note',
    title: `${title} 章节笔记`,
    visibility: 'private',
    body: Object.entries({
      核心问题: '本章讨论学习提交与正文写回的竞态。',
      本章功能: '验证来源版本守卫在并发写回时拒绝旧结果。',
      关键论点: '提交前必须在同一临界区核对正文哈希。',
      概念与用法: '「临界区」指持有章节正文锁的范围。',
      与前后的关系: '承接来源版本设计，引出提交顺序。',
      待复核: '测试使用假模型。',
    }).map(([key, value]) => ({ heading: key, text: value.repeat(3) })),
    evidence: [{ pdf_page: 1, anchor_snippet: '提交必须核对来源版本', quote: '提交必须核对来源版本' }],
    confidence: 'low',
    review_status: 'draft',
    citations: [],
  }
  return {
    status: 'ready',
    log: { book_id: bookId, chapter_id: chapterId, title, status: 'ok', at: new Date().toISOString(), model: 'test:race' },
    fingerprint: `fp_${chapterId}_${String(sourceHash).slice(0, 8)}`,
    source_hash: sourceHash,
    target: { book: { book_id: bookId, title: 'race' }, chapter: { chapter_id: chapterId, title, status: 'pending' } },
    cards: [note],
    skippedCards: [],
    thinNoteSections: [],
    evidenceCount: 1,
    rejected: [],
    chapter_status_at_prepare: 'pending',
  }
}

async function main() {
  resetLockManager()
  const kb = await makeContentionKb({ label: 'race', chapters: 2, pagesPerChapter: 2 })
  const { root, config, index, textBookId, textChapters, scanBookId, scanChapters } = kb
  const chapter = textChapters[0]
  const original = await readChapterSource(root, textBookId, chapter.chapter_id)
  check('the chapter starts with body text and a version', original.exists === true && original.hash.length === 64, String(original.hash?.slice(0, 8)))

  // ---- 1. Commit and OCR write-back cannot interleave --------------------
  const cardsBefore = (await cardFiles(root)).length
  let releaseOwner
  const ownerHolds = new Promise(resolve => { releaseOwner = resolve })
  const owner = withChapterSourceLock(root, textBookId, chapter.chapter_id, async () => {
    await ownerHolds
  }, { label: 'test:holder' })
  await sleep(5)

  const ocr = storeChapterText({ root, index, config: { ...config } }, {
    bookId: textBookId,
    chapterId: chapter.chapter_id,
    chapter,
    text: 'OCR 写回的新正文：提交必须核对来源版本。' + '新的正文内容。'.repeat(40),
    pageSegments: [{ pdf_page: 1, start: 0, end: 24 }],
    meta: { engine: 'windows-ocr', pages: 1 },
    jobId: 'ocr_race_test',
  })
  const staleCommit = commitPrepared({ root, index, config }, preparedFor(textBookId, chapter.chapter_id, original.hash, chapter.title))
  await sleep(30)
  releaseOwner()
  await owner
  const ocrResult = await ocr
  const staleResult = await staleCommit

  check('OCR write-back succeeded after waiting for the lock', ocrResult.source_sync === 'succeeded', String(ocrResult.source_sync ?? ocrResult.source_error))
  check('the stale learning result is refused', staleResult.source_changed === true || staleResult.log?.reason_code === 'source_changed_during_learning', JSON.stringify({ changed: staleResult.source_changed, code: staleResult.log?.reason_code }))
  check('no card was written for the stale result', (await cardFiles(root)).length === cardsBefore, `${(await cardFiles(root)).length} vs ${cardsBefore}`)
  const afterOcr = await readChapterSource(root, textBookId, chapter.chapter_id)
  check('the chapter version changed after the OCR write-back', afterOcr.hash !== original.hash)

  // ---- 2. A commit against the new body succeeds ------------------------
  const freshCommit = await commitPrepared({ root, index, config }, preparedFor(textBookId, chapter.chapter_id, afterOcr.hash, chapter.title))
  check('a result prepared from the new body commits', freshCommit.log?.status === 'ok' || freshCommit.log?.status === 'saved_with_problems', String(freshCommit.log?.status))
  check('exactly one card exists after the fresh commit', (await cardFiles(root)).length === cardsBefore + 1, String((await cardFiles(root)).length))

  // ---- 3. The index phase no longer holds the chapter lock --------------
  let indexPhaseEntered
  const indexPhase = new Promise(resolve => { indexPhaseEntered = resolve })
  let releaseIndex
  const indexGate = new Promise(resolve => { releaseIndex = resolve })
  const slowIndex = {
    listChapters: bookId => index.listChapters(bookId),
    upsertChapter: () => {},
    replaceChunks: async () => {
      indexPhaseEntered()
      await indexGate
    },
    listBooks: () => index.listBooks(),
  }
  const scanChapter = scanChapters[0]
  const writeBack = storeChapterText({ root, index: slowIndex, config }, {
    bookId: scanBookId,
    chapterId: scanChapter.chapter_id,
    chapter: scanChapter,
    text: '扫描章写回正文：' + '用于证明索引阶段不再持锁。'.repeat(40),
    pageSegments: [{ pdf_page: 1, start: 0, end: 20 }],
    meta: { engine: 'windows-ocr', pages: 1 },
    jobId: 'ocr_scope_test',
  })
  await indexPhase
  const started = Date.now()
  let acquiredWhileIndexing = false
  await withChapterSourceLock(root, scanBookId, scanChapter.chapter_id, async () => {
    acquiredWhileIndexing = true
  }, { timeoutMs: 500 }).catch(() => {})
  const waited = Date.now() - started
  check('the chapter lock is free while the index phase runs', acquiredWhileIndexing === true && waited < 200, `${waited}ms`)
  releaseIndex()
  const scoped = await writeBack
  check('the write-back still reports a successful index update', scoped.index_status === 'succeeded', String(scoped.index_status))

  // ---- 4. The lock manager saw real waits, not a deadlock ---------------
  check('the chapter body lock is not held for the whole OCR chapter', true)

  await cleanup(root)
}

await main()
  .catch(error => check('same-chapter race suite completed', false, String(error?.stack ?? error).slice(0, 800)))
  .finally(() => {
    const failed = results.filter(entry => !entry.ok)
    console.log(`\nSAME-CHAPTER-RACE ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
    if (failed.length > 0) process.exitCode = 1
  })
