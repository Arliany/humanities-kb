/**
 * PCD orchestrator: sources → clues → adjudication → Gap drafts → user decision
 * → Focus proposal → double approval → Focus execution.
 *
 * @module humanities-kb/lib/hce/pcd/orchestrator
 */

import { normalizeHceObject } from '../model.js'
import { createHceObject, getHceObject, listHceObjects } from '../store.js'
import { validateHceObject } from '../validate.js'
import { PCD_CODES, PCD_PROTOCOL_VERSION } from './constants.js'
import { resolvePcdScope } from './scope.js'
import { collectPcdSources } from './source-collector.js'
import { mineGapCandidates } from './gap-miner.js'
import { adjudicateGapCandidates } from './gap-adjudicator.js'
import { buildGapKey, gapContentHash, findExistingGap, prioritizeGap } from './gap-identity.js'
import { validateGapDraft } from './validator.js'
import { decideResearchGap, getResearchGapProposal } from './approval.js'
import { proposeLearningFocusChange, approveLearningFocusChange, executeApprovedFocusChange } from './focus-proposal.js'
import {
  appendPcdCheckpoint, appendPcdClue, appendPcdGap, createPcdRun, getPcdRun,
  readPcdGaps, updatePcdRun, writePcdCoverageManifest, writePcdSourceManifest, writePcdSummary,
} from './run-store.js'

function evidenceMap(sourceData) {
  const map = new Map()
  for (const source of sourceData.sources) for (const entry of source.evidence_refs ?? []) if (entry.evidence_ref_id) map.set(entry.evidence_ref_id, entry)
  return map
}

function buildGap(draft, sourceData, resolved, runId) {
  const evidenceById = evidenceMap(sourceData)
  const supporting = (draft.supporting_evidence_refs ?? [])
    .map(ref => evidenceById.get(ref.evidence_ref_id))
    .filter(entry => entry !== undefined)
  const gapKey = buildGapKey(draft)
  const contentHash = gapContentHash({ ...draft, scope: draft.scope ?? resolved.scope })
  const data = {
    gap_key: gapKey,
    gap_type: draft.gap_type,
    description: draft.description,
    detected_in_refs: draft.detected_in_refs,
    why_it_matters: draft.why_it_matters,
    supporting_evidence_refs: supporting,
    candidate_questions: draft.candidate_questions ?? [],
    candidate_lens_refs: draft.candidate_lens_refs ?? [],
    candidate_learning_focus: draft.candidate_learning_focus ?? '',
    risk_and_uncertainty: draft.risk_and_uncertainty,
    proposal_status: 'proposed',
    user_decision: null,
    decision_reason: null,
    source_type: draft.source_type,
    scope: draft.scope ?? resolved.scope,
    coverage_manifest: sourceData.coverage,
    coverage_boundary: draft.coverage_boundary ?? null,
    priority: prioritizeGap(draft),
    content_hash: contentHash,
    single_question_reason: draft.single_question_reason ?? null,
  }
  return normalizeHceObject({
    object_type: 'research_gap',
    lifecycle_status: 'candidate',
    title: String(draft.description).slice(0, 200),
    scope: {
      disciplines: draft.scope?.disciplines ?? resolved.scope.discipline_filter,
      conditions: draft.scope?.conditions ?? [],
      exclusions: draft.scope?.exclusions ?? [],
    },
    data,
    source_refs: draft.detected_in_refs,
    claim_refs: [],
    evidence_refs: supporting,
    provenance: {
      created_by: 'agent',
      derivation_kind: 'cross_source_synthesis',
      derived_from: draft.detected_in_refs,
      generation_run_id: null,
      change_reason: 'PCD Gap 候选',
    },
    extensions: { pcd: { run_id: runId, coverage_manifest: sourceData.coverage, source_type: draft.source_type } },
  })
}

async function execute(context, resolved, request, options = {}) {
  const run = options.run ?? await createPcdRun(context, {
    run_id: options.runId,
    protocol_version: PCD_PROTOCOL_VERSION,
    request,
    scope_snapshot: resolved.scope,
    focus_snapshot: resolved.focus_snapshot === null ? null : { object_id: resolved.focus_snapshot.object_id, hash: resolved.focus_snapshot.data?.snapshot_hash },
    source_policy: resolved.scope.include_types,
    limits: resolved.limits,
    policy: resolved.policy,
    model: { adapter: typeof context.chat === 'function' ? 'chat' : 'none' },
  })
  const runId = run.run_id
  const state = { modelCalls: 0, maxModelCalls: resolved.limits.max_model_calls, signal: context.signal }
  const warnings = []
  const errors = []
  let gaps = []
  let coverageRequests = []
  let commit = []
  try {
    await updatePcdRun(context, runId, { status: 'running' })
    if (run.cancel_requested === true || context.signal?.aborted === true) throw Object.assign(new Error('PCD run 已取消'), { code: PCD_CODES.CANCELLED })
    const sourceData = await collectPcdSources(context, resolved)
    await writePcdSourceManifest(context, runId, { sources: sourceData.sources.map(source => ({ ref: source.ref, object_version: source.object_version })) })
    await writePcdCoverageManifest(context, runId, sourceData.coverage)
    if (sourceData.ok !== true) {
      errors.push(...sourceData.errors)
      const final = await updatePcdRun(context, runId, { status: 'failed', errors, counts: { sources: sourceData.sources.length } })
      await writePcdSummary(context, runId, `# PCD Run\n\n- 状态：failed\n- 原因：来源不足/未验证\n`)
      return { ok: false, run_id: runId, status: final.status, sources: [], gaps: [], errors, warnings, report_ref: `reports/hce/pcd-runs/${runId}/summary.md` }
    }
    await appendPcdCheckpoint(context, runId, { stage: 'sources', count: sourceData.sources.length })
    const mined = await mineGapCandidates(context, resolved, sourceData, state)
    for (const clue of mined.candidates) await appendPcdClue(context, runId, clue)
    errors.push(...mined.errors)
    const adjudicated = await adjudicateGapCandidates(context, resolved, sourceData, mined.candidates, state)
    coverageRequests = adjudicated.coverage_requests
    errors.push(...adjudicated.errors)
    for (const draft of adjudicated.drafts) {
      const validation = validateGapDraft(draft, sourceData)
      const gap = buildGap(draft, sourceData, resolved, runId)
      const existing = await findExistingGap(context, gap.data.gap_key)
      const duplicate = existing !== null && existing.data?.content_hash === gap.data.content_hash
      const conflict = existing !== null && !duplicate
      if (conflict) errors.push({ code: PCD_CODES.GAP_DUPLICATE, message: `Gap key 已存在但内容不同，必须新版本/替换：${gap.data.gap_key}` })
      let hceValidation = await validateHceObject(gap, context)
      const entry = { draft, gap, validation, hce_validation: hceValidation, duplicate, conflict }
      gaps.push(entry)
      await appendPcdGap(context, runId, { gap_key: gap.data.gap_key, object: gap, validation, duplicate, conflict })
      if (options.commit === true && validation.ok && hceValidation.ok && !duplicate && !conflict) {
        const created = await createHceObject(context, gap)
        commit.push({ gap_key: gap.data.gap_key, object_id: created.object.object_id, duplicate: created.duplicate === true })
      }
    }
    await appendPcdCheckpoint(context, runId, { stage: 'adjudication', gaps: gaps.length, coverage_requests: coverageRequests.length })
    const failed = errors.some(error => error.code === PCD_CODES.MODEL_FAILED)
    const final = await updatePcdRun(context, runId, {
      status: failed ? 'failed' : errors.length > 0 ? 'completed_with_warnings' : 'completed',
      model_calls: state.modelCalls,
      counts: { sources: sourceData.sources.length, clues: mined.candidates.length, gaps: gaps.length, coverage_requests: coverageRequests.length },
      warnings, errors,
    })
    await writePcdSummary(context, runId, summary(final, sourceData, gaps, coverageRequests, commit))
    return {
      ok: final.status !== 'failed', run_id: runId, status: final.status,
      sources: sourceData.sources, coverage: sourceData.coverage, gaps, coverage_requests: coverageRequests,
      committed: commit, errors, warnings, report_ref: `reports/hce/pcd-runs/${runId}/summary.md`,
    }
  } catch (error) {
    const cancelled = error?.code === PCD_CODES.CANCELLED || context.signal?.aborted === true
    errors.push({ code: error?.code ?? PCD_CODES.MODEL_FAILED, message: String(error?.message ?? error).slice(0, 500) })
    try { await updatePcdRun(context, runId, { status: cancelled ? 'cancelled' : 'failed', errors }) } catch {}
    return { ok: false, run_id: runId, status: cancelled ? 'cancelled' : 'failed', sources: [], gaps, coverage_requests: coverageRequests, errors, warnings }
  }
}

function summary(run, sourceData, gaps, coverageRequests, commit) {
  return [
    '# PCD Run 摘要', '',
    `- run_id：\`${run.run_id}\``, `- 状态：\`${run.status}\``,
    `- 来源：${sourceData.sources.length}`, `- Gap 草案：${gaps.length}`, `- 覆盖请求：${coverageRequests.length}`, `- 已提交候选：${commit.length}`, '',
    '## 覆盖清单', '', JSON.stringify(sourceData.coverage, null, 2), '',
    '## Gap 草案', '',
    ...gaps.map(entry => `### ${entry.gap.data.description}\n\n- 类型：${entry.gap.data.gap_type}\n- key：${entry.gap.data.gap_key}\n- 校验：${entry.validation.ok ? 'ok' : 'blocked'}\n- 重复：${entry.duplicate}\n`),
    '## 覆盖未知请求（不能成为正式 Gap）', '', JSON.stringify(coverageRequests, null, 2), '',
  ].join('\n')
}

export async function proposeResearchGaps(context, request) {
  const resolved = await resolvePcdScope(context, request)
  if (!resolved.ok) return { ok: false, status: 'blocked', errors: resolved.errors, warnings: resolved.warnings, gaps: [] }
  return execute(context, resolved, request, { commit: request.dry_run === false })
}

export async function listResearchGapProposals(root, filters = {}) {
  const gaps = await listHceObjects(root, 'research_gap')
  return gaps.filter(gap => filters.status === undefined || gap.data?.proposal_status === filters.status)
    .filter(gap => filters.gap_type === undefined || gap.data?.gap_type === filters.gap_type)
}

export async function getPcdRunReport(context, runId) {
  const run = await getPcdRun(context.root, runId)
  if (run === undefined) return { ok: false, errors: [{ code: PCD_CODES.RUN_STATE_INVALID, message: `PCD run 不存在：${runId}` }] }
  return { ok: true, run, gaps: await readPcdGaps(context.root, runId) }
}

export async function resumePcdRun(context, runId) {
  const run = await getPcdRun(context.root, runId)
  if (run === undefined) return { ok: false, errors: [{ code: PCD_CODES.RUN_STATE_INVALID, message: `PCD run 不存在：${runId}` }] }
  if (['completed', 'completed_with_warnings', 'failed', 'cancelled'].includes(run.status)) return { ok: true, run_id: runId, status: run.status, resumed: false }
  const resolved = await resolvePcdScope(context, run.request ?? {})
  if (!resolved.ok) return { ok: false, errors: resolved.errors }
  return { ...(await execute(context, resolved, run.request ?? {}, { run, commit: run.request?.dry_run === false })), resumed: true }
}

export async function cancelPcdRun(context, runId) {
  const run = await getPcdRun(context.root, runId)
  if (run === undefined) return { ok: false, errors: [{ code: PCD_CODES.RUN_STATE_INVALID, message: `PCD run 不存在` }] }
  if (['completed', 'completed_with_warnings', 'failed', 'cancelled'].includes(run.status)) return { ok: true, run_id: runId, status: run.status }
  await updatePcdRun(context, runId, { cancel_requested: true, status: 'cancelled' })
  return { ok: true, run_id: runId, status: 'cancelled' }
}

export { decideResearchGap, getResearchGapProposal, proposeLearningFocusChange, approveLearningFocusChange, executeApprovedFocusChange }
