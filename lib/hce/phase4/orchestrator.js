/**
 * Phase 4 orchestrator: context → Theory → Lens → independent application →
 * comparison → Bridge → Framework → validation → explicit commit.
 *
 * @module humanities-kb/lib/hce/phase4/orchestrator
 */

import { HkbError } from '../../core/errors.js'
import { createHceObject, getHceObject } from '../store.js'
import { callPhase4Model, loadPhase4Prompt } from './model.js'
import { PHASE4_CODES, PHASE4_PROTOCOL_VERSION } from './constants.js'
import { resolvePhase4Scope } from './scope.js'
import { buildPhase4Context } from './context-builder.js'
import { proposeTheoryCandidates } from './theory-builder.js'
import { proposeLensCandidates } from './lens-builder.js'
import { applyCognitiveLens } from './lens-application.js'
import { compareLensApplications } from './lens-comparator.js'
import { proposeBridges } from './bridge-discovery.js'
import { proposeFramework } from './framework-builder.js'
import { validatePhase4Candidate } from './validator.js'
import {
  appendPhase4Application, appendPhase4Bridge, appendPhase4Checkpoint, appendPhase4Comparison,
  appendPhase4Framework, appendPhase4Lens, appendPhase4Review, appendPhase4Theory,
  appendPhase4Validation, createPhase4Run, getPhase4Run, isPhase4CancelRequested, listPhase4Runs,
  markPhase4Interrupted, readPhase4Candidates, readPhase4Validations, requestPhase4Cancel,
  startPhase4Run, updatePhase4Run, writePhase4ContextManifest, writePhase4ScopeSnapshot,
  writePhase4SourceManifest, writePhase4Summary,
} from './run-store.js'

function zeroCounts() {
  return { theories: 0, lenses: 0, applications: 0, bridges: 0, frameworks: 0, committed_theories: 0, committed_lenses: 0, committed_frameworks: 0, blocked: 0, duplicates: 0 }
}

function safeRequest(request) {
  return {
    request_id: request.request_id ?? null,
    scope: request.scope ?? null,
    research_question: request.research_question ?? null,
    focus_snapshot_ref: request.focus_snapshot_ref ?? null,
    limits: request.limits ?? null,
    policy: request.policy ?? null,
    stages: request.stages ?? null,
    dry_run: request.dry_run !== false,
  }
}

function checkCancel(run, state) {
  if (state.signal?.aborted === true) throw new HkbError(PHASE4_CODES.CANCELLED, 'Phase 4 运行已取消')
  if (run?.cancel_requested === true) throw new HkbError(PHASE4_CODES.CANCELLED, 'Phase 4 运行已取消')
}

async function reviewCandidate(context, kind, object, resolved, state) {
  const template = await loadPhase4Prompt('adversarial-review.md')
  const prompt = [template, '', '<DATA>', JSON.stringify({ kind, object }, null, 2), '</DATA>'].join('\n')
  const response = await callPhase4Model(context, prompt, {
    timeoutMs: resolved.limits.model_timeout_ms, signal: state.signal, state,
    maxContextChars: resolved.limits.max_context_chars, purpose: `phase4.review.${kind}`,
  })
  if (response.ok !== true) return { status: 'failed', verdict: null, errors: response.errors, issues: [] }
  const parsed = response.parsed
  const schemaErrors = []
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) schemaErrors.push('审查结果必须是 JSON 对象')
  if (!['keep', 'revise', 'reject'].includes(parsed?.verdict)) schemaErrors.push(`verdict 只能是 keep/revise/reject，收到 ${JSON.stringify(parsed?.verdict)}`)
  if (!Array.isArray(parsed?.issues)) schemaErrors.push('issues 必须是数组')
  else {
    for (const issue of parsed.issues) {
      if (issue === null || typeof issue !== 'object' || typeof issue.message !== 'string') schemaErrors.push('issue 必须包含 message')
      else if (!['error', 'warning'].includes(issue.severity)) schemaErrors.push(`issue.severity 不合法：${issue.severity}`)
      else if (issue.kind !== undefined && typeof issue.kind !== 'string') schemaErrors.push('issue.kind 必须是字符串')
    }
  }
  if (!Array.isArray(parsed?.counterexample_refs)) schemaErrors.push('counterexample_refs 必须是数组')
  if (schemaErrors.length > 0) return { status: 'failed', verdict: null, errors: schemaErrors.map(message => ({ code: PHASE4_CODES.MODEL_FAILED, message })), issues: [] }
  const hasError = parsed.issues.some(issue => issue.severity === 'error')
  const status = parsed.verdict === 'reject' || hasError
    ? 'rejected'
    : parsed.verdict === 'revise'
      ? 'needs_revision'
      : 'passed'
  return { status, verdict: parsed.verdict, issues: parsed.issues, errors: [] }
}

function applyReview(object, review) {
  object.extensions = { ...(object.extensions ?? {}), phase4: { ...(object.extensions?.phase4 ?? {}), adversarial_review: { status: review.status, verdict: review.verdict, issues: review.issues, at: new Date().toISOString() } } }
  if (review.status !== 'passed') object.lifecycle_status = 'under_review'
}

async function validateAndAppend(context, runId, kind, object, options, validations, reviews, review) {
  const pending = new Map(context.pendingObjects instanceof Map ? context.pendingObjects : [])
  for (const dependency of options.pendingObjects ?? []) {
    pending.set(`hce_${dependency.object_type}:${dependency.object_id}`, { record: dependency })
  }
  const validationContext = pending.size > 0 ? { ...context, pendingObjects: pending } : context
  const validation = await validatePhase4Candidate(validationContext, { kind, object, comparison: options.comparison, reviews: reviews }, {
    allowedRefs: options.allowedRefs,
    allowedBooks: options.allowedBooks,
    policy: options.policy,
  })
  validations.push({ kind, object_id: object.object_id, ...validation })
  await appendPhase4Validation(context, runId, { kind, object_id: object.object_id, ...validation })
  if (review !== undefined) await appendPhase4Review(context, runId, { kind, object_id: object.object_id, ...review })
  return validation
}

async function execute(context, resolved, request, options = {}) {
  const state = { modelCalls: 0, maxModelCalls: resolved.limits.max_model_calls, signal: context.signal }
  let run = options.run ?? await createPhase4Run(context, {
    run_id: options.runId,
    protocol_version: PHASE4_PROTOCOL_VERSION,
    request_id: request.request_id ?? null,
    request: safeRequest(request),
    scope_snapshot: resolved.scope,
    focus_snapshot: resolved.focus_snapshot === null ? null : { object_id: resolved.focus_snapshot.object_id, hash: resolved.focus_snapshot.data?.snapshot_hash },
    limits: resolved.limits,
    policy: resolved.policy,
    stages: request.stages ?? null,
    model: { adapter: typeof context.chat === 'function' ? 'chat' : 'none', label: String(context.modelLabel ?? 'injected') },
  })
  if (run.status === 'queued') run = await startPhase4Run(context, run.run_id)
  const runId = run.run_id
  const stages = Array.isArray(request.stages) ? new Set(request.stages) : null
  const warnings = []
  const errors = []
  let applicationGateFailed = false
  let contextGateFailed = false
  const candidates = { theories: [], lenses: [], applications: [], comparison: null, bridges: [], frameworks: [] }
  const validations = []
  const reviews = []
  let commit = null
  try {
    checkCancel(await getPhase4Run(context.root, runId), state)
    const contextData = await buildPhase4Context(context, resolved)
    if (contextData.ok !== true || (contextData.errors ?? []).length > 0) {
      contextGateFailed = true
      throw new HkbError(PHASE4_CODES.LIMIT_EXCEEDED, `Phase 4 上下文不可用：${(contextData.errors ?? []).map(error => error.message).join('；') || 'contextData.ok=false'}`)
    }
    await writePhase4ScopeSnapshot(context, runId, resolved.scope)
    await writePhase4SourceManifest(context, runId, { snippets: contextData.snippets.map(snippet => ({ key: snippet.snippet_key, source: snippet.source_ref })) })
    await writePhase4ContextManifest(context, runId, contextData.coverage)
    for (const warning of contextData.warnings ?? []) warnings.push({ code: warning.code, message: warning.message })
    await appendPhase4Checkpoint(context, runId, { stage: 'context', coverage: contextData.coverage })

    const allowedRefs = new Set(contextData.allowed_refs)
    const allowedBooks = new Set(resolved.scope.books)
    const validationOptions = { allowedRefs, allowedBooks, policy: resolved.policy }

    if (stages === null || stages.has('theory')) {
      const theories = await proposeTheoryCandidates(context, contextData, resolved, state)
      for (const candidate of theories.candidates) {
        let review = null
        if (resolved.policy.require_adversarial_review === true && typeof context.chat === 'function' && resolved.policy.interpret_with_model === true) {
          review = await reviewCandidate(context, 'theory', candidate.theory, resolved, state)
          applyReview(candidate.theory, review)
        }
        const validation = await validateAndAppend(context, runId, 'theory', candidate.theory, validationOptions, validations, reviews, review)
        candidates.theories.push({ candidate_key: candidate.candidate_key, object: candidate.theory, validation })
        await appendPhase4Theory(context, runId, { candidate_key: candidate.candidate_key, object: candidate.theory, validation, raw: candidate.raw, builder_errors: candidate.builder_errors })
        if (validation.ok) contextData.objects.theories.push(candidate.theory)
        allowedRefs.add(`hce_theory:${candidate.theory.object_id}`)
        contextData.allowed_refs = [...new Set([...contextData.allowed_refs, `hce_theory:${candidate.theory.object_id}`])]
        if (!validation.ok) contextData.objects.theories.push(candidate.theory)
      }
      errors.push(...theories.errors)
      await updatePhase4Run(context, runId, { model_calls: state.modelCalls, counts: { theories: candidates.theories.length } })
      await appendPhase4Checkpoint(context, runId, { stage: 'theory', count: candidates.theories.length })
    }

    if (stages === null || stages.has('lens')) {
      const lenses = await proposeLensCandidates(context, contextData, resolved, state)
      for (const candidate of lenses.candidates) {
        let review = null
        if (resolved.policy.require_adversarial_review === true && typeof context.chat === 'function' && resolved.policy.interpret_with_model === true) {
          review = await reviewCandidate(context, 'lens', candidate.lens, resolved, state)
          applyReview(candidate.lens, review)
        }
        const validation = await validateAndAppend(context, runId, 'lens', candidate.lens, {
          ...validationOptions,
          pendingObjects: candidates.theories.filter(entry => entry.validation.ok).map(entry => entry.object),
        }, validations, reviews, review)
        candidates.lenses.push({ candidate_key: candidate.candidate_key, object: candidate.lens, validation })
        await appendPhase4Lens(context, runId, { candidate_key: candidate.candidate_key, object: candidate.lens, validation, raw: candidate.raw, builder_errors: candidate.builder_errors })
        allowedRefs.add(`hce_lens:${candidate.lens.object_id}`)
        contextData.allowed_refs = [...new Set([...contextData.allowed_refs, `hce_lens:${candidate.lens.object_id}`])]
        if (validation.ok) contextData.objects.lenses.push(candidate.lens)
        if (!validation.ok) contextData.objects.lenses.push(candidate.lens)
      }
      errors.push(...lenses.errors)
      await updatePhase4Run(context, runId, { model_calls: state.modelCalls, counts: { lenses: candidates.lenses.length } })
      await appendPhase4Checkpoint(context, runId, { stage: 'lens', count: candidates.lenses.length })
    }

    if (stages === null || stages.has('application') || stages.has('comparison')) {
      const applicableLenses = candidates.lenses.filter(entry => entry.validation.ok)
      if (applicableLenses.length > resolved.limits.max_applications) {
        throw new HkbError(PHASE4_CODES.LIMIT_EXCEEDED, `Lens 应用数 ${applicableLenses.length} 超过 max_applications=${resolved.limits.max_applications}；不静默截断`)
      }
      for (const lensCandidate of applicableLenses) {
        const application = await applyCognitiveLens(context, {
          lensRef: { ref_type: 'hce_lens', ref_id: lensCandidate.object.object_id },
          lensObject: lensCandidate.object,
          contextData,
          resolved,
          state,
        })
        candidates.applications.push(application.application)
        await appendPhase4Application(context, runId, application.application)
        if (!application.ok) warnings.push({ code: PHASE4_CODES.APPLICATION_CONTAMINATED, message: `Lens ${lensCandidate.object.object_id} 应用状态 ${application.status}；阻断后续比较与 Framework` })
      }
      candidates.comparison = await compareLensApplications(candidates.applications)
      await appendPhase4Comparison(context, runId, candidates.comparison)
      const incomplete = candidates.applications.filter(application => application.status !== 'completed')
      if (candidates.applications.length < 2 || incomplete.length > 0 || candidates.comparison.ok !== true) {
        applicationGateFailed = true
        errors.push({ code: PHASE4_CODES.APPLICATION_CONTAMINATED, message: `Lens Application 门禁失败：${incomplete.length} 个未完成，${candidates.comparison.errors?.length ?? 0} 个比较错误；不生成 Bridge/Framework` })
      }
      if (candidates.comparison.errors.length > 0) warnings.push(...candidates.comparison.errors)
      await updatePhase4Run(context, runId, { model_calls: state.modelCalls, counts: { applications: candidates.applications.length } })
      await appendPhase4Checkpoint(context, runId, { stage: 'application', count: candidates.applications.length, gate_ok: !applicationGateFailed })
    }

    if (!applicationGateFailed && (stages === null || stages.has('bridge') || stages.has('framework'))) {
      const bridgeResult = await proposeBridges(context, contextData, resolved, state)
      candidates.bridges = bridgeResult.bridges
      for (const bridge of bridgeResult.bridges) await appendPhase4Bridge(context, runId, bridge)
      errors.push(...bridgeResult.errors)
      await updatePhase4Run(context, runId, { model_calls: state.modelCalls, counts: { bridges: candidates.bridges.length } })
      await appendPhase4Checkpoint(context, runId, { stage: 'bridge', count: candidates.bridges.length })

      if (stages === null || stages.has('framework')) {
        const frameworkResult = await proposeFramework(context, contextData, candidates.bridges, resolved, state)
        for (const candidate of frameworkResult.candidates) {
          let review = null
          if (resolved.policy.require_adversarial_review === true && typeof context.chat === 'function' && resolved.policy.interpret_with_model === true) {
            review = await reviewCandidate(context, 'framework', candidate.framework, resolved, state)
            applyReview(candidate.framework, review)
          }
          const validation = await validateAndAppend(context, runId, 'framework', candidate.framework, {
            ...validationOptions,
            comparison: candidates.comparison,
            pendingObjects: [
              ...candidates.theories.filter(entry => entry.validation.ok).map(entry => entry.object),
              ...candidates.lenses.filter(entry => entry.validation.ok).map(entry => entry.object),
            ],
          }, validations, reviews, review)
          candidates.frameworks.push({ candidate_key: candidate.candidate_key, object: candidate.framework, validation })
          await appendPhase4Framework(context, runId, { candidate_key: candidate.candidate_key, object: candidate.framework, validation })
        }
        errors.push(...frameworkResult.errors)
        await updatePhase4Run(context, runId, { model_calls: state.modelCalls, counts: { frameworks: candidates.frameworks.length } })
        await appendPhase4Checkpoint(context, runId, { stage: 'framework', count: candidates.frameworks.length })
      }
    }

    if (options.commit === true) {
      commit = await commitInternal(context, runId, validations, resolved)
      await appendPhase4Checkpoint(context, runId, { stage: 'commit', ...commit.counts })
    }
    const blocked = validations.filter(entry => entry.candidate_status === 'blocked').length
    const modelFatal = errors.some(error => /MODEL_(FAILED|UNAVAILABLE|TIMEOUT|INVALID_JSON)/.test(String(error.code ?? '')))
      && candidates.theories.length + candidates.lenses.length + candidates.frameworks.length === 0
    const hasWarnings = warnings.length > 0 || blocked > 0 || (commit?.blocked?.length ?? 0) > 0
    const finalRun = await updatePhase4Run(context, runId, {
      status: applicationGateFailed || contextGateFailed || modelFatal ? 'failed' : hasWarnings ? 'completed_with_warnings' : 'completed',
      model_calls: state.modelCalls,
      counts: {
        blocked: blocked + (commit?.blocked?.length ?? 0),
        committed_theories: commit?.theories?.length ?? 0,
        committed_lenses: commit?.lenses?.length ?? 0,
        committed_frameworks: commit?.frameworks?.length ?? 0,
      },
      warnings: warnings.slice(0, 100),
      errors,
      commit: commit === null ? null : { theories: commit.theories, lenses: commit.lenses, frameworks: commit.frameworks, blocked: commit.blocked },
    })
    await writePhase4Summary(context, runId, summary(finalRun, candidates, validations, commit))
    return { ok: finalRun.status !== 'failed' && finalRun.status !== 'cancelled', run_id: runId, status: finalRun.status, counts: finalRun.counts, candidates, validations, comparison: candidates.comparison, commit, warnings, errors, report_ref: `reports/hce/phase4-runs/${runId}/summary.md` }
  } catch (error) {
    const cancelled = error?.code === PHASE4_CODES.CANCELLED || context.signal?.aborted === true
    errors.push({ code: error?.code ?? PHASE4_CODES.MODEL_FAILED, message: String(error?.message ?? error).slice(0, 500) })
    try {
      const finalRun = await updatePhase4Run(context, runId, { status: cancelled ? 'cancelled' : 'failed', model_calls: state.modelCalls, warnings, errors })
      await writePhase4Summary(context, runId, summary(finalRun, candidates, validations, commit))
      return { ok: false, run_id: runId, status: finalRun.status, counts: finalRun.counts ?? zeroCounts(), candidates, validations, warnings, errors }
    } catch {
      return { ok: false, run_id: runId, status: cancelled ? 'cancelled' : 'failed', counts: zeroCounts(), candidates, validations, warnings, errors }
    }
  }
}

function summary(run, candidates, validations, commit) {
  const lines = [
    '# Phase 4 Run 摘要', '',
    `- run_id：\`${run.run_id}\``, `- 状态：\`${run.status}\``, `- 协议：\`${run.protocol_version}\``,
    `- 创建：${run.created_at}`, `- 完成：${run.finished_at ?? '—'}`, '',
    '## 计数', '', '| 项 | 数量 |', '|---|---:|',
    ...Object.entries(run.counts ?? {}).map(([key, value]) => `| ${key} | ${value} |`), `| model_calls | ${run.model_calls ?? 0} |`, '',
    '## 候选', '', '| 类型 | object_id | 状态 | 生命周期建议 | 错误 | 警告 |', '|---|---|---|---|---:|---:|',
    ...validations.map(entry => `| ${entry.kind} | ${entry.object_id} | ${entry.candidate_status} | ${entry.suggested_lifecycle_status} | ${(entry.errors ?? []).length} | ${(entry.warnings ?? []).length} |`), '',
    '## 提交', '', JSON.stringify(commit ?? { theories: [], lenses: [], frameworks: [], blocked: [] }, null, 2), '',
  ]
  if (candidates.comparison !== null) lines.push('## 比较（保留差异）', '', JSON.stringify(candidates.comparison, null, 2), '')
  return lines.join('\n')
}

async function commitInternal(context, runId, validations, resolved) {
  const theories = []
  const lenses = []
  const frameworks = []
  const blocked = []
  const ordered = [...validations].sort((left, right) => {
    const rank = kind => kind === 'theory' ? 0 : kind === 'lens' ? 1 : 2
    return rank(left.kind) - rank(right.kind)
  })
  for (const validation of ordered) {
    if (validation.candidate_status === 'blocked' || validation.candidate_status === 'duplicate') continue
    const records = await readPhase4Candidates(context.root, runId, validation.kind)
    const record = records.find(entry => (entry.object?.object_id ?? entry.object_id) === validation.object_id)
    if (record === undefined) { blocked.push({ object_id: validation.object_id, kind: validation.kind, errors: [{ code: PHASE4_CODES.REFERENCE_UNRESOLVED, message: '运行报告缺少候选' }] }); continue }
    const object = JSON.parse(JSON.stringify(record.object))
    object.lifecycle_status = validation.suggested_lifecycle_status
    if (validation.kind === 'framework') {
      const missing = []
      for (const ref of [...(object.data?.theory_refs ?? []), ...(object.data?.lens_refs ?? []), ...(object.data?.structure_refs ?? []), ...(object.data?.mechanism_refs ?? [])]) {
        const type = ref.ref_type.replace(/^hce_/, '')
        const found = await getHceObject(context.root, type, ref.ref_id).catch(() => undefined)
        if (found === undefined) missing.push(`missing:${ref.ref_type}:${ref.ref_id}`)
        else if (found.lifecycle_status === 'withdrawn') missing.push(`withdrawn:${ref.ref_type}:${ref.ref_id}`)
      }
      for (const bridge of object.data?.disciplinary_bridges ?? []) if ((bridge.evidence_refs ?? []).length === 0 || (bridge.non_equivalences ?? []).length === 0) missing.push(`bridge:${bridge.bridge_id}`)
      if (missing.length > 0) {
        blocked.push({ object_id: validation.object_id, kind: 'framework', dependency_missing: missing, errors: [{ code: PHASE4_CODES.FRAMEWORK_INVALID, message: `Framework 依赖缺失/桥接无效：${missing.join(', ')}` }] })
        await appendPhase4Validation(context, runId, { kind: 'framework', object_id: validation.object_id, stage: 'commit', status: 'blocked', errors: [{ code: PHASE4_CODES.FRAMEWORK_INVALID, message: `依赖缺失：${missing.join(', ')}` }] })
        continue
      }
    }
    try {
      const created = await createHceObject(context, object)
      if (created.duplicate === true) blocked.push({ object_id: created.object.object_id, kind: validation.kind, duplicate: true })
      else if (validation.kind === 'theory') theories.push({ object_id: created.object.object_id })
      else if (validation.kind === 'lens') lenses.push({ object_id: created.object.object_id })
      else frameworks.push({ object_id: created.object.object_id })
    } catch (error) {
      blocked.push({ object_id: validation.object_id, kind: validation.kind, errors: [{ code: error?.code ?? PHASE4_CODES.IDENTITY_CONFLICT, message: String(error?.message ?? error).slice(0, 400) }] })
    }
  }
  return { theories, lenses, frameworks, blocked, partial_commit: blocked.length > 0 && (theories.length + lenses.length + frameworks.length) > 0, counts: { committed_theories: theories.length, committed_lenses: lenses.length, committed_frameworks: frameworks.length, blocked: blocked.length } }
}

export async function proposeTheoryProfiles(context, request) {
  const resolved = await resolvePhase4Scope(context, request)
  if (!resolved.ok) return { ok: false, errors: resolved.errors, warnings: resolved.warnings }
  return execute(context, resolved, { ...request, stages: ['theory'] }, { commit: false })
}

export async function proposeCognitiveLenses(context, request) {
  const resolved = await resolvePhase4Scope(context, request)
  if (!resolved.ok) return { ok: false, errors: resolved.errors, warnings: resolved.warnings }
  return execute(context, resolved, { ...request, stages: ['theory', 'lens'] }, { commit: false })
}

export async function proposeDisciplinaryBridges(context, request) {
  const resolved = await resolvePhase4Scope(context, request)
  if (!resolved.ok) return { ok: false, errors: resolved.errors, warnings: resolved.warnings }
  return execute(context, resolved, { ...request, stages: ['bridge'] }, { commit: false })
}

export async function buildIntegrativeFrameworkCandidate(context, request) {
  const resolved = await resolvePhase4Scope(context, request)
  if (!resolved.ok) return { ok: false, errors: resolved.errors, warnings: resolved.warnings }
  return execute(context, resolved, { ...request, stages: ['theory', 'lens', 'application', 'comparison', 'bridge', 'framework'] }, { commit: false })
}

export async function runPhase4(context, request) {
  const resolved = await resolvePhase4Scope(context, request)
  if (!resolved.ok) return { ok: false, errors: resolved.errors, warnings: resolved.warnings }
  return execute(context, resolved, request, { commit: request.dry_run === false })
}

export async function getPhase4RunReport(context, runId) {
  const run = await getPhase4Run(context.root, runId)
  if (run === undefined) return { ok: false, errors: [{ code: PHASE4_CODES.RUN_STATE_INVALID, message: `Phase4 run 不存在：${runId}` }] }
  return { ok: true, run, report_ref: `reports/hce/phase4-runs/${runId}/summary.md` }
}

export async function listPhase4Candidates(context, runId, filters = {}) {
  const output = []
  for (const kind of ['theory', 'lens', 'framework']) {
    for (const record of await readPhase4Candidates(context.root, runId, kind)) output.push({ kind, ...record })
  }
  return { ok: true, run_id: runId, candidates: filters.kind === undefined ? output : output.filter(entry => entry.kind === filters.kind) }
}

export async function commitPhase4Candidates(context, runId, candidateIds, policy = {}) {
  const run = await getPhase4Run(context.root, runId)
  if (run === undefined) return { ok: false, errors: [{ code: PHASE4_CODES.RUN_STATE_INVALID, message: `Phase4 run 不存在：${runId}` }] }
  if (['failed', 'cancelled'].includes(run.status)) return { ok: false, errors: [{ code: PHASE4_CODES.RUN_STATE_INVALID, message: `运行状态 ${run.status} 不允许提交` }] }
  const validations = await readPhase4Validations(context.root, runId)
  const filtered = validations.filter(entry => entry.stage !== 'commit' && (candidateIds.length === 0 || candidateIds.includes(entry.object_id)))
  const resolved = await resolvePhase4Scope(context, run.request ?? {})
  if (!resolved.ok) return { ok: false, errors: resolved.errors }
  const commit = await commitInternal(context, runId, filtered, resolved)
  await updatePhase4Run(context, runId, { counts: commit.counts })
  return { ok: commit.blocked.length === 0, run_id: runId, ...commit }
}

export async function cancelPhase4Run(context, runId) {
  const run = await getPhase4Run(context.root, runId)
  if (run === undefined) return { ok: false, errors: [{ code: PHASE4_CODES.RUN_STATE_INVALID, message: `Phase4 run 不存在：${runId}` }] }
  if (['completed', 'completed_with_warnings', 'failed', 'cancelled'].includes(run.status)) return { ok: true, run_id: runId, status: run.status }
  await requestPhase4Cancel(context, runId)
  return { ok: true, run_id: runId, status: 'cancel_requested' }
}

export async function resumePhase4Run(context, runId) {
  const run = await getPhase4Run(context.root, runId)
  if (run === undefined) return { ok: false, errors: [{ code: PHASE4_CODES.RUN_STATE_INVALID, message: `Phase4 run 不存在：${runId}` }] }
  if (['completed', 'completed_with_warnings', 'failed', 'cancelled'].includes(run.status)) return { ok: true, run_id: runId, status: run.status, resumed: false }
  if (run.status === 'running') await markPhase4Interrupted(context, runId)
  await startPhase4Run(context, runId)
  const resolved = await resolvePhase4Scope(context, run.request ?? {})
  if (!resolved.ok) return { ok: false, errors: resolved.errors }
  const result = await execute(context, resolved, run.request ?? {}, { commit: true, run: await getPhase4Run(context.root, runId) })
  return { ...result, resumed: true }
}

export { listPhase4Runs, reviewCandidate as reviewPhase4Candidate }
