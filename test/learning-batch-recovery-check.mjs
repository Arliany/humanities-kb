/**
 * Batch/recovery contract checks (Phase 1, Sprint 4).
 *
 * Crash points that matter:
 *  - the model result is staged but not committed → resume commits it without a
 *    second model call;
 *  - card files are written but the commit marker is missing → resume finishes the
 *    commit without creating v0002 of an identical card;
 *  - a staged result whose lease was taken over/expired → resume refuses to write it.
 *
 *   node --experimental-sqlite test/learning-batch-recovery-check.mjs
 */

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { openIndex } from '../lib/search/index.js'
import { rebuildIndex } from '../lib/ingest/rebuild.js'
import { ensureKb, normalizeConfig } from '../lib/core/config.js'
import { layout } from '../lib/core/paths.js'
import { ensureDir, readJson, writeJson } from '../lib/core/fsx.js'
import { acquireLease, markLease, reapExpiredLeases } from '../lib/learn/lease-store.js'
import { isCommitted, listStaged, markCommitted, stageResult } from '../lib/learn/outbox.js'
import { prepareChapter } from '../lib/learn/worker.js'
import { snapshotPrepared } from '../lib/learn/coordinator.js'
import { resumeAutoLearn } from '../lib/learn/job-runner.js'
import * as store from '../lib/learn/job-store.js'
import { saveCardsBatch } from '../lib/knowledge/store.js'
import { listVersions } from '../lib/knowledge/store.js'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const root = path.join(os.tmpdir(), `hkb-recover-${Date.now().toString(36)}`)
const bookId = 'bk_rec'
const chapters = Array.from({ length: 3 }, (_, index) => ({
  chapter_id: `bk_rec_ch${index + 1}`,
  ordinal: index + 1,
  title: `恢复第 ${index + 1} 章`,
  level: 1,
  parent_id: null,
  pdf_pages: [index * 3 + 1, index * 3 + 3],
  printed_pages: [null, null],
  status: 'pending',
}))
const NOTE = {
  '核心问题': '本章讨论崩溃恢复与暂存结果的提交顺序。',
  '本章功能': '为恢复测试提供完整章节笔记，确保通过最小小节门槛。',
  '关键论点': '暂存结果一旦落盘，恢复只能提交它，不能重新调用模型。',
  '概念与用法': '此处的「恢复」指进程重启后从本地工件继续，不重新推理。',
  '与前后的关系': '承接上一章的批处理设计，并引出下一章的回滚说明。',
  '待复核': '恢复测试使用假模型，所有结论仅用于机制验证。',
}

function makeChat(counter) {
  return async () => {
    counter.calls += 1
    await sleep(10)
    return JSON.stringify({
      chapter_note: NOTE,
      evidence: [{ pdf_page: 1, anchor_snippet: '暂存结果一旦落盘' }],
      confidence: 'low',
      confidence_reason: '恢复测试假模型',
    })
  }
}

async function seed() {
  await ensureKb(root)
  await writeJson(layout(root).metadata(bookId), { book_id: bookId, title: '恢复测试书', primary_discipline: 'philosophy', file: { source_path: 'C:/nope.pdf' } })
  await writeJson(layout(root).chapterMap(bookId), { book_id: bookId, chapters })
  await ensureDir(path.join(layout(root).sourceDir(bookId), 'text'))
  for (const chapter of chapters) {
    await fs.writeFile(
      path.join(layout(root).sourceDir(bookId), 'text', `${chapter.chapter_id}.txt`),
      `${chapter.title}正文：` + '暂存结果一旦落盘，恢复只能提交它，不能重新调用模型。'.repeat(30),
      'utf8',
    )
  }
  const config = normalizeConfig({})
  config.embedding = { ...config.embedding, model: '' }
  const index = await openIndex(root)
  await rebuildIndex({ root, index, config }, { embed: false })
  return { index, config }
}

async function interruptedJob(idPrefix, total = 1) {
  const created = await store.createJob(root, {
    kb_id: 'kb_rec',
    request: { count: total, modelLabel: 'test:recover', ocr: false },
    total,
    planned: [],
    timeout_ms: 30000,
    deadline_at: new Date(Date.now() + 60000).toISOString(),
  })
  const job = created.job
  await store.updateJob(root, job.job_id, { status: 'interrupted', needs_recovery: true, finished_at: new Date().toISOString() })
  await store.releaseActive(root, job.job_id).catch(() => {})
  return job
}

async function main() {
  const { index, config } = await seed()
  const target = { book: index.getBook(bookId), chapter: index.listChapters(bookId)[0] }
  const prepCounter = { calls: 0 }
  const prepared = await prepareChapter({ root, index, config, chat: makeChat(prepCounter), modelLabel: 'test:recover' }, target, { timeoutMs: 5000 })
  check('prepare succeeds without writing a card', prepared.status === 'ready' && index.listItems({}).length === 0, prepared.status)

  // ---- 1. Crash after staging: resume commits without a model call --------
  const job = await interruptedJob('job_recover_staged')
  const lease = (await acquireLease(root, {
    jobId: job.job_id,
    kbId: 'kb_rec',
    workerId: 'worker-01',
    chapterId: target.chapter.chapter_id,
    bookId: bookId,
    ttlMs: 60000,
  })).lease
  const staged = await stageResult(root, job.job_id, {
    chapterId: target.chapter.chapter_id,
    leaseToken: lease.lease_token,
    payload: { prepared: snapshotPrepared(prepared) },
  })
  check('result is durably staged', staged.ok === true && (await listStaged(root, job.job_id)).length === 1)
  await markLease(root, lease, 'staged')

  const parentCounter = { calls: 0 }
  const resumed = await resumeAutoLearn({ root, index, config, chat: makeChat(parentCounter), modelLabel: 'test:parent' }, job.job_id)
  check('interrupted job is resumed', resumed.ok === true && resumed.accepted === true, JSON.stringify(resumed).slice(0, 120))
  const waited = await store.waitForJob(root, job.job_id, { timeoutMs: 30000, pollMs: 100 })
  check('recovered job completes', waited.job?.status === 'completed', waited.job?.status)
  check('recovery never calls the model again', parentCounter.calls === 0, `calls=${parentCounter.calls}`)
  const cards = index.listItems({}).filter(card => card.type === 'chapter_note')
  check('the staged result is committed as one card', cards.length === 1, String(cards.length))
  check('chapter advances to analyzed', index.listChapters(bookId)[0].status === 'analyzed', index.listChapters(bookId)[0].status)
  check('commit marker + staged cleanup', (await isCommitted(root, job.job_id, target.chapter.chapter_id)) === true && (await listStaged(root, job.job_id)).length === 0)
  check('card keeps version 1', (await listVersions(root, cards[0].id)).join(',') === '1', String(await listVersions(root, cards[0].id)))

  // ---- 2. Crash after card files, before the marker: no duplicate version -
  const target2 = { book: index.getBook(bookId), chapter: index.listChapters(bookId)[1] }
  const prep2 = await prepareChapter({ root, index, config, chat: makeChat(prepCounter), modelLabel: 'test:recover' }, target2, { timeoutMs: 5000 })
  const job2 = await interruptedJob('job_recover_files')
  const lease2 = (await acquireLease(root, {
    jobId: job2.job_id, kbId: 'kb_rec', workerId: 'worker-01', chapterId: target2.chapter.chapter_id, bookId, ttlMs: 60000,
  })).lease
  // Simulate the crash: files + index are written, then the process dies before the marker.
  await saveCardsBatch({ root, index, config }, prep2.cards, { embedding: false })
  await stageResult(root, job2.job_id, {
    chapterId: target2.chapter.chapter_id,
    leaseToken: lease2.lease_token,
    payload: { prepared: snapshotPrepared(prep2) },
  })
  await markLease(root, lease2, 'staged')
  const parentCounter2 = { calls: 0 }
  const resumed2 = await resumeAutoLearn({ root, index, config, chat: makeChat(parentCounter2), modelLabel: 'test:parent' }, job2.job_id)
  check('second interrupted job is resumed', resumed2.ok === true && resumed2.accepted === true)
  const waited2 = await store.waitForJob(root, job2.job_id, { timeoutMs: 30000, pollMs: 100 })
  check('files-only crash is finalized without a model call', waited2.job?.status === 'completed' && parentCounter2.calls === 0, `${waited2.job?.status}/${parentCounter2.calls}`)
  const cards2 = index.listItems({}).filter(card => card.type === 'chapter_note')
  const target2Card = cards2.find(card => (card.chapter_ids ?? []).includes(target2.chapter.chapter_id))
  check('the identical card is not versioned twice', target2Card !== undefined && (await listVersions(root, target2Card.id)).join(',') === '1', String(target2Card === undefined ? 'missing' : await listVersions(root, target2Card.id)))
  check('chapter 2 advances to analyzed', index.listChapters(bookId)[1].status === 'analyzed', index.listChapters(bookId)[1].status)

  // ---- 3. Staged result whose lease expired is not committed ------------
  const target3 = { book: index.getBook(bookId), chapter: index.listChapters(bookId)[2] }
  const prep3 = await prepareChapter({ root, index, config, chat: makeChat(prepCounter), modelLabel: 'test:recover' }, target3, { timeoutMs: 5000 })
  const job3 = await interruptedJob('job_recover_expired')
  const lease3 = (await acquireLease(root, {
    jobId: job3.job_id, kbId: 'kb_rec', workerId: 'stale-worker', chapterId: target3.chapter.chapter_id, bookId, ttlMs: 60000,
  })).lease
  await stageResult(root, job3.job_id, {
    chapterId: target3.chapter.chapter_id,
    leaseToken: lease3.lease_token,
    payload: { prepared: snapshotPrepared(prep3) },
  })
  // Lease is released/expired before the result is committed: it must not write.
  await markLease(root, lease3, 'expired', { reason: 'test expiry' })
  await reapExpiredLeases(root, job3.job_id).catch(() => {})
  const parentCounter3 = { calls: 0 }
  const resumed3 = await resumeAutoLearn({ root, index, config, chat: makeChat(parentCounter3), modelLabel: 'test:parent' }, job3.job_id)
  check('expired-lease job is resumed', resumed3.ok === true && resumed3.accepted === true)
  const waited3 = await store.waitForJob(root, job3.job_id, { timeoutMs: 30000, pollMs: 100 })
  // v2.0: learning one chapter costs exactly two model calls — one NLCF/TLCM call and
  // one discipline reading call. The point of the check is that the stale staged result
  // is discarded and the chapter is re-learned once (not twice, not zero times).
  check('resume discards the stale result, then learns the chapter once', waited3.job?.status === 'completed' && parentCounter3.calls === 2, `${waited3.job?.status}/${parentCounter3.calls}`)
  const staleCard = index.listItems({}).find(card => (card.chapter_ids ?? []).includes(target3.chapter.chapter_id))
  check('the chapter is learned through a fresh, valid attempt', staleCard !== undefined && (await listVersions(root, staleCard.id)).join(',') === '1', String(staleCard === undefined ? 'missing' : await listVersions(root, staleCard.id)))
  check('chapter 3 advances to analyzed', index.listChapters(bookId)[2].status === 'analyzed', index.listChapters(bookId)[2].status)

  index.close?.()
  await fs.rm(root, { recursive: true, force: true }).catch(() => {})
}

await main()
  .catch(error => check('batch recovery suite completed', false, String(error?.stack ?? error).slice(0, 600)))
  .finally(() => {
    const failed = results.filter(entry => !entry.ok)
    console.log(`\nBATCH-RECOVERY ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
    if (failed.length > 0) process.exitCode = 1
  })
