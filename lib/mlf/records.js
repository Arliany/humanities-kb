/**
 * MLF record shapes, state machine and content hashing.
 *
 * MLF (Meta-Learning Foundation) is the cross-disciplinary cognitive operating
 * system described in the 2.0 taskbook. It deliberately does **not** reuse the five
 * legacy strategy fields (`cards` / `quality` / `schema` / `retrieval` / `epistemic`):
 * a theory source, a cognitive capability and an executable method are different
 * objects with different lifecycles, and squeezing them into `strategy.cards` would
 * corrupt both. The legacy `hkb_meta_learning` path stays exactly as it was.
 *
 * The lifecycle is the one frozen in the taskbook §2.6 / D26:
 *
 *   candidate → experimental → tested → pending_approval → active
 *   (any non-terminal) → rejected
 *   active → deprecated
 *   active → rolled_back   (a later Active bundle is chosen by a human)
 *
 * Agent code may create candidates, run experiments, write test reports and submit
 * for approval. It may **not** approve: `decideProposal` refuses any actor other
 * than `human`, and the tool surface has no approval action at all.
 *
 * @module humanities-kb/lib/mlf/records
 */

import { createHash } from 'node:crypto'
import { CODES, fail } from '../core/errors.js'

/**
 * Allowed shape of every MLF id that can reach a file path.
 *
 * MLF ids come from model output (`propose_method`), so they must never be trusted as
 * path segments: `../../config/kb` would stay inside the knowledge-base root (and thus
 * pass `safePath`) while escaping `meta-learning/mlf/`. Enforcement happens here, at
 * normalization time, so no caller can forget it.
 */
export const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/

/** True when an id is safe as a single path segment. */
export function isValidId(value) {
  return typeof value === 'string' && ID_PATTERN.test(value)
}

/** Version strings also become path segments (`v<version>.json`). */
export const VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/

/** Refuse a version that cannot be a file-name segment. */
export function requireVersion(value, label = 'version') {
  if (typeof value !== 'string' || !VERSION_PATTERN.test(value)) {
    fail(CODES.BAD_ARGUMENT, `${label} 不是合法版本号（收到：${String(value).slice(0, 80)}）`)
  }
  return value
}

/** Refuse an unsafe id instead of silently rewriting it. */
export function requireId(value, label) {
  if (!isValidId(value)) {
    fail(CODES.BAD_ARGUMENT, `${label} 不是合法的 id：只允许字母、数字、下划线与连字符，长度 1–80（收到：${String(value).slice(0, 120)}）`)
  }
  return value
}

/** Schema versions carried by every MLF object so old files stay readable. */
export const SCHEMA_VERSIONS = Object.freeze({
  source: 'mlf-source/1.0',
  capability: 'mlf-capability/1.0',
  method: 'mlf-method/1.0',
  experiment: 'mlf-experiment/1.0',
  evaluation: 'mlf-self-evaluation/1.0',
  proposal: 'mlf-proposal/1.0',
  approval: 'mlf-approval/1.0',
})

/** Method / capability lifecycle states. */
export const STATES = Object.freeze([
  'candidate',
  'experimental',
  'tested',
  'pending_approval',
  'active',
  'rejected',
  'deprecated',
  'rolled_back',
])

/** Terminal states: history is kept, the state never moves again on its own. */
export const TERMINAL_STATES = Object.freeze(['rejected', 'deprecated', 'rolled_back'])

/** Allowed forward transitions. Anything else is refused, not silently coerced. */
const TRANSITIONS = Object.freeze({
  candidate: ['experimental', 'tested', 'pending_approval', 'rejected'],
  experimental: ['tested', 'pending_approval', 'rejected'],
  tested: ['pending_approval', 'rejected'],
  pending_approval: ['active', 'rejected'],
  active: ['deprecated', 'rolled_back'],
  rejected: [],
  deprecated: ['pending_approval'],
  rolled_back: ['pending_approval'],
})

/** Five MLF base cognitive capabilities (taskbook §4.2 / D19). */
export const BASE_CAPABILITY_IDS = Object.freeze([
  'information_representation',
  'natural_language_comprehension',
  'reasoning',
  'epistemic_evaluation',
  'critical_reflection',
  'learning_strategy_adaptation',
])

/** TLCM layers a method can serve. */
export const TLCM_LAYERS = Object.freeze(['surface', 'deep', 'pragmatic', 'cross_layer'])

/** Relation vocabulary for theory disagreement (§13.3). */
export const METHOD_RELATIONS = Object.freeze([
  'complementary',
  'overlapping',
  'competing',
  'incompatible',
  'incommensurable',
  'unknown',
])

/** Human decisions accepted by the approval path. */
export const DECISIONS = Object.freeze(['approved', 'rejected', 'deferred', 'needs_research'])

/** Decide whether a state change is legal. */
export function canTransition(from, to) {
  return (TRANSITIONS[from] ?? []).includes(to)
}

/** Throw-free check used by governance before writing anything. */
export function transitionError(from, to) {
  if (!STATES.includes(to)) return `未知状态：${to}`
  if (!STATES.includes(from)) return `当前状态无法识别：${from}`
  if (from === to) return `状态已经是 ${from}，无需变更`
  if (!canTransition(from, to)) return `不允许从 ${from} 转到 ${to}（允许：${(TRANSITIONS[from] ?? []).join(', ') || '无'}）`
  return null
}

function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys)
  if (value !== null && typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value).sort()) out[key] = sortKeys(value[key])
    return out
  }
  return value
}

/**
 * Fields that are bookkeeping, not content.
 *
 * The approval is bound to the content hash; if a proposal note or a status change
 * altered that hash, every legitimate approval would be invalidated by mundane
 * housekeeping. Content is what a human read and approved.
 */
const VOLATILE = new Set([
  'status',
  'content_hash',
  'created_at',
  'updated_at',
  'activated_at',
  'activated_by',
  'proposal_id',
  'approval_id',
  'decided_at',
  'decided_by',
  'decided',
  'history',
])

/** Stable serialization of the content-bearing part of a record. */
export function canonicalRecord(record) {
  const out = {}
  for (const [key, value] of Object.entries(record ?? {})) {
    if (!VOLATILE.has(key)) out[key] = value
  }
  return JSON.stringify(sortKeys(out))
}

/** SHA-256 over the canonical content. This is what an approval binds to. */
export function recordHash(record) {
  return createHash('sha256').update(canonicalRecord(record)).digest('hex')
}

/** Deterministic id for a record whose identity is its content. */
export function stableId(prefix, parts) {
  return `${prefix}_${createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 16)}`
}

function stringList(value) {
  if (!Array.isArray(value)) return []
  return value.map(item => String(item ?? '').trim()).filter(item => item !== '')
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Normalize a theory-source reference.
 *
 * A source must point at something that exists in the library (a book / chapter /
 * knowledge card). "Kant wrote about X" without a source is exactly what the
 * taskbook forbids, so a source without any anchor is rejected by `validateMethod`.
 */
export function normalizeSource(raw, index = 0) {
  const source = isPlainObject(raw) ? raw : {}
  return {
    schema_version: SCHEMA_VERSIONS.source,
    source_id: String(source.source_id ?? stableId('mlfsrc', [String(source.book_id ?? ''), String(source.chapter_id ?? ''), String(source.card_id ?? ''), String(index)])),
    book_id: source.book_id ?? null,
    chapter_id: source.chapter_id ?? null,
    card_id: source.card_id ?? null,
    source_kind: ['book', 'chapter', 'card', 'annotation', 'external'].includes(source.source_kind) ? source.source_kind : 'card',
    title: String(source.title ?? '').trim(),
    note: String(source.note ?? '').trim(),
    source_missing: source.source_missing === true,
  }
}

/** Normalize a method record (candidate or active). */
export function normalizeMethod(raw, extra = {}) {
  const method = isPlainObject(raw) ? raw : {}
  const version = requireVersion(String(method.version ?? extra.version ?? '0.1.0'), 'method.version')
  const normalized = {
    schema_version: SCHEMA_VERSIONS.method,
    method_id: requireId(String(method.method_id ?? extra.method_id ?? stableId('mlm', [String(method.name ?? ''), version])), 'method_id'),
    name: String(method.name ?? '').trim(),
    version,
    status: STATES.includes(method.status) ? method.status : 'candidate',
    layer: TLCM_LAYERS.includes(method.layer) ? method.layer : 'cross_layer',
    sharing: method.sharing === 'shared_basis' ? 'shared_basis' : 'theory_specific',
    problem: String(method.problem ?? '').trim(),
    steps: stringList(method.steps),
    inputs: stringList(method.inputs),
    outputs: stringList(method.outputs),
    applicable_to: {
      disciplines: stringList(method.applicable_to?.disciplines),
      text_types: stringList(method.applicable_to?.text_types),
    },
    not_applicable: stringList(method.not_applicable),
    limitations: stringList(method.limitations),
    theory_sources: (Array.isArray(method.theory_sources) ? method.theory_sources : []).map(normalizeSource),
    relations: (Array.isArray(method.relations) ? method.relations : [])
      .filter(isPlainObject)
      .map(relation => ({
        to_method_id: String(relation.to_method_id ?? ''),
        relation: METHOD_RELATIONS.includes(relation.relation) ? relation.relation : 'unknown',
        note: String(relation.note ?? ''),
      })),
    tests: isPlainObject(method.tests) ? { ...method.tests } : { report_id: null, passed: 0, failed: 0, uncertain: 0 },
    notes: String(method.notes ?? ''),
    // Provenance matters to the loader and the panel: `shipped_baseline` is code,
    // everything else must carry a human approval bound to its content hash.
    origin: String(method.origin ?? extra.origin ?? 'approved'),
    created_at: String(method.created_at ?? extra.created_at ?? new Date().toISOString()),
    updated_at: String(method.updated_at ?? extra.updated_at ?? new Date().toISOString()),
  }
  normalized.content_hash = recordHash(normalized)
  return normalized
}

/** Validate a method before it may enter any state. Returns a problem list. */
export function validateMethod(method) {
  const errors = []
  if (!isPlainObject(method)) return ['方法记录不是对象']
  if (String(method.name ?? '').trim() === '') errors.push('缺少方法名称 name')
  if (String(method.problem ?? '').trim() === '') errors.push('缺少要解决的问题 problem')
  if (!Array.isArray(method.steps) || method.steps.length === 0) errors.push('缺少操作步骤 steps（至少一步）')
  if (!Array.isArray(method.outputs) || method.outputs.length === 0) errors.push('缺少预期输出 outputs')
  if (!TLCM_LAYERS.includes(method.layer)) errors.push(`layer 必须是 ${TLCM_LAYERS.join('/')}`)
  const sources = Array.isArray(method.theory_sources) ? method.theory_sources : []
  if (sources.length === 0) errors.push('缺少理论来源 theory_sources：方法必须可追溯到书籍/章节/知识卡')
  for (const [at, source] of sources.entries()) {
    if (source?.source_missing === true) continue
    if (!source?.book_id && !source?.chapter_id && !source?.card_id) errors.push(`theory_sources[${at}] 没有任何库内锚点（book/chapter/card）`)
  }
  if (!Array.isArray(method.limitations) || method.limitations.length === 0) errors.push('缺少适用限制 limitations：不允许把方法当作普遍适用')
  return errors
}

/** Normalize a capability record. */
export function normalizeCapability(raw, extra = {}) {
  const capability = isPlainObject(raw) ? raw : {}
  const version = requireVersion(String(capability.version ?? extra.version ?? '1.0.0'), 'capability.version')
  const normalized = {
    schema_version: SCHEMA_VERSIONS.capability,
    capability_id: requireId(String(capability.capability_id ?? extra.capability_id ?? stableId('mlc', [String(capability.name ?? ''), version])), 'capability_id'),
    name: String(capability.name ?? '').trim(),
    version,
    status: STATES.includes(capability.status) ? capability.status : 'candidate',
    base: capability.base === true || BASE_CAPABILITY_IDS.includes(String(capability.capability_id ?? '')),
    description: String(capability.description ?? '').trim(),
    operations: stringList(capability.operations),
    method_ids: stringList(capability.method_ids),
    scope: String(capability.scope ?? '').trim(),
    limitations: stringList(capability.limitations),
    theory_sources: (Array.isArray(capability.theory_sources) ? capability.theory_sources : []).map(normalizeSource),
    origin: String(capability.origin ?? extra.origin ?? 'approved'),
    created_at: String(capability.created_at ?? extra.created_at ?? new Date().toISOString()),
    updated_at: String(capability.updated_at ?? extra.updated_at ?? new Date().toISOString()),
  }
  normalized.content_hash = recordHash(normalized)
  return normalized
}

/** Validate a capability proposal: a new category needs theory, scope, tests. */
export function validateCapability(capability) {
  const errors = []
  if (!isPlainObject(capability)) return ['能力记录不是对象']
  if (String(capability.name ?? '').trim() === '') errors.push('缺少能力名称 name')
  if (String(capability.description ?? '').trim() === '') errors.push('缺少能力说明 description')
  if (!Array.isArray(capability.operations) || capability.operations.length === 0) errors.push('缺少可执行操作 operations：能力必须是可操作的，不是名词')
  if (String(capability.scope ?? '').trim() === '') errors.push('缺少适用范围 scope')
  if (!Array.isArray(capability.limitations) || capability.limitations.length === 0) errors.push('缺少局限 limitations')
  if (!capability.base && (Array.isArray(capability.theory_sources) ? capability.theory_sources : []).length === 0) errors.push('新增能力类别必须给理论来源 theory_sources')
  return errors
}

/** Normalize a proposal document. */
export function normalizeProposal(raw, extra = {}) {
  const proposal = isPlainObject(raw) ? raw : {}
  const kind = ['method', 'capability', 'protocol', 'strategy'].includes(proposal.kind) ? proposal.kind : 'method'
  const content = isPlainObject(proposal.content) ? proposal.content : {}
  const contentHash = String(proposal.content_hash ?? recordHash(content))
  const normalized = {
    schema_version: SCHEMA_VERSIONS.proposal,
    proposal_id: requireId(String(proposal.proposal_id ?? extra.proposal_id ?? stableId('mlp', [kind, String(proposal.target_id ?? ''), contentHash])), 'proposal_id'),
    kind,
    target_id: String(proposal.target_id ?? content.method_id ?? content.capability_id ?? ''),
    from_version: proposal.from_version ?? null,
    to_version: requireVersion(String(proposal.to_version ?? content.version ?? '0.1.0'), 'proposal.to_version'),
    title: String(proposal.title ?? content.name ?? '').trim(),
    status: ['pending_approval', 'needs_research', 'approved', 'rejected', 'deferred', 'rolled_back'].includes(proposal.status) ? proposal.status : 'pending_approval',
    content,
    content_hash: contentHash,
    source_refs: (Array.isArray(proposal.source_refs) ? proposal.source_refs : []).map(normalizeSource),
    diff_summary: stringList(proposal.diff_summary),
    test_report: isPlainObject(proposal.test_report) ? proposal.test_report : null,
    risk: String(proposal.risk ?? '').trim(),
    rollback_target: proposal.rollback_target ?? null,
    submitted_by: 'agent',
    submitted_at: String(proposal.submitted_at ?? new Date().toISOString()),
    decided_at: proposal.decided_at ?? null,
    decision_note: proposal.decision_note ?? null,
  }
  return normalized
}

/** Normalize an approval record (written only after a human decision). */
export function normalizeApproval(raw) {
  const approval = isPlainObject(raw) ? raw : {}
  return {
    schema_version: SCHEMA_VERSIONS.approval,
    approval_id: requireId(String(approval.approval_id ?? stableId('mla', [String(approval.proposal_id ?? ''), String(approval.candidate_hash ?? ''), String(approval.decision ?? '')])), 'approval_id'),
    proposal_id: String(approval.proposal_id ?? ''),
    kind: String(approval.kind ?? 'method'),
    target_id: String(approval.target_id ?? ''),
    candidate_hash: String(approval.candidate_hash ?? ''),
    decision: DECISIONS.includes(approval.decision) ? approval.decision : 'deferred',
    decided_by: approval.decided_by ?? null,
    decided_at: String(approval.decided_at ?? new Date().toISOString()),
    note: String(approval.note ?? ''),
  }
}

/** Normalize an experiment record. */
export function normalizeExperiment(raw) {
  const experiment = isPlainObject(raw) ? raw : {}
  return {
    schema_version: SCHEMA_VERSIONS.experiment,
    experiment_id: requireId(String(experiment.experiment_id ?? stableId('mle', [String(experiment.method_id ?? ''), JSON.stringify(experiment.scope ?? {})])), 'experiment_id'),
    method_id: String(experiment.method_id ?? ''),
    method_version: String(experiment.method_version ?? ''),
    status: ['running', 'completed', 'cancelled', 'failed'].includes(experiment.status) ? experiment.status : 'running',
    scope: {
      job_ids: stringList(experiment.scope?.job_ids),
      book_ids: stringList(experiment.scope?.book_ids),
      chapter_ids: stringList(experiment.scope?.chapter_ids),
      disciplines: stringList(experiment.scope?.disciplines),
      max_chapters: Number.isSafeInteger(experiment.scope?.max_chapters) && experiment.scope.max_chapters > 0 ? experiment.scope.max_chapters : null,
    },
    started_at: String(experiment.started_at ?? new Date().toISOString()),
    ended_at: experiment.ended_at ?? null,
    cancelled_at: experiment.cancelled_at ?? null,
    observations: (Array.isArray(experiment.observations) ? experiment.observations : []).slice(0, 200),
    result: isPlainObject(experiment.result) ? experiment.result : null,
  }
}

/** Normalize a self-evaluation report. */
export function normalizeEvaluation(raw) {
  const evaluation = isPlainObject(raw) ? raw : {}
  return {
    schema_version: SCHEMA_VERSIONS.evaluation,
    evaluation_id: requireId(String(evaluation.evaluation_id ?? stableId('mlv', [String(evaluation.scope ?? ''), String(evaluation.created_at ?? new Date().toISOString())])), 'evaluation_id'),
    scope: String(evaluation.scope ?? ''),
    materials: stringList(evaluation.materials),
    versions: isPlainObject(evaluation.versions) ? evaluation.versions : {},
    observations: stringList(evaluation.observations),
    success_samples: (Array.isArray(evaluation.success_samples) ? evaluation.success_samples : []).slice(0, 50),
    failure_samples: (Array.isArray(evaluation.failure_samples) ? evaluation.failure_samples : []).slice(0, 50),
    uncertain_samples: (Array.isArray(evaluation.uncertain_samples) ? evaluation.uncertain_samples : []).slice(0, 50),
    biases: stringList(evaluation.biases),
    unknowns: stringList(evaluation.unknowns),
    recommendations: stringList(evaluation.recommendations),
    status: evaluation.status === 'proposed' ? 'proposed' : 'draft',
    created_at: String(evaluation.created_at ?? new Date().toISOString()),
    created_by: 'agent',
  }
}

/** Count methods by status for a summary view. */
export function countByStatus(records) {
  const out = {}
  for (const state of STATES) out[state] = 0
  for (const record of records) {
    const status = record?.status
    if (STATES.includes(status)) out[status] += 1
  }
  out.total = records.length
  return out
}
