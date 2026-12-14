/**
 * TLCM Observatory: task-level statistics, not a per-sentence reasoning log.
 *
 * The frozen decision (D8) is that TLCM is not persisted sentence by sentence. This
 * module therefore stores, per chapter run:
 *
 *   - version identity (NLCF / TLCM / contract / method bundle);
 *   - three-layer attempt outcome and counts;
 *   - evidence verification counts and bounded warnings;
 *   - bounded layer excerpts (≤240 chars) so a user can see *what kind* of result was
 *     produced without storing the full analysis.
 *
 * `diagnosticSample` deliberately takes the original text as an argument: showing a
 * sample must not call a model, and re-running an analysis is never presented as a
 * reproduction of the historical output (§20).
 *
 * @module humanities-kb/lib/nlcf/observatory
 */

import { appendJsonl, readJsonlReport } from '../core/fsx.js'
import { mlfLayout } from '../mlf/store.js'
import { layerExcerpts } from './contract.js'
import { NLCF_LAYERS } from './version.js'

/** Keep only short, structured strings: this store must never become a raw log. */
function boundedList(value, limit, maxChars) {
  if (!Array.isArray(value)) return []
  return value
    .map(item => String(typeof item === 'string' ? item : item?.reason ?? item?.note ?? '').trim())
    .filter(item => item !== '')
    .slice(0, limit)
    .map(item => item.slice(0, maxChars))
}

/**
 * Persist one NLCF run. Never throws: the observatory must not be able to break
 * knowledge learning (§35).
 *
 * @param {string} root knowledge-base root.
 * @param {object} stats run statistics from the NLCF runner.
 * @param {object} output validated NLCF output.
 * @returns {Promise<object|null>} the stored record, or null when skipped.
 */
export async function recordRun(root, stats, output) {
  if (typeof root !== 'string' || root.trim() === '') return null
  try {
    const record = {
      run_id: stats.run_id,
      at: stats.at ?? new Date().toISOString(),
      job_id: stats.job_id ?? null,
      book_id: stats.book_id ?? null,
      chapter_id: stats.chapter_id ?? null,
      model: stats.model ?? null,
      depth: stats.depth ?? null,
      strategy_hash: stats.strategy_hash ?? null,
      versions: stats.versions ?? {},
      status: stats.status ?? 'unavailable',
      layers: stats.layers ?? {},
      layer_status: stats.layer_status ?? {},
      contract_ok: stats.contract_ok === true,
      evidence_verified: stats.evidence_verified ?? 0,
      evidence_rejected: stats.evidence_rejected ?? 0,
      llm_requests: stats.llm_requests ?? 0,
      input_tokens: stats.input_tokens ?? null,
      output_tokens: stats.output_tokens ?? null,
      duration_ms: stats.duration_ms ?? 0,
      warnings: boundedList(stats.warnings, 6, 240),
      errors: boundedList(stats.errors, 4, 240),
      // Method-injection audit for the language stage (§2.3.9): ids/versions/hashes
      // only; the rendered steps stay out of the observatory.
      methods_injected: (stats.methods_injected?.injected ?? []).slice(0, 8).map(entry => ({
        method_id: entry.method_id ?? null,
        version: entry.version ?? null,
        content_hash: entry.content_hash ?? null,
        layer: entry.layer ?? null,
        steps: entry.steps ?? 0,
        chars: entry.chars ?? 0,
      })),
      methods_skipped: (stats.methods_injected?.skipped ?? []).slice(0, 8).map(entry => ({
        method_id: entry.method_id ?? null,
        version: entry.version ?? null,
        reason: String(entry.reason ?? '').slice(0, 160),
      })),
      format_retry: stats.format_retry === true,
      layer_excerpts: layerExcerpts(output),
      source_hash: stats.source_hash ?? null,
    }
    await appendJsonl(mlfLayout(root).observatoryRuns, record)
    return record
  } catch {
    return null
  }
}

/**
 * Aggregate the recent run log into a panel-ready summary. Reads only; no model call.
 * @param {string} root knowledge-base root.
 * @param {object} [options] `{ limit }` — how many recent runs to aggregate.
 */
export async function observatorySummary(root, options = {}) {
  const limit = Number.isSafeInteger(options.limit) ? Math.max(1, options.limit) : 2000
  let report
  try {
    report = await readJsonlReport(mlfLayout(root).observatoryRuns)
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error), runs: 0 }
  }
  const runs = report.records.slice(-limit)
  const byStatus = { complete: 0, partial: 0, unavailable: 0 }
  const layerStats = Object.fromEntries(NLCF_LAYERS.map(name => [name, { success: 0, partial: 0, failed: 0, not_applicable: 0 }]))
  const versions = new Set()
  const models = new Set()
  let durationMs = 0
  let evidenceVerified = 0
  let evidenceRejected = 0
  let contractFailures = 0
  let inputTokens = 0
  let outputTokens = 0
  const recentProblems = []
  for (const run of runs) {
    if (byStatus[run.status] !== undefined) byStatus[run.status] += 1
    else byStatus.unavailable += 1
    for (const name of NLCF_LAYERS) {
      const status = run.layer_status?.[name]
      if (status !== undefined && layerStats[name][status] !== undefined) layerStats[name][status] += 1
    }
    if (run.versions?.nlcf_version !== undefined) versions.add(`${run.versions.nlcf_version} / ${run.versions.tlcm_version ?? ''} / methods:${run.versions.methods_version ?? '?'}`)
    if (run.model !== null && run.model !== undefined) models.add(run.model)
    durationMs += Number.isFinite(run.duration_ms) ? run.duration_ms : 0
    evidenceVerified += Number.isFinite(run.evidence_verified) ? run.evidence_verified : 0
    evidenceRejected += Number.isFinite(run.evidence_rejected) ? run.evidence_rejected : 0
    if (run.contract_ok !== true) contractFailures += 1
    if (Number.isFinite(run.input_tokens)) inputTokens += run.input_tokens
    if (Number.isFinite(run.output_tokens)) outputTokens += run.output_tokens
    for (const warning of run.warnings ?? []) {
      if (recentProblems.length >= 12) break
      recentProblems.push({ at: run.at, chapter_id: run.chapter_id, message: warning })
    }
    for (const error of run.errors ?? []) {
      if (recentProblems.length >= 12) break
      recentProblems.push({ at: run.at, chapter_id: run.chapter_id, message: error })
    }
  }
  return {
    ok: true,
    runs: runs.length,
    total_runs: report.records.length,
    by_status: byStatus,
    layers: layerStats,
    attempts: {
      runs: runs.length,
      llm_requests: runs.reduce((sum, run) => sum + (Number.isFinite(run.llm_requests) ? run.llm_requests : 0), 0),
      mean_duration_ms: runs.length === 0 ? 0 : Math.round(durationMs / runs.length),
    },
    evidence: {
      verified: evidenceVerified,
      rejected: evidenceRejected,
      rejected_ratio: evidenceVerified + evidenceRejected === 0 ? 0 : Math.round((evidenceRejected / (evidenceVerified + evidenceRejected)) * 1000) / 1000,
    },
    contract_failures: contractFailures,
    versions: [...versions].sort(),
    models: [...models].sort(),
    tokens: { input: inputTokens, output: outputTokens, note: '只在 provider 真的返回 token 时累计，缺失不估算' },
    recent_problems: recentProblems,
    last_run_at: runs.length === 0 ? null : runs[runs.length - 1].at ?? null,
    text_excerpts_retained: true,
    per_sentence_storage: false,
    corrupt_lines: report.corrupt_lines.slice(0, 5),
    tail_quarantined: report.tail_quarantined,
  }
}

/** List recent runs (newest first), without layer excerpts by default. */
export async function listRuns(root, options = {}) {
  const limit = Number.isSafeInteger(options.limit) ? Math.max(1, Math.min(500, options.limit)) : 50
  const records = (await readJsonlReport(mlfLayout(root).observatoryRuns)).records
  return records.slice(-limit).reverse().map(run => ({
    run_id: run.run_id,
    at: run.at,
    job_id: run.job_id,
    book_id: run.book_id,
    chapter_id: run.chapter_id,
    status: run.status,
    layer_status: run.layer_status,
    depth: run.depth,
    duration_ms: run.duration_ms,
    evidence_verified: run.evidence_verified,
    evidence_rejected: run.evidence_rejected,
    versions: run.versions,
    model: run.model,
  }))
}

/**
 * Build a diagnostic sample for one stored run.
 *
 * @param {string} root knowledge-base root.
 * @param {object} input `{ runId, text }` — `text` is the original chapter body the
 *   caller already has (the panel reads it, or the tool receives it); this function
 *   never calls a model.
 * @returns {Promise<object>} sample with matched verbatim quotes.
 */
export async function diagnosticSample(root, input = {}) {
  const records = (await readJsonlReport(mlfLayout(root).observatoryRuns)).records
  const run = records.find(record => record.run_id === input.runId) ?? records[records.length - 1]
  if (run === undefined) return { ok: false, error: '没有可诊断的 NLCF 运行记录' }
  const text = typeof input.text === 'string' ? input.text : ''
  const squeeze = value => String(value ?? '').replace(/\s+/g, '')
  const quotes = []
  for (const [layer, excerpt] of Object.entries(run.layer_excerpts ?? {})) {
    quotes.push({ layer, status: excerpt.status, summary: excerpt.summary, alternatives: excerpt.alternatives ?? [], functions: excerpt.functions ?? [] })
  }
  const verified = []
  const missing = []
  if (text !== '') {
    const haystack = squeeze(text)
    for (const quote of quotes) {
      for (const alternative of [...(quote.alternatives ?? []), ...(quote.functions ?? [])]) {
        const present = haystack.includes(squeeze(alternative))
        ;(present ? verified : missing).push({ layer: quote.layer, text: String(alternative).slice(0, 200) })
      }
    }
  }
  return {
    ok: true,
    run,
    quotes,
    recheck: {
      text_supplied: text !== '',
      matched: verified.slice(0, 10),
      not_found: missing.slice(0, 10),
      note: '诊断只把已保存的层级摘要/替代解释拿去与原文做字面比对（不是引文核验），不重新调用模型；重新执行不保证复现历史输出。',
    },
  }
}
