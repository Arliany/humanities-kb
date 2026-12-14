/**
 * ETSD orchestrator: scope → eligible graph → deterministic patterns → drafts →
 * review → validation → explicit commit.
 *
 * Dry runs write only run reports. Candidates are revalidated against a freshly
 * built graph before commit; a failed mechanism/structure commit never deletes
 * source relations or claims.
 *
 * @module humanities-kb/lib/hce/etsd/orchestrator
 */

import { HkbError } from '../../core/errors.js'
import { shortHash } from '../../core/ids.js'
import { createHceObject } from '../store.js'
import { resolveEtsdScope } from './scope.js'
import { buildEtsdGraph } from './graph-builder.js'
import { detectPatterns } from './topology/index.js'
import { buildMechanismCandidate, buildStructureCandidate } from './candidate-builder.js'
import { interpretFixedPattern, adversarialReview } from './interpretation.js'
import { validateEtsdCandidate } from './validator.js'
import { ETSD_CODES, ETSD_PROTOCOL_VERSION } from './constants.js'
import {
  appendEtsdCandidate, appendEtsdCheckpoint, appendEtsdGraph, appendEtsdPattern,
  appendEtsdValidation, createEtsdRun, getEtsdRun, isEtsdCancelRequested, listEtsdRuns,
  markEtsdInterrupted, readEtsdCandidates, readEtsdValidations, requestEtsdCancel,
  startEtsdRun, updateEtsdRun, writeEtsdSummary,
} from './run-store.js'

function zeroCounts() {
  return { relations_scanned: 0, relations_eligible: 0, nodes: 0, edges: 0, hyperedges: 0, patterns_detected: 0, structures_created: 0, mechanisms_created: 0, blocked: 0, duplicates: 0 }
}

function safeRequest(request) {
  return {
    request_id: request.request_id ?? null,
    scope: request.scope ?? null,
    query: request.query ?? '',
    query_authorized: request.query_authorized === true,
    focus_snapshot_ref: request.focus_snapshot_ref ?? null,
    lens_refs: request.lens_refs ?? [],
    generation_mode: request.generation_mode ?? 'within_scope',
    pattern_types: request.pattern_types ?? null,
    limits: request.limits ?? null,
    policy: request.policy ?? null,
    dry_run: request.dry_run !== false,
  }
}

function scopeSummary(resolved) {
  return {
    mode: resolved.generation_mode,
    books: resolved.scope.books,
    chapters: resolved.scope.chapter_refs.map(ref => ref.ref_id),
    disciplines: resolved.scope.discipline_filter,
    focus_snapshot_ref: resolved.focus_snapshot?.object_id ?? null,
    focus_hash: resolved.focus_snapshot?.data?.snapshot_hash ?? null,
  }
}

function checkCancel(run, state) {
  if (state.signal?.aborted === true) throw new HkbError(ETSD_CODES.CANCELLED, 'ETSD 运行已取消')
  if (run?.cancel_requested === true) throw new HkbError(ETSD_CODES.CANCELLED, 'ETSD 运行已取消')
}

function summaryMarkdown(run, candidates, validations, commit) {
  const lines = [
    '# ETSD Run 摘要', '',
    `- run_id：\`${run.run_id}\``, `- 协议：\`${run.protocol_version}\``, `- 状态：\`${run.status}\``,
    `- 创建：${run.created_at}`, `- 完成：${run.finished_at ?? '—'}`, `- 范围：${JSON.stringify(run.scope_summary ?? {})}`, '',
    '## 计数', '', '| 项 | 数量 |', '|---|---:|',
    ...Object.entries(run.counts ?? {}).map(([key, value]) => `| ${key} | ${value} |`),
    `| model_calls | ${run.model_calls ?? 0} |`, '',
    '## 候选', '', '| candidate | kind | pattern | 状态 | 生命周期建议 | 错误 | 警告 |', '|---|---|---|---|---|---:|---:|',
    ...candidates.map(candidate => {
      const validation = validations.get(candidate.candidate_id)
      return `| ${candidate.candidate_id} | ${candidate.kind} | ${candidate.object?.data?.pattern_type ?? '—'} | ${validation?.candidate_status ?? 'not_validated'} | ${validation?.suggested_lifecycle_status ?? '—'} | ${(validation?.errors ?? []).length} | ${(validation?.warnings ?? []).length} |`
    }),
    '', '## 提交', '', JSON.stringify(commit ?? { structures: [], mechanisms: [], blocked: [], orphan_structures: [] }, null, 2), '',
  ]
  if ((run.warnings ?? []).length > 0) lines.push('## 警告', '', ...run.warnings.map(warning => `- ${warning.message ?? warning}`), '')
  if ((run.errors ?? []).length > 0) lines.push('## 错误', '', ...run.errors.map(error => `- ${error.code ?? 'ERROR'}：${error.message ?? error}`), '')
  return lines.join('\n')
}

async function finalizeRun(context, runId, status, extra = {}) {
  const updated = await updateEtsdRun(context, runId, { status, ...extra })
  const candidates = (await readEtsdCandidates(context.root, runId)).map(record => record.candidate ?? record)
  const validations = new Map()
  for (const row of await readEtsdValidations(context.root, runId)) {
    if (row.candidate_id !== undefined) validations.set(row.candidate_id, row)
  }
  await writeEtsdSummary(context, runId, summaryMarkdown(updated, candidates, validations, extra.commit ?? null))
  return updated
}

function candidateId(kind, object) {
  return `etsd_cand_${shortHash(`${kind}:${object.data?.structure_key ?? object.data?.mechanism_key ?? object.object_id}`, 12)}`
}

async function executePipeline(context, resolved, request, options = {}) {
  const state = { modelCalls: 0, maxModelCalls: resolved.limits.max_model_calls, signal: context.signal }
  let run = options.run ?? await createEtsdRun(context, {
    run_id: options.runId,
    protocol_version: ETSD_PROTOCOL_VERSION,
    request_id: request.request_id ?? null,
    request: safeRequest(request),
    scope_summary: scopeSummary(resolved),
    focus_snapshot: resolved.focus_snapshot === null ? null : { object_id: resolved.focus_snapshot.object_id, snapshot_hash: resolved.focus_snapshot.data?.snapshot_hash ?? null },
    limits: resolved.limits,
    policy: resolved.policy,
    pattern_types: resolved.pattern_types,
    model: { adapter: typeof context.chat === 'function' ? 'chat' : 'none', label: String(context.modelLabel ?? 'injected') },
  })
  if (run.status === 'queued') run = await startEtsdRun(context, run.run_id)
  const runId = run.run_id
  const warnings = []
  const errors = []
  const candidates = []
  const validations = []
  let commit = null
  try {
    checkCancel(run, state)
    const graph = await buildEtsdGraph(context, resolved)
    await appendEtsdGraph(context, runId, graph)
    warnings.push(...(graph.graph_manifest.warnings ?? []).map(warning => ({ code: warning.code, message: warning.message })))
    await appendEtsdCheckpoint(context, runId, { stage: 'graph', ...graph.graph_manifest })
    await updateEtsdRun(context, runId, {
      counts: {
        relations_scanned: graph.graph_manifest.relations_scanned,
        relations_eligible: graph.graph_manifest.relations_eligible,
        nodes: graph.graph_manifest.node_count,
        edges: graph.graph_manifest.edge_count,
        hyperedges: graph.graph_manifest.hyperedge_count,
      },
    })
    if (graph.ok !== true) {
      warnings.push({ code: ETSD_CODES.GRAPH_EMPTY, message: '范围内没有可用关系，结构发现为空' })
    }

    checkCancel(await getEtsdRun(context.root, runId), state)
    const detection = detectPatterns(graph, {
      patternTypes: resolved.pattern_types,
      maxPatterns: resolved.limits.max_pattern_candidates,
      maxDepth: resolved.limits.max_depth,
      allowCrossScope: resolved.scope.allow_cross_book === true,
    })
    for (const pattern of detection.patterns) {
      await appendEtsdPattern(context, runId, pattern)
      if (detection.truncated) warnings.push({ code: ETSD_CODES.PATTERN_INVALID, message: 'pattern 候选达到上限，已截断' })
    }
    await appendEtsdCheckpoint(context, runId, { stage: 'patterns', ...detection.per_detector, total: detection.total_detected })
    await updateEtsdRun(context, runId, { counts: { patterns_detected: detection.patterns.length } })

    const allowedRelationIds = new Set([...graph.edges, ...graph.hyperedges].map(edge => edge.relation_ref.ref_id))
    for (const pattern of detection.patterns) {
      checkCancel(await getEtsdRun(context.root, runId), state)
      if (!['chain', 'branching', 'convergence', 'feedback_loop', 'conditional_structure', 'multi_level', 'network', 'contradictory_structure'].includes(pattern.pattern_type)) continue
      const structureCandidate = buildStructureCandidate(graph, pattern, { resolved, runId, lensRefs: resolved.scope.lens_refs })
      let interpretation = null
      if (resolved.policy.interpret_with_model === true && typeof context.chat === 'function') {
        interpretation = await interpretFixedPattern(context, structureCandidate, {
          timeoutMs: resolved.limits.model_timeout_ms,
          signal: context.signal,
          state,
          maxContextChars: resolved.limits.max_context_chars,
        })
        if (interpretation.ok !== true) {
          errors.push(...interpretation.errors)
          warnings.push({ code: ETSD_CODES.MODEL_INVALID_JSON, message: '模型解释被拒绝，保留纯拓扑候选' })
        } else {
          structureCandidate.interpretation = interpretation.interpretation
          const data = structureCandidate.structure.data
          if (interpretation.interpretation.structural_question) data.structural_question = String(interpretation.interpretation.structural_question)
          if (interpretation.interpretation.interpretation) data.inference_description = `${data.inference_description} 解释：${String(interpretation.interpretation.interpretation).slice(0, 1200)}`
          data.alternative_explanations = [...new Set([...(data.alternative_explanations ?? []), ...(interpretation.interpretation.alternative_explanations ?? []).map(String), ...(interpretation.interpretation.unresolved_questions ?? []).map(String)])]
          data.discovery_stage = 'candidate_structure'
        }
      }
      if (resolved.policy.require_adversarial_review === true && typeof context.chat === 'function' && resolved.policy.interpret_with_model === true) {
        const review = await adversarialReview(context, structureCandidate, {
          timeoutMs: resolved.limits.model_timeout_ms,
          signal: context.signal,
          state,
          maxContextChars: resolved.limits.max_context_chars,
        })
        structureCandidate.structure.extensions.etsd.adversarial_review = {
          status: review.status ?? (review.ok === true ? 'passed' : 'failed'),
          verdict: review.verdict ?? null,
          issues: review.review?.issues ?? [],
          errors: review.errors ?? [],
          checked_at: new Date().toISOString(),
        }
        if (review.ok !== true || review.status === 'rejected') {
          structureCandidate.structure.lifecycle_status = 'under_review'
          warnings.push({ code: ETSD_CODES.COUNTERMODEL_MISSING, message: `对抗复核未通过（${review.status ?? 'failed'}），候选保持 under_review` })
        } else if (review.status === 'passed_with_warnings') {
          structureCandidate.structure.lifecycle_status = 'under_review'
        }
      }
      const structureValidation = await validateEtsdCandidate(context, {
        kind: 'structure',
        object: structureCandidate.structure,
        pattern: structureCandidate.pattern,
        topology: structureCandidate.topology,
      }, { allowedRelationIds, policy: resolved.policy, resolved, scope: resolved.scope, runId })
      const structureRecord = {
        candidate_id: candidateId('structure', structureCandidate.structure),
        kind: 'structure',
        object: structureCandidate.structure,
        pattern,
        topology: structureCandidate.topology,
        structure_key: structureCandidate.structure_key,
        validation_status: structureValidation.candidate_status,
      }
      candidates.push(structureRecord)
      validations.push({ candidate_id: structureRecord.candidate_id, kind: 'structure', ...structureValidation })
      await appendEtsdCandidate(context, runId, { candidate_id: structureRecord.candidate_id, kind: 'structure', object: structureCandidate.structure, pattern, topology: structureCandidate.topology })
      await appendEtsdValidation(context, runId, { candidate_id: structureRecord.candidate_id, kind: 'structure', ...structureValidation })

      if (resolved.policy.create_mechanisms === true) {
        const mechanismCandidate = buildMechanismCandidate(graph, structureCandidate, { resolved, runId })
        if (mechanismCandidate.ok === true) {
          const mechanismValidation = await validateEtsdCandidate(context, {
            kind: 'mechanism',
            object: mechanismCandidate.mechanism,
            pattern,
            topology: structureCandidate.topology,
            structure: structureCandidate.structure,
          }, { allowedRelationIds, policy: resolved.policy, resolved, scope: resolved.scope, runId })
          const mechanismRecord = {
            candidate_id: candidateId('mechanism', mechanismCandidate.mechanism),
            kind: 'mechanism',
            object: mechanismCandidate.mechanism,
            pattern,
            topology: structureCandidate.topology,
            structure_candidate_id: structureRecord.candidate_id,
            mechanism_key: mechanismCandidate.mechanism_key,
            validation_status: mechanismValidation.candidate_status,
          }
          candidates.push(mechanismRecord)
          validations.push({ candidate_id: mechanismRecord.candidate_id, kind: 'mechanism', ...mechanismValidation })
          await appendEtsdCandidate(context, runId, { candidate_id: mechanismRecord.candidate_id, kind: 'mechanism', object: mechanismCandidate.mechanism, pattern, topology: structureCandidate.topology, structure_candidate_id: structureRecord.candidate_id })
          await appendEtsdValidation(context, runId, { candidate_id: mechanismRecord.candidate_id, kind: 'mechanism', ...mechanismValidation })
        }
      }
      await appendEtsdCheckpoint(context, runId, { stage: 'candidate', candidate_id: structureRecord.candidate_id })
    }

    const blocked = validations.filter(entry => entry.candidate_status === 'blocked').length
    const duplicates = validations.filter(entry => entry.candidate_status === 'duplicate').length
    const needsReview = validations.filter(entry => entry.candidate_status === 'needs_review').length
    if (options.commit === true) {
      const committable = validations.filter(entry => entry.candidate_status !== 'blocked' && entry.candidate_status !== 'duplicate').map(entry => entry.candidate_id)
      commit = await commitInternal(context, runId, committable, resolved, graph)
      await appendEtsdCheckpoint(context, runId, { stage: 'commit', ...commit.counts })
    }
    const hasWarnings = warnings.length > 0 || blocked > 0 || duplicates > 0 || needsReview > 0 || graph.graph_manifest.truncated || (commit?.blocked?.length ?? 0) > 0
    const finalRun = await finalizeRun(context, runId, hasWarnings ? 'completed_with_warnings' : 'completed', {
      counts: {
        patterns_detected: detection.patterns.length,
        structures_created: commit?.structures?.length ?? 0,
        mechanisms_created: commit?.mechanisms?.length ?? 0,
        blocked: blocked + (commit?.blocked?.length ?? 0),
        duplicates,
      },
      model_calls: state.modelCalls,
      warnings: warnings.slice(0, 100),
      errors,
      commit: commit === null ? null : { structures: commit.structures, mechanisms: commit.mechanisms, blocked: commit.blocked, orphan_structures: commit.orphan_structures },
    })
    return buildResult(finalRun, candidates, commit, warnings, errors)
  } catch (error) {
    const cancelled = error?.code === ETSD_CODES.CANCELLED || context.signal?.aborted === true
    errors.push({ code: error?.code ?? ETSD_CODES.PATTERN_INVALID, message: String(error?.message ?? error).slice(0, 500) })
    try {
      const finalRun = await finalizeRun(context, runId, cancelled ? 'cancelled' : 'failed', {
        model_calls: state.modelCalls, warnings: warnings.slice(0, 100), errors,
      })
      const result = buildResult(finalRun, candidates, commit, warnings, errors)
      result.ok = false
      return result
    } catch {
      return { ok: false, run_id: runId, status: cancelled ? 'cancelled' : 'failed', counts: zeroCounts(), errors, warnings, relation_refs: [] }
    }
  }
}

function buildResult(run, candidates, commit, warnings, errors) {
  return {
    ok: run.status !== 'failed' && run.status !== 'cancelled',
    run_id: run.run_id,
    status: run.status,
    counts: run.counts ?? zeroCounts(),
    candidate_refs: candidates.map(candidate => candidate.candidate_id),
    structure_refs: commit?.structures?.map(entry => entry.object_id) ?? [],
    mechanism_refs: commit?.mechanisms?.map(entry => entry.object_id) ?? [],
    warnings,
    errors,
    report_ref: `reports/hce/etsd-runs/${run.run_id}/summary.md`,
    run,
  }
}

async function commitInternal(context, runId, candidateIds, resolved, graph) {
  const records = await readEtsdCandidates(context.root, runId)
  const byId = new Map(records.filter(record => record.object !== undefined).map(record => [record.candidate_id, record]))
  const allowedRelationIds = new Set([...graph.edges, ...graph.hyperedges].map(edge => edge.relation_ref.ref_id))
  const structures = []
  const mechanisms = []
  const blocked = []
  const orphanStructures = []
  const availableStructureCandidates = new Set()
  const orderedIds = [...candidateIds].sort((left, right) => {
    const leftKind = byId.get(left)?.kind === 'structure' ? 0 : 1
    const rightKind = byId.get(right)?.kind === 'structure' ? 0 : 1
    return leftKind - rightKind
  })
  for (const candidateId of orderedIds) {
    if (await isEtsdCancelRequested(context.root, runId)) throw new HkbError(ETSD_CODES.CANCELLED, 'ETSD 运行已取消')
    const record = byId.get(candidateId)
    if (record === undefined) { blocked.push({ candidate_id: candidateId, errors: [{ code: ETSD_CODES.REFERENCE_UNRESOLVED, message: '运行报告缺少该候选' }] }); continue }
    if (record.kind === 'mechanism' && record.structure_candidate_id !== undefined && !availableStructureCandidates.has(record.structure_candidate_id)) {
      const dependencyError = { code: ETSD_CODES.MECHANISM_INVALID, message: `机制依赖的结构候选 ${record.structure_candidate_id} 尚未成功提交/确认存在；拒绝孤立机制` }
      blocked.push({ candidate_id: candidateId, dependency_missing: record.structure_candidate_id, errors: [dependencyError] })
      await appendEtsdValidation(context, runId, { candidate_id: candidateId, stage: 'commit', status: 'blocked', errors: [dependencyError] })
      continue
    }
    const validation = await validateEtsdCandidate(context, {
      kind: record.kind, object: record.object, pattern: record.pattern, topology: record.topology,
    }, { allowedRelationIds, policy: resolved.policy, resolved, scope: resolved.scope, runId })
    if (validation.ok !== true) {
      blocked.push({ candidate_id: candidateId, errors: validation.errors })
      await appendEtsdValidation(context, runId, { candidate_id: candidateId, stage: 'commit', ...validation })
      continue
    }
    const object = JSON.parse(JSON.stringify(record.object))
    object.lifecycle_status = validation.suggested_lifecycle_status
    object.validation = { status: 'passed', errors: [], warnings: [], validated_at: new Date().toISOString(), validator_version: 'etsd-validator/1.0.0' }
    try {
      const created = await createHceObject(context, object)
      if (created.duplicate === true) {
        blocked.push({ candidate_id: candidateId, duplicate: true, object_id: created.object.object_id })
        if (record.kind === 'structure') availableStructureCandidates.add(candidateId)
      } else if (record.kind === 'structure') {
        structures.push({ candidate_id: candidateId, object_id: created.object.object_id })
        availableStructureCandidates.add(candidateId)
      } else {
        mechanisms.push({ candidate_id: candidateId, object_id: created.object.object_id })
      }
    } catch (error) {
      if (record.kind === 'structure') orphanStructures.push({ candidate_id: candidateId, message: String(error?.message ?? error) })
      blocked.push({ candidate_id: candidateId, errors: [{ code: error?.code ?? ETSD_CODES.IDENTITY_CONFLICT, message: String(error?.message ?? error).slice(0, 400) }] })
    }
  }
  return {
    structures,
    mechanisms,
    blocked,
    orphan_structures: orphanStructures,
    dependency_state: { available_structure_candidates: [...availableStructureCandidates] },
    partial_commit: blocked.length > 0 && (structures.length + mechanisms.length) > 0,
    counts: { structures_created: structures.length, mechanisms_created: mechanisms.length, blocked: blocked.length },
  }
}

export async function buildEtsdGraphPublic(context, request) {
  const resolved = await resolveEtsdScope(context, request)
  if (resolved.ok !== true) return { ok: false, errors: resolved.errors, warnings: resolved.warnings }
  const graph = await buildEtsdGraph(context, resolved)
  return { ok: graph.ok, graph, scope: resolved, errors: [], warnings: graph.graph_manifest.warnings ?? [] }
}

export async function detectEtsdPatterns(context, graph, options = {}) {
  return detectPatterns(graph, options)
}

export async function proposeEtsdStructures(context, request) {
  const resolved = await resolveEtsdScope(context, request)
  if (resolved.ok !== true) return { ok: false, run_id: null, status: 'failed', counts: zeroCounts(), errors: resolved.errors, warnings: resolved.warnings, candidate_refs: [] }
  return executePipeline(context, resolved, request, { commit: false })
}

export async function runEtsd(context, request) {
  const resolved = await resolveEtsdScope(context, request)
  if (resolved.ok !== true) return { ok: false, run_id: null, status: 'failed', counts: zeroCounts(), errors: resolved.errors, warnings: resolved.warnings, candidate_refs: [] }
  return executePipeline(context, resolved, request, { commit: request.dry_run === false })
}

export async function getEtsdRunReport(context, runId) {
  const run = await getEtsdRun(context.root, runId)
  if (run === undefined) return { ok: false, errors: [{ code: ETSD_CODES.RUN_STATE_INVALID, message: `ETSD run 不存在：${runId}` }] }
  return { ok: true, run, candidates: await readEtsdCandidates(context.root, runId), report_ref: `reports/hce/etsd-runs/${runId}/summary.md` }
}

export async function listEtsdCandidates(context, runId, filters = {}) {
  const report = await getEtsdRunReport(context, runId)
  if (report.ok !== true) return report
  let candidates = report.candidates
  if (typeof filters.kind === 'string') candidates = candidates.filter(candidate => candidate.kind === filters.kind)
  return { ok: true, run_id: runId, candidates }
}

export async function cancelEtsdRun(context, runId) {
  const run = await getEtsdRun(context.root, runId)
  if (run === undefined) return { ok: false, errors: [{ code: ETSD_CODES.RUN_STATE_INVALID, message: `ETSD run 不存在：${runId}` }] }
  if (['completed', 'completed_with_warnings', 'failed', 'cancelled'].includes(run.status)) return { ok: true, run_id: runId, status: run.status }
  await requestEtsdCancel(context, runId)
  return { ok: true, run_id: runId, status: 'cancel_requested' }
}

export async function commitEtsdCandidates(context, runId, candidateIds, policy = {}) {
  const run = await getEtsdRun(context.root, runId)
  if (run === undefined) return { ok: false, errors: [{ code: ETSD_CODES.RUN_STATE_INVALID, message: `ETSD run 不存在：${runId}` }] }
  if (['failed', 'cancelled'].includes(run.status)) return { ok: false, errors: [{ code: ETSD_CODES.RUN_STATE_INVALID, message: `运行状态 ${run.status} 不允许提交` }] }
  const resolved = await resolveEtsdScope(context, run.request ?? {})
  if (resolved.ok !== true) return { ok: false, errors: resolved.errors }
  const graph = await buildEtsdGraph(context, resolved)
  const commit = await commitInternal(context, runId, candidateIds, { ...resolved, policy: { ...resolved.policy, ...policy } }, graph)
  await updateEtsdRun(context, runId, { counts: commit.counts })
  return { ok: commit.blocked.length === 0, run_id: runId, ...commit }
}

export async function resumeEtsdRun(context, runId) {
  const run = await getEtsdRun(context.root, runId)
  if (run === undefined) return { ok: false, errors: [{ code: ETSD_CODES.RUN_STATE_INVALID, message: `ETSD run 不存在：${runId}` }] }
  if (['completed', 'completed_with_warnings', 'failed', 'cancelled'].includes(run.status)) return { ok: true, run_id: runId, status: run.status, resumed: false }
  if (run.status === 'running') await markEtsdInterrupted(context, runId)
  await startEtsdRun(context, runId)
  const candidates = await readEtsdCandidates(context.root, runId)
  const resolved = await resolveEtsdScope(context, run.request ?? {})
  if (resolved.ok !== true) return { ok: false, errors: resolved.errors }
  if (candidates.length === 0) {
    const result = await executePipeline(context, resolved, run.request ?? {}, { commit: true, run: await getEtsdRun(context.root, runId) })
    return { ...result, resumed: true }
  }
  const ids = candidates.map(candidate => candidate.candidate_id)
  const commit = await commitEtsdCandidates(context, runId, ids, run.policy ?? {})
  const status = (commit.blocked?.length ?? 0) > 0 ? 'completed_with_warnings' : 'completed'
  await updateEtsdRun(context, runId, { status })
  return { ok: true, run_id: runId, status, resumed: true, ...commit }
}

export { listEtsdRuns }
