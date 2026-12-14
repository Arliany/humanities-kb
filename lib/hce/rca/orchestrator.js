/**
 * RCA orchestrator: propose → normalize → validate → commit, with a run record.
 *
 * Dry runs only write run reports. Claims are saved immediately before their
 * relation is created; if the relation then fails, the orphan claim id is
 * recorded rather than deleted. All model calls are bounded, cancellable and
 * checkpointed. Nothing here touches chapter/OCR/learning state.
 *
 * @module humanities-kb/lib/hce/rca/orchestrator
 */

import { HkbError } from '../../core/errors.js'
import { shortHash } from '../../core/ids.js'
import { createHceObject } from '../store.js'
import { extractRcaCandidates, adjudicateRcaCandidate } from './candidate-extractor.js'
import { buildRcaContext } from './context-builder.js'
import { normalizeRcaCandidate } from './relation-normalizer.js'
import { validateHceRelationCandidate } from './validator.js'
import { isOppositeDirection } from './deduplicator.js'
import { resolveRcaScope } from './scope.js'
import {
  RCA_CODES,
  RCA_PROTOCOL_VERSION,
} from './constants.js'
import {
  appendCandidate,
  appendCheckpoint,
  appendValidation,
  createRun,
  getRun,
  isCancelRequested,
  listRuns,
  markInterrupted,
  newRunId,
  readCandidates,
  readValidation,
  requestCancel,
  startRun,
  updateRun,
  writeSummary,
} from './run-store.js'

function zeroCounts() {
  return {
    sources_scanned: 0,
    candidates_proposed: 0,
    candidates_validated: 0,
    relations_created: 0,
    duplicates: 0,
    under_review: 0,
    blocked: 0,
    rejected: 0,
  }
}

function safeRequest(request) {
  return {
    request_id: request.request_id ?? null,
    scope: request.scope ?? null,
    focus_snapshot_ref: request.focus_snapshot_ref ?? null,
    lens_refs: request.lens_refs ?? [],
    query: request.query ?? '',
    generation_mode: request.generation_mode ?? 'within_scope',
    limits: request.limits ?? null,
    policy: request.policy ?? null,
    dry_run: request.dry_run !== false,
  }
}

function modelInfo(context) {
  return {
    adapter: typeof context.rcaChat === 'function' ? 'rcaChat' : (typeof context.chat === 'function' ? 'chat' : 'none'),
    label: String(context.modelLabel ?? context.model?.name ?? 'injected'),
  }
}

function scopeSummary(resolved) {
  return {
    books: resolved.scope.books,
    query: resolved.scope.query,
    allow_cross_book: resolved.scope.allow_cross_book,
    discipline_filter: resolved.scope.discipline_filter,
    locator_counts: {
      chapters: resolved.scope.chapter_refs.length,
      cards: resolved.scope.card_refs.length,
      concepts: resolved.scope.concept_refs.length,
      claims: resolved.scope.claim_refs.length,
      schemas: resolved.scope.schema_refs.length,
      lenses: resolved.scope.lens_refs.length,
    },
    focus_snapshot_ref: resolved.focus_snapshot?.object_id ?? null,
  }
}

function checkCancel(run, state) {
  if (state.signal?.aborted === true) throw new HkbError(RCA_CODES.CANCELLED, 'RCA 运行已取消')
  if (run?.cancel_requested === true) throw new HkbError(RCA_CODES.CANCELLED, 'RCA 运行已取消')
}

/** Pair reciprocal candidates before validation so a lone direction stays a warning. */
function pairReciprocalCandidates(candidates, runId) {
  const groups = new Map()
  for (const candidate of candidates) {
    const key = candidate.reciprocal_group_key
    if (key === null || key === undefined) continue
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(candidate)
  }
  for (const [key, members] of groups) {
    const sameEvidence = members.length === 2
      && JSON.stringify((members[0].evidence_refs ?? []).map(entry => entry.snippet_key).sort())
        === JSON.stringify((members[1].evidence_refs ?? []).map(entry => entry.snippet_key).sort())
    const sameClaim = members.length === 2
      && members[0].claim_draft?.claim_text === members[1].claim_draft?.claim_text
      && members[0].claim_draft?.claim_type === members[1].claim_draft?.claim_type
    if (members.length === 2 && isOppositeDirection(members[0].relation, members[1].relation) && !sameEvidence && !sameClaim) {
      const groupId = `recip_${shortHash(`${runId}:${key}`, 12)}`
      for (const member of members) {
        member.relation.data.reciprocal_group_id = groupId
        member.reciprocal_paired = true
        member.reciprocal_group_id = groupId
      }
    } else {
      for (const member of members) {
        member.reciprocal_paired = false
        member.relation.data.reciprocal_group_id = null
        member.reciprocal_pair_reason = sameEvidence
          ? '两个方向共用同一组证据：不能证明反向关系独立成立'
          : sameClaim
            ? '两个方向共用同一条主张：不能证明反向关系独立成立'
            : '缺少方向相反且独立成立的配对候选'
      }
    }
  }
}

function minimalRcaContext(candidates) {
  const endpoints = []
  for (const candidate of candidates) {
    for (const participant of candidate.participants ?? []) {
      if (!endpoints.some(entry => entry.ref_type === participant.ref.ref_type && entry.ref_id === participant.ref.ref_id)) {
        endpoints.push({ ref_type: participant.ref.ref_type, ref_id: participant.ref.ref_id, label: participant.ref.ref_id })
      }
    }
  }
  return { snippets_by_key: {}, endpoints, existing_relations: [] }
}

function summaryMarkdown(run, candidates, validation, commit) {
  const lines = [
    '# RCA Run 摘要',
    '',
    `- run_id：\`${run.run_id}\``,
    `- 协议：\`${run.protocol_version}\``,
    `- 状态：\`${run.status}\``,
    `- 创建：${run.created_at}`,
    `- 完成：${run.finished_at ?? '—'}`,
    `- 范围：${JSON.stringify(run.scope_summary ?? {})}`,
    '',
    '## 计数',
    '',
    '| 项 | 数量 |',
    '|---|---:|',
    ...Object.entries(run.counts ?? {}).map(([key, value]) => `| ${key} | ${value} |`),
    `| model_calls | ${run.model_calls ?? 0} |`,
    '',
    '## 候选',
    '',
    '| candidate | type | 状态 | 生命周期建议 | 错误 | 警告 |',
    '|---|---|---|---|---:|---:|',
    ...candidates.map(candidate => {
      const check = validation.get(candidate.candidate_id)
      return `| ${candidate.candidate_id} | ${candidate.relation_type ?? '?'} | ${check?.candidate_status ?? 'not_validated'} | ${check?.suggested_lifecycle_status ?? '—'} | ${(check?.errors ?? []).length} | ${(check?.warnings ?? []).length} |`
    }),
    '',
    '## 提交',
    '',
    JSON.stringify(commit ?? { committed: [], duplicates: [], blocked: [], orphan_claims: [] }, null, 2),
    '',
    '## 未解析端点',
    '',
    candidates.flatMap(candidate => candidate.unresolved_endpoint_candidates ?? []).length === 0
      ? '无'
      : candidates.flatMap(candidate => candidate.unresolved_endpoint_candidates ?? []).map(entry => `- ${entry.label ?? entry.ref?.ref_id ?? '?'}（${entry.reason ?? 'unresolved'}）`).join('\n'),
    '',
  ]
  if ((run.warnings ?? []).length > 0) {
    lines.push('## 警告', '', ...run.warnings.map(warning => `- ${warning.message ?? warning}`), '')
  }
  if ((run.errors ?? []).length > 0) {
    lines.push('## 错误', '', ...run.errors.map(error => `- ${error.code ?? 'ERROR'}：${error.message ?? error}`), '')
  }
  return lines.join('\n')
}

async function finalizeRun(context, runId, status, extra = {}) {
  const run = await getRun(context.root, runId)
  const updated = await updateRun(context, runId, { status, ...extra })
  const candidates = (await readCandidates(context.root, runId)).map(record => record.normalized ?? record)
  const validationRows = await readValidation(context.root, runId)
  const validation = new Map()
  for (const row of validationRows) {
    if (row.candidate_id !== undefined && row.stage !== 'commit') validation.set(row.candidate_id, row)
  }
  const summary = summaryMarkdown(updated, candidates, validation, extra.commit ?? null)
  await writeSummary(context, runId, summary)
  return updated
}

async function executePipeline(context, resolved, request, options = {}) {
  const state = {
    modelCalls: 0,
    maxModelCalls: resolved.limits.max_model_calls,
    signal: context.signal,
  }
  let run = options.run ?? await createRun(context, {
    run_id: options.runId ?? newRunId(),
    protocol_version: RCA_PROTOCOL_VERSION,
    request_id: request.request_id ?? null,
    request: safeRequest(request),
    scope_summary: scopeSummary(resolved),
    limits: resolved.limits,
    policy: resolved.policy,
    focus_snapshot: resolved.focus_snapshot === null ? null : { object_id: resolved.focus_snapshot.object_id, snapshot_hash: resolved.focus_snapshot.data?.snapshot_hash ?? null },
    model: modelInfo(context),
  })
  if (run.status === 'queued') run = await startRun(context, run.run_id)
  const runId = run.run_id
  const warnings = []
  const errors = []
  const candidates = []
  const validations = []
  let commit = null

  try {
    checkCancel(run, state)
    const rcaContext = await buildRcaContext(context, resolved)
    for (const warning of rcaContext.warnings ?? []) warnings.push({ code: RCA_CODES.LAYER_FAILED, message: String(warning) })
    await appendCheckpoint(context, runId, {
      stage: 'context',
      sources_included: rcaContext.coverage.sources_included,
      coverage: rcaContext.coverage,
    })
    await updateRun(context, runId, { counts: { sources_scanned: rcaContext.coverage.sources_included } })

    checkCancel(await getRun(context.root, runId), state)
    const extraction = await extractRcaCandidates(context, rcaContext, resolved, state)
    warnings.push(...(extraction.warnings ?? []))
    await appendCheckpoint(context, runId, { stage: 'extracted', candidates: extraction.candidates.length, model_calls: state.modelCalls })
    await updateRun(context, runId, {
      model_calls: state.modelCalls,
      counts: { candidates_proposed: extraction.candidates.length },
    })

    for (let index = 0; index < extraction.candidates.length; index += 1) {
      checkCancel(await getRun(context.root, runId), state)
      const raw = extraction.candidates[index]
      const normalized = await normalizeRcaCandidate(context, raw, rcaContext, resolved, { index, runId })
      normalized.raw = raw
      candidates.push(normalized)
    }
    pairReciprocalCandidates(candidates, runId)

    for (const candidate of candidates) {
      checkCancel(await getRun(context.root, runId), state)
      if (resolved.policy.adjudicate_with_model === true && candidate.relation !== null) {
        const adjudication = await adjudicateRcaCandidate(context, candidate, resolved, state)
        candidate.adjudication = adjudication
        for (const issue of adjudication.issues ?? []) {
          const entry = { code: RCA_CODES.LAYER_FAILED, message: `裁决：${issue.message}`, layer: 'adjudication', severity: issue.severity ?? 'warning' }
          if (issue.severity === 'error') candidate.errors.push(entry)
          else candidate.warnings.push(entry)
        }
        candidate.ok = candidate.errors.length === 0
      }
      const validation = await validateHceRelationCandidate(context, candidate, {
        resolved,
        rcaContext,
        persistClaim: false,
        runId,
        checkCounterevidence: true,
        signal: context.signal,
      })
      validations.push(validation)
      for (const warning of validation.warnings ?? []) warnings.push({ code: warning.code ?? RCA_CODES.LAYER_FAILED, message: warning.message, layer: warning.layer ?? 'validation' })
      await appendCandidate(context, runId, { candidate_id: candidate.candidate_id, candidate_key: candidate.candidate_key, raw: candidate.raw ?? null, normalized: candidate })
      await appendValidation(context, runId, { stage: 'validate', ...validation })
      await appendCheckpoint(context, runId, { stage: 'validated', candidate_id: candidate.candidate_id, status: validation.candidate_status })
      await updateRun(context, runId, { model_calls: state.modelCalls })
    }

    const blocked = validations.filter(entry => entry.candidate_status === 'blocked').length
    const duplicates = validations.filter(entry => entry.candidate_status === 'duplicate').length
    const underReview = validations.filter(entry => entry.candidate_status === 'needs_review').length
    await updateRun(context, runId, {
      model_calls: state.modelCalls,
      counts: { candidates_validated: validations.length, blocked, duplicates, under_review: underReview },
      warnings: warnings.slice(0, 100),
    })

    if (options.commit === true) {
      const commitIds = validations.filter(entry => entry.candidate_status !== 'blocked' && entry.candidate_status !== 'rejected').map(entry => entry.candidate_id)
      commit = await commitCandidatesInternal(context, runId, commitIds, resolved.policy, resolved, validations)
      checkCancel(await getRun(context.root, runId), state)
      await appendCheckpoint(context, runId, { stage: 'committed', ...commit.counts })
    }

    const hasWarnings = warnings.length > 0 || blocked > 0 || underReview > 0 || duplicates > 0 || (commit?.blocked?.length ?? 0) > 0
    const status = hasWarnings ? 'completed_with_warnings' : 'completed'
    const finalRun = await finalizeRun(context, runId, status, {
      counts: {
        candidates_validated: validations.length,
        relations_created: commit?.committed?.length ?? 0,
        duplicates: (duplicates + (commit?.duplicates?.length ?? 0)),
        blocked: blocked + (commit?.blocked?.length ?? 0),
        under_review: underReview,
      },
      model_calls: state.modelCalls,
      warnings: warnings.slice(0, 100),
      errors,
      commit: commit === null ? null : { committed: commit.committed, duplicates: commit.duplicates, blocked: commit.blocked, orphan_claims: commit.orphan_claims },
    })
    return buildResult(finalRun, validations, commit, extraction.unresolved_endpoint_candidates, warnings, errors)
  } catch (error) {
    const cancelled = error?.code === RCA_CODES.CANCELLED || context.signal?.aborted === true
    const status = cancelled ? 'cancelled' : 'failed'
    errors.push({ code: error?.code ?? RCA_CODES.LAYER_FAILED, message: String(error?.message ?? error).slice(0, 500) })
    try {
      const finalRun = await finalizeRun(context, runId, status, {
        model_calls: state.modelCalls,
        warnings: warnings.slice(0, 100),
        errors,
        counts: { candidates_validated: validations.length },
        commit: commit === null ? null : { committed: commit.committed, duplicates: commit.duplicates, blocked: commit.blocked, orphan_claims: commit.orphan_claims },
      })
      const result = buildResult(finalRun, validations, commit, [], warnings, errors)
      result.ok = false
      return result
    } catch (finalizeError) {
      return {
        ok: false,
        run_id: runId,
        status,
        counts: zeroCounts(),
        relation_refs: [],
        errors: [...errors, { code: RCA_CODES.STORE_CONFLICT, message: `写运行报告失败：${String(finalizeError?.message ?? finalizeError)}` }],
        warnings,
      }
    }
  }
}

function buildResult(run, validations, commit, unresolved, warnings, errors) {
  return {
    ok: run.status !== 'failed' && run.status !== 'cancelled',
    run_id: run.run_id,
    status: run.status,
    counts: run.counts ?? zeroCounts(),
    relation_refs: commit?.committed?.map(entry => entry.relation_id) ?? [],
    candidate_refs: validations.map(entry => entry.candidate_id),
    unresolved_endpoint_candidates: unresolved ?? [],
    warnings,
    errors,
    report_ref: `reports/hce/rca-runs/${run.run_id}/summary.md`,
    run,
  }
}

async function commitCandidatesInternal(context, runId, candidateIds, policy, resolved, existingValidations = []) {
  const records = await readCandidates(context.root, runId)
  const byId = new Map(records.filter(record => record.normalized !== undefined).map(record => [record.candidate_id, record]))
  const committed = []
  const duplicates = []
  const blocked = []
  const orphanClaims = []
  const batchSize = Math.max(1, Math.min(20, resolved.limits.batch_size ?? 8))
  for (let offset = 0; offset < candidateIds.length; offset += batchSize) {
    const batch = candidateIds.slice(offset, offset + batchSize)
    for (const candidateId of batch) {
      if (await isCancelRequested(context.root, runId)) {
        throw new HkbError(RCA_CODES.CANCELLED, 'RCA 运行已取消')
      }
      const record = byId.get(candidateId)
      if (record === undefined) {
        blocked.push({ candidate_id: candidateId, errors: [{ code: RCA_CODES.REFERENCE_UNRESOLVED, message: '运行报告中没有该候选' }] })
        continue
      }
      const candidate = record.normalized
      const rcaContext = minimalRcaContext([candidate])
      const preview = await validateHceRelationCandidate(context, candidate, {
        resolved,
        rcaContext,
        persistClaim: false,
        runId,
        checkCounterevidence: true,
        signal: context.signal,
      })
      if (preview.ok !== true) {
        blocked.push({ candidate_id: candidateId, status: preview.candidate_status, errors: preview.errors })
        await appendValidation(context, runId, { stage: 'commit', candidate_id: candidateId, status: 'blocked', errors: preview.errors })
        continue
      }
      const saved = await validateHceRelationCandidate(context, candidate, {
        resolved,
        rcaContext,
        persistClaim: true,
        runId,
        checkCounterevidence: true,
        signal: context.signal,
      })
      if (saved.ok !== true) {
        if (saved.claim?.claim_id !== null && saved.claim?.claim_id !== undefined) orphanClaims.push(saved.claim.claim_id)
        blocked.push({ candidate_id: candidateId, status: saved.candidate_status, errors: saved.errors })
        await appendValidation(context, runId, { stage: 'commit', candidate_id: candidateId, status: 'blocked', errors: saved.errors, orphan_claim: saved.claim?.claim_id ?? null })
        continue
      }
      const relation = JSON.parse(JSON.stringify(saved.relation_input))
      relation.lifecycle_status = saved.publish_eligible && policy.auto_publish_explicit_relations === true
        ? 'published'
        : saved.suggested_lifecycle_status
      relation.extensions = {
        ...(relation.extensions ?? {}),
        rca: {
          ...(relation.extensions?.rca ?? {}),
          candidate_id: candidateId,
          generation_basis: candidate.generation_basis,
          claim_id: saved.claim.claim_id,
        },
      }
      try {
        const created = await createHceObject(context, relation)
        if (created.duplicate === true) {
          duplicates.push({ candidate_id: candidateId, relation_id: created.object.object_id })
          await appendValidation(context, runId, { stage: 'commit', candidate_id: candidateId, status: 'duplicate', relation_id: created.object.object_id })
        } else {
          committed.push({ candidate_id: candidateId, relation_id: created.object.object_id, lifecycle_status: created.object.lifecycle_status })
          await appendValidation(context, runId, { stage: 'commit', candidate_id: candidateId, status: 'created', relation_id: created.object.object_id, lifecycle_status: created.object.lifecycle_status })
        }
        await appendCheckpoint(context, runId, { stage: 'commit', candidate_id: candidateId, relation_id: created.object.object_id })
      } catch (error) {
        if (saved.claim?.claim_id !== null && saved.claim?.claim_id !== undefined) orphanClaims.push(saved.claim.claim_id)
        blocked.push({ candidate_id: candidateId, status: 'blocked', errors: [{ code: error?.code ?? RCA_CODES.STORE_CONFLICT, message: String(error?.message ?? error).slice(0, 400) }] })
        await appendValidation(context, runId, { stage: 'commit', candidate_id: candidateId, status: 'blocked', errors: [{ code: error?.code ?? RCA_CODES.STORE_CONFLICT, message: String(error?.message ?? error).slice(0, 400) }] })
      }
    }
    await appendCheckpoint(context, runId, { stage: 'commit_batch', offset, size: batch.length })
  }
  return {
    committed,
    duplicates,
    blocked,
    orphan_claims: orphanClaims,
    counts: {
      relations_created: committed.length,
      duplicates: duplicates.length,
      blocked: blocked.length,
    },
  }
}

/**
 * Propose candidates for a scope. Always a dry run: no Claim or Relation writes.
 */
export async function proposeHceRelations(context, request) {
  const resolved = await resolveRcaScope(context, request)
  if (resolved.ok !== true) {
    return {
      ok: false,
      run_id: null,
      status: 'failed',
      counts: zeroCounts(),
      relation_refs: [],
      errors: resolved.errors,
      warnings: resolved.warnings,
    }
  }
  return executePipeline(context, resolved, request, { commit: false })
}

/**
 * Run the full pipeline. `request.dry_run !== false` still never commits; only
 * an explicit `dry_run: false` writes Claims and Relations.
 */
export async function runRca(context, request) {
  const resolved = await resolveRcaScope(context, request)
  if (resolved.ok !== true) {
    return {
      ok: false,
      run_id: null,
      status: 'failed',
      counts: zeroCounts(),
      relation_refs: [],
      errors: resolved.errors,
      warnings: resolved.warnings,
    }
  }
  return executePipeline(context, resolved, request, { commit: request.dry_run === false })
}

/** Read one run report plus its candidate/commit rows. */
export async function getRcaRun(context, runId) {
  const run = await getRun(context.root, runId)
  if (run === undefined) return { ok: false, errors: [{ code: RCA_CODES.RUN_STATE_INVALID, message: `RCA run 不存在：${runId}` }] }
  const candidates = await readCandidates(context.root, runId)
  const validation = await readValidation(context.root, runId)
  return {
    ok: true,
    run,
    candidates: candidates.map(record => ({
      candidate_id: record.candidate_id,
      candidate_key: record.candidate_key,
      relation_type: record.normalized?.relation_type ?? null,
      status: validation.filter(row => row.candidate_id === record.candidate_id && row.stage === 'validate').at(-1)?.candidate_status ?? 'not_validated',
      commits: validation.filter(row => row.candidate_id === record.candidate_id && row.stage === 'commit'),
    })),
    report_ref: `reports/hce/rca-runs/${runId}/summary.md`,
  }
}

/** List runs for the panel or an operator. */
export async function listRcaRuns(context) {
  return listRuns(context.root)
}

/** Query candidates of one run, with optional status filter. */
export async function listRcaCandidates(context, runId, filters = {}) {
  const report = await getRcaRun(context, runId)
  if (report.ok !== true) return report
  let candidates = report.candidates
  if (typeof filters.status === 'string') candidates = candidates.filter(candidate => candidate.status === filters.status)
  return { ok: true, run_id: runId, candidates }
}

/** Request cancellation; the orchestrator checks before every model call. */
export async function cancelRcaRun(context, runId) {
  const run = await getRun(context.root, runId)
  if (run === undefined) return { ok: false, errors: [{ code: RCA_CODES.RUN_STATE_INVALID, message: `RCA run 不存在：${runId}` }] }
  if (['completed', 'completed_with_warnings', 'failed', 'cancelled'].includes(run.status)) {
    return { ok: true, run_id: runId, status: run.status, note: '运行已结束，取消请求只记录审计' }
  }
  await requestCancel(context, runId)
  return { ok: true, run_id: runId, status: 'cancel_requested' }
}

/**
 * Commit chosen candidates from an existing run. Revalidates every candidate and
 * re-reads source revisions; never trusts the saved report blindly.
 */
export async function commitHceRelationCandidates(context, runId, candidateIds, policy = {}) {
  const run = await getRun(context.root, runId)
  if (run === undefined) return { ok: false, errors: [{ code: RCA_CODES.RUN_STATE_INVALID, message: `RCA run 不存在：${runId}` }] }
  if (['failed', 'cancelled'].includes(run.status)) {
    return { ok: false, errors: [{ code: RCA_CODES.RUN_STATE_INVALID, message: `运行状态 ${run.status} 不允许提交` }] }
  }
  const mergedPolicy = { ...(run.policy ?? {}), ...policy }
  const resolved = {
    policy: mergedPolicy,
    limits: run.limits ?? { batch_size: 8 },
    scope: { discipline_filter: run.scope_summary?.discipline_filter ?? [] },
  }
  const commit = await commitCandidatesInternal(context, runId, candidateIds, mergedPolicy, resolved)
  const counts = {
    relations_created: commit.committed.length,
    duplicates: commit.duplicates.length,
    blocked: commit.blocked.length,
  }
  const updated = await updateRun(context, runId, { counts, commit: { committed: commit.committed, duplicates: commit.duplicates, blocked: commit.blocked, orphan_claims: commit.orphan_claims } })
  const candidates = (await readCandidates(context.root, runId)).map(record => record.normalized ?? record)
  const validation = new Map((await readValidation(context.root, runId)).map(row => [row.candidate_id, row]))
  await writeSummary(context, runId, summaryMarkdown(updated, candidates, validation, commit))
  return {
    ok: commit.blocked.length === 0,
    run_id: runId,
    counts,
    committed: commit.committed,
    duplicates: commit.duplicates,
    blocked: commit.blocked,
    orphan_claims: commit.orphan_claims,
  }
}

/** Resume an interrupted/running run from its checkpoint and commit remaining candidates. */
export async function resumeRcaRun(context, runId) {
  const run = await getRun(context.root, runId)
  if (run === undefined) return { ok: false, errors: [{ code: RCA_CODES.RUN_STATE_INVALID, message: `RCA run 不存在：${runId}` }] }
  if (['completed', 'completed_with_warnings', 'failed', 'cancelled'].includes(run.status)) {
    return { ok: true, run_id: runId, status: run.status, resumed: false, note: '运行已结束，无需恢复' }
  }
  if (run.status === 'running') await markInterrupted(context, runId)
  await startRun(context, runId)
  const candidates = await readCandidates(context.root, runId)
  if (candidates.length === 0) {
    const request = run.request ?? {}
    const resolved = await resolveRcaScope(context, request)
    if (resolved.ok !== true) return { ok: false, errors: resolved.errors, warnings: resolved.warnings }
    const resumedRun = await getRun(context.root, runId)
    const result = await executePipeline(context, resolved, request, { commit: true, run: resumedRun })
    return { ...result, resumed: true }
  }
  const validationRows = await readValidation(context.root, runId)
  const latest = new Map()
  for (const row of validationRows) if (row.stage === 'validate') latest.set(row.candidate_id, row)
  const ids = candidates
    .map(record => record.candidate_id)
    .filter(id => latest.get(id)?.candidate_status !== 'blocked')
  const commit = await commitHceRelationCandidates(context, runId, ids, run.policy ?? {})
  const hasWarnings = (commit.blocked?.length ?? 0) > 0 || (commit.duplicates?.length ?? 0) > 0
  const updated = await updateRun(context, runId, {
    status: hasWarnings ? 'completed_with_warnings' : 'completed',
    counts: commit.counts,
  })
  const normalized = candidates.map(record => record.normalized ?? record)
  await writeSummary(context, runId, summaryMarkdown(updated, normalized, latest, commit))
  return { ok: true, run_id: runId, status: updated.status, resumed: true, ...commit }
}
