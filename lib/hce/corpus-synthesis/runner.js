/**
 * Background runner for ACE corpus synthesis.
 *
 * `submitSynthesisJob` returns a job id immediately; the runner owns the long
 * part. It is deliberately a sibling of `lib/learn/job-runner.js`, not a reuse of
 * it: the learning job answers "which chapters to learn", while this one answers
 * "which batches of the whole corpus to summarise and how to roll them up".
 *
 * Cancellation and pause are checked at stage and batch boundaries; a paused or
 * cancelled run keeps every finished batch on disk and is resumed by the same
 * `run_id`, so resuming neither loses work nor pays for it twice.
 *
 * @module humanities-kb/lib/hce/corpus-synthesis/runner
 */

import { openIndex } from '../../search/index.js'
import { loadKb } from '../../core/config.js'
import { layout } from '../../core/paths.js'
import { ensureDir } from '../../core/fsx.js'
import path from 'node:path'
import { ACE_STAGES } from './constants.js'
import { newRunId } from './ids.js'
import { createSynthesisChat, ModelBudget } from './model.js'
import * as store from './job-store.js'
import {
  createRunState,
  reuseAllFromPrevious,
  selectCards,
  stageBatches,
  stageCommit,
  stageCross,
  stageDisciplines,
  stageDossiers,
  stageInventory,
  stageOverall,
  writeCheckpoint,
  writeRunRecord,
} from './orchestrator.js'
import { readWorkspaceSafe } from './workspace-store.js'
import { resolveSynthesisOptions } from './constants.js'
import { resolveCardAnalysis } from './analysis-ledger.js'
import { REPAIR_MODE, preflightBookRepair, prepareRepairState, stageRepairDossier } from './repair.js'

/** In-process cancel handles by job id. */
const RUNNING = new Map()
/** In-process pause flags: a same-process pause takes effect at the next batch. */
const PAUSED = new Set()

/** Resolve `auto`: an existing workspace means incremental, otherwise full. */
export async function resolveMode(root, requested) {
  if (requested === 'full' || requested === 'incremental') return requested
  const safe = await readWorkspaceSafe(root)
  return safe.available ? 'incremental' : 'full'
}

/** Snapshot the workspace fields a job progress update needs. */
function progressFromState(state, extra = {}) {
  const analysis = state.analysis?.counts
  const processedCardIds = new Set([...state.batchResults.values()].flatMap(record => (record.cards ?? []).map(card => card.card_id)))
  const carried = state.selection?.kind === 'incremental' ? [...state.selection.unchanged].filter(cardId => !processedCardIds.has(cardId)) : []
  return {
    books_total: state.inventory?.books?.length ?? 0,
    books_processed: state.counters.books_processed ?? 0,
    cards_total: state.inventory?.cards?.length ?? 0,
    // Progress is a ledger statement too: an unanalysed card must not look processed
    // just because a repair run copied another book's batches into this run.
    cards_processed: analysis !== undefined
      ? analysis.succeeded
      : ((state.inventory?.cards?.length ?? 0) > 0 ? Math.min(state.inventory.cards.length, processedCardIds.size + carried.length) : 0),
    cards_failed: analysis !== undefined ? analysis.failed : (state.counters.cards_failed ?? 0),
    cards_skipped: analysis !== undefined ? analysis.skipped : (state.counters.cards_skipped ?? 0),
    cards_unverified: analysis !== undefined ? analysis.unverified : 0,
    cards_pending: analysis !== undefined ? analysis.pending : 0,
    batches_total: state.counters.batches_total ?? 0,
    batches_completed: state.counters.batches_completed ?? 0,
    batches_failed: state.counters.batches_failed ?? 0,
    dossiers_completed: state.counters.dossiers_completed ?? 0,
    discipline_maps_completed: state.counters.discipline_maps_completed ?? 0,
    conceptions_generated: state.overall?.conceptions?.length ?? 0,
    model_calls: state.budget?.used ?? 0,
    dossier_strategies: state.dossierStrategies ?? {},
    ...extra,
  }
}

/**
 * Submit a full/incremental synthesis job and return immediately.
 *
 * @param {object} context `{ root, config, llm?, chat?, modelLabel? }`.
 * @param {object} [request] `{ mode, max_workers, max_retries, max_model_calls, ... }`.
 */
export async function submitSynthesisJob(context, request = {}) {
  const { root, config } = context
  const options = resolveSynthesisOptions(request, config)
  const model = createSynthesisChat(context)
  if (!model.available) {
    return { ok: false, code: 'MODEL_UNAVAILABLE', message: `当前宿主没有可用模型路由：${model.reason ?? 'ctx.llm 不可用'}。请先在会话中启用 DeepSeek 路由，再启动全库综合。` }
  }
  const mode = await resolveMode(root, request.mode ?? 'auto')
  const kb = await loadKb(root).catch(() => undefined)
  if (kb === undefined) {
    return { ok: false, code: 'NOT_INITIALIZED', message: `知识库尚未初始化：${root}。先运行 hkb_init。` }
  }
  const runId = newRunId()
  const created = await store.createJob(root, {
    kb_id: kb.kb_id ?? null,
    root,
    mode,
    run_id: runId,
    request: {
      mode,
      max_workers: options.max_workers,
      max_retries: options.max_retries,
      max_model_calls: options.max_model_calls,
      batch_max_chars: options.batch_max_chars,
      batch_max_cards: options.batch_max_cards,
    },
    model_call_budget: options.max_model_calls,
    progress: { model_call_budget: options.max_model_calls },
  })
  if (!created.ok) {
    return {
      ok: true,
      accepted: false,
      busy: true,
      job_id: created.existing?.job_id ?? null,
      status: created.existing?.status ?? 'running',
      message: '已有全库综合任务在写同一工作区；先查询或取消它',
      existing: store.jobSummary(created.existing),
    }
  }
  startRunner({ ...context, model }, created.job, { options, mode, resume: false })
  return {
    ok: true,
    accepted: true,
    job_id: created.job.job_id,
    status: 'queued',
    mode,
    run_id: runId,
    max_workers: options.max_workers,
    model_call_budget: options.max_model_calls,
    message: '全库整体观念生成任务已提交，可通过 hce_synthesis_status 查询进度。',
    query: { tool: 'hce_synthesis_status', action: 'get', job_id: created.job.job_id },
  }
}

/**
 * Submit a `repair_book_dossier` job.
 *
 * This is the explicit entry point for "a previous run already analysed this
 * book's cards, only its book dossier failed". It never falls back to a normal
 * full/incremental run: the preflight decides whether the historical batches are
 * still valid, and only then does a new run copy them (no card analysis).
 *
 * @param {object} context `{ root, config, llm?, chat?, modelLabel? }`.
 * @param {object} request `{ book_title, source_run_id, book_id?, max_workers, max_retries, max_model_calls }`.
 */
export async function submitBookRepairJob(context, request = {}) {
  const { root, config } = context
  const model = createSynthesisChat(context)
  if (!model.available) {
    return { ok: false, code: 'MODEL_UNAVAILABLE', message: `当前宿主没有可用模型路由：${model.reason ?? 'ctx.llm 不可用'}。请先在会话中启用 DeepSeek 路由，再启动书级档案修复。` }
  }
  if (typeof request.book_title !== 'string' || request.book_title.trim() === '') {
    return { ok: false, code: 'BAD_ARGUMENT', message: 'book_title 必填' }
  }
  if (typeof request.source_run_id !== 'string' || request.source_run_id.trim() === '') {
    return { ok: false, code: 'BAD_ARGUMENT', message: 'source_run_id 必填' }
  }
  let options
  try {
    options = resolveSynthesisOptions(request, config)
  } catch (error) {
    return { ok: false, code: error?.code ?? 'BAD_ARGUMENT', message: String(error?.message ?? error) }
  }
  const preflight = await preflightBookRepair({
    root,
    config,
    bookTitle: request.book_title,
    bookId: request.book_id,
    sourceRunId: request.source_run_id,
    options,
  })
  if (preflight.ok !== true) {
    return {
      ok: false,
      code: preflight.code ?? 'PREFLIGHT_FAILED',
      message: `预检未通过：${(preflight.blocking ?? []).map(entry => entry.message).filter(Boolean).join('；') || '历史数据不满足复用条件'}`,
      preflight,
    }
  }
  const kb = await loadKb(root).catch(() => undefined)
  const runId = newRunId()
  const created = await store.createJob(root, {
    kb_id: kb?.kb_id ?? null,
    root,
    mode: REPAIR_MODE,
    run_id: runId,
    request: {
      mode: REPAIR_MODE,
      book_id: preflight.book_id,
      book_title: preflight.title,
      source_run_id: preflight.source_run_id,
      max_workers: options.max_workers,
      max_retries: options.max_retries,
      max_model_calls: options.max_model_calls,
      dossier_max_input_chars: options.dossier_max_input_chars,
      dossier_merge_max_input_chars: options.dossier_merge_max_input_chars,
    },
    model_call_budget: options.max_model_calls,
    progress: { model_call_budget: options.max_model_calls },
  })
  if (!created.ok) {
    return {
      ok: true,
      accepted: false,
      busy: true,
      job_id: created.existing?.job_id ?? null,
      status: created.existing?.status ?? 'running',
      message: '已有全库综合或修复任务在写同一工作区；先查询或取消它',
      existing: store.jobSummary(created.existing),
    }
  }
  startRunner({ ...context, model }, created.job, { options, mode: REPAIR_MODE, resume: false })
  return {
    ok: true,
    accepted: true,
    job_id: created.job.job_id,
    run_id: runId,
    mode: REPAIR_MODE,
    status: 'queued',
    book_id: preflight.book_id,
    book_title: preflight.title,
    source_run_id: preflight.source_run_id,
    preflight: {
      counts: preflight.counts,
      coverage: preflight.coverage,
      plan: preflight.plan,
      warnings: preflight.warnings,
    },
    max_workers: options.max_workers,
    model_call_budget: options.max_model_calls,
    message: '书级档案修复任务已提交：复用历史批次结果，不重新学习卡片；可通过 hce_synthesis_status 查询进度。',
    query: { tool: 'hce_synthesis_status', action: 'get', job_id: created.job.job_id },
  }
}

/** Resume an interrupted/paused/cancelled/failed job. */
export async function resumeSynthesisJob(context, jobId) {
  const model = createSynthesisChat(context)
  if (!model.available) return { ok: false, code: 'MODEL_UNAVAILABLE', message: `当前宿主没有可用模型路由：${model.reason ?? 'ctx.llm 不可用'}` }
  const claimed = await store.claimJob(context.root, String(jobId))
  if (!claimed.ok) return { ok: false, code: 'JOB_BUSY', message: claimed.message, existing: claimed.existing ? store.jobSummary(claimed.existing) : null }
  const options = resolveSynthesisOptions({ ...(claimed.job.request ?? {}), max_model_calls: claimed.job.request?.max_model_calls ?? claimed.job.progress?.model_call_budget }, context.config)
  startRunner({ ...context, model }, claimed.job, { options, mode: claimed.job.mode, resume: true })
  return { ok: true, accepted: true, job_id: claimed.job.job_id, status: 'queued', resumed: true, run_id: claimed.job.run_id, message: '任务已从最后一个检查点继续；已完成的批次不会重复调用模型。' }
}

/** Ask a job to pause at the next safe checkpoint. */
export async function pauseSynthesisJob(root, jobId) {
  const result = await store.requestPause(root, String(jobId))
  if (result.ok) PAUSED.add(String(jobId))
  return result
}

/** Ask a job to cancel; finished batches stay on disk. */
export async function cancelSynthesisJob(root, jobId) {
  const result = await store.requestCancel(root, String(jobId))
  if (result.ok) RUNNING.get(String(jobId))?.abort()
  return result
}

/** Status of one job (or the latest job). */
export async function synthesisStatus(root, jobId) {
  const job = jobId === undefined || jobId === null ? await store.latestJob(root) : await store.readJob(root, String(jobId))
  if (job === undefined || job === null) return { ok: true, job: null, message: jobId === undefined ? '还没有任何综合任务' : '找不到这个任务' }
  return { ok: true, job: store.jobSummary(job) }
}

/** List recent jobs. */
export async function listSynthesisJobs(root, limit = 10) {
  const jobs = await store.listJobs(root)
  const bounded = Math.max(1, Math.min(50, Number.isSafeInteger(limit) ? limit : 10))
  return { ok: true, total: jobs.length, jobs: jobs.slice(0, bounded).map(store.jobSummary) }
}

/** Jobs that can be resumed. */
export async function resumableSynthesisJobs(root) {
  const jobs = await store.listJobs(root)
  return jobs.filter(job => store.jobSummary(job)?.resumable === true)
}

/** Start the background loop; never rejects into the host. */
function startRunner(context, job, options) {
  const controller = new AbortController()
  RUNNING.set(job.job_id, controller)
  void runJob(context, job, options, controller)
    .catch(async error => {
      await store.updateJob(context.root, job.job_id, {
        status: 'failed',
        last_error: `runner 异常：${String(error?.message ?? error).slice(0, 500)}`,
        finished_at: new Date().toISOString(),
        resumable: true,
      }).catch(() => {})
      await store.releaseActive(context.root, job.job_id).catch(() => {})
    })
    .finally(() => RUNNING.delete(job.job_id))
}

/** Update job stage + progress and the run record. */
async function sync(root, job, state, stage, extra = {}) {
  const stageIndex = Math.max(0, ACE_STAGES.indexOf(stage))
  await store.updateJob(root, job.job_id, {
    status: 'running',
    stage,
    stage_index: stageIndex,
    progress: progressFromState(state),
    run_id: job.run_id ?? null,
    ...extra,
  }).catch(() => {})
  for (const warning of state.warnings.slice(-5)) {
    // Warnings are deduplicated by the store; this keeps the last ones visible.
    await store.addWarnings(root, job.job_id, [warning]).catch(() => {})
  }
  await writeRunRecord(root, job.run_id, {
    schema_version: 'ace-run/1.0.0',
    run_id: job.run_id,
    job_id: job.job_id,
    mode: state.repair?.mode ?? state.selection?.kind ?? job.mode,
    status: 'running',
    stage,
    coverage: progressFromState(state),
  }).catch(() => {})
}

async function runJob(context, job, options, controller) {
  const { root } = context
  const runId = job.run_id ?? newRunId()
  const optionsResolved = options.options ?? options
  const state = await createRunState({
    root,
    runId,
    jobId: job.job_id,
    mode: job.mode,
    options: optionsResolved,
    context: { root, index: null, config: context.config },
    chat: context.model?.chat ?? null,
    modelLabel: context.model?.label ?? null,
    budget: new ModelBudget(optionsResolved.max_model_calls),
  })
  state.chat = context.model?.chat ?? null
  if (typeof state.chat !== 'function') {
    await store.updateJob(root, job.job_id, { status: 'failed', last_error: '模型路由不可用', finished_at: new Date().toISOString(), resumable: true }).catch(() => {})
    await store.releaseActive(root, job.job_id).catch(() => {})
    return
  }
  await ensureDir(layout(root).aceRunDir(runId))
  await writeCheckpoint(root, runId, { stage: 'run', status: 'started', mode: job.mode, job_id: job.job_id })
  await store.updateJob(root, job.job_id, { status: 'running', run_id: runId, started_at: new Date().toISOString() }).catch(() => {})

  const heartbeat = setInterval(() => {
    store.updateJob(root, job.job_id, { heartbeat_at: new Date().toISOString() }).catch(() => {})
  }, 15000)
  heartbeat.unref?.()
  // Cross-process pause/cancel: the panel or another session writes the flag to
  // the job file, so an in-memory check alone would miss it.
  const flags = { cancel: false, pause: false }
  const flagTimer = setInterval(() => {
    store.readJob(root, job.job_id).then(live => {
      if (live?.cancel_requested === true) flags.cancel = true
      if (live?.pause_requested === true) flags.pause = true
    }).catch(() => {})
  }, 800)
  flagTimer.unref?.()
  const onProgress = async () => {
    await store.updateJob(root, job.job_id, { progress: progressFromState(state) }).catch(() => {})
  }
  const controls = {
    signal: controller.signal,
    cancelled: () => controller.signal.aborted === true || flags.cancel === true,
    paused: () => PAUSED.has(job.job_id) === true || flags.pause === true,
    onProgress,
  }
  let index
  try {
    index = await openIndex(root)
    state.context = { root, index, config: context.config }

    await sync(root, job, state, 'inventory')
    const inventoryOutcome = await stageInventory(state)
    await writeCheckpoint(root, runId, { stage: 'inventory', status: 'completed', ...inventoryOutcome })
    await sync(root, job, state, 'inventory')

    if (job.mode !== REPAIR_MODE) await selectCards(state)
    if (state.inventory.cards.length === 0) {
      throw Object.assign(new Error('知识库中没有可分析的知识卡片：先导入书籍并学习，再启动综合'), { code: 'NO_CARDS' })
    }

    let stopped = null
    if (job.mode === REPAIR_MODE) {
      // Repair: reuse the historical batches, rebuild one book's dossier, then
      // recompute only what depends on it.
      const prepared = await prepareRepairState(state, job)
      await writeCheckpoint(root, runId, { stage: 'repair_prepare', status: 'completed', ...prepared, source_run_id: state.repair.source_run_id })
      await sync(root, job, state, 'book_dossiers')
      const dossierStarted = state.budget.used
      const repaired = await stageRepairDossier(state, controls)
      state.counters.model_calls_dossier = state.budget.used - dossierStarted
      await writeCheckpoint(root, runId, {
        stage: 'book_dossiers',
        status: repaired.ok === true ? 'completed' : (repaired.stopped ? String(repaired.stopped) : 'failed'),
        stats: repaired.stats ?? null,
        error: repaired.error ?? null,
      })
      await sync(root, job, state, 'book_dossiers')
      if (repaired.ok !== true) {
        if (repaired.stopped) {
          const code = String(repaired.stopped).toUpperCase()
          stopped = code === 'PAUSED' ? 'paused' : code === 'CANCELLED' ? 'cancelled' : 'budget'
        } else {
          throw Object.assign(new Error(`书级档案修复失败：${repaired.error?.message ?? '未知错误'}`), { code: repaired.error?.code ?? 'REPAIR_FAILED' })
        }
      }
      if (stopped === null) {
        await sync(root, job, state, 'discipline_maps')
        const disciplineStarted = state.budget.used
        const disciplineOutcome = await stageDisciplines(state, controls)
        state.counters.model_calls_discipline = state.budget.used - disciplineStarted
        await writeCheckpoint(root, runId, { stage: 'discipline_maps', status: disciplineOutcome.stopped ?? 'completed', maps: state.disciplineMaps?.size ?? 0 })
        await sync(root, job, state, 'discipline_maps')
        if (disciplineOutcome.stopped === 'cancelled') stopped = 'cancelled'
        if (disciplineOutcome.stopped === 'paused') stopped = 'paused'
        if (disciplineOutcome.stopped === 'budget') stopped = 'budget'
      }
      if (stopped === null) {
        await sync(root, job, state, 'cross_disciplinary')
        const crossStarted = state.budget.used
        const crossOutcome = await stageCross(state, controls)
        state.counters.model_calls_cross = state.budget.used - crossStarted
        await writeCheckpoint(root, runId, { stage: 'cross_disciplinary', status: crossOutcome.stopped ?? 'completed', reused: crossOutcome.reused === true })
        await sync(root, job, state, 'cross_disciplinary')
        if (crossOutcome.stopped === 'budget') stopped = 'budget'
      }
      if (stopped === null) {
        await sync(root, job, state, 'overall_conceptions')
        const overallStarted = state.budget.used
        const overallOutcome = await stageOverall(state, controls)
        state.counters.model_calls_overall = state.budget.used - overallStarted
        await writeCheckpoint(root, runId, { stage: 'overall_conceptions', status: overallOutcome.stopped ?? (overallOutcome.failed ? 'failed' : 'completed'), reused: overallOutcome.reused === true })
        await sync(root, job, state, 'overall_conceptions')
        if (overallOutcome.stopped === 'cancelled') stopped = 'cancelled'
        if (overallOutcome.stopped === 'budget') stopped = 'budget'
      }
    } else if (state.selection.kind === 'incremental' && state.selection.changed.size === 0 && (state.selection.removed ?? []).length === 0 && reuseAllFromPrevious(state)) {
      await writeCheckpoint(root, runId, { stage: 'reuse', status: 'completed', changed: 0 })
    } else {
      await sync(root, job, state, 'batch_analysis')
      const batchOutcome = await stageBatches(state, controls)
      await writeCheckpoint(root, runId, { stage: 'batch_analysis', status: batchOutcome.stopped ?? 'completed', ...batchOutcome })
      state.analysis = await resolveCardAnalysis(root, state.inventory, { runId })
      await sync(root, job, state, 'batch_analysis')
      if (batchOutcome.stopped === 'cancelled') stopped = 'cancelled'
      if (batchOutcome.stopped === 'paused') stopped = 'paused'
      if (batchOutcome.stopped === 'budget') stopped = 'budget'

      if (stopped === null) {
        await sync(root, job, state, 'book_dossiers')
        const dossierOutcome = await stageDossiers(state, controls)
        await writeCheckpoint(root, runId, { stage: 'book_dossiers', status: dossierOutcome.stopped ?? 'completed', dossiers: state.dossiers?.size ?? 0 })
        await sync(root, job, state, 'book_dossiers')
        if (dossierOutcome.stopped === 'cancelled') stopped = 'cancelled'
        if (dossierOutcome.stopped === 'paused') stopped = 'paused'
        if (dossierOutcome.stopped === 'budget') stopped = 'budget'
      }
      if (stopped === null) {
        await sync(root, job, state, 'discipline_maps')
        const disciplineOutcome = await stageDisciplines(state, controls)
        await writeCheckpoint(root, runId, { stage: 'discipline_maps', status: disciplineOutcome.stopped ?? 'completed', maps: state.disciplineMaps?.size ?? 0 })
        await sync(root, job, state, 'discipline_maps')
        if (disciplineOutcome.stopped === 'cancelled') stopped = 'cancelled'
        if (disciplineOutcome.stopped === 'paused') stopped = 'paused'
        if (disciplineOutcome.stopped === 'budget') stopped = 'budget'
      }
      if (stopped === null) {
        await sync(root, job, state, 'cross_disciplinary')
        const crossOutcome = await stageCross(state, controls)
        await writeCheckpoint(root, runId, { stage: 'cross_disciplinary', status: crossOutcome.stopped ?? 'completed', reused: crossOutcome.reused === true })
        await sync(root, job, state, 'cross_disciplinary')
        if (crossOutcome.stopped === 'budget') stopped = 'budget'
      }
      if (stopped === null) {
        await sync(root, job, state, 'overall_conceptions')
        const overallOutcome = await stageOverall(state, controls)
        await writeCheckpoint(root, runId, { stage: 'overall_conceptions', status: overallOutcome.stopped ?? (overallOutcome.failed ? 'failed' : 'completed'), reused: overallOutcome.reused === true })
        await sync(root, job, state, 'overall_conceptions')
        if (overallOutcome.stopped === 'cancelled') stopped = 'cancelled'
      }
    }

    if (stopped === 'cancelled') {
      const finalStatus = 'cancelled'
      await store.updateJob(root, job.job_id, {
        status: finalStatus,
        finished_at: new Date().toISOString(),
        resumable: true,
        needs_recovery: false,
        last_error: '任务已取消：已完成的批次保留，可 resume 继续',
        progress: progressFromState(state),
      }).catch(() => {})
      await writeRunRecord(root, runId, { status: finalStatus, stage: state.batchStopped ?? 'batch_analysis', coverage: progressFromState(state) }).catch(() => {})
      return
    }
    if (stopped === 'paused') {
      await store.updateJob(root, job.job_id, {
        status: 'paused',
        finished_at: new Date().toISOString(),
        pause_requested: false,
        resumable: true,
        needs_recovery: false,
        last_error: '任务在安全检查点暂停：resume 继续',
        progress: progressFromState(state),
      }).catch(() => {})
      await writeRunRecord(root, runId, { status: 'paused', stage: state.batchStopped ?? 'batch_analysis', coverage: progressFromState(state) }).catch(() => {})
      return
    }
    // Budget exhaustion stops between stages like a pause does: a run that only
    // analysed half the batches must not commit a workspace version whose lower
    // layers (dossiers, discipline maps) are missing — the previous version would be
    // replaced by a document that cites disciplines it no longer contains. Finished
    // batches stay on disk and `resume` continues from them.
    if (stopped === 'budget') {
      // `sync()` writes the stage before each layer runs, so the job's current stage
      // is exactly the layer whose budget ran out — no guessing from warning text.
      const live = await store.readJob(root, job.job_id).catch(() => undefined)
      const stopStage = live?.stage ?? 'batch_analysis'
      await store.updateJob(root, job.job_id, {
        status: 'completed_with_warnings',
        finished_at: new Date().toISOString(),
        stage: stopStage,
        resumable: true,
        needs_recovery: false,
        last_error: `模型调用预算 ${state.options.max_model_calls} 已用完：已完成的批次与阶段结果保留在运行目录，未提交新工作区版本；可 resume 继续`,
        progress: progressFromState(state),
      }).catch(() => {})
      await writeRunRecord(root, runId, { status: 'completed_with_warnings', stage: stopStage, stopped: 'budget', coverage: progressFromState(state) }).catch(() => {})
      await writeRunSummary(state, `# ACE 运行在预算上限处停止\n\n- run_id: \`${runId}\`\n- 模型调用: ${state.budget.used}/${state.options.max_model_calls}\n- 停止阶段: ${stopStage}\n\n已完成的批次与阶段结果保留在运行目录中；本轮**没有**提交新的工作区版本，resume 可继续。\n`).catch(() => {})
      return
    }

    await sync(root, job, state, 'workspace_commit')
    const committed = await stageCommit(state)
    await writeCheckpoint(root, runId, { stage: 'workspace_commit', status: 'completed', workspace_version: committed.version })
    const finalStatus = committed.generation_status === 'completed' ? 'completed' : 'completed_with_warnings'
    await store.releaseActive(root, job.job_id).catch(() => {})
    await store.updateJob(root, job.job_id, {
      status: finalStatus,
      finished_at: new Date().toISOString(),
      stage: 'workspace_commit',
      stage_index: ACE_STAGES.length - 1,
      progress: progressFromState(state, { conceptions_generated: committed.conceptions }),
      coverage: committed.coverage,
      warnings: committed.warnings,
      resumable: finalStatus === 'completed_with_warnings',
      needs_recovery: false,
      last_error: finalStatus === 'completed_with_warnings' ? '任务部分完成：见 warnings 与覆盖率' : null,
      summary_ref: `reports/hce/corpus-synthesis/runs/${runId}/summary.md`,
      result: { workspace_version: committed.version, conceptions: committed.conceptions },
    }).catch(() => {})
    await writeRunRecord(root, runId, {
      schema_version: 'ace-run/1.0.0',
      run_id: runId,
      job_id: job.job_id,
      status: finalStatus,
      mode: state.repair?.mode ?? state.selection?.kind ?? job.mode,
      repair: state.repair ?? null,
      coverage: committed.coverage,
      workspace_version: committed.version,
      warnings: committed.warnings,
      finished_at: new Date().toISOString(),
    }).catch(() => {})
  } catch (error) {
    await store.releaseActive(root, job.job_id).catch(() => {})
    await store.updateJob(root, job.job_id, {
      status: 'failed',
      finished_at: new Date().toISOString(),
      resumable: true,
      needs_recovery: true,
      last_error: `任务失败：${String(error?.message ?? error).slice(0, 500)}`,
      progress: progressFromState(state),
    }).catch(() => {})
    await writeRunRecord(root, runId, { status: 'failed', error: String(error?.message ?? error), coverage: progressFromState(state) }).catch(() => {})
    await writeRunSummary(state, `# ACE 运行失败\n\n- run_id: \`${runId}\`\n- 错误：${String(error?.message ?? error)}\n\n已完成的批次保留在运行目录中，可 resume 继续。\n`).catch(() => {})
  } finally {
    clearInterval(heartbeat)
    clearInterval(flagTimer)
    PAUSED.delete(job.job_id)
    try { index?.close?.() } catch { /* already closed */ }
    await store.releaseActive(root, job.job_id).catch(() => {})
  }
}

/** Write/overwrite the run summary file. */
async function writeRunSummary(state, text) {
  const file = layout(state.root).aceSummary(state.runId)
  await ensureDir(path.dirname(file))
  const fs = await import('node:fs/promises')
  await fs.writeFile(file, text, 'utf8')
}

/** Poll a job until it leaves the active statuses. */
export async function waitForSynthesisJob(root, jobId, options = {}) {
  return store.waitForJob(root, jobId, options)
}
