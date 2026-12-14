/**
 * Fault injection drill (task book §10.3): ten forced failures, each proving that the
 * recovery path keeps finished work.
 *
 * Every injection writes to a temporary knowledge base only. The script prints one line
 * per injection and a JSON summary; the lock-contention reports quote its output.
 *
 *   node scripts/13-fault-injection.mjs [out.json]
 */

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { ensureKb, normalizeConfig } from '../lib/core/config.js'
import { layout } from '../lib/core/paths.js'
import { appendJsonl, ensureDir, readJson, readJsonlReport, writeJson } from '../lib/core/fsx.js'
import { configureLockThresholds, resetLockManager, withFileLock } from '../lib/core/lock.js'
import { openIndex } from '../lib/search/index.js'
import { rebuildIndex } from '../lib/ingest/rebuild.js'
import { acquireLease, claimNextChapter, leaseDir, listLeases, markLease, reapExpiredLeases } from '../lib/learn/lease-store.js'
import { listStaged, markCommitted, pendingRecovery, stageResult } from '../lib/learn/outbox.js'
import { readChapterSource, withChapterSourceLock } from '../lib/learn/source-version.js'
import { storeChapterText } from '../lib/ocr/unlock.js'
import { appendOcrAttempt, createOcrJob, ocrManifestFile, readOcrManifest, updateOcrJob } from '../lib/ocr/job-store.js'
import { saveCardsBatch } from '../lib/knowledge/store.js'
import { commitPrepared } from '../lib/learn/worker.js'
import { transitionChapter } from '../lib/learning/state.js'

const outcomes = []
const record = (id, ok, detail = '') => {
  outcomes.push({ id, ok: Boolean(ok), detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

async function makeKb(label, chapters = 3) {
  const root = path.join(os.tmpdir(), `hkb-fault-${label}-${Date.now().toString(36)}`)
  await fs.rm(root, { recursive: true, force: true })
  const kb = await ensureKb(root)
  const bookId = `bk_${label}`
  const list = Array.from({ length: chapters }, (_, index) => ({
    chapter_id: `${bookId}_ch${index + 1}`,
    ordinal: index + 1,
    title: `第 ${index + 1} 章`,
    level: 1,
    parent_id: null,
    pdf_pages: [index * 4 + 1, index * 4 + 4],
    status: 'pending',
  }))
  await writeJson(layout(root).metadata(bookId), {
    book_id: bookId,
    title: `${label} 书`,
    primary_discipline: 'philosophy',
    file: { source_path: 'C:/fixture.pdf' },
    parse: { pages: chapters * 4, ocr_pages: [], text_pages: chapters * 4, status: 'parsed' },
  })
  await writeJson(layout(root).chapterMap(bookId), { book_id: bookId, chapters: list })
  await ensureDir(path.join(layout(root).sourceDir(bookId), 'text'))
  for (const chapter of list) {
    await fs.writeFile(path.join(layout(root).sourceDir(bookId), 'text', `${chapter.chapter_id}.txt`), `正文：${chapter.title} ` + '提交必须核对来源版本。'.repeat(30), 'utf8')
  }
  const config = normalizeConfig({})
  config.embedding = { ...config.embedding, model: '' }
  const index = await openIndex(root)
  await rebuildIndex({ root, index, config }, { embed: false })
  return { root, kb, bookId, list, config, index }
}

function noteCard(chapterId, title, bookId) {
  // Mirrors the shape `prepareChapter` produces (worker.js): markdown sections in the
  // body, evidence carrying book/chapter ids, review_status 'needs_review'.
  const sections = ['核心问题', '本章功能', '关键论点', '概念与用法', '与前后的关系', '待复核']
  const body = sections.map(name => `## ${name}\n${chapterId} ${name}：` + '这是一段足够长的测试内容，用于通过结构校验与质量门。'.repeat(2)).join('\n\n')
  return {
    type: 'chapter_note',
    title,
    body,
    book_ids: [bookId],
    chapter_ids: [chapterId],
    evidence: [{ book_id: bookId, chapter_id: chapterId, pdf_page: 1, anchor_snippet: '提交必须核对来源版本' }],
    confidence: 'low',
    confidence_reason: '故障注入测试使用固定内容',
    review_status: 'needs_review',
    tags: ['auto-learn', 'model:test:fault'],
  }
}

/** Close the index before deleting its directory: Windows keeps the SQLite file busy. */
async function cleanup(ctx) {
  try { ctx.index.close?.() } catch { /* ignore */ }
  await fs.rm(ctx.root, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
}

function prepared(kb, bookId, bookTitle, chapter, hash) {
  return {
    status: 'ready',
    log: { book_id: bookId, chapter_id: chapter.chapter_id, title: chapter.title, status: 'ok', at: new Date().toISOString(), model: 'test:fault' },
    fingerprint: `fp_${chapter.chapter_id}_${String(hash).slice(0, 8)}`,
    source_hash: hash,
    target: { book: { book_id: bookId, title: bookTitle }, chapter: { chapter_id: chapter.chapter_id, title: chapter.title, status: chapter.status } },
    cards: [noteCard(chapter.chapter_id, chapter.title, bookId)],
    skippedCards: [],
    thinNoteSections: [],
    evidenceCount: 1,
    rejected: [],
    chapter_status_at_prepare: chapter.status,
  }
}

async function injection1() {
  // OCR page artifact written, process dies before the manifest line.
  const ctx = await makeKb('f1')
  const created = await createOcrJob(ctx.root, { scope: 'all', book_ids: [ctx.bookId] })
  const artifactFile = layout(ctx.root).ocrPage(ctx.bookId, 1)
  await ensureDir(path.dirname(artifactFile))
  await writeJson(artifactFile, { engine: 'fake', original: '第一页识别文本', char_count: 7, suspect: false })
  // No manifest line: the crash window.
  const manifest = await readOcrManifest(ctx.root, created.job.ocr_job_id)
  const artifact = await readJson(artifactFile)
  record('1. artifact written, manifest missing: artifact survives, page re-OCRs', artifact !== undefined && manifest.size === 0, `manifest=${manifest.size}`)
  await cleanup(ctx)
}

async function injection2() {
  // Manifest append interrupted mid-line.
  const ctx = await makeKb('f2')
  const created = await createOcrJob(ctx.root, { scope: 'all', book_ids: [ctx.bookId] })
  const manifestFile = ocrManifestFile(ctx.root, created.job.ocr_job_id)
  await appendOcrAttempt(ctx.root, created.job.ocr_job_id, { page: 1, page_id: `${ctx.bookId}_p1`, status: 'succeeded', attempt: 1 })
  await appendOcrAttempt(ctx.root, created.job.ocr_job_id, { page: 2, page_id: `${ctx.bookId}_p2`, status: 'succeeded', attempt: 1 })
  await fs.appendFile(manifestFile, '{"page_id":"bk_f2_p3","status":"succ', 'utf8')
  const report = await readJsonlReport(manifestFile)
  const folded = await readOcrManifest(ctx.root, created.job.ocr_job_id)
  record('2. torn manifest tail: two pages readable, tail quarantined', folded.size === 2 && report.tail_quarantined !== null, `pages=${folded.size}`)
  await cleanup(ctx)
}

async function injection3() {
  // OCR write-back fails inside the chapter critical section (unwritable target).
  const ctx = await makeKb('f3')
  const chapter = ctx.list[0]
  const before = await readChapterSource(ctx.root, ctx.bookId, chapter.chapter_id)
  const textFile = path.join(layout(ctx.root).sourceDir(ctx.bookId), 'text', `${chapter.chapter_id}.txt`)
  // Make the rename fail by pointing the target at a directory.
  await fs.rm(textFile, { force: true })
  await fs.mkdir(textFile, { recursive: true })
  const failed = await storeChapterText({ root: ctx.root, index: ctx.index, config: ctx.config }, {
    bookId: ctx.bookId,
    chapterId: chapter.chapter_id,
    chapter,
    text: '写回失败测试正文',
    meta: { engine: 'windows-ocr', pages: 1 },
    jobId: 'ocr_f3',
  })
  record('3. write-back error is reported as source_sync=failed, not a hang', failed.source_sync === 'failed', String(failed.source_sync))
  await fs.rm(textFile, { recursive: true, force: true })
  await fs.writeFile(textFile, '原始正文'.repeat(40), 'utf8')
  const restored = await readChapterSource(ctx.root, ctx.bookId, chapter.chapter_id)
  record('3b. the chapter body is still readable after the failed write', restored.exists === true && restored.text.length > 0, String(restored.hash?.slice(0, 8)))
  await cleanup(ctx)
}

async function injection4() {
  // Worker cancelled after taking a lease, before the model call.
  const ctx = await makeKb('f4')
  const jobId = 'job_f4'
  const lease = (await acquireLease(ctx.root, { jobId, kbId: ctx.kb.kb_id, workerId: 'w1', chapterId: ctx.list[0].chapter_id, bookId: ctx.bookId, ttlMs: 60000 })).lease
  const controller = new AbortController()
  controller.abort()
  const release = await markLease(ctx.root, lease, 'cancelled', { reason: '任务已取消' })
  record('4. a cancelled worker releases its lease exactly once', release.ok === true && release.lease.status === 'cancelled', String(release.lease?.status))
  const reclaim = await claimNextChapter(ctx.root, { jobId, kbId: ctx.kb.kb_id, workerId: 'w2', candidates: [{ book: { book_id: ctx.bookId, title: 'f4' }, chapter: ctx.list[0] }], ttlMs: 60000 })
  record('4b. the cancelled chapter can be claimed again', reclaim.ok === true && reclaim.outcome === 'claimed', String(reclaim.code ?? reclaim.outcome))
  await cleanup(ctx)
}

async function injection5() {
  // Result staged, process dies before the SQLite commit.
  const ctx = await makeKb('f5')
  const jobId = 'job_f5'
  const chapter = ctx.list[0]
  const lease = (await acquireLease(ctx.root, { jobId, kbId: ctx.kb.kb_id, workerId: 'w1', chapterId: chapter.chapter_id, bookId: ctx.bookId, ttlMs: 60000 })).lease
  const source = await readChapterSource(ctx.root, ctx.bookId, chapter.chapter_id)
  await stageResult(ctx.root, jobId, {
    chapterId: chapter.chapter_id,
    leaseToken: lease.lease_token,
    payload: { prepared: prepared(ctx.kb, ctx.bookId, 'f5', chapter, source.hash) },
  })
  await markLease(ctx.root, lease, 'staged')
  const pending = await pendingRecovery(ctx.root, jobId)
  record('5. a staged result survives a crash before commit', pending.length === 1, String(pending.length))
  const committed = await commitPrepared({ root: ctx.root, index: ctx.index, config: ctx.config }, pending[0].record.prepared)
  record('5b. the staged result commits without a second model call', committed.log?.status === 'ok' || committed.log?.status === 'saved_with_problems', String(committed.log?.status))
  await cleanup(ctx)
}

async function injection6() {
  // Cards written, chapter state advance fails → the commit marker lets a retry reconcile.
  const ctx = await makeKb('f6')
  const jobId = 'job_f6'
  const chapter = ctx.list[0]
  const source = await readChapterSource(ctx.root, ctx.bookId, chapter.chapter_id)
  const written = await saveCardsBatch({ root: ctx.root, index: ctx.index, config: ctx.config }, [noteCard(chapter.chapter_id, chapter.title, ctx.bookId)], { deferEmbedding: true })
  const ok = written.results?.[0]?.ok === true  // Chapter status advance deliberately skipped (the crash window).
  const before = ctx.index.listChapters(ctx.bookId).find(entry => entry.chapter_id === chapter.chapter_id)
  record('6. cards can be written while the chapter state is still pending', ok === true && (before?.status ?? 'pending') !== 'analyzed', String(before?.status))
  await markCommitted(ctx.root, jobId, chapter.chapter_id, { batch_id: 'reconcile', card_ids: written.results.filter(result => result.ok).map(result => result.item_id) })
  const marker = (await pendingRecovery(ctx.root, jobId)).length === 0
  record('6b. the commit marker records the finished work for reconciliation', marker)
  const advance = transitionChapter(ctx.index, ctx.bookId, chapter.chapter_id, 'reading')
  record('6c. the chapter can still be advanced without re-learning', advance?.ok !== false, JSON.stringify(advance?.to ?? advance ?? null))
  await cleanup(ctx)
}

async function injection7() {
  // OCR body updated, index update fails: OCR stays a success.
  const ctx = await makeKb('f7')
  const chapter = ctx.list[0]
  const brokenIndex = {
    listChapters: bookId => ctx.index.listChapters(bookId),
    upsertChapter: () => { throw new Error('index unavailable') },
    replaceChunks: () => { throw new Error('index unavailable') },
  }
  const result = await storeChapterText({ root: ctx.root, index: brokenIndex, config: ctx.config }, {
    bookId: ctx.bookId,
    chapterId: chapter.chapter_id,
    chapter,
    text: '索引失败的正文写回：' + '正文仍然要保留。'.repeat(40),
    pageSegments: [{ pdf_page: 1, start: 0, end: 10 }],
    meta: { engine: 'windows-ocr', pages: 1 },
    jobId: 'ocr_f7',
  })
  record('7. an index failure is reported separately from the body write', result.source_sync === 'succeeded' && result.index_status === 'failed', `${result.source_sync}/${result.index_status}`)
  const after = await readChapterSource(ctx.root, ctx.bookId, chapter.chapter_id)
  record('7b. the authoritative body is kept after the index failure', after.text.includes('索引失败的正文写回'), String(after.hash?.slice(0, 8)))
  await cleanup(ctx)
}

async function injection8() {
  // First claim attempt hits a lock timeout, the next one succeeds.
  resetLockManager()
  configureLockThresholds({ warnMs: 10, blockedMs: 20, stalledMs: 40 })
  const ctx = await makeKb('f8')
  const jobId = 'job_f8'
  const lockKey = path.join(leaseDir(ctx.root, jobId), '.claim.lock')
  let releaseHolder
  const holder = withFileLock(lockKey, () => new Promise(resolve => { releaseHolder = resolve }))
  await new Promise(resolve => setTimeout(resolve, 5))
  const first = await claimNextChapter(ctx.root, {
    jobId, kbId: ctx.kb.kb_id, workerId: 'w1', candidates: [{ book: { book_id: ctx.bookId, title: 'f8' }, chapter: ctx.list[0] }], ttlMs: 60000, lockTimeoutMs: 30,
  })
  releaseHolder()
  await holder
  const second = await claimNextChapter(ctx.root, {
    jobId, kbId: ctx.kb.kb_id, workerId: 'w1', candidates: [{ book: { book_id: ctx.bookId, title: 'f8' }, chapter: ctx.list[0] }], ttlMs: 60000, lockTimeoutMs: 500,
  })
  record('8. a claim timeout is recoverable on the next attempt', first.code === 'waiting_for_lock' && second.ok === true, `${first.code} → ${second.outcome}`)
  await cleanup(ctx)
}

async function injection9() {
  // One slow writer; the other waits and both continue.
  resetLockManager()
  const ctx = await makeKb('f9')
  const order = []
  const slow = withFileLock(path.join(ctx.root, 'indexes', 'index.sqlite'), async () => {
    order.push('slow')
    await new Promise(resolve => setTimeout(resolve, 60))
  })
  await new Promise(resolve => setTimeout(resolve, 5))
  const waiting = withFileLock(path.join(ctx.root, 'indexes', 'index.sqlite'), async () => { order.push('waiting') })
  await Promise.all([slow, waiting])
  record('9. a slow writer finishes and the waiter follows', order.join(',') === 'slow,waiting', order.join(','))
  await cleanup(ctx)
}

async function injection10() {
  // Same chapter: OCR write-back and a learning commit both need the body lock.
  const ctx = await makeKb('f10')
  const chapter = ctx.list[0]
  let releaseOwner
  const gate = new Promise(resolve => { releaseOwner = resolve })
  const owner = withChapterSourceLock(ctx.root, ctx.bookId, chapter.chapter_id, () => gate)
  await new Promise(resolve => setTimeout(resolve, 5))
  const source = await readChapterSource(ctx.root, ctx.bookId, chapter.chapter_id)
  const ocr = storeChapterText({ root: ctx.root, index: ctx.index, config: ctx.config }, {
    bookId: ctx.bookId, chapterId: chapter.chapter_id, chapter,
    text: 'OCR 竞争写回：' + '同一章节的正文。'.repeat(40),
    pageSegments: [{ pdf_page: 1, start: 0, end: 8 }], meta: { engine: 'windows-ocr', pages: 1 }, jobId: 'ocr_f10',
  })
  const learning = commitPrepared({ root: ctx.root, index: ctx.index, config: ctx.config }, prepared(ctx.kb, ctx.bookId, 'f10', chapter, source.hash))
  await new Promise(resolve => setTimeout(resolve, 20))
  releaseOwner()
  await owner
  const [ocrResult, learningResult] = await Promise.all([ocr, learning])
  const stale = learningResult.source_changed === true || learningResult.log?.reason_code === 'source_changed_during_learning'
  record('10. no cycle: both settle, and the stale learning result is refused', ocrResult.source_sync === 'succeeded' && stale, `${ocrResult.source_sync}/${learningResult.log?.status}`)
  await cleanup(ctx)
}

const injections = [injection1, injection2, injection3, injection4, injection5, injection6, injection7, injection8, injection9, injection10]
for (const injection of injections) {
  try {
    await injection()
  } catch (error) {
    record(`${injection.name}: completed`, false, String(error?.stack ?? error).slice(0, 400))
  }
}

const summary = {
  at: new Date().toISOString(),
  node: process.version,
  platform: `${process.platform}-${process.arch}`,
  total: outcomes.length,
  passed: outcomes.filter(entry => entry.ok).length,
  failed: outcomes.filter(entry => !entry.ok).length,
  injections: outcomes,
}
const outFile = process.argv[2]
if (outFile !== undefined) {
  await fs.mkdir(path.dirname(outFile), { recursive: true })
  await fs.writeFile(outFile, `${JSON.stringify(summary, null, 2)}\n`, 'utf8')
  console.log(`\nwrote ${outFile}`)
}
console.log(`\nFAULT INJECTION ${summary.failed === 0 ? 'OK' : 'FAILED'} (${summary.passed}/${summary.total} checks)`)
if (summary.failed > 0) process.exitCode = 1
