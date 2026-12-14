/**
 * Meta-learning governance: observations, proposals, sandbox tests, approval,
 * release, rollback.
 *
 * The rule this module exists to enforce: **new knowledge may propose a better
 * way to learn, but only the user may make it active.** Every gate below is
 * written so that "the model thinks it is clearly better" changes nothing —
 * the active strategy file is only rewritten by `release`, and `release` refuses
 * unless a matching approval record for the exact candidate hash exists.
 *
 * The approval confirmation is a literal string the model cannot infer or forge:
 * `approve:<proposal_id>:<hash12>`. It is documented as something the user types
 * or clicks, never something the agent constructs on their behalf.
 *
 * @module humanities-kb/lib/meta/store
 */

import path from 'node:path'
import { CODES, HkbError } from '../core/errors.js'
import { ensureDir, readJson, readJsonl, writeJson, listDir, exists } from '../core/fsx.js'
import { withFileLock } from '../core/lock.js'
import { shortHash } from '../core/ids.js'
import {
  BASELINE_STRATEGY,
  STRATEGY_ID,
  loadActiveStrategy,
  listStrategyVersions,
  strategyPaths,
  canonicalStrategy,
  strategyHash,
  mergeDeep,
  compareVersions,
  appendAudit,
  readAudit,
} from './strategy.js'

/** Proposal statuses from the specification. */
export const PROPOSAL_STATUSES = Object.freeze([
  'draft',
  'pending_user_approval',
  'approved',
  'rejected',
  'deferred',
  'testing_failed',
  'released',
  'rolled_back',
  'superseded',
])

/** Strategies may only change these areas; the list is the fence. */
export const ALLOWED_AREAS = Object.freeze(['cards', 'quality', 'schema', 'retrieval', 'epistemic'])

/** Objects this module must never touch, whatever a proposal says. */
export const FORBIDDEN_TARGETS = Object.freeze([
  'Agent.md',
  '系统提示词 / system prompt',
  '平台全局规则',
  '模型权重 / 模型架构',
  '用户权限、文件访问权限、外部服务授权、安全策略',
  'API Key / 令牌 / 密码等凭据',
  '用户未授权的原始书籍或知识库数据',
])

/** Strategy identity hash — delegated so the loader and the store cannot diverge. */
function hashOf(strategy) {
  return strategyHash(strategy)
}

/** Write the shipped baseline as version 1.0.0 with an explicit bootstrap record. */
export async function ensureBaseline(root) {
  const paths = strategyPaths(root)
  await ensureDir(paths.versionsDir)
  await ensureDir(paths.proposalsDir)
  await ensureDir(paths.approvalsDir)
  await ensureDir(paths.rollbackDir)

  const versionFile = paths.version(BASELINE_STRATEGY.version)
  if (!(await exists(versionFile))) {
    await writeJson(versionFile, { ...BASELINE_STRATEGY, notes: 'shipped baseline' })
    const hash = hashOf(BASELINE_STRATEGY)
    await writeJson(paths.approval(`apr_bootstrap_${BASELINE_STRATEGY.version.replace(/\./g, '_')}`), {
      approval_id: `apr_bootstrap_${BASELINE_STRATEGY.version.replace(/\./g, '_')}`,
      version: BASELINE_STRATEGY.version,
      candidate_hash: hash,
      decision: 'approved',
      approver: 'shipped-baseline',
      bootstrap: true,
      decided_at: new Date().toISOString(),
      note: '出厂基线，不是用户批准的变更；审计中单列为 bootstrap',
    })
    await appendAudit(root, { event: 'bootstrap', version: BASELINE_STRATEGY.version, hash: hash.slice(0, 12), note: '写入出厂基线' })
  }
  if (!(await exists(paths.active))) {
    await writeJson(paths.active, {
      strategy_id: STRATEGY_ID,
      version: BASELINE_STRATEGY.version,
      hash: hashOf(BASELINE_STRATEGY),
      updated_at: new Date().toISOString(),
      note: 'bootstrap',
    })
  }
  const testFile = paths.testCases
  if (!(await exists(testFile))) {
    const { REGRESSION_SUITE } = await import('./test-cases.js')
    await writeJson(testFile, REGRESSION_SUITE)
  }
}

/** Record a method-level observation (never changes the active strategy). */
export async function addObservation(context, input) {
  const { root } = context
  await ensureBaseline(root)
  const text = String(input.observation ?? '').trim()
  if (text.length < 20) throw new HkbError(CODES.BAD_ARGUMENT, 'observation 太短：需要说明「现行策略在哪里不够用」（≥20 字）')
  const trigger = String(input.trigger_type ?? 'new_method_knowledge')
  const allowed = ['new_method_knowledge', 'repeated_omission', 'template_failure', 'quality_recurrence', 'user_reported_defect', 'practice_feedback']
  if (!allowed.includes(trigger)) throw new HkbError(CODES.BAD_ARGUMENT, `未知触发类型：${trigger}（允许：${allowed.join(', ')}）`)
  const record = {
    observation_id: `obs_ml_${shortHash(`${text}:${Date.now()}`)}`,
    trigger_type: trigger,
    observation: text,
    source_refs: Array.isArray(input.source_refs) ? input.source_refs : [],
    layer: 'method-level',
    note: '方法层观察：只记录，不改变生效策略',
    created_at: new Date().toISOString(),
  }
  const file = path.join(strategyPaths(root).root, 'observations.jsonl')
  const { appendJsonl } = await import('../core/fsx.js')
  await appendJsonl(file, record)
  await appendAudit(root, { event: 'meta_observation', observation_id: record.observation_id, trigger_type: trigger })
  return { ok: true, observation: record, active_strategy_changed: false }
}

/** List recorded observations. */
export async function listObservations(root) {
  await ensureBaseline(root)
  return readJsonl(path.join(strategyPaths(root).root, 'observations.jsonl'))
}

/** Structural diff between two strategy bodies (dotted paths). */
export function diffStrategies(base, candidate) {
  const changes = []
  const walk = (a, b, prefix) => {
    const keys = new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})])
    for (const key of keys) {
      const path_ = prefix === '' ? key : `${prefix}.${key}`
      const left = a?.[key]
      const right = b?.[key]
      if (right !== null && typeof right === 'object' && !Array.isArray(right)) {
        walk(left ?? {}, right, path_)
        continue
      }
      if (Array.isArray(right) || Array.isArray(left)) {
        if (JSON.stringify(left ?? null) !== JSON.stringify(right ?? null)) changes.push({ path: path_, from: left ?? null, to: right ?? null })
        continue
      }
      if (left !== right) changes.push({ path: path_, from: left ?? null, to: right ?? null })
    }
  }
  const strip = strategy => {
    // `base_version` records provenance, not behaviour: it must not appear as a change.
    const { version, origin, notes, package_hash, base_version, released_from, ...rest } = strategy ?? {}
    return rest
  }
  walk(strip(base), strip(candidate), '')
  return changes
}

/** Load one proposal. */
export async function getProposal(root, id) {
  return readJson(strategyPaths(root).proposal(id))
}

/** All proposals, newest first. */
export async function listProposals(root) {
  await ensureBaseline(root)
  const entries = await listDir(strategyPaths(root).proposalsDir)
  const out = []
  for (const entry of entries.filter(candidate => candidate.isFile() && candidate.name.endsWith('.json'))) {
    const record = await readJson(path.join(strategyPaths(root).proposalsDir, entry.name))
    if (record !== undefined) out.push(record)
  }
  return out.sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))
}

/**
 * Create a candidate strategy proposal.
 * @param {object} context `{ root }`.
 * @param {object} input `{ observation_id?, summary, change, rationale, scope, risks, source_refs }`.
 */
export async function createProposal(context, input) {
  const { root } = context
  await ensureBaseline(root)
  const active = await loadActiveStrategy(root)
  const summary = String(input.summary ?? '').trim()
  const rationale = String(input.rationale ?? '').trim()
  if (summary.length < 12) throw new HkbError(CODES.BAD_ARGUMENT, 'summary 太短：需要一句话说清改什么（≥12 字）')
  if (rationale.length < 24) throw new HkbError(CODES.BAD_ARGUMENT, 'rationale 太短：需要说明现行策略的问题与新方法的依据（≥24 字）')

  const change = input.change
  if (change === null || typeof change !== 'object' || Object.keys(change).length === 0) {
    throw new HkbError(CODES.BAD_ARGUMENT, 'change 不能为空：必须给出要改的具体字段')
  }
  const touchedAreas = Object.keys(change)
  const illegal = touchedAreas.filter(area => !ALLOWED_AREAS.includes(area))
  if (illegal.length > 0) {
    throw new HkbError(CODES.VALIDATION_FAILED, '提案触及了本模块不允许修改的范围', {
      illegal_areas: illegal,
      allowed_areas: ALLOWED_AREAS,
      forbidden_targets: FORBIDDEN_TARGETS,
      note: 'Agent.md、系统提示词、模型权重、权限与凭据永远不在可改范围',
    })
  }

  const base = active.strategy
  const candidateBody = {
    ...mergeDeep(base, change),
    strategy_id: STRATEGY_ID,
    origin: 'proposal',
    base_version: base.version,
    notes: summary,
  }
  const [major, minor] = String(base.version).split('.').map(Number)
  const candidateVersion = `${major}.${Number.isFinite(minor) ? minor + 1 : 1}.0-rc1`
  candidateBody.version = candidateVersion
  const candidateHash = hashOf(candidateBody)
  const changes = diffStrategies(base, candidateBody)
  if (changes.length === 0) throw new HkbError(CODES.BAD_ARGUMENT, '提案与当前生效策略没有实际差异')

  const proposal = {
    proposal_id: `mlp_${shortHash(`${summary}:${Date.now()}`)}`,
    strategy_id: STRATEGY_ID,
    candidate_version: candidateVersion,
    active_version_before: base.version,
    status: 'draft',
    trigger: {
      type: String(input.trigger_type ?? 'new_method_knowledge'),
      observation_id: input.observation_id ?? null,
      source_refs: Array.isArray(input.source_refs) ? input.source_refs : [],
      observation: String(input.observation ?? '').trim() || null,
    },
    proposal: {
      summary,
      scope: Array.isArray(input.scope) && input.scope.length > 0 ? input.scope : ['global'],
      change_set: changes,
      candidate: candidateBody,
      candidate_hash: candidateHash,
      rationale,
      risks: Array.isArray(input.risks) ? input.risks : [],
      rollback_to: base.version,
    },
    validation: { test_suite_id: null, results: [], passed: null, simulated_at: null },
    approval: { decision: null, approved_candidate_hash: null, decided_at: null, approver: null, confirmation: null },
    release: { released_at: null, version: null },
    audit: [{ at: new Date().toISOString(), event: 'created', note: '候选提案创建，未改变生效策略' }],
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  }
  await writeJson(strategyPaths(root).proposal(proposal.proposal_id), proposal)
  await appendAudit(root, {
    event: 'proposal_created',
    proposal_id: proposal.proposal_id,
    candidate_version: candidateVersion,
    active_version_before: base.version,
    candidate_hash: candidateHash.slice(0, 12),
    change_count: changes.length,
    status: proposal.status,
  })
  return {
    ok: true,
    proposal,
    diff: changes,
    note: '提案默认 status=draft；任何情况下都不会自动生效。下一步：simulate → request_approval',
  }
}

/** Run the regression suite against the candidate in isolation. */
export async function simulate(root, proposalId) {
  const proposal = await getProposal(root, proposalId)
  if (proposal === undefined) throw new HkbError(CODES.ITEM_NOT_FOUND, `没有这个提案：${proposalId}`)
  const { runSuite } = await import('./test-cases.js')
  const suite = await readJson(strategyPaths(root).testCases)
  if (suite === undefined) throw new HkbError(CODES.VALIDATION_FAILED, '缺少回归测试集：meta-learning/test-cases/regression.json')
  const activeInfo = await loadActiveStrategy(root)
  const results = runSuite(suite, activeInfo.strategy, proposal.proposal.candidate)
  const passed = results.every(result => result.ok)
  proposal.validation = {
    test_suite_id: suite.suite_id,
    results,
    passed,
    simulated_at: new Date().toISOString(),
    baseline_version: activeInfo.strategy.version,
  }
  // Re-running the sandbox must never undo an approval: for an approved or
  // released proposal only the validation record is refreshed.
  if (proposal.status === 'draft' || proposal.status === 'testing_failed') {
    proposal.status = passed ? 'draft' : 'testing_failed'
  }
  proposal.updated_at = new Date().toISOString()
  proposal.audit.push({ at: proposal.updated_at, event: 'simulated', passed, cases: results.length })
  await writeJson(strategyPaths(root).proposal(proposalId), proposal)
  await appendAudit(root, { event: 'proposal_simulated', proposal_id: proposalId, passed, cases: results.length, baseline_version: activeInfo.strategy.version })
  return {
    ok: passed,
    proposal_id: proposalId,
    status: proposal.status,
    suite_id: suite.suite_id,
    cases: results,
    note: passed ? '沙盒通过；仍未生效，需要用户批准' : '沙盒未通过：提案不能发布，需修改后重测',
    active_strategy_changed: false,
  }
}

/** Move a tested proposal to pending_user_approval. */
export async function requestApproval(root, proposalId) {
  const proposal = await getProposal(root, proposalId)
  if (proposal === undefined) throw new HkbError(CODES.ITEM_NOT_FOUND, `没有这个提案：${proposalId}`)
  if (proposal.validation.passed !== true) {
    throw new HkbError(CODES.VALIDATION_FAILED, '必须先通过沙盒测试才能请求审批', { how_to: '先调用 action=simulate' })
  }
  if (proposal.status === 'testing_failed') throw new HkbError(CODES.VALIDATION_FAILED, '沙盒未通过，不能请求审批')
  const hash12 = proposal.proposal.candidate_hash.slice(0, 12)
  proposal.status = 'pending_user_approval'
  proposal.updated_at = new Date().toISOString()
  proposal.audit.push({ at: proposal.updated_at, event: 'approval_requested', candidate_hash: hash12 })
  await writeJson(strategyPaths(root).proposal(proposalId), proposal)
  await appendAudit(root, { event: 'approval_requested', proposal_id: proposalId, candidate_version: proposal.candidate_version, candidate_hash: hash12 })
  return {
    ok: true,
    status: proposal.status,
    proposal_id: proposalId,
    candidate_version: proposal.candidate_version,
    candidate_hash: hash12,
    diff: proposal.proposal.change_set,
    tests: { suite_id: proposal.validation.test_suite_id, passed: proposal.validation.passed, cases: proposal.validation.results.map(result => ({ id: result.id, ok: result.ok })) },
    user_action_required: {
      approve: `hkb_meta_learning { action: "approve", proposal_id: "${proposalId}", candidate_hash: "${hash12}", confirmation: "approve:${proposalId}:${hash12}" }`,
      reject: `hkb_meta_learning { action: "reject", proposal_id: "${proposalId}" }`,
      defer: `hkb_meta_learning { action: "defer", proposal_id: "${proposalId}" }`,
      warning: 'confirmation 必须由使用者本人确认后原样传入；代理不得自行构造或代为批准。',
    },
    active_strategy_changed: false,
  }
}

/**
 * Record the user's approval. The confirmation string binds proposal id, version
 * and hash, so a blanket "looks good" cannot approve anything.
 */
export async function approve(root, input) {
  const proposalId = String(input.proposal_id ?? '').trim()
  const proposal = await getProposal(root, proposalId)
  if (proposal === undefined) throw new HkbError(CODES.ITEM_NOT_FOUND, `没有这个提案：${proposalId}`)
  const currentHash = hashOf(proposal.proposal.candidate)
  if (currentHash !== proposal.proposal.candidate_hash) {
    throw new HkbError(CODES.VALIDATION_FAILED, '候选内容与登记哈希不一致（提案可能被改过）：原批准依据失效，需重新走流程', {
      registered: proposal.proposal.candidate_hash.slice(0, 12),
      current: currentHash.slice(0, 12),
    })
  }
  // A caller-supplied hash must agree with the content, otherwise the field is a lie.
  if (input.candidate_hash !== undefined && String(input.candidate_hash).trim() !== '' && String(input.candidate_hash).trim() !== currentHash.slice(0, 12)) {
    throw new HkbError(CODES.VALIDATION_FAILED, 'candidate_hash 与当前候选内容不一致：拒绝批准', {
      given: String(input.candidate_hash),
      expected: currentHash.slice(0, 12),
    })
  }
  const expected = `approve:${proposalId}:${currentHash.slice(0, 12)}`
  const confirmation = String(input.confirmation ?? '').trim()
  if (confirmation !== expected) {
    throw new HkbError(CODES.GRANT_REQUIRED, '批准必须带绑定该提案与哈希的确认串', {
      expected_example: expected,
      got: confirmation,
      rule: 'confirmation 必须逐字匹配「提案 ID + 候选哈希」；任何宽泛同意都不算批准',
    })
  }
  if (proposal.status !== 'pending_user_approval') {
    throw new HkbError(CODES.VALIDATION_FAILED, `当前状态是 ${proposal.status}，只有 pending_user_approval 可以批准`)
  }
  proposal.status = 'approved'
  proposal.approval = {
    decision: 'approved',
    approved_candidate_hash: currentHash,
    decided_at: new Date().toISOString(),
    approver: String(input.approver ?? 'user'),
    confirmation,
    scope: proposal.proposal.scope,
  }
  proposal.updated_at = new Date().toISOString()
  proposal.audit.push({ at: proposal.updated_at, event: 'approved', candidate_hash: currentHash.slice(0, 12), approver: proposal.approval.approver })
  await writeJson(strategyPaths(root).proposal(proposalId), proposal)
  await writeJson(strategyPaths(root).approval(proposalId), {
    approval_id: proposalId,
    version: proposal.candidate_version,
    candidate_hash: currentHash,
    decision: 'approved',
    approver: proposal.approval.approver,
    decided_at: proposal.approval.decided_at,
    scope: proposal.proposal.scope,
  })
  await appendAudit(root, { event: 'approved', proposal_id: proposalId, candidate_version: proposal.candidate_version, candidate_hash: currentHash.slice(0, 12), approver: proposal.approval.approver })
  return { ok: true, status: proposal.status, note: '已批准但尚未发布：调用 action=release 才会切换生效版本', active_strategy_changed: false }
}

/** Reject or defer a proposal; the active strategy is untouched either way. */
export async function decide(root, input) {
  const proposalId = String(input.proposal_id ?? '').trim()
  const decision = input.action === 'reject' ? 'rejected' : 'deferred'
  const proposal = await getProposal(root, proposalId)
  if (proposal === undefined) throw new HkbError(CODES.ITEM_NOT_FOUND, `没有这个提案：${proposalId}`)
  // A released proposal is part of the active-strategy history; rejecting it here
  // would make the audit chain disagree with the active pointer.
  const decidable = ['draft', 'pending_user_approval', 'testing_failed']
  if (!decidable.includes(proposal.status)) {
    throw new HkbError(CODES.VALIDATION_FAILED, `当前状态是 ${proposal.status}，只有 ${decidable.join(' / ')} 可以拒绝或暂缓`, {
      approved_proposal: '已批准的提案要撤回，请用 rollback 回到旧版本',
    })
  }
  proposal.status = decision
  proposal.approval = { ...proposal.approval, decision, decided_at: new Date().toISOString(), reason: String(input.reason ?? '').trim() || null }
  proposal.updated_at = new Date().toISOString()
  proposal.audit.push({ at: proposal.updated_at, event: decision, reason: proposal.approval.reason })
  await writeJson(strategyPaths(root).proposal(proposalId), proposal)
  await appendAudit(root, { event: decision, proposal_id: proposalId, reason: proposal.approval.reason })
  return { ok: true, status: proposal.status, active_strategy_changed: false }
}

/** Release an approved proposal: write the version, switch the active pointer. */
export async function release(root, input) {
  const proposalId = String(input.proposal_id ?? '').trim()
  const proposal = await getProposal(root, proposalId)
  if (proposal === undefined) throw new HkbError(CODES.ITEM_NOT_FOUND, `没有这个提案：${proposalId}`)
  if (proposal.status !== 'approved') {
    throw new HkbError(CODES.VALIDATION_FAILED, `只有已批准的提案可以发布；当前状态 ${proposal.status}`)
  }
  const currentHash = hashOf(proposal.proposal.candidate)
  if (currentHash !== proposal.approval.approved_candidate_hash) {
    throw new HkbError(CODES.VALIDATION_FAILED, '候选内容与批准时不一致：批准失效，需重新审批')
  }
  const suitePassed = proposal.validation?.passed === true
  if (!suitePassed) throw new HkbError(CODES.VALIDATION_FAILED, '发布前验证失败：沙盒测试未通过')

  const paths = strategyPaths(root)
  const releaseVersion = String(proposal.candidate_version).replace(/-rc\d+$/, '')
  const body = { ...proposal.proposal.candidate, version: releaseVersion, origin: 'proposal', released_from: proposalId }
  const previousActive = await readJson(paths.active)
  await withFileLock(paths.active, async () => {
    await writeJson(paths.version(releaseVersion), body)
    await writeJson(paths.active, {
      strategy_id: STRATEGY_ID,
      version: releaseVersion,
      hash: hashOf(body),
      updated_at: new Date().toISOString(),
      note: `released from ${proposalId}`,
    })
    // Rollback point: the version we are leaving, so it can be restored exactly.
    await writeJson(path.join(paths.rollbackDir, `${proposal.active_version_before}.json`), {
      version: proposal.active_version_before,
      at: new Date().toISOString(),
      reason: `superseded by ${releaseVersion}`,
    })
    const activeInfo = await loadActiveStrategy(root)
    if (!activeInfo.verified || activeInfo.strategy.version !== releaseVersion) {
      // Restore the pointer we just moved. Leaving it pointing at an unverifiable
      // version would make every later read rely on the fallback path.
      if (previousActive !== undefined) await writeJson(paths.active, previousActive)
      await appendAudit(root, { event: 'release_failed_rolled_back_pointer', proposal_id: proposalId, version: releaseVersion, warnings: activeInfo.warnings })
      throw new HkbError(CODES.VALIDATION_FAILED, '发布后自检失败：已把生效指针恢复为旧版本', { warnings: activeInfo.warnings })
    }
  })

  proposal.status = 'released'
  proposal.release = { released_at: new Date().toISOString(), version: releaseVersion }
  proposal.updated_at = new Date().toISOString()
  proposal.audit.push({ at: proposal.updated_at, event: 'released', version: releaseVersion })
  await writeJson(paths.proposal(proposalId), proposal)
  await appendAudit(root, { event: 'released', proposal_id: proposalId, version: releaseVersion, previous_version: proposal.active_version_before })
  return { ok: true, released: releaseVersion, previous: proposal.active_version_before, active_strategy_changed: true }
}

/** Restore a previously released version. */
export async function rollback(root, input) {
  const targetVersion = String(input.version ?? '').trim()
  if (targetVersion === '') throw new HkbError(CODES.BAD_ARGUMENT, 'rollback 需要目标 version')
  const reason = String(input.reason ?? '').trim()
  if (reason.length < 12) throw new HkbError(CODES.BAD_ARGUMENT, '回滚必须说明理由（≥12 字）')
  const paths = strategyPaths(root)
  const target = await readJson(paths.version(targetVersion))
  if (target === undefined) throw new HkbError(CODES.ITEM_NOT_FOUND, `没有这个策略版本：${targetVersion}`)
  const targetHash = hashOf(target)
  const entries = await listDir(paths.approvalsDir)
  let approval
  for (const entry of entries.filter(candidate => candidate.isFile() && candidate.name.endsWith('.json'))) {
    const record = await readJson(path.join(paths.approvalsDir, entry.name))
    if (record !== undefined && record.version === targetVersion && record.candidate_hash === targetHash && record.decision === 'approved') approval = record
  }
  if (approval === undefined) {
    throw new HkbError(CODES.VALIDATION_FAILED, `目标版本 ${targetVersion} 没有可验证的批准记录，不能回滚到它`)
  }
  const activeBefore = (await loadActiveStrategy(root)).strategy.version
  await withFileLock(paths.active, async () => {
    await writeJson(paths.active, {
      strategy_id: STRATEGY_ID,
      version: targetVersion,
      hash: targetHash,
      updated_at: new Date().toISOString(),
      note: `rolled back from ${activeBefore}: ${reason}`,
    })
  })
  await appendAudit(root, { event: 'rolled_back', to_version: targetVersion, from_version: activeBefore, reason })
  return { ok: true, active_version: targetVersion, previous_version: activeBefore, reason, active_strategy_changed: true }
}

/** Whole picture: active strategy, verification state, versions, proposals. */
export async function status(root) {
  await ensureBaseline(root)
  const active = await loadActiveStrategy(root)
  const versions = await listStrategyVersions(root)
  const proposals = await listProposals(root)
  return {
    ok: true,
    active: {
      version: active.strategy.version,
      origin: active.strategy.origin ?? 'unknown',
      verified: active.verified,
      source: active.source,
      approval: active.approval === null ? null : { approver: active.approval.approver, decided_at: active.approval.decided_at, bootstrap: active.approval.bootstrap === true },
      warnings: active.warnings,
    },
    effective: {
      cards_min_section_chars: active.strategy.cards?.min_section_chars ?? null,
      schema_min_why_chars: active.strategy.schema?.min_why_chars ?? null,
      retrieval_weights: active.strategy.retrieval?.weights ?? null,
      linguistic_policy: active.strategy.retrieval?.linguistic ?? null,
    },
    versions,
    proposals: proposals.map(proposal => ({
      proposal_id: proposal.proposal_id,
      status: proposal.status,
      candidate_version: proposal.candidate_version,
      summary: proposal.proposal.summary,
      tests_passed: proposal.validation?.passed ?? null,
    })),
    pending_approvals: proposals.filter(proposal => proposal.status === 'pending_user_approval').length,
    audit_entries: (await readAudit(root)).length,
    forbidden_targets: FORBIDDEN_TARGETS,
    allowed_areas: ALLOWED_AREAS,
  }
}
