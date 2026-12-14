/**
 * The Chinese, user-facing layer over the performance record.
 *
 * The numbers were never the problem — `claim_latency`, `provider_limiter` and
 * `outbox_staged` as *headings* were. This module turns the internal record into
 * sentences a reader can act on, and keeps the raw field names for the expandable
 * "技术详情" block only.
 *
 * Rules it follows:
 *   - no estimate from too few samples ("样本不足，暂不估算", never a fake average);
 *   - waiting is never shown as failed;
 *   - every failure has a cause and a next step;
 *   - nothing here reads a prompt, chapter body or credential.
 *
 * @module humanities-kb/lib/panel/natural
 */

/** Seconds with one decimal, or an em dash when the sample is unusable. */
export function seconds(ms) {
  if (!Number.isFinite(ms) || ms < 0) return null
  return Math.round((ms / 1000) * 10) / 10
}

/** `18 秒` / `0.4 秒` / `1 分 05 秒`. */
export function durationText(ms) {
  const value = seconds(ms)
  if (value === null) return '—'
  if (value < 60) return `${value} 秒`
  const minutes = Math.floor(value / 60)
  const rest = Math.round(value - minutes * 60)
  return `${minutes} 分 ${String(rest).padStart(2, '0')} 秒`
}

/** Stage field → what the stage actually does, in user words. */
export const STAGE_LABELS = Object.freeze({
  queue_wait_ms: '等待分配章节',
  claim_ms: '领取章节所用时间',
  llm_latency_ms: '模型理解内容所用时间',
  json_parse_ms: '整理模型返回结果所用时间',
  evidence_validation_ms: '核对原文引文所用时间',
  card_file_write_ms: '写入知识卡所用时间',
  sqlite_index_ms: '更新检索索引所用时间',
  embedding_ms: '更新语义检索数据所用时间',
  staging_write_ms: '暂存学习结果所用时间',
  progress_commit_ms: '保存学习进度所用时间',
})

/** Wait state → sentence. These are states, not failures. */
export const WAIT_TEXT = Object.freeze({
  claiming: '正在领取章节',
  waiting_for_chapter: '当前没有新的章节可以领取，等待下一批内容',
  waiting_for_provider_slot: '章节已分配，正在等待模型服务可用',
  reading: '正在理解书籍内容',
  validating: '正在检查原文依据',
  staging: '正在整理学习结果',
  committing: '正在保存学习成果',
  idle: '当前没有学习任务',
})

/** Chapter outcome → sentence. `failed` is never softened into "稍后完成". */
export const OUTCOME_TEXT = Object.freeze({
  committed: '已保存',
  failed: '本章未能完成',
  skipped: '已跳过（本章不需要学习）',
  cancelled: '已停止',
  already_learned: '此前已学过，未重复调用模型',
  interrupted: '学习因程序关闭或异常中断',
})

/** Turn a raw stage list into sentences with an honest sample size. */
export function buildStageSentences(stages, options = {}) {
  const samples = Number.isFinite(options.samples) ? options.samples : 0
  const out = []
  for (const [key, label] of Object.entries(STAGE_LABELS)) {
    const entry = stages?.[key]
    const total = entry?.total
    const average = Number.isFinite(entry?.average) ? entry.average : null
    if (samples < 3 || average === null) {
      out.push({ key, label, sentence: '样本不足，暂不估算', technical: { total_ms: Number.isFinite(total) ? total : null, p95_ms: entry?.p95 ?? null } })
      continue
    }
    out.push({
      key,
      label,
      sentence: `${label.replace('所用时间', '')}平均约 ${durationText(average)}`,
      technical: { total_ms: total ?? null, average_ms: average, p95_ms: entry?.p95 ?? null },
    })
  }
  return out
}

/** One-line throughput sentence with an honest denominator. */
export function throughputSentence(perf) {
  const rate = perf?.throughput_chapters_per_minute
  const committed = perf?.committed_chapters ?? 0
  if (!Number.isFinite(rate) || committed < 2) return '样本不足，暂不估算速度'
  return `本轮大约每分钟完成 ${Math.round(rate * 10) / 10} 章（基于 ${committed} 章）`
}

/**
 * Remaining-time estimate. Only shown when there is a real rate and a real backlog;
 * a range, never a fake precise number.
 */
export function remainingEstimate(perf, backlog) {
  const rate = perf?.throughput_chapters_per_minute
  const remaining = Number.isFinite(backlog) ? backlog : 0
  if (remaining <= 0) return '本轮没有待完成章节'
  if (!Number.isFinite(rate) || rate <= 0 || (perf?.committed_chapters ?? 0) < 3) return '样本不足，暂不估算剩余时间'
  const minutes = remaining / rate
  const low = Math.max(1, Math.round(minutes * 0.7))
  const high = Math.max(low + 1, Math.round(minutes * 1.4))
  return `按当前速度估算还需约 ${low}–${high} 分钟（${remaining} 章）`
}

/**
 * Error cause + next step. Codes are mapped; unknown codes still get an honest answer.
 * @param {object} input `{ code, reason, retryable }`.
 */
export function errorAdvice(input = {}) {
  const code = String(input.code ?? '')
  const reason = String(input.reason ?? '')
  if (code === 'source_changed_during_learning') {
    return { reason: '学习期间章节正文被改写（OCR 或重新解析写回）', next: '旧结果已丢弃，章节会在下一轮按最新正文重新学习' }
  }
  if (code === 'CANCELLED') return { reason: '任务被手动停止', next: '已完成的章节保留，其他章节可继续学习' }
  if (/429|rate.?limit|限流/i.test(code + reason)) return { reason: '模型服务暂时限流', next: '系统会自动退避后重试；若持续，降低并发 Worker 数' }
  if (/timeout|超时/i.test(code + reason)) return { reason: '模型响应超时', next: '可稍后重试；长章节建议减少单章字数或换更快的模型' }
  if (/没有可用正文|扫描页/i.test(reason)) return { reason: '本章没有可用正文（扫描页未解锁）', next: '先运行 OCR 解锁该书的待解锁页，再重新学习' }
  if (/引文|逐字/i.test(reason)) return { reason: '模型给出的引文在原文中核对不上', next: '系统已放弃入库以避免伪造来源；可重试或人工补充章节笔记' }
  if (/JSON/i.test(reason)) return { reason: '模型没有返回可解析的结构化结果', next: '可重试；若反复出现，换用更稳定的模型或缩短章节' }
  return { reason: reason === '' ? '未知原因' : reason.slice(0, 200), next: '可重试；若持续失败，查看技术详情中的错误码' }
}

/**
 * The default overview lines. Each is "what is happening / how far / why waiting".
 * @param {object} input `{ job, dispatch, perf, leases }`.
 */
export function buildOverviewLines(input = {}) {
  const { job, dispatch, perf } = input
  const lines = []
  lines.push({ key: 'state', label: '当前状态', value: dispatch?.text ?? '当前没有学习任务' })
  if (job?.job_id) {
    const total = job.total ?? 0
    const done = job.done ?? 0
    lines.push({ key: 'progress', label: '本轮进度', value: total > 0 ? `已完成 ${done} / ${total} 章` : '尚未开始' })
  }
  const workers = dispatch?.workers_active ?? 0
  const configured = dispatch?.workers_configured ?? null
  lines.push({
    key: 'workers',
    label: '工作单元',
    value: configured === null ? '未设置' : `已设置 ${configured} 个，实际运行 ${workers} 个`,
    hint: '工作单元负责领取章节；模型并发另有上限，二者不是同一个数字',
  })
  const running = dispatch?.running_chapters ?? 0
  if (running > 0) lines.push({ key: 'reading', label: '正在理解', value: `${running} 章正在阅读` })
  const queued = dispatch?.queued_chapters ?? 0
  if (queued > 0) lines.push({ key: 'queued', label: '等待领取', value: `${queued} 章排队中` })
  lines.push({ key: 'throughput', label: '速度', value: throughputSentence(perf) })
  if (Number.isFinite(perf?.total_retry_count) && perf.total_retry_count > 0) {
    lines.push({ key: 'retry', label: '自动重试', value: `本轮重试 ${perf.total_retry_count} 次（不是失败）` })
  }
  if (Number.isFinite(job?.failed) && job.failed > 0) {
    lines.push({ key: 'failed', label: '需要处理', value: `${job.failed} 章未能完成`, level: 'warn' })
  }
  return lines
}
