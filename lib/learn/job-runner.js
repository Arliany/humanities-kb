/**
 * Background runner for automatic learning.
 *
 * `submitAutoLearn` returns a job id immediately; the runner owns the long part:
 * it delegates to the Coordinator (atomic claim, worker pool, durable staging,
 * single writer), writes every transition to the durable job record, and releases
 * the single-writer marker even when it fails.
 *
 * Cancellation and the total budget are enforced between chapters; a cancelled or
 * interrupted run keeps finished chapters and leaves the rest pending, so a later
 * resume continues instead of redoing everything. A per-chapter fingerprint makes
 * repeated attempts idempotent, and staged results are committed on resume without
 * calling the model again.
 *
 * @module humanities-kb/lib/learn/job-runner
 */

import { loadKb } from '../core/config.js'
import { openIndex } from '../search/index.js'
import { pickPendingChapters } from './worker.js'
import { runCoordinatedJob } from './coordinator.js'
import * as store from './job-store.js'
import { loadActiveMlf } from '../mlf/governance.js'
import { readMlfJson } from '../mlf/store.js'
import { compactExecutableMethod } from '../mlf/injection.js'
import { resolveGeneralProtocol } from '../protocols/general.js'

/** In-process cancel handles by job id. */
const RUNNING = new Map()

/**
 * Success / failure counts for the job summary.
 *
 * `learned` in the coordinator is a *budget* counter (every chapter that was not
 * `skipped`), so printing it as "成功" reported a run where all 20 chapters failed as
 * "处理 20，成功 20". Prefer the explicit counters; fall back to the job's own chapter
 * records for callers that only have the legacy total.
 *
 * @param {object} result coordinator result.
 * @param {Array<object>} recorded chapter records from the job file.
 * @returns {{succeeded: number, failed: number}}
 */
export function summarizeOutcomes(result, recorded = []) {
  if (Number.isSafeInteger(result?.succeeded) && Number.isSafeInteger(result?.failed)) {
    return { succeeded: result.succeeded, failed: result.failed }
  }
  const rows = Array.isArray(recorded) ? recorded : []
  return {
    succeeded: rows.filter(entry => entry.status === 'completed').length,
    failed: rows.filter(entry => entry.status === 'failed').length,
  }
}

/**
 * Compact the MLF package for a job snapshot.
 *
 * The job must be self-contained (a version change mid-run cannot alter it), but it
 * should not carry heavyweight records a chapter does not read. It must, however,
 * carry everything needed to *execute* a method: id/name alone cannot be followed by
 * a model, so steps/inputs/outputs/not_applicable/limitations and the content hash are
 * part of the frozen snapshot (§2 P1-1).
 */
export function compactMlfSnapshot(mlf, { experimental = [], experimentId = null } = {}) {
  return {
    origin: mlf.origin,
    versions: mlf.versions,
    warnings: (mlf.warnings ?? []).slice(0, 10),
    methods: (mlf.methods ?? []).map(method => ({ ...compactExecutableMethod(method), experimental: false })),
    capabilities: (mlf.capabilities ?? []).map(capability => ({
      capability_id: capability.capability_id,
      name: capability.name,
      version: capability.version,
      base: capability.base === true,
    })),
    experimental: (experimental ?? []).map(method => ({
      ...compactExecutableMethod(method),
      experimental: true,
      experiment: method.experiment ?? null,
    })),
    experiment_id: experimentId,
    captured_at: new Date().toISOString(),
  }
}

/**
 * Capture the MLF snapshot for a new job. Never throws: a broken MLF must degrade to the
 * baseline package, not stop the learning job from being submitted.
 */
async function captureMlfSnapshot(root, request = {}) {
  const mlf = await loadActiveMlf(root, { allowExperimental: request.experimentId !== undefined && request.experimentId !== null })
  let experimental = []
  let experimentId = null
  if (typeof request.experimentId === 'string' && request.experimentId !== '') {
    const experiment = await readMlfJson(root, 'experiments', 'runs', `${request.experimentId}.json`).catch(() => undefined)
    if (experiment !== undefined && experiment.status === 'running') {
      const method = await readMlfJson(root, 'methods', 'experimental', `${experiment.method_id}.json`).catch(() => undefined)
      if (method !== undefined) {
        experimental = [{ ...method, experiment }]
        experimentId = request.experimentId
      }
    }
  }
  return compactMlfSnapshot(mlf, { experimental, experimentId })
}


/** Allowed learning concurrency (spec §4.1). */
export const MAX_WORKERS_LIMIT = Object.freeze({ min: 1, max: 6, default: 4 })

/** Clamp the per-run chapter quota (independent from worker concurrency). */
function clampCount(value) {
  return Number.isSafeInteger(value) ? Math.max(1, Math.min(20, value)) : 1
}

/** Resolve the worker count: explicit request → config → default. */
export function resolveMaxWorkers(request, config) {
  const requested = request?.maxWorkers ?? request?.max_workers
  if (Number.isSafeInteger(requested)) return Math.max(MAX_WORKERS_LIMIT.min, Math.min(MAX_WORKERS_LIMIT.max, requested))
  const configured = config?.learning?.maxWorkers
  if (Number.isSafeInteger(configured)) return Math.max(MAX_WORKERS_LIMIT.min, Math.min(MAX_WORKERS_LIMIT.max, configured))
  return MAX_WORKERS_LIMIT.default
}

/** Map a worker chapter result to a job chapter status. */
function chapterStatus(result) {
  if (result?.status === 'ok' || result?.status === 'saved_with_problems') return 'completed'
  if (result?.status === 'skipped') return 'skipped'
  if (result?.status === 'already_learned') return 'already_learned'
  if (result?.status === 'cancelled') return 'cancelled'
  return 'failed'
}

/**
 * Submit a learning job and return immediately.
 * @param {object} context `{ root, config, chat, modelLabel, provider }`.
 * @param {object} [request] `{ count, provider, modelLabel, maxWorkers, ocr, timeoutMs, budgetMs, ocrPagesPerBook, ocrBooks }`.
 */
export async function submitAutoLearn(context, request = {}) {
  const { root, config } = context
  const submittedAt = new Date().toISOString()
  const kb = await loadKb(root).catch(() => undefined)
  await store.recoverJobs(root)
  const count = clampCount(request.count)
  const maxWorkers = resolveMaxWorkers(request, config)
  // The tool resolves the protocol once; the job keeps the full snapshot (text +
  // hash) and publishes only its identity. No snapshot means the old per-book
  // discipline behaviour, unchanged.
  const protocolSnapshot = request.protocolSnapshot !== null && typeof request.protocolSnapshot === 'object'
    && typeof request.protocolSnapshot.text === 'string' && request.protocolSnapshot.text.trim() !== ''
    ? {
        id: String(request.protocolSnapshot.id ?? ''),
        version: Number.isSafeInteger(request.protocolSnapshot.version) ? request.protocolSnapshot.version : 1,
        hash: String(request.protocolSnapshot.hash ?? ''),
        source: String(request.protocolSnapshot.source ?? ''),
        extension: request.protocolSnapshot.extension === true,
        text: request.protocolSnapshot.text,
      }
    : null
  const protocol = protocolSnapshot === null
    ? null
    : { id: protocolSnapshot.id, version: protocolSnapshot.version, hash: protocolSnapshot.hash, source: protocolSnapshot.source, extension: protocolSnapshot.extension }
  // v2.0 cognitive-rules snapshot: MLF package + general reading protocol, fixed at
  // task creation. A failure here degrades to the baseline instead of blocking learning.
  const mlfSnapshot = await captureMlfSnapshot(root, request).catch(() => null)
  const generalSnapshot = await resolveGeneralProtocol(root).catch(() => undefined)
  const generalProtocolSnapshot = generalSnapshot?.ok === true
    ? { id: generalSnapshot.id, version: generalSnapshot.version, hash: generalSnapshot.hash, source: generalSnapshot.source, text: generalSnapshot.text }
    : null
  const timeline = []
  timeline.push({ event: 'learn_submit_received', at: submittedAt, label: '系统收到开始学习请求', detail: { count, protocol_id: protocol?.id ?? null } })
  timeline.push({ event: 'chapter_plan_started', at: new Date().toISOString(), label: '正在整理本次要学习的章节' })
  const planned = []
  const index = await openIndex(root)
  const requestedChapterIds = Array.isArray(request.chapterIds)
    ? [...new Set(request.chapterIds.map(id => String(id ?? '')).filter(id => id !== ''))]
    : []
  const forceRelearn = request.forceRelearn === true && requestedChapterIds.length > 0
  const relearnPlanId = typeof request.planId === 'string' && request.planId !== '' ? request.planId : null
  try {
    // A controlled re-review names its chapters explicitly; a normal run keeps the
    // reading-order queue and never re-reads an analyzed chapter by itself.
    const targets = forceRelearn
      ? pickPendingChapters(index, Math.max(1, Math.min(20, requestedChapterIds.length)), new Set(), { force: true, allowedIds: new Set(requestedChapterIds) })
      : pickPendingChapters(index, count)
    for (const target of targets) {
      planned.push({ book_id: target.book.book_id, book_title: target.book.title, chapter_id: target.chapter.chapter_id, chapter_title: target.chapter.title })
    }
  } finally {
    index.close?.()
  }
  timeline.push({ event: 'chapter_plan_completed', at: new Date().toISOString(), label: '章节清单已准备好', detail: { planned: planned.length } })
  const timeoutMs = Number.isSafeInteger(request.timeoutMs) ? Math.max(1000, Math.min(1800000, request.timeoutMs)) : 300000
  const budgetMs = Number.isSafeInteger(request.budgetMs) ? Math.max(10000, Math.min(6 * 3600 * 1000, request.budgetMs)) : 30 * 60 * 1000
  const created = await store.createJob(root, {
    kb_id: kb?.kb_id ?? null,
    request: {
      count,
      provider: request.provider ?? null,
      modelLabel: request.modelLabel ?? null,
      max_workers: maxWorkers,
      // OCR inside a learning job is opt-in: doing it implicitly made every run pay
      // minutes of render+OCR before a worker could claim its first chapter.
      ocr: request.ocr === true,
      protocol,
      force_relearn: forceRelearn,
      relearn_plan_id: relearnPlanId,
      chapter_ids: forceRelearn ? requestedChapterIds : [],
    },
    total: count,
    planned,
    protocol_snapshot: protocolSnapshot,
    mlf_snapshot: mlfSnapshot,
    general_protocol_snapshot: generalProtocolSnapshot,
    timeout_ms: timeoutMs,
    deadline_at: new Date(Date.now() + budgetMs).toISOString(),
  })
  if (!created.ok) {
    return {
      ok: true,
      accepted: false,
      message: '已有学习任务在写同一知识库；先查询或取消它',
      existing: store.jobSummary(created.existing),
    }
  }
  timeline.push({ event: 'job_persisted', at: new Date().toISOString(), label: '学习任务已保存', detail: { job_id: created.job.job_id } })
  await store.updateJob(root, created.job.job_id, { timeline }).catch(() => {})
  startRunner(context, { ...created.job, timeline }, {
    count,
    maxWorkers,
    ocr: request.ocr === true,
    timeoutMs,
    ocrPagesPerBook: request.ocrPagesPerBook,
    ocrBooks: request.ocrBooks,
    protocolSnapshot,
    mlfSnapshot,
    generalProtocolSnapshot,
    forceRelearn,
    relearnChapterIds: forceRelearn ? requestedChapterIds : null,
    relearnPlanId,
  })
  return {
    ok: true,
    accepted: true,
    job_id: created.job.job_id,
    kb_id: kb?.kb_id ?? null,
    status: 'queued',
    total: created.job.total,
    max_workers: maxWorkers,
    protocol,
    // Publish only identities: the full snapshot stays in the job file.
    mlf: mlfSnapshot === null ? null : { versions: mlfSnapshot.versions, origin: mlfSnapshot.origin, methods: mlfSnapshot.methods.length, warnings: mlfSnapshot.warnings },
    general_protocol: generalProtocolSnapshot === null ? null : { id: generalProtocolSnapshot.id, version: generalProtocolSnapshot.version, hash: generalProtocolSnapshot.hash, source: generalProtocolSnapshot.source },
    planned,
    timeline,
    query: { tool: 'hkb_learning', action: 'job_status', job_id: created.job.job_id },
    note: '后台任务已提交；进度写入 learning-state/jobs，重启后标记 interrupted 并可续跑',
  }
}

/**
 * Resume an interrupted/cancelled/failed job.
 * @param {object} context `{ root, config, chat, modelLabel, provider }`.
 * @param {string} jobId job id.
 */
export async function resumeAutoLearn(context, jobId) {
  const claimed = await store.claimJob(context.root, String(jobId))
  if (!claimed.ok) return { ok: false, message: claimed.message, existing: claimed.existing ? store.jobSummary(claimed.existing) : null }
  const job = claimed.job
  // Resume only the remaining quota: a crash after 1 of 5 chapters must not turn the
  // job into a 5-new-chapters run (that would learn one chapter too many).
  const total = Number.isSafeInteger(job.total) ? job.total : (Number.isSafeInteger(job.request?.count) ? job.request.count : 1)
  const consumed = Number(job.done ?? 0) + Number(job.failed ?? 0)
  const remaining = Math.max(0, total - consumed)
  if (remaining === 0) {
    // The quota was already met before the crash; the job only failed to publish its
    // terminal status. Reconcile committed work (no model call) and finish.
    startRunner(context, { ...job, status: 'queued' }, {
      count: 1,
      reconcileOnly: true,
      maxWorkers: resolveMaxWorkers({ maxWorkers: job.request?.max_workers }, context.config),
      ocr: false,
      timeoutMs: job.timeout_ms ?? 300000,
      protocolSnapshot: job.protocol_snapshot ?? null,
      mlfSnapshot: job.mlf_snapshot ?? null,
      generalProtocolSnapshot: job.general_protocol_snapshot ?? null,
      forceRelearn: job.request?.force_relearn === true,
      relearnChapterIds: Array.isArray(job.request?.chapter_ids) ? job.request.chapter_ids : null,
      relearnPlanId: job.request?.relearn_plan_id ?? null,
    })
    return { ok: true, accepted: true, job_id: job.job_id, resumed: true, reconcile_only: true, message: '配额已完成：只核对已提交结果，不会调用模型' }
  }
  const maxWorkers = resolveMaxWorkers({ maxWorkers: job.request?.max_workers }, context.config)
  startRunner(context, job, {
    count: remaining,
    maxWorkers,
    ocr: job.request?.ocr === true,
    timeoutMs: job.timeout_ms ?? 300000,
    protocolSnapshot: job.protocol_snapshot ?? null,
    mlfSnapshot: job.mlf_snapshot ?? null,
    generalProtocolSnapshot: job.general_protocol_snapshot ?? null,
    forceRelearn: job.request?.force_relearn === true,
    relearnChapterIds: Array.isArray(job.request?.chapter_ids) ? job.request.chapter_ids : null,
    relearnPlanId: job.request?.relearn_plan_id ?? null,
  })
  return { ok: true, accepted: true, job_id: job.job_id, resumed: true, status: 'queued', remaining, max_workers: maxWorkers }
}

/** Request cancellation; same-process runs abort immediately. */
export async function cancelAutoLearn(root, jobId) {
  const result = await store.requestCancel(root, String(jobId))
  if (result.ok) RUNNING.get(String(jobId))?.abort()
  return result
}

/** Latest job summary and optional one specific job. */
export async function autoLearnStatus(root, jobId) {
  const job = jobId === undefined ? await store.latestJob(root) : await store.readJob(root, String(jobId))
  if (job === null || job === undefined) return { ok: true, job: null }
  return { ok: true, job: store.jobSummary(job) }
}

/** Jobs that can be resumed. */
export async function resumableJobs(root) {
  const jobs = await store.listJobs(root)
  return jobs.filter(job => ['interrupted', 'needs_recovery', 'cancelled', 'failed'].includes(job.status))
}

/** Start the background loop; never rejects into the host. */
function startRunner(context, job, options) {
  const controller = new AbortController()
  RUNNING.set(job.job_id, controller)
  void runJob(context, job, options, controller)
    .catch(async error => {
      // Last-resort guard: a runner bug must not crash the Harness process.
      await store.updateJob(context.root, job.job_id, { status: 'failed', last_error: `runner 异常：${String(error?.message ?? error)}`, finished_at: new Date().toISOString() }).catch(() => {})
      await store.releaseActive(context.root, job.job_id).catch(() => {})
    })
    .finally(() => RUNNING.delete(job.job_id))
}

async function runJob(context, job, options, controller) {
  const { root } = context
  const attempts = new Map((job.chapters ?? []).map(entry => [entry.chapter_id, entry.attempts ?? 0]))
  const startedAt = new Date().toISOString()
  const timeline = Array.isArray(job.timeline) ? [...job.timeline] : []
  if (timeline.some(entry => entry?.event === 'runner_started') !== true) {
    timeline.push({ event: 'runner_started', at: startedAt, label: '后台学习流程已启动', detail: { max_workers: options.maxWorkers } })
  }
  await store.updateJob(root, job.job_id, {
    status: 'running',
    started_at: startedAt,
    max_workers: options.maxWorkers,
    workers_active: 0,
    timeline,
  })
  await store.logJob(root, job.job_id, `开始：模型 ${context.modelLabel ?? 'unknown'} · 并发 ${options.maxWorkers}`)
  const heartbeat = setInterval(() => {
    store.updateJob(root, job.job_id, { heartbeat_at: new Date().toISOString() }).catch(() => {})
  }, 15000)
  heartbeat.unref?.()
  let budgetExceeded = false
  let maxWorkers = options.maxWorkers
  try {
    const result = await runCoordinatedJob(
      { ...context, root },
      { ...job, timeline },
      {
        count: options.count,
        timeoutMs: options.timeoutMs,
        maxWorkers: options.maxWorkers,
        reconcileOnly: options.reconcileOnly === true,
        ocr: options.ocr === true,
        ocrPagesPerBook: options.ocrPagesPerBook,
        ocrBooks: options.ocrBooks,
        protocolSnapshot: options.protocolSnapshot ?? null,
        mlfSnapshot: options.mlfSnapshot ?? null,
        generalProtocolSnapshot: options.generalProtocolSnapshot ?? null,
        forceRelearn: options.forceRelearn === true,
        relearnChapterIds: Array.isArray(options.relearnChapterIds) ? options.relearnChapterIds : null,
        relearnPlanId: options.relearnPlanId ?? null,
        onProgress: event => {
          if (event.phase === 'pool_ready') {
            store.updateJob(root, job.job_id, { workers_active: event.workers ?? 0 }).catch(() => {})
            return
          }
          if (event.phase === 'start') {
            const chapterId = event.target.chapter.chapter_id
            attempts.set(chapterId, (attempts.get(chapterId) ?? 0) + 1)
            store.patchChapter(root, job.job_id, chapterId, {
              chapter_id: chapterId,
              book_id: event.target.book.book_id,
              book_title: event.target.book.title,
              chapter_title: event.target.chapter.title,
              status: 'running',
              attempts: attempts.get(chapterId),
              started_at: new Date().toISOString(),
            }).catch(() => {})
            store.updateJob(root, job.job_id, {
              current: { book_id: event.target.book.book_id, book_title: event.target.book.title, chapter_id: chapterId, chapter_title: event.target.chapter.title },
              status: 'running',
            }).catch(() => {})
          }
          if (event.phase === 'done') {
            const chapter = event.result
            const status = chapterStatus(chapter)
            store.patchChapter(root, job.job_id, chapter.chapter_id, {
              status,
              finished_at: new Date().toISOString(),
              cards: (chapter.cards ?? []).filter(card => card.ok).map(card => card.item_id),
              chapter_state: chapter.chapter_state ?? null,
              error: chapter.reason ?? null,
              // v2.0: keep strategy identity and NLCF outcome in the job record, so the
              // job itself can prove which rules produced this chapter.
              depth: chapter.log?.strategy?.depth ?? null,
              strategy_hash: chapter.log?.strategy?.hash ?? null,
              nlcf_status: chapter.log?.nlcf?.status ?? null,
            }).catch(() => {})
            store.logJob(root, job.job_id, `${status}：${chapter.title ?? chapter.chapter_id}${chapter.reason ? `（${String(chapter.reason).slice(0, 120)}）` : ''}`).catch(() => {})
          }
        },
      },
      controller,
    )
    maxWorkers = result.max_workers ?? maxWorkers
    budgetExceeded = result.budget_exceeded === true
    // Cancellation may have come from another process (the panel writes
    // `cancel_requested`), in which case the in-process controller was never aborted.
    const cancelled = controller.signal.aborted === true || result.cancelled === true
    const latest = await store.readJob(root, job.job_id)
    const cancelRequested = latest?.cancel_requested === true
    const finalStatus = cancelled && cancelRequested ? 'cancelled' : budgetExceeded ? 'failed' : 'completed'
    const pendingRecovery = result.pending_recovery ?? 0
    const outcomeCounts = summarizeOutcomes(result, latest?.chapters ?? [])
    // Release the single-writer marker before publishing the terminal status: a
    // reader that sees "completed" must not then find a live active.json.
    await store.releaseActive(root, job.job_id).catch(() => {})
    await store.updateJob(root, job.job_id, {
      status: finalStatus,
      current: null,
      finished_at: new Date().toISOString(),
      needs_recovery: finalStatus === 'failed' || pendingRecovery > 0,
      max_workers: maxWorkers,
      perf_summary: result.perf === undefined ? null : `reports/performance/learning-${job.job_id}.summary.json`,
      last_error: budgetExceeded
        ? '总预算耗尽：已完成章节保留，可 resume 继续'
        : pendingRecovery > 0
          ? `${pendingRecovery} 章结果已在本地暂存但索引未提交：resume 会恢复提交，不会重新调用模型`
          : null,
      result: { processed: result.processed, learned: result.learned, succeeded: outcomeCounts.succeeded, failed: outcomeCounts.failed, cancelled: cancelled || undefined, max_workers: maxWorkers, pending_recovery: pendingRecovery },
    })
    await store.logJob(root, job.job_id, `结束：${finalStatus}（处理 ${result.processed}，成功 ${outcomeCounts.succeeded}，失败 ${outcomeCounts.failed}，并发 ${maxWorkers}）`)
  } catch (error) {
    await store.releaseActive(root, job.job_id).catch(() => {})
    await store.updateJob(root, job.job_id, {
      status: 'failed',
      current: null,
      finished_at: new Date().toISOString(),
      needs_recovery: true,
      last_error: `任务失败：${String(error?.message ?? error).slice(0, 500)}`,
    }).catch(() => {})
    await store.logJob(root, job.job_id, `失败：${String(error?.message ?? error).slice(0, 300)}`).catch(() => {})
  } finally {
    clearInterval(heartbeat)
    await store.releaseActive(root, job.job_id).catch(() => {})
  }
}
