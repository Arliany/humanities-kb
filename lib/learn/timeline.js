/**
 * Per-job dispatch timeline.
 *
 * "The worker took ages to pick up the book" is not answerable from a total
 * duration: request → job persisted → runner started → pool ready → first claim →
 * first model request → first staged result → first commit are different stages with
 * different owners. This module records one timestamp per milestone on the job
 * record, so the panel can show where the time actually went.
 *
 * Events are deduplicated for the `first_*` milestones and kept in wall-clock order.
 * The record is small and bounded (a handful of entries per job), so it is written
 * to `learning-state/jobs/<job_id>.json` rather than a separate file.
 *
 * @module humanities-kb/lib/learn/timeline
 */

/** Milestones in expected order, with the sentence the panel shows to a user. */
export const TIMELINE_EVENTS = Object.freeze({
  learn_submit_received: '系统收到开始学习请求',
  chapter_plan_started: '正在整理本次要学习的章节',
  chapter_plan_completed: '章节清单已准备好',
  job_persisted: '学习任务已保存',
  runner_started: '后台学习流程已启动',
  worker_pool_ready: '学习工作单元已就绪',
  first_claim_attempt: '第一次尝试领取章节',
  first_lease_acquired: '第一个工作单元已取得章节',
  first_model_request_started: '第一次模型推理真正开始',
  first_result_staged: '第一份结果已暂存',
  first_batch_committed: '第一批结果已写入知识库',
  text_prepare_started: '正在准备正文（OCR 未解锁页）',
  text_prepare_completed: '正文准备完成',
})

/** Milestones that must appear at most once per job. */
const ONCE = new Set(Object.keys(TIMELINE_EVENTS).filter(name => name.startsWith('first_') || name === 'job_persisted'))

/**
 * Create a timeline writer bound to a job's existing timeline array.
 * @param {object} job job record (may already have `timeline`).
 */
export function createTimeline(job) {
  const list = Array.isArray(job?.timeline) ? job.timeline.filter(entry => entry !== null && typeof entry === 'object') : []
  const seen = new Set(list.map(entry => entry.event))
  return {
    list,
    /** True when this event was new (so the caller can persist once). */
    record(event, detail = undefined, at = undefined) {
      if (TIMELINE_EVENTS[event] === undefined) return false
      if (ONCE.has(event) && seen.has(event)) return false
      list.push({
        event,
        at: at ?? new Date().toISOString(),
        label: TIMELINE_EVENTS[event],
        ...(detail === undefined ? {} : { detail }),
      })
      seen.add(event)
      return true
    },
    /** Whether a milestone was already recorded. */
    has(event) {
      return seen.has(event)
    },
  }
}

/**
 * Derive the stage durations a user actually asks about.
 *
 * Only stages with both endpoints present are reported; a missing milestone is
 * returned as `null`, never as 0 (0 would look like "instant").
 *
 * @param {Array<object>} timeline recorded events.
 * @returns {{stages: object, total_ms: number|null, marks: object}}
 */
export function computeMilestones(timeline) {
  const marks = {}
  for (const entry of Array.isArray(timeline) ? timeline : []) {
    if (entry?.event === undefined) continue
    if (marks[entry.event] === undefined) marks[entry.event] = Date.parse(entry.at)
  }
  const stage = (from, to) => {
    const a = marks[from]
    const b = marks[to]
    if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) return null
    return b - a
  }
  const stages = {
    request_to_persisted_ms: stage('learn_submit_received', 'job_persisted'),
    persisted_to_runner_ms: stage('job_persisted', 'runner_started'),
    runner_to_pool_ready_ms: stage('runner_started', 'worker_pool_ready'),
    pool_ready_to_first_claim_ms: stage('worker_pool_ready', 'first_lease_acquired'),
    claim_to_model_request_ms: stage('first_lease_acquired', 'first_model_request_started'),
    model_request_to_staged_ms: stage('first_model_request_started', 'first_result_staged'),
    staged_to_first_commit_ms: stage('first_result_staged', 'first_batch_committed'),
    text_prepare_ms: stage('text_prepare_started', 'text_prepare_completed'),
  }
  const first = marks.learn_submit_received
  const last = marks.first_batch_committed ?? marks.first_result_staged ?? marks.first_model_request_started ?? marks.worker_pool_ready
  return {
    stages,
    total_ms: Number.isFinite(first) && Number.isFinite(last) && last >= first ? last - first : null,
    marks,
  }
}

/** Human-readable explanation for a stage key (panel + report use one dictionary). */
export const STAGE_LABELS = Object.freeze({
  request_to_persisted_ms: '收到请求 → 任务已保存',
  persisted_to_runner_ms: '任务已保存 → 后台流程启动',
  runner_to_pool_ready_ms: '后台流程 → 工作单元就绪',
  pool_ready_to_first_claim_ms: '工作单元就绪 → 首次领取章节',
  claim_to_model_request_ms: '领取章节 → 模型开始推理',
  model_request_to_staged_ms: '模型开始 → 结果暂存',
  staged_to_first_commit_ms: '结果暂存 → 首批写入知识库',
  text_prepare_ms: '正文准备（OCR）耗时',
})
