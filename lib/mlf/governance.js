/**
 * MLF governance: candidate → experiment → test → pending approval → active.
 *
 * The one rule this module exists to enforce: **an agent may propose, the human
 * approves.** There is no code path from an agent action to `active`. Every
 * activation and rollback requires `actor === 'human'`, every approval is bound to
 * the candidate's content hash, and a changed candidate invalidates the old approval
 * because the loader compares hashes rather than trusting a status field.
 *
 * The legacy `lib/meta/store.js` governance is untouched: it keeps owning the five
 * strategy areas, and both approval kinds are shown side by side in the panel while
 * remaining different domain objects.
 *
 * @module humanities-kb/lib/mlf/governance
 */

import { createHash } from 'node:crypto'
import { CODES, fail } from '../core/errors.js'
import { readJson, listDir } from '../core/fsx.js'
import {
  DECISIONS,
  STATES,
  TERMINAL_STATES,
} from './records.js'
import {
  normalizeApproval,
  normalizeCapability,
  normalizeEvaluation,
  normalizeExperiment,
  normalizeMethod,
  normalizeProposal,
  normalizeSource,
  recordHash,
  stableId,
  transitionError,
  validateCapability,
  validateMethod,
} from './records.js'
import { baselinePackage, bundleHash } from './builtin.js'
import {
  appendActivationHistory,
  appendAudit,
  ensureMlf,
  listMethodIds,
  mlfLayout,
  mlfPath,
  readActivationHistory,
  readActivePointer,
  readMlfJson,
  readRecords,
  writeActivePointer,
  writeDerivedJson,
  writeMlfJson,
  withMlfWriteLock,
} from './store.js'
import { NLCF_VERSION } from '../nlcf/version.js'
import { closeLedger, experimentInScope, normalizeScope, validateExperimentScope } from './experiment-ledger.js'

/** Kind → directory prefix used by the store. */
const KIND_DIR = Object.freeze({ method: 'methods', capability: 'capabilities' })

/** State directory for a candidate that is not yet active. */
const STATE_DIR = Object.freeze({
  candidate: 'candidates',
  experimental: 'experimental',
  tested: 'tested',
  pending_approval: 'candidates',
  active: 'active',
  rejected: 'deprecated',
  deprecated: 'deprecated',
})

/** Id field for one kind. */
function idOf(kind, record) {
  return kind === 'method' ? String(record?.method_id ?? '') : String(record?.capability_id ?? '')
}

/** Normalize depending on kind. */
function normalizeFor(kind, raw) {
  return kind === 'method' ? normalizeMethod(raw) : normalizeCapability(raw)
}

/** Validate depending on kind. */
function validateFor(kind, record) {
  return kind === 'method' ? validateMethod(record) : validateCapability(record)
}

/**
 * Find an approval record that binds one content hash.
 *
 * Matching is by hash **and** by `decided_by === 'human'`: an agent-written
 * `decision: approved` file is ignored, because the taskbook's whole governance
 * model collapses if a background process can mint its own approval.
 */
export async function findApprovalFor(root, contentHash, kind) {
  const dir = mlfLayout(root).approvalsDir
  const entries = await listDir(dir)
  for (const entry of entries.filter(candidate => candidate.isFile() && candidate.name.endsWith('.json'))) {
    const record = await readJson(mlfPath(root, 'approvals', entry.name))
    if (record === undefined) continue
    if (record.decision !== 'approved') continue
    if (record.decided_by !== 'human') continue
    if (kind !== undefined && record.kind !== kind) continue
    if (record.candidate_hash === contentHash) return record
  }
  return undefined
}

/** Load one active record, verifying its stored hash against its content. */
async function readVerifiedRecord(root, kind, entry, fallback = undefined) {
  const id = kind === 'method' ? entry.method_id : entry.capability_id
  const status = kind === 'method' ? 'active' : 'active'
  const problems = []
  const direct = await readMlfJson(root, KIND_DIR[kind], status, `${id}.json`).catch(error => {
    problems.push(`读取 ${KIND_DIR[kind]}/active/${id}.json 失败：${String(error?.message ?? error).slice(0, 120)}`)
    return undefined
  })
  const versioned = direct === undefined
    ? await readMlfJson(root, KIND_DIR[kind], 'versions', id, `v${entry.version}.json`).catch(error => {
      problems.push(`读取 ${KIND_DIR[kind]}/versions/${id}/v${entry.version}.json 失败：${String(error?.message ?? error).slice(0, 120)}`)
      return undefined
    })
    : undefined
  // The shipped baseline is code, not a file: a fresh (or never-migrated) library has
  // no `methods/active/*.json` for it, and that is normal, not a missing record.
  const record = direct ?? versioned ?? fallback?.record
  if (record === undefined) return { error: `找不到 ${kind} ${id}@${entry.version} 的记录文件${problems.length > 0 ? `（${problems.join('；')}）` : ''}` }
  const actual = recordHash(record)
  if (actual !== record.content_hash) return { error: `${kind} ${id}@${entry.version} 的内容哈希与记录不一致（文件被改动？）` }
  if (entry.content_hash !== undefined && record.content_hash !== entry.content_hash) {
    return { error: `${kind} ${id}@${entry.version} 与 Active 指针登记的哈希不一致` }
  }
  // A broken file that fell back to another copy is still an event worth surfacing: a
  // silently repaired load would hide corruption.
  return { record, note: problems.length > 0 && direct === undefined && versioned === undefined ? `${kind} ${id}：${problems.join('；')}（已回退到其它可验证副本）` : null }
}

/**
 * Load the Active method/capability set a Worker may use.
 *
 * Never throws: a damaged MLF must degrade to the shipped baseline and say so, not
 * take knowledge learning down with it (§35 fault isolation).
 *
 * @param {string} root knowledge-base root.
 * @param {object} [options] `{ allowExperimental }`.
 * @returns {Promise<{methods: Array<object>, capabilities: Array<object>, versions: object, experimental: Array<object>, warnings: string[], origin: string}>}
 */
export async function loadActiveMlf(root, options = {}) {
  const baseline = baselinePackage()
  const warnings = []
  let pointer
  try {
    pointer = await readActivePointer(root)
  } catch (error) {
    warnings.push(`Active 指针不可读：${String(error?.message ?? error)}；回退到随代码发布的基础方法包`)
  }
  if (pointer === undefined || pointer === null) {
    return {
      methods: baseline.methods,
      capabilities: baseline.capabilities,
      experimental: [],
      versions: {
        methods: baseline.versions.methods,
        capabilities: baseline.versions.capabilities,
        nlcf: { version: NLCF_VERSION, hash: null, origin: 'baseline' },
      },
      warnings: [...warnings, pointer === null ? 'Active 指针为空，回退到基础方法包' : 'MLF 尚未初始化（新库或 1.0 旧库），使用随代码发布的基础方法包'],
      origin: 'baseline_fallback',
    }
  }

  const methods = []
  const capabilities = []
  const baselineMethodIndex = new Map(baseline.methods.map(method => [`${method.method_id}@${method.version}`, { record: method }]))
  const baselineCapabilityIndex = new Map(baseline.capabilities.map(capability => [`${capability.capability_id}@${capability.version}`, { record: capability }]))
  const entries = Array.isArray(pointer.methods?.entries) ? pointer.methods.entries : []
  for (const entry of entries) {
    const loaded = await readVerifiedRecord(root, 'method', entry, baselineMethodIndex.get(`${entry.method_id}@${entry.version}`))
    if (loaded.error !== undefined) {
      warnings.push(loaded.error)
      continue
    }
    if (typeof loaded.note === 'string' && loaded.note !== '') warnings.push(loaded.note)
    const record = loaded.record
    if (record.status !== 'active') {
      warnings.push(`方法 ${record.method_id} 状态为 ${record.status}，不作为正式方法加载`)
      continue
    }
    // The shipped baseline is code, reviewed with the release; anything the agent
    // proposed must carry a human approval bound to this exact content hash.
    if (record.origin !== 'shipped_baseline') {
      const approval = await findApprovalFor(root, record.content_hash, 'method')
      if (approval === undefined) {
        warnings.push(`方法 ${record.method_id}@${record.version} 没有可校验的人类批准，拒绝加载`)
        continue
      }
    }
    methods.push(record)
  }
  const capabilityEntries = Array.isArray(pointer.capabilities?.entries) ? pointer.capabilities.entries : []
  for (const entry of capabilityEntries) {
    const loaded = await readVerifiedRecord(root, 'capability', entry, baselineCapabilityIndex.get(`${entry.capability_id}@${entry.version}`))
    if (loaded.error !== undefined) {
      warnings.push(loaded.error)
      continue
    }
    if (typeof loaded.note === 'string' && loaded.note !== '') warnings.push(loaded.note)
    const record = loaded.record
    if (record.status !== 'active') {
      warnings.push(`能力 ${record.capability_id} 状态为 ${record.status}，不作为正式能力加载`)
      continue
    }
    if (record.origin !== 'shipped_baseline' && record.base !== true) {
      const approval = await findApprovalFor(root, record.content_hash, 'capability')
      if (approval === undefined) {
        warnings.push(`能力 ${record.capability_id}@${record.version} 没有可校验的人类批准，拒绝加载`)
        continue
      }
    }
    capabilities.push(record)
  }
  // The six base capabilities are code-level: an approved capability bundle must not
  // be able to remove natural-language comprehension from the operating system.
  for (const base of baseline.capabilities) {
    if (!capabilities.some(capability => capability.capability_id === base.capability_id)) capabilities.push(base)
  }
  // A bundle that lost every method would leave NLCF with nothing to execute: fall
  // back to the baseline rather than silently running empty.
  if (methods.length === 0) {
    warnings.push('Active 方法包为空或全部校验失败，回退到基础方法包')
    methods.push(...baseline.methods)
  }

  const experimental = options.allowExperimental === true ? await loadExperimental(root) : []
  const methodsVersion = pointer.methods?.version ?? baseline.versions.methods.version
  const capabilitiesVersion = pointer.capabilities?.version ?? baseline.versions.capabilities.version
  return {
    methods,
    capabilities,
    experimental,
    versions: {
      methods: {
        version: methodsVersion,
        hash: pointer.methods?.hash ?? bundleHash(methods),
        origin: pointer.methods?.origin ?? 'baseline',
        entries: entries.length,
      },
      capabilities: {
        version: capabilitiesVersion,
        hash: pointer.capabilities?.hash ?? bundleHash(capabilities),
        origin: pointer.capabilities?.origin ?? 'baseline',
        entries: capabilityEntries.length,
      },
      nlcf: {
        version: pointer.nlcf?.version ?? NLCF_VERSION,
        hash: pointer.nlcf?.hash ?? null,
        origin: pointer.nlcf?.version ? 'approved' : 'baseline',
      },
      general_protocol: pointer.general_protocol ?? { version: null, hash: null },
    },
    warnings,
    origin: 'active',
  }
}

/** Experimental methods, always returned with their scope so a caller can filter. */
async function loadExperimental(root) {
  const { records } = await readRecords(mlfPath(root, 'methods', 'experimental'))
  return records
    .map(entry => entry.record)
    .filter(record => record.status === 'experimental' && record.archived_at === undefined)
}

/**
 * Filter experimental methods down to the exact scope the current task is allowed
 * to use. Outside the scope, the formal method set is unchanged.
 *
 * Semantics (§3.2): AND across declared dimensions, OR within one dimension. A
 * dimension that is not declared does not constrain; an empty array is normalized to
 * "not declared", never to "match anything". `max_chapters` is enforced by the usage
 * ledger at reservation time, not here (this function is synchronous and pure).
 */
export function experimentalForTask(experimental, target) {
  const out = []
  for (const method of experimental ?? []) {
    const experiment = method.experiment ?? null
    if (experiment === null || experiment.status !== 'running') continue
    if (experimentInScope(experiment, target)) out.push(method)
  }
  return out
}

/** Read one proposal. An invalid id throws; a missing file returns undefined. */
export async function readProposal(root, proposalId) {
  return readMlfJson(root, 'proposals', `${proposalId}.json`)
}

/** List proposals, newest first, optionally filtered by status. */
export async function listProposals(root, options = {}) {
  const { records, problems } = await readRecords(mlfLayout(root).proposalsDir)
  const wanted = options.status ?? null
  const proposals = records
    .map(entry => entry.record)
    .filter(proposal => wanted === null || proposal.status === wanted)
    .sort((left, right) => String(right.submitted_at ?? '').localeCompare(String(left.submitted_at ?? '')))
  return { proposals, problems }
}

/**
 * Verify that a method's theory sources really exist in this library.
 *
 * A method may say "this theorist's account of X grounds the step" only if there is a
 * book/chapter/card to point at. Missing material must be declared with
 * `source_missing: true` — the taskbook explicitly prefers a labelled gap over an
 * invented citation (§13.1).
 *
 * @param {object} index open index (may be undefined when called without a library).
 * @param {Array<object>} sources normalized theory sources.
 * @returns {string[]} problems (empty when every source is traceable).
 */
export function verifyTheorySources(index, sources) {
  const problems = []
  if (index === undefined || index === null) return problems
  for (const [at, source] of (sources ?? []).entries()) {
    if (source?.source_missing === true) continue
    const anchors = []
    if (source?.book_id) anchors.push(index.getBook?.(source.book_id) !== undefined)
    if (source?.card_id) anchors.push(index.getItem?.(source.card_id) !== undefined)
    if (source?.chapter_id) {
      const inBook = source.book_id !== null && source.book_id !== undefined && index.listChapters?.(source.book_id)?.some(chapter => chapter.chapter_id === source.chapter_id) === true
      anchors.push(inBook || index.getItem?.(source.chapter_id) !== undefined)
    }
    if (anchors.length === 0) {
      problems.push(`theory_sources[${at}] 没有任何可在库内定位的锚点（可声明 source_missing 表示待补充）`)
    } else if (anchors.every(ok => ok !== true)) {
      problems.push(`theory_sources[${at}] 的 book/chapter/card 锚点在库内都找不到：不得引用不存在的来源`)
    }
  }
  return [...new Set(problems)]
}

/**
 * Submit a method or capability for human approval.
 *
 * The candidate record and the proposal are both written; the candidate is stored
 * under `methods/candidates/` (or capabilities) and is **not** loadable by a Worker.
 *
 * @param {string} root knowledge-base root.
 * @param {object} input `{ kind, content, testReport, risk, diffSummary, rollbackTarget, note, index }`.
 * @returns {Promise<object>} `{ ok, proposal, candidateFile, errors }`.
 */
export async function submitProposal(root, input = {}) {
  await ensureMlf(root)
  const kind = input.kind === 'capability' ? 'capability' : 'method'
  const candidate = normalizeFor(kind, input.content ?? {})
  const errors = validateFor(kind, candidate)
  if (kind === 'method' && errors.length === 0) errors.push(...verifyTheorySources(input.index, candidate.theory_sources))
  if (errors.length > 0) return { ok: false, errors, candidate }
  const now = new Date().toISOString()
  const contentHash = recordHash(candidate)
  const targetId = idOf(kind, candidate)
  const content = { ...candidate, content_hash: contentHash }
  const proposal = normalizeProposal({
    kind,
    target_id: targetId,
    to_version: candidate.version,
    title: candidate.name,
    status: 'pending_approval',
    content,
    content_hash: contentHash,
    source_refs: (candidate.theory_sources ?? []).map(normalizeSource),
    diff_summary: input.diffSummary ?? [],
    test_report: input.testReport ?? null,
    risk: input.risk ?? '',
    rollback_target: input.rollbackTarget ?? null,
    note: input.note ?? '',
  })
  const existing = await readProposal(root, proposal.proposal_id)
  if (existing !== undefined && existing.status === 'approved') {
    return { ok: false, errors: [`同一内容哈希的提案 ${proposal.proposal_id} 已被批准；内容未变化时无需重复提交`], proposal: existing }
  }
  const candidateFile = await writeMlfJson(root, [KIND_DIR[kind], 'candidates', `${targetId}.json`], { ...candidate, status: 'candidate', proposal_id: proposal.proposal_id, updated_at: now })
  await writeMlfJson(root, ['proposals', `${proposal.proposal_id}.json`], proposal)
  await appendAudit(root, 'proposal_submitted', {
    proposal_id: proposal.proposal_id,
    kind,
    target_id: targetId,
    to_version: candidate.version,
    content_hash: contentHash,
  })
  return { ok: true, proposal, candidate, candidateFile, errors: [] }
}

/**
 * Move a candidate along the non-active states (candidate → experimental → tested →
 * pending_approval). Never moves anything to `active`: that is `decideProposal`'s job
 * and it requires a human.
 */
export async function advanceCandidate(root, input = {}) {
  const kind = input.kind === 'capability' ? 'capability' : 'method'
  const toState = String(input.toState ?? '')
  if (toState === 'active') fail(CODES.GRANT_REQUIRED, 'Agent 不能把候选方法置为 active：只有人类在审批面板中的明确操作可以发布')
  const dirs = KIND_DIR[kind]
  const fromDirs = ['candidates', 'experimental', 'tested']
  let record
  let fromState
  let fromDir
  for (const dir of fromDirs) {
    const candidate = await readMlfJson(root, dirs, dir, `${input.targetId}.json`).catch(() => undefined)
    // An archived copy stays for history but must not shadow the live record.
    if (candidate !== undefined && candidate.archived_at === undefined) {
      record = candidate
      fromState = candidate.status ?? 'candidate'
      fromDir = dir
      break
    }
  }
  if (record === undefined) return { ok: false, errors: [`找不到候选 ${kind} ${input.targetId}`] }
  const problem = transitionError(fromState, toState)
  if (problem !== null) return { ok: false, errors: [problem] }
  const next = { ...record, status: toState, updated_at: new Date().toISOString() }
  const targetDir = STATE_DIR[toState] ?? 'candidates'
  await writeMlfJson(root, [dirs, targetDir, `${input.targetId}.json`], next)
  if (fromDir !== targetDir) await writeMlfJson(root, [dirs, fromDir, `${input.targetId}.json`], { ...record, archived_to: targetDir, archived_at: new Date().toISOString() })
  // Keep the proposal's status in step so the panel shows the truth.
  if (typeof record.proposal_id === 'string' && record.proposal_id !== '') {
    const proposal = await readProposal(root, record.proposal_id)
    if (proposal !== undefined && proposal.status !== 'approved') {
      await writeMlfJson(root, ['proposals', `${record.proposal_id}.json`], { ...proposal, status: toState === 'pending_approval' ? 'pending_approval' : proposal.status })
    }
  }
  await appendAudit(root, 'candidate_advanced', { kind, target_id: input.targetId, from: fromState, to: toState, note: input.note ?? '' })
  return { ok: true, record: next, from: fromState, to: toState }
}

/** Recompute and compare the stored candidate hash. */
function proposalHashProblem(proposal) {
  const content = proposal?.content ?? {}
  const actual = recordHash(content)
  const declared = String(proposal?.content_hash ?? '')
  if (actual !== declared) return `提案内容已变化：登记哈希 ${declared.slice(0, 12)}…，当前内容哈希 ${actual.slice(0, 12)}…；原批准不适用`
  if (content.content_hash !== undefined && content.content_hash !== declared) {
    return `提案内容内嵌哈希与登记哈希不一致（${String(content.content_hash).slice(0, 12)}… vs ${declared.slice(0, 12)}…）`
  }
  return null
}

/**
 * Record a human decision and, when approved, activate the candidate.
 *
 * @param {string} root knowledge-base root.
 * @param {object} input `{ proposalId, decision, note, actor }`.
 * @returns {Promise<object>} outcome.
 */
export async function decideProposal(root, input = {}) {
  // One governance decision at a time: the Active pointer update is read-modify-write.
  return withMlfWriteLock(root, () => decideProposalLocked(root, input))
}

async function decideProposalLocked(root, input = {}) {
  if (input.actor !== 'human') {
    fail(CODES.GRANT_REQUIRED, '只有人类在审批面板中的明确操作可以批准或驳回提案；Agent 与工具调用不得代为审批', { actor: input.actor ?? null })
  }
  const decision = String(input.decision ?? '')
  if (!DECISIONS.includes(decision)) fail(CODES.BAD_ARGUMENT, `未知审批决定：${decision}（允许：${DECISIONS.join(', ')}）`)
  const proposal = await readProposal(root, String(input.proposalId ?? ''))
  if (proposal === undefined) fail(CODES.ITEM_NOT_FOUND, `找不到提案 ${input.proposalId}`)
  if (proposal.status === 'approved' && decision === 'approved') {
    return { ok: true, proposal, already: true, note: '该提案已是 approved，未重复发布' }
  }
  const hashProblem = proposalHashProblem(proposal)
  if (hashProblem !== null) {
    // Refuse rather than approve a moved target; the human must re-read the content.
    fail(CODES.VALIDATION_FAILED, hashProblem, { proposal_id: proposal.proposal_id })
  }
  const now = new Date().toISOString()
  const approval = normalizeApproval({
    proposal_id: proposal.proposal_id,
    kind: proposal.kind,
    target_id: proposal.target_id,
    candidate_hash: proposal.content_hash,
    decision,
    decided_by: 'human',
    decided_at: now,
    note: String(input.note ?? ''),
  })
  await writeMlfJson(root, ['approvals', `${approval.approval_id}.json`], approval)

  let activated = null
  if (decision === 'approved') {
    activated = await activateContent(root, proposal, approval, now)
  }
  const nextStatus = decision === 'approved' ? 'approved' : decision === 'rejected' ? 'rejected' : decision === 'deferred' ? 'deferred' : 'needs_research'
  const nextProposal = { ...proposal, status: nextStatus, decided_at: now, decision_note: String(input.note ?? ''), approval_id: approval.approval_id }
  await writeMlfJson(root, ['proposals', `${proposal.proposal_id}.json`], nextProposal)
  if (decision !== 'approved') {
    // Keep the candidate's own status truthful for the panel. The candidate may already
    // have moved to experimental/tested, so search every non-terminal directory rather
    // than only `candidates/`.
    const kindDir = KIND_DIR[proposal.kind] ?? 'methods'
    const status = decision === 'rejected' ? 'rejected' : decision === 'deferred' ? 'deferred' : 'needs_research'
    for (const dir of ['candidates', 'experimental', 'tested']) {
      const candidate = await readMlfJson(root, kindDir, dir, `${proposal.target_id}.json`).catch(() => undefined)
      if (candidate === undefined || candidate.archived_at !== undefined) continue
      if (decision === 'rejected') {
        await writeMlfJson(root, [kindDir, 'deprecated', `${proposal.target_id}.json`], { ...candidate, status, decided_at: now, decision_note: String(input.note ?? '') })
        await writeMlfJson(root, [kindDir, dir, `${proposal.target_id}.json`], { ...candidate, archived_to: 'deprecated', archived_at: now, status, decided_at: now })
      } else {
        await writeMlfJson(root, [kindDir, dir, `${proposal.target_id}.json`], { ...candidate, status, decided_at: now, decision_note: String(input.note ?? '') })
      }
      break
    }
  }
  await appendAudit(root, `proposal_${decision}`, {
    proposal_id: proposal.proposal_id,
    kind: proposal.kind,
    target_id: proposal.target_id,
    candidate_hash: proposal.content_hash,
    approval_id: approval.approval_id,
    note: String(input.note ?? ''),
  }, 'human')
  return { ok: true, proposal: nextProposal, approval, activated }
}

/**
 * Write an approved record into the Active bundle.
 *
 * The pointer is the single switch; the version file is the permanent history. A
 * later rollback only moves the pointer back to an older bundle version and never
 * deletes these files.
 */
async function activateContent(root, proposal, approval, now) {
  const kind = proposal.kind === 'capability' ? 'capability' : 'method'
  const dirs = KIND_DIR[kind]
  const record = normalizeFor(kind, { ...proposal.content, status: 'active' })
  const id = idOf(kind, record)
  const pointer = (await readActivePointer(root)) ?? { schema_version: 'mlf/1.0', seq: 0 }
  const seq = Number.isSafeInteger(pointer.seq) ? pointer.seq + 1 : 1
  const bundleVersion = `v2.0.${seq}`
  const domain = kind === 'method' ? 'methods' : 'capabilities'
  const entries = Array.isArray(pointer[domain]?.entries) ? pointer[domain].entries : []
  const idField = kind === 'method' ? 'method_id' : 'capability_id'
  const without = entries.filter(entry => entry[idField] !== id)
  const nextEntries = [...without, { [idField]: id, version: record.version, content_hash: record.content_hash }]
  const nextHash = bundleHash(nextEntries.map(entry => ({
    method_id: entry.method_id ?? entry.capability_id,
    capability_id: entry.capability_id,
    version: entry.version,
    content_hash: entry.content_hash,
  })))
  await writeMlfJson(root, [dirs, 'active', `${id}.json`], { ...record, activated_at: now, activated_by: 'human', approval_id: approval.approval_id })
  await writeMlfJson(root, [dirs, 'versions', id, `v${record.version}.json`], record)
  const nextPointer = {
    ...pointer,
    seq,
    [domain]: {
      ...(pointer[domain] ?? {}),
      version: bundleVersion,
      hash: nextHash,
      origin: 'approved',
      entries: nextEntries,
      activated_at: now,
      activated_by: 'human',
    },
    updated_at: now,
  }
  await writeActivePointer(root, nextPointer, { expectedSeq: Number.isSafeInteger(pointer.seq) ? pointer.seq : 0 })
  await appendActivationHistory(root, {
    action: 'activated',
    kind,
    bundle_version: bundleVersion,
    bundle_hash: nextHash,
    entries: nextEntries,
    target_id: id,
    target_version: record.version,
    content_hash: record.content_hash,
    proposal_id: proposal.proposal_id,
    approval_id: approval.approval_id,
    actor: 'human',
  })
  return { kind, id, version: record.version, bundle_version: bundleVersion, bundle_hash: nextHash }
}

/**
 * Switch the Active pointer to an older bundle. Human-only; history is preserved.
 * @param {string} root knowledge-base root.
 * @param {object} input `{ kind, toVersion, note, actor }`.
 */
export async function rollbackActive(root, input = {}) {
  return withMlfWriteLock(root, () => rollbackActiveLocked(root, input))
}

async function rollbackActiveLocked(root, input = {}) {
  if (input.actor !== 'human') fail(CODES.GRANT_REQUIRED, '回滚是治理动作，只能由用户在审批面板中执行')
  const kind = input.kind === 'capability' ? 'capability' : 'method'
  const domain = kind === 'method' ? 'methods' : 'capabilities'
  const history = await readActivationHistory(root)
  const target = [...history].reverse().find(event => event.action === 'activated' && event.kind === kind && event.bundle_version === input.toVersion)
  if (target === undefined) fail(CODES.ITEM_NOT_FOUND, `激活历史中找不到 ${kind} 的版本 ${input.toVersion}`)
  const pointer = (await readActivePointer(root)) ?? {}
  const now = new Date().toISOString()
  const nextPointer = {
    ...pointer,
    [domain]: {
      ...(pointer[domain] ?? {}),
      version: target.bundle_version,
      hash: target.bundle_hash,
      origin: 'rollback',
      entries: target.entries ?? (pointer[domain]?.entries ?? []),
      activated_at: now,
      activated_by: 'human',
      rolled_back_from: pointer[domain]?.version ?? null,
    },
    updated_at: now,
  }
  await writeActivePointer(root, nextPointer, { expectedSeq: Number.isSafeInteger(pointer.seq) ? pointer.seq : 0 })
  await appendActivationHistory(root, {
    action: 'rolled_back',
    kind,
    from_version: pointer[domain]?.version ?? null,
    to_version: target.bundle_version,
    bundle_hash: target.bundle_hash,
    note: String(input.note ?? ''),
    actor: 'human',
  })
  await appendAudit(root, 'governance_rollback', {
    kind,
    from_version: pointer[domain]?.version ?? null,
    to_version: target.bundle_version,
    note: String(input.note ?? ''),
  }, 'human')
  return { ok: true, kind, from: pointer[domain]?.version ?? null, to: target.bundle_version, pointer: nextPointer }
}

/** Record a scoped experiment run (agent-allowed; never affects active methods). */
export async function recordExperiment(root, input = {}) {
  await ensureMlf(root)
  // A running experiment must be bounded: without a positive max_chapters the trial
  // could silently cover the whole library (§3.2). Rejecting here is the only place
  // that can stop an unbounded experiment from reaching a real Worker.
  const scopeCheck = validateExperimentScope(input.scope ?? {})
  if (scopeCheck.ok !== true) {
    fail(CODES.BAD_ARGUMENT, `实验范围不合法：${scopeCheck.errors.join('；')}`, { scope: normalizeScope(input.scope ?? {}) })
  }
  const experiment = normalizeExperiment({ ...input, scope: scopeCheck.scope })
  await writeMlfJson(root, ['experiments', 'runs', `${experiment.experiment_id}.json`], experiment)
  // Attach the experiment to the experimental method record. Without this the Worker's
  // scope matching (`method.experiment.status === 'running'`) can never be satisfied
  // through the product path, and "scoped experiment" would only exist in tests.
  const method = await readMlfJson(root, 'methods', 'experimental', `${experiment.method_id}.json`).catch(() => undefined)
  if (method !== undefined) {
    await writeMlfJson(root, ['methods', 'experimental', `${experiment.method_id}.json`], { ...method, experiment })
  }
  await appendAudit(root, 'experiment_recorded', {
    experiment_id: experiment.experiment_id,
    method_id: experiment.method_id,
    scope: experiment.scope,
  })
  return { ok: true, experiment, attached_to_method: method !== undefined }
}

/** Cancel an experiment: the Worker stops seeing the experimental method. */
export async function cancelExperiment(root, experimentId, note = '') {
  const file = mlfPath(root, 'experiments', 'runs', `${experimentId}.json`)
  const experiment = await readJson(file)
  if (experiment === undefined) fail(CODES.ITEM_NOT_FOUND, `找不到实验 ${experimentId}`)
  const now = new Date().toISOString()
  const next = { ...experiment, status: 'cancelled', cancelled_at: now, cancel_note: note }
  await writeMlfJson(root, ['experiments', 'runs', `${experimentId}.json`], next)
  // The experimental method itself becomes non-loadable too, so "cancel" is not a
  // bookkeeping flag that leaves the experiment running.
  const candidate = await readMlfJson(root, 'methods', 'experimental', `${experiment.method_id}.json`).catch(() => undefined)
  if (candidate !== undefined) {
    await writeMlfJson(root, ['methods', 'experimental', `${experiment.method_id}.json`], { ...candidate, status: 'tested', experiment_cancelled_at: now })
  }
  await closeLedger(root, experimentId, 'experiment_cancelled').catch(() => {})
  await appendAudit(root, 'experiment_cancelled', { experiment_id: experimentId, note })
  return { ok: true, experiment: next }
}

/** List experiments, newest first. */
export async function listExperiments(root) {
  const { records } = await readRecords(mlfLayout(root).experimentsDir)
  return records.map(entry => entry.record).sort((left, right) => String(right.started_at ?? '').localeCompare(String(left.started_at ?? '')))
}

/**
 * Close an experiment with observations and a result summary.
 *
 * The result may **propose** what to do next (a method change, a re-test), but closing
 * an experiment never publishes anything: the experimental method moves to `tested`,
 * and only a human approval can make it Active.
 *
 * @param {string} root knowledge-base root.
 * @param {string} experimentId experiment id.
 * @param {object} [input] `{ observations, result, note }`.
 */
export async function completeExperiment(root, experimentId, input = {}) {
  const file = mlfPath(root, 'experiments', 'runs', `${experimentId}.json`)
  const experiment = await readJson(file)
  if (experiment === undefined) fail(CODES.ITEM_NOT_FOUND, `找不到实验 ${experimentId}`)
  if (experiment.status !== 'running') fail(CODES.BAD_ARGUMENT, `实验 ${experimentId} 当前状态是 ${experiment.status}，不能再次结束`)
  const now = new Date().toISOString()
  const next = {
    ...experiment,
    status: 'completed',
    ended_at: now,
    observations: (Array.isArray(input.observations) ? input.observations : []).slice(0, 200),
    result: input.result !== null && typeof input.result === 'object' ? input.result : null,
    note: String(input.note ?? ''),
  }
  await writeMlfJson(root, ['experiments', 'runs', `${experimentId}.json`], next)
  const candidate = await readMlfJson(root, 'methods', 'experimental', `${experiment.method_id}.json`).catch(() => undefined)
  if (candidate !== undefined) {
    // Tested, not approved: the method leaves the Worker path and waits for a proposal.
    await writeMlfJson(root, ['methods', 'experimental', `${experiment.method_id}.json`], {
      ...candidate,
      status: 'tested',
      experiment_completed_at: now,
      experiment_result: next.result,
    })
    await writeMlfJson(root, ['methods', 'tested', `${experiment.method_id}.json`], { ...candidate, status: 'tested', experiment_completed_at: now, experiment_result: next.result })
  }
  await appendAudit(root, 'experiment_completed', { experiment_id: experimentId, method_id: experiment.method_id, note: next.note })
  await closeLedger(root, experimentId, 'experiment_completed').catch(() => {})
  return {
    ok: true,
    experiment: next,
    next_step: '实验已结束：方法进入 tested，仍不是正式方法。需要提案并等待人类审批。',
  }
}

/** Persist a capability self-evaluation. It can never change the Active library. */
export async function saveEvaluation(root, raw) {
  await ensureMlf(root)
  const evaluation = normalizeEvaluation(raw)
  await writeMlfJson(root, ['self-evaluations', `${evaluation.evaluation_id}.json`], evaluation)
  await appendAudit(root, 'self_evaluation_recorded', { evaluation_id: evaluation.evaluation_id, scope: evaluation.scope })
  return { ok: true, evaluation }
}

/** List self-evaluations, newest first. */
export async function listEvaluations(root) {
  const { records } = await readRecords(mlfLayout(root).evaluationsDir)
  return records.map(entry => entry.record).sort((left, right) => String(right.created_at ?? '').localeCompare(String(left.created_at ?? '')))
}

/** Read one approval by id. */
export async function readApproval(root, approvalId) {
  return readMlfJson(root, 'approvals', `${approvalId}.json`).catch(() => undefined)
}

/** List approvals, newest first. */
export async function listApprovals(root) {
  const { records } = await readRecords(mlfLayout(root).approvalsDir)
  return records.map(entry => entry.record).sort((left, right) => String(right.decided_at ?? '').localeCompare(String(left.decided_at ?? '')))
}

/**
 * Governance summary used by the panel and by `hkb_mlf status`.
 * Reads only; never calls a model.
 */
export async function mlfStatus(root) {
  const loaded = await loadActiveMlf(root)
  const { proposals } = await listProposals(root)
  const pending = proposals.filter(proposal => proposal.status === 'pending_approval' || proposal.status === 'needs_research')
  const experiments = await listExperiments(root)
  const evaluations = await listEvaluations(root)
  // Count by record status, not by directory listing: an advanced candidate keeps an
  // archived copy for history and must not inflate the "candidate" count.
  const candidateRecords = (await readRecords(mlfPath(root, 'methods', 'candidates'))).records
    .map(entry => entry.record)
    .filter(record => record.archived_at === undefined && record.status === 'candidate')
  const experimentalRecords = (await readRecords(mlfPath(root, 'methods', 'experimental'))).records
    .map(entry => entry.record)
    .filter(record => record.archived_at === undefined && record.status === 'experimental')
  const testedRecords = (await readRecords(mlfPath(root, 'methods', 'tested'))).records
    .map(entry => entry.record)
    .filter(record => record.archived_at === undefined && record.status === 'tested')
  const activeIds = await listMethodIds(root, 'active')
  return {
    ok: true,
    origin: loaded.origin,
    versions: loaded.versions,
    warnings: loaded.warnings,
    active: {
      methods: loaded.methods.map(method => ({ method_id: method.method_id, name: method.name, version: method.version, layer: method.layer, origin: method.origin ?? 'approved' })),
      capabilities: loaded.capabilities.map(capability => ({ capability_id: capability.capability_id, name: capability.name, version: capability.version, base: capability.base === true })),
    },
    counts: {
      methods_active: loaded.methods.length,
      candidates: candidateRecords.length,
      experimental: experimentalRecords.length,
      tested: testedRecords.length,
      proposals: proposals.length,
      pending_approval: pending.length,
      approvals: (await listApprovals(root)).length,
      experiments: experiments.length,
      self_evaluations: evaluations.length,
      active_records: activeIds.length,
    },
    pending_proposals: pending.map(proposal => ({
      proposal_id: proposal.proposal_id,
      kind: proposal.kind,
      title: proposal.title,
      target_id: proposal.target_id,
      to_version: proposal.to_version,
      status: proposal.status,
      content_hash: proposal.content_hash,
      submitted_at: proposal.submitted_at,
    })),
  }
}

/** Stable id helper used by comprehensive/self-eval for reproducible file names. */
export function mlfId(prefix, parts) {
  return stableId(prefix, parts)
}

/** Deterministic audit checksum for export validation (not a security boundary). */
export function auditDigest(records) {
  return createHash('sha256').update((records ?? []).map(record => JSON.stringify(record)).join('\n')).digest('hex')
}

/** Ensure the MLF skeleton exists and record the current NLCF/general-protocol identity. */
export async function bootstrapMlf(root) {
  const created = await ensureMlf(root)
  // Only seed an empty coverage file; never overwrite a real Comprehensive result.
  const existingCoverage = await readMlfJson(root, 'cognitive-knowledge', 'coverage.json').catch(() => undefined)
  if (existingCoverage === undefined) {
    await writeDerivedJson(root, ['cognitive-knowledge', 'coverage.json'], {
      schema_version: 'mlf-coverage/1.0',
      updated_at: new Date().toISOString(),
      note: '由 Comprehensive 全量/增量综合写入；未运行的库只有空结构。',
    }).catch(() => {})
  }
  // Record the identity of the language layer and the general protocol in the Active
  // pointer. These are code/template facts, not approvals, and they let the panel say
  // what a library is actually running even before the first job.
  const { resolveGeneralProtocol } = await import('../protocols/general.js')
  const general = await resolveGeneralProtocol(root).catch(() => undefined)
  const pointer = await readActivePointer(root).catch(() => undefined)
  if (pointer !== undefined && pointer !== null) {
    await writeActivePointer(root, {
      ...pointer,
      nlcf: { version: NLCF_VERSION, hash: null },
      general_protocol: general?.ok === true
        ? { version: general.version, hash: general.hash, source: general.source }
        : (pointer.general_protocol ?? { version: null, hash: null }),
    }).catch(() => {})
  }
  return created
}

export const _internal = { STATE_DIR, KIND_DIR, TERMINAL_STATES, STATES }
