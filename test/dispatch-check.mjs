/**
 * Dispatch timeline, source-version guard and queue-selection checks.
 *
 * These are the "worker took ages" and "an old result overwrote a new source" facts:
 *
 *   - a learning job records the ten dispatch milestones, so "slow" can be attributed
 *     to a stage instead of a total;
 *   - OCR no longer runs inside the dispatch path by default (it used to block the
 *     pool for up to 2 books × 24 rendered pages);
 *   - a chapter body rewritten after prepare (OCR or a reparse) makes the commit
 *     refuse the stale result inside the same critical section as the card write;
 *   - chapters already attempted in this run do not make the queue look empty, and
 *     are not paid for twice;
 *   - a chapter with a draft card (`needs_review`) is neither re-learned nor downgraded;
 *   - a cancel written by another process is honoured while the job runs.
 *
 * Each scenario uses its own temporary knowledge base: deleting runtime state under a
 * live runner is exactly the kind of race that would make the test lie.
 *
 *   node test/dispatch-check.mjs
 */

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { openIndex } from '../lib/search/index.js'
import { rebuildIndex } from '../lib/ingest/rebuild.js'
import { ensureKb, normalizeConfig } from '../lib/core/config.js'
import { layout } from '../lib/core/paths.js'
import { ensureDir, exists, readJson, writeJson } from '../lib/core/fsx.js'
import { submitAutoLearn, cancelAutoLearn } from '../lib/learn/job-runner.js'
import * as store from '../lib/learn/job-store.js'
import { computeMilestones, TIMELINE_EVENTS } from '../lib/learn/timeline.js'
import { acquireLease, leaseFile, readLease, reapExpiredLeases } from '../lib/learn/lease-store.js'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const NOTE = {
  '核心问题': '本章讨论学习任务的派发、领取与来源版本一致性。',
  '本章功能': '为派发时间线和版本守卫提供足够长的章节笔记内容。',
  '关键论点': '领取必须发生在模型调用之前，提交必须核对来源版本。',
  '概念与用法': '此处「派发」指任务从提交到第一个工作单元领取章节的过程。',
  '与前后的关系': '承接调度设计，引出写入通道与来源版本。',
  '待复核': '测试使用假模型，结论仅用于机制验证。',
}
const ANCHOR = '提交必须核对来源版本'

function bookChapters(count) {
  return Array.from({ length: count }, (_, index) => ({
    chapter_id: `ch${String(index + 1).padStart(4, '0')}`,
    ordinal: index + 1,
    title: `第 ${index + 1} 章`,
    level: 1,
    parent_id: null,
    pdf_pages: [index * 4 + 1, index * 4 + 4],
    status: 'pending',
  }))
}

/** Build an isolated knowledge base with `count` learnable chapters. */
async function makeKb(label, count) {
  const root = path.join(os.tmpdir(), `hkb-${label}-${Date.now().toString(36)}`)
  const bookId = `bk_${label}`
  const chapters = bookChapters(count)
  await ensureKb(root)
  await writeJson(layout(root).metadata(bookId), {
    book_id: bookId,
    title: `${label} 测试书`,
    primary_discipline: 'philosophy',
    file: { source_path: 'C:/nope.pdf' },
    parse: { pages: count * 4, ocr_pages: [], text_pages: count * 4 },
  })
  await writeJson(layout(root).chapterMap(bookId), { book_id: bookId, chapters })
  await ensureDir(path.join(layout(root).sourceDir(bookId), 'text'))
  const seed = async chapter => {
    await fs.writeFile(
      path.join(layout(root).sourceDir(bookId), 'text', `${chapter.chapter_id}.txt`),
      `${chapter.title}正文：` + '领取必须发生在模型调用之前，提交必须核对来源版本。'.repeat(20),
      'utf8',
    )
  }
  for (const chapter of chapters) await seed(chapter)
  const config = normalizeConfig({})
  config.embedding = { ...config.embedding, model: '' }
  const index = await openIndex(root)
  await rebuildIndex({ root, index, config }, { embed: false })
  return { root, bookId, chapters, index, config, seed }
}

function replyFor(title) {
  return JSON.stringify({
    chapter_note: NOTE,
    evidence: [{ pdf_page: 1, anchor_snippet: ANCHOR }],
    confidence: 'low',
    confidence_reason: `假模型 ${title}`,
  })
}

async function main() {
  // ---- A. timeline and no implicit OCR --------------------------------
  const kbA = await makeKb('dispatch-a', 3)
  const calls = []
  const chatA = async prompt => {
    const title = /章节：([^\n]+)/.exec(String(prompt))?.[1] ?? 'unknown'
    calls.push(title)
    await sleep(60)
    return replyFor(title)
  }
  const submitted = await submitAutoLearn({ root: kbA.root, index: kbA.index, config: kbA.config, chat: chatA, modelLabel: 'test:dispatch' }, { count: 3, maxWorkers: 2 })
  check('提交即返回 job id', submitted.accepted === true && typeof submitted.job_id === 'string', submitted.message ?? '')
  const waited = await store.waitForJob(kbA.root, submitted.job_id, { timeoutMs: 60000, pollMs: 50 })
  check('任务完成', waited.job?.status === 'completed', waited.job?.status)
  const job = await store.readJob(kbA.root, submitted.job_id)
  check('学习任务默认不内嵌 OCR（request.ocr=false）', job?.request?.ocr === false)
  check('默认路径没有生成任何 OCR 产物', (await exists(path.join(layout(kbA.root).sourceDir(kbA.bookId), 'ocr'))) === false)
  const events = new Set((job?.timeline ?? []).map(entry => entry.event))
  const required = Object.keys(TIMELINE_EVENTS).filter(name => !['text_prepare_started', 'text_prepare_completed'].includes(name))
  const missing = required.filter(name => events.has(name) !== true)
  check('记录全部派发里程碑', missing.length === 0, `缺少 ${missing.join(',')}`)
  const milestones = computeMilestones(job?.timeline)
  check('里程碑时长可计算（无 0 假装即时）', Number.isFinite(milestones.stages.pool_ready_to_first_claim_ms), JSON.stringify(milestones.stages))
  check('工作单元就绪后 2 秒内首次领取', milestones.stages.pool_ready_to_first_claim_ms <= 2000, String(milestones.stages.pool_ready_to_first_claim_ms))
  check('领取早于模型请求', milestones.stages.claim_to_model_request_ms !== null && milestones.stages.claim_to_model_request_ms >= 0)
  check('结果暂存在模型请求之后', (milestones.marks.first_result_staged ?? 0) >= (milestones.marks.first_model_request_started ?? 0))
  check('运行中写入了正在处理的章节', Array.isArray(job?.chapters) && job.chapters.some(entry => entry.chapter_title !== undefined))
  check('workers_active 是实际数字', Number.isInteger(job?.workers_active), String(job?.workers_active))
  check('三章全部完成', (job?.done ?? 0) === 3, JSON.stringify({ done: job?.done, failed: job?.failed }))
  kbA.index.close?.()
  await fs.rm(kbA.root, { recursive: true, force: true }).catch(() => {})

  // ---- B. stale result must not reach the knowledge base --------------
  const kbB = await makeKb('dispatch-b', 4)
  const target = kbB.chapters[0]
  const rewritingChat = async prompt => {
    const title = /章节：([^\n]+)/.exec(String(prompt))?.[1] ?? 'unknown'
    if (title === target.title) {
      // OCR or a reparse replaces the body while the model is reading it.
      await kbB.seed({ ...target, title: target.title })
      await fs.writeFile(
        path.join(layout(kbB.root).sourceDir(kbB.bookId), 'text', `${target.chapter_id}.txt`),
        '改写后的新正文：' + '这是完全不同的来源内容，旧引文不应再成立。'.repeat(20),
        'utf8',
      )
    }
    await sleep(40)
    return replyFor(title)
  }
  const staleJob = await submitAutoLearn({ root: kbB.root, index: kbB.index, config: kbB.config, chat: rewritingChat, modelLabel: 'test:dispatch' }, { count: 2, maxWorkers: 1 })
  const staleWaited = await store.waitForJob(kbB.root, staleJob.job_id, { timeoutMs: 60000, pollMs: 50 })
  const staleRecord = await store.readJob(kbB.root, staleJob.job_id)
  const staleChapter = (staleRecord?.chapters ?? []).find(entry => entry.chapter_id === target.chapter_id)
  check('来源被改写的章记为失败', staleChapter?.status === 'failed', JSON.stringify(staleChapter ?? {}))
  check('失败原因写明正文被改写（可安全重试）', String(staleChapter?.error ?? '').includes('改写'), String(staleChapter?.error ?? ''))
  const cardsB = kbB.index.listItems({})
  check('旧版本结果没有写入知识库', cardsB.filter(card => (card.chapter_ids ?? []).includes(target.chapter_id)).length === 0, String(cardsB.length))
  check('任务整体结束而不是卡死', ['completed', 'completed_with_issues'].includes(staleWaited.job?.status), staleWaited.job?.status)
  kbB.index.close?.()
  await fs.rm(kbB.root, { recursive: true, force: true }).catch(() => {})

  // ---- C. quota is used up: already-attempted chapters do not empty the queue
  const kbC = await makeKb('dispatch-c', 8)
  const seen = []
  const nlcfSeen = []
  const chatC = async prompt => {
    const title = /章节：([^\n]+)/.exec(String(prompt))?.[1] ?? 'unknown'
    // v2.0: one NLCF call and one discipline reading call per chapter. The dispatch
    // guarantee is about *reading* calls: one chapter must not be read twice per round.
    if (String(prompt).includes('NLCF（自然语言理解基础层）')) nlcfSeen.push(title)
    else seen.push(title)
    await sleep(15)
    return replyFor(title)
  }
  const quotaJob = await submitAutoLearn({ root: kbC.root, index: kbC.index, config: kbC.config, chat: chatC, modelLabel: 'test:dispatch' }, { count: 6, maxWorkers: 2 })
  const quotaWaited = await store.waitForJob(kbC.root, quotaJob.job_id, { timeoutMs: 60000, pollMs: 50 })
  check('配额被用满（候选窗口不会因本轮已处理章节提前收工）', (quotaWaited.job?.done ?? 0) === 6, JSON.stringify({ done: quotaWaited.job?.done, failed: quotaWaited.job?.failed }))
  check('同一章在本轮只读取一次（学科阅读调用）', new Set(seen).size === seen.length, seen.join(','))
  check('每章只发起一次 NLCF 调用', new Set(nlcfSeen).size === nlcfSeen.length && nlcfSeen.length <= seen.length + 1, `nlcf=${nlcfSeen.length} reading=${seen.length}`)
  kbC.index.close?.()
  await fs.rm(kbC.root, { recursive: true, force: true }).catch(() => {})

  // ---- D. needs_review is not re-learned -----------------------------
  const kbD = await makeKb('dispatch-d', 3)
  const reviewed = kbD.chapters[1]
  kbD.index.setChapterStatus(kbD.bookId, reviewed.chapter_id, 'needs_review')
  const reviewCalls = []
  const chatD = async prompt => {
    const title = /章节：([^\n]+)/.exec(String(prompt))?.[1] ?? 'unknown'
    reviewCalls.push(title)
    await sleep(20)
    return replyFor(title)
  }
  const reviewJob = await submitAutoLearn({ root: kbD.root, index: kbD.index, config: kbD.config, chat: chatD, modelLabel: 'test:dispatch' }, { count: 2, maxWorkers: 1 })
  await store.waitForJob(kbD.root, reviewJob.job_id, { timeoutMs: 60000, pollMs: 50 })
  check('待复核章节不会被重新学习', reviewCalls.includes(reviewed.title) !== true, reviewCalls.join(','))
  const afterD = kbD.index.listChapters(kbD.bookId).find(entry => entry.chapter_id === reviewed.chapter_id)
  check('待复核状态没有被降级为 analyzed', afterD?.status === 'needs_review', afterD?.status)
  kbD.index.close?.()
  await fs.rm(kbD.root, { recursive: true, force: true }).catch(() => {})

  // ---- E. cancel from another process ---------------------------------
  const kbE = await makeKb('dispatch-e', 5)
  const slowChat = async prompt => {
    const title = /章节：([^\n]+)/.exec(String(prompt))?.[1] ?? 'unknown'
    await sleep(400)
    return replyFor(title)
  }
  const cancelJob = await submitAutoLearn({ root: kbE.root, index: kbE.index, config: kbE.config, chat: slowChat, modelLabel: 'test:dispatch' }, { count: 5, maxWorkers: 1 })
  await sleep(350)
  // Only the job file changes: this is what the panel (another process) does.
  await store.requestCancel(kbE.root, cancelJob.job_id)
  const afterCancel = await store.waitForJob(kbE.root, cancelJob.job_id, { timeoutMs: 30000, pollMs: 100 })
  check('跨进程取消被及时采纳', afterCancel.job?.status === 'cancelled', afterCancel.job?.status)
  check('取消后不继续消耗配额', (afterCancel.job?.done ?? 0) < 5, String(afterCancel.job?.done))
  check('取消会释放活动写者标记', (await store.readActive(kbE.root)) === undefined)
  kbE.index.close?.()
  await fs.rm(kbE.root, { recursive: true, force: true }).catch(() => {})

  // ---- F. a lease from a dead process is reclaimed without waiting TTL --
  const kbF = await makeKb('dispatch-f', 2)
  const jobId = 'job_orphan_probe'
  const lease = await acquireLease(kbF.root, { jobId, kbId: 'kb_probe', workerId: 'worker-dead', chapterId: kbF.chapters[0].chapter_id, bookId: kbF.bookId, ttlMs: 60000 })
  check('先取得一个有效租约', lease.ok === true)
  // Rewrite the owner as a process that no longer exists, keeping the TTL in the future.
  const leaseRow = await readJson(leaseFile(kbF.root, jobId, kbF.chapters[0].chapter_id))
  await writeJson(leaseFile(kbF.root, jobId, kbF.chapters[0].chapter_id), { ...leaseRow, pid: 999999, heartbeat_at: new Date().toISOString() })
  const liveReap = await reapExpiredLeases(kbF.root, jobId)
  check('持有进程已退出的租约被立即回收（不等 60 秒 TTL）', liveReap.length === 1, JSON.stringify(liveReap.map(entry => entry.status)))
  check('回收后该章可再次领取', (await readLease(kbF.root, jobId, kbF.chapters[0].chapter_id))?.status === 'expired')
  kbF.index.close?.()
  await fs.rm(kbF.root, { recursive: true, force: true }).catch(() => {})
}

await main()
  .catch(error => check('dispatch suite completed', false, String(error?.stack ?? error).slice(0, 800)))
  .finally(() => {
    const failed = results.filter(entry => !entry.ok)
    console.log(`\nDISPATCH ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
    if (failed.length > 0) process.exitCode = 1
  })
