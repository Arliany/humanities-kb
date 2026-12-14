/**
 * RCA seven-layer cognitive validation.
 *
 * Layer 1 delegates the object contract to Phase 1. Layers 2-7 add what a data
 * model alone cannot know: whether refs still exist, whether the claimed speaker
 * matches the generation basis, whether evidence still matches its source
 * revision, whether counterevidence was searched, and whether the same relation
 * already exists.
 *
 * `validation.ok` never means "true"; it means the current rules passed.
 *
 * @module humanities-kb/lib/hce/rca/validator
 */

import { normalizeHceObject } from '../model.js'
import { validateHceObject } from '../validate.js'
import { validateEvidenceRefs } from '../evidence.js'
import { resolveHceReference } from '../references.js'
import { RELATION_TYPES } from '../constants.js'
import { planRcaClaim, withPendingClaim } from './claim-linker.js'
import { buildCounterQueries, searchRcaCounterevidence } from './counterevidence.js'
import { findExistingRelation, findRelationConflicts } from './deduplicator.js'
import {
  BASIS_TO_SPEAKER,
  HIGH_RISK_RELATION_TYPES,
  RCA_CODES,
} from './constants.js'

const EQUIVALENCE_TYPES = new Set(['partially_equivalent_to', 'functionally_analogous_to', 'incommensurable_with'])

function issue(collection, code, message, layer, extra = {}) {
  collection.push({ code, message, layer, ...extra })
}

function phase1Code(message) {
  const text = String(message)
  if (text.includes('因果') || text.includes('causal')) return RCA_CODES.CAUSAL_GATE_FAILED
  if (text.includes('多元')) return RCA_CODES.NARY_INCOMPLETE
  if (text.includes('双向') || text.includes('互惠')) return RCA_CODES.RECIPROCAL_INCOMPLETE
  if (text.includes('无法解析') || text.includes('不存在')) return RCA_CODES.REFERENCE_UNRESOLVED
  if (text.includes('主张') || text.includes('claim')) return RCA_CODES.CLAIM_INVALID
  if (text.includes('证据') || text.includes('evidence')) return RCA_CODES.EVIDENCE_UNVERIFIABLE
  return RCA_CODES.STRUCTURAL_INVALID
}

function summarizeLayer(ok, errors, warnings, details = {}) {
  return { ok, errors, warnings, ...details }
}

/**
 * Validate one normalized candidate.
 * @param {object} context `{ root, index }`.
 * @param {object} candidate result of `normalizeRcaCandidate`.
 * @param {object} options `{ resolved, rcaContext, persistClaim, runId, checkCounterevidence }`.
 */
export async function validateHceRelationCandidate(context, candidate, options = {}) {
  const errors = []
  const warnings = []
  const checks = {}
  const resolved = options.resolved
  const rcaContext = options.rcaContext

  // Normalizer errors are part of the candidate; keep their stable codes.
  for (const entry of candidate.errors ?? []) {
    errors.push({ code: entry.code, message: entry.message, layer: 'normalizer', ...entry })
  }
  for (const entry of candidate.warnings ?? []) {
    warnings.push({ code: entry.code, message: entry.message, layer: 'normalizer' })
  }
  if (candidate.relation === null || candidate.relation === undefined) {
    return {
      ok: false,
      candidate_id: candidate.candidate_id,
      candidate_key: candidate.candidate_key,
      candidate_status: 'blocked',
      suggested_lifecycle_status: 'draft',
      publish_eligible: false,
      errors,
      warnings,
      checks,
      relation: null,
      claim: null,
      counterevidence: null,
      duplicate: { exists: false, duplicate: false, conflict: false },
      unresolved_endpoint_candidates: candidate.unresolved_endpoint_candidates ?? [],
    }
  }

  const claimPlan = await planRcaClaim(context, candidate.claim_draft, {
    generationBasis: candidate.generation_basis,
    evidenceRefs: candidate.evidence_refs,
    counterEvidenceRefs: candidate.counterevidence_refs,
    discipline: resolved?.scope?.discipline_filter?.[0],
    persist: options.persistClaim === true,
    runId: options.runId ?? null,
    scope: candidate.relation.scope,
  })
  for (const entry of claimPlan.errors ?? []) {
    errors.push({ code: entry.code ?? RCA_CODES.CLAIM_INVALID, message: entry.message, layer: 'layer5', problems: entry.problems ?? [] })
  }
  for (const entry of claimPlan.warnings ?? []) {
    warnings.push({ code: entry.code ?? RCA_CODES.CLAIM_INVALID, message: entry.message, layer: 'layer5' })
  }
  checks.layer5 = summarizeLayer(
    (claimPlan.errors ?? []).length === 0,
    errors.filter(entry => entry.layer === 'layer5'),
    warnings.filter(entry => entry.layer === 'layer5'),
    { claim_id: claimPlan.claim_id, persisted: claimPlan.persisted, profile: claimPlan.profile?.profile_id ?? null, speaker_status: claimPlan.record?.speaker_status ?? null },
  )

  // Layer 1: Phase 1 contract, with the unsaved claim visible only in this context.
  const relationInput = JSON.parse(JSON.stringify(candidate.relation))
  relationInput.data.claim_id = claimPlan.claim_id
  relationInput.claim_refs = [{ ref_type: 'epistemic_claim', ref_id: claimPlan.claim_id }]
  let normalized = null
  let phase1 = null
  const pendingContext = claimPlan.persisted === true ? context : withPendingClaim(context, claimPlan)
  try {
    normalized = normalizeHceObject(relationInput)
    phase1 = await validateHceObject(normalized, pendingContext)
  } catch (error) {
    issue(errors, RCA_CODES.STRUCTURAL_INVALID, `Phase 1 normalize 失败：${String(error?.message ?? error)}`, 'layer1')
  }
  const layer1Errors = []
  const layer1Warnings = []
  if (phase1 !== null) {
    for (const message of phase1.errors) layer1Errors.push({ code: phase1Code(message), message, layer: 'layer1' })
    for (const message of phase1.warnings) layer1Warnings.push({ code: RCA_CODES.LAYER_FAILED, message, layer: 'layer1' })
  }
  if (normalized !== null && phase1?.fatal === true) {
    layer1Errors.push({ code: RCA_CODES.STRUCTURAL_INVALID, message: 'Phase 1 报告结构性错误，候选不可继续', layer: 'layer1' })
  }
  errors.push(...layer1Errors)
  warnings.push(...layer1Warnings)
  checks.layer1 = summarizeLayer(layer1Errors.length === 0, layer1Errors, layer1Warnings, {
    object_id: normalized?.object_id ?? null,
    phase1_status: phase1?.status ?? 'not_run',
    phase1_fatal: phase1?.fatal === true,
  })

  // Layer 2: every typed reference resolves with a named status.
  const layer2Errors = []
  const layer2Warnings = []
  const refResults = []
  const refsToCheck = [
    ...(normalized?.data?.participants ?? []).map((entry, index) => [`participants[${index}]`, entry.ref]),
    ['claim', { ref_type: 'epistemic_claim', ref_id: claimPlan.claim_id }],
    ...(normalized?.source_refs ?? []).map((entry, index) => [`source_refs[${index}]`, entry]),
    ...(normalized?.evidence_refs ?? []).map((entry, index) => [`evidence_refs[${index}].source`, entry.source]),
    ...(normalized?.data?.counterevidence_refs ?? []).map((entry, index) => [`counterevidence_refs[${index}].source`, entry.source]),
    ...(normalized?.data?.linked_schema_refs ?? []).map((entry, index) => [`linked_schema_refs[${index}]`, entry]),
  ]
  for (const [label, ref] of refsToCheck) {
    if (ref === null || ref === undefined) continue
    const result = await resolveHceReference(ref, pendingContext)
    refResults.push({ label, ref, status: result.status, ok: result.ok, pending: result.target?.pending === true })
    if (result.status === 'withdrawn') layer2Warnings.push({ code: RCA_CODES.REFERENCE_UNRESOLVED, message: `${label} 指向已撤回对象：${ref.ref_id}`, layer: 'layer2' })
    else if (!result.ok) layer2Errors.push({ code: RCA_CODES.REFERENCE_UNRESOLVED, message: `${label} 无法解析：${result.errors.join('；') || result.status}`, layer: 'layer2' })
  }
  errors.push(...layer2Errors)
  warnings.push(...layer2Warnings)
  checks.layer2 = summarizeLayer(layer2Errors.length === 0, layer2Errors, layer2Warnings, { refs: refResults })

  // Layer 3: semantic and direction checks that are RCA policy, not data shape.
  const layer3Errors = []
  const layer3Warnings = []
  const speaker = claimPlan.record?.speaker_status ?? null
  const expectedSpeakers = candidate.generation_basis === 'explicit_textual'
    ? ['author_explicit', 'author_relaying']
    : candidate.generation_basis === 'contextual_inference'
      ? ['text_implied', 'author_relaying', 'agent_inference']
      : ['agent_inference']
  if (speaker !== null && !expectedSpeakers.includes(speaker)) {
    layer3Errors.push({
      code: RCA_CODES.CLAIM_INVALID,
      message: `${candidate.generation_basis} 的 speaker_status 必须是 ${expectedSpeakers.join('/')}，实际 ${speaker}；不得把作者原意与 Agent 推论混写`,
      layer: 'layer3',
    })
  }
  if (candidate.directionality === 'directed' && (normalized?.data?.direction_basis ?? '').trim() === '') {
    layer3Errors.push({ code: RCA_CODES.DIRECTION_INVALID, message: '有向关系缺少方向判据', layer: 'layer3' })
  }
  if (candidate.arity === 'nary') {
    const hasWholeEvidence = (normalized?.evidence_refs ?? []).some(entry => ['supports', 'defines', 'exemplifies'].includes(entry.evidence_role))
    if (candidate.supports_whole_relation !== true || !hasWholeEvidence) {
      layer3Warnings.push({ code: RCA_CODES.NARY_INCOMPLETE, message: '多元关系缺少整体作用证据；只能作为候选，不能发布', layer: 'layer3' })
    }
  }
  if (candidate.reciprocal_group_key !== null && candidate.reciprocal_group_key !== undefined && candidate.reciprocal_paired !== true) {
    layer3Warnings.push({
      code: RCA_CODES.RECIPROCAL_INCOMPLETE,
      message: candidate.reciprocal_pair_reason === undefined
        ? '互惠反馈候选必须与反向候选成对校验；单条不能称为互惠关系'
        : `互惠反馈候选未成组：${candidate.reciprocal_pair_reason}`,
      layer: 'layer3',
    })
  }
  if (EQUIVALENCE_TYPES.has(candidate.relation_type)) {
    if ((normalized?.data?.boundary_conditions ?? []).length === 0) {
      layer3Errors.push({ code: RCA_CODES.LAYER_FAILED, message: `${candidate.relation_type} 必须写出不可等价项或边界条件`, layer: 'layer3' })
    }
    if ((normalized?.data?.alternative_explanations ?? []).length === 0) {
      layer3Errors.push({ code: RCA_CODES.LAYER_FAILED, message: `${candidate.relation_type} 必须写出竞争解释或定义差异`, layer: 'layer3' })
    }
  }
  if (!RELATION_TYPES[candidate.relation_type]) {
    layer3Errors.push({ code: RCA_CODES.RELATION_TYPE_INVALID, message: `关系类型不在白名单：${candidate.relation_type}`, layer: 'layer3' })
  }
  errors.push(...layer3Errors)
  warnings.push(...layer3Warnings)
  checks.layer3 = summarizeLayer(layer3Errors.length === 0 && layer3Warnings.length === 0, layer3Errors, layer3Warnings, {
    generation_basis: candidate.generation_basis,
    speaker_status: speaker,
    directionality: candidate.directionality,
    arity: candidate.arity,
  })

  // Layer 4: evidence, provenance and source revision.
  const layer4Errors = []
  const layer4Warnings = []
  const evidenceValidation = await validateEvidenceRefs(normalized?.evidence_refs ?? [], pendingContext)
  for (const message of evidenceValidation.errors) layer4Errors.push({ code: RCA_CODES.EVIDENCE_UNVERIFIABLE, message, layer: 'layer4' })
  for (const message of evidenceValidation.warnings) layer4Warnings.push({ code: RCA_CODES.EVIDENCE_UNVERIFIABLE, message, layer: 'layer4' })
  const counterValidation = await validateEvidenceRefs(normalized?.data?.counterevidence_refs ?? [], pendingContext)
  for (const message of counterValidation.errors) layer4Errors.push({ code: RCA_CODES.EVIDENCE_UNVERIFIABLE, message: `反证：${message}`, layer: 'layer4' })
  for (const message of counterValidation.warnings) layer4Warnings.push({ code: RCA_CODES.EVIDENCE_UNVERIFIABLE, message: `反证：${message}`, layer: 'layer4' })
  if ((normalized?.data?.counterevidence_refs ?? []).length > 0) {
    layer4Warnings.push({ code: RCA_CODES.EVIDENCE_UNVERIFIABLE, message: '存在反证/挑战材料：关系不能按单一支持证据发布，保留争议状态', layer: 'layer4' })
  }
  const revisionChecks = []
  for (const entry of normalized?.evidence_refs ?? []) {
    if (entry.source_revision === undefined || entry.source_revision === null) continue
    const current = await resolveHceReference(entry.source, context)
    const changed = !current.ok || current.revision !== entry.source_revision
    revisionChecks.push({ source: entry.source, recorded: entry.source_revision, current: current.revision, changed })
    if (changed) {
      layer4Errors.push({ code: RCA_CODES.SOURCE_CHANGED, message: `来源在候选生成后发生变化：${entry.source.ref_id}，必须重新生成与校验`, layer: 'layer4' })
    }
  }
  const derivation = normalized?.provenance?.derivation_kind
  if (['agent_inference', 'cross_source_synthesis'].includes(derivation) && (normalized?.provenance?.derived_from ?? []).length === 0) {
    layer4Errors.push({ code: RCA_CODES.CLAIM_INVALID, message: 'Agent 推论/跨来源综合必须列出 derived_from', layer: 'layer4' })
  }
  errors.push(...layer4Errors)
  warnings.push(...layer4Warnings)
  checks.layer4 = summarizeLayer(layer4Errors.length === 0, layer4Errors, layer4Warnings, {
    evidence_count: normalized?.evidence_refs?.length ?? 0,
    counterevidence_count: normalized?.data?.counterevidence_refs?.length ?? 0,
    revisions: revisionChecks,
  })

  // Layer 6: counterevidence search and existing relation conflicts.
  const layer6Errors = []
  const layer6Warnings = []
  let counter = { attempted: false, coverage: 'skipped', hits: [], warnings: [], high_risk: HIGH_RISK_RELATION_TYPES.includes(candidate.relation_type) }
  if (options.checkCounterevidence !== false) {
    counter = await searchRcaCounterevidence(context, candidate, rcaContext, resolved, { signal: options.signal })
    for (const warning of counter.warnings ?? []) layer6Warnings.push({ code: warning.code, message: warning.message, layer: 'layer6' })
  }
  const conflicts = await findRelationConflicts(context, relationInput)
  if (conflicts.length > 0) {
    layer6Warnings.push({ code: RCA_CODES.LAYER_FAILED, message: `已存在同端点但不同方向/类型的关系 ${conflicts.length} 条，需人工确认是否竞争或矛盾`, layer: 'layer6', conflicts })
  }
  if (counter.high_risk && counter.attempted !== true) {
    layer6Warnings.push({ code: RCA_CODES.EVIDENCE_UNVERIFIABLE, message: '高风险关系未能完成反证检索，不能发布', layer: 'layer6' })
  }
  if (options.checkCounterevidence !== false && counter.attempted !== true) {
    layer6Warnings.push({ code: RCA_CODES.EVIDENCE_UNVERIFIABLE, message: '本次未能执行反证检索：不声称已排除反例', layer: 'layer6' })
  }
  warnings.push(...layer6Warnings)
  checks.layer6 = summarizeLayer(layer6Errors.length === 0, layer6Errors, layer6Warnings, { counterevidence: counter, conflicts })

  // Layer 7: duplicate identity and version conflict.
  const layer7Errors = []
  const layer7Warnings = []
  const duplicate = await findExistingRelation(context, relationInput)
  if (duplicate.duplicate === true) layer7Warnings.push({ code: RCA_CODES.DUPLICATE, message: `关系已存在且内容相同：${duplicate.object_id}`, layer: 'layer7' })
  if (duplicate.conflict === true) layer7Errors.push({ code: RCA_CODES.STORE_CONFLICT, message: `关系 ID 已存在但内容不同：${duplicate.object_id}；必须走 revise 并说明变更原因`, layer: 'layer7' })
  errors.push(...layer7Errors)
  warnings.push(...layer7Warnings)
  checks.layer7 = summarizeLayer(layer7Errors.length === 0, layer7Errors, layer7Warnings, { duplicate })

  // Candidate disposition; lifecycle is derived here, never supplied by the model.
  const blocked = errors.length > 0
  let candidateStatus = blocked
    ? 'blocked'
    : duplicate.duplicate === true
      ? 'duplicate'
      : warnings.length > 0
        ? 'needs_review'
        : 'ready'
  // Only a directly stated textual relation may be "ready" under the default
  // policy; inference and synthesis always require review.
  if (candidateStatus === 'ready' && candidate.generation_basis !== 'explicit_textual') candidateStatus = 'needs_review'
  const suggestedLifecycle = candidateStatus === 'blocked'
    ? 'draft'
    : candidateStatus === 'duplicate'
      ? (duplicate.existing?.lifecycle_status ?? 'candidate')
      : candidateStatus === 'needs_review'
        ? 'under_review'
        : 'candidate'
  const publishEligible = candidateStatus === 'ready'
    && candidate.generation_basis === 'explicit_textual'
    && claimPlan.persisted === true
    && phase1?.ok === true
    && resolved?.policy?.auto_publish_explicit_relations === true
    && options.checkCounterevidence !== false

  return {
    ok: !blocked,
    candidate_id: candidate.candidate_id,
    candidate_key: candidate.candidate_key,
    candidate_status: candidateStatus,
    suggested_lifecycle_status: suggestedLifecycle,
    publish_eligible: publishEligible,
    errors,
    warnings,
    checks,
    relation: normalized,
    relation_input: relationInput,
    claim: {
      claim_id: claimPlan.claim_id,
      plan: claimPlan,
      persisted: claimPlan.persisted,
    },
    counterevidence: counter,
    duplicate,
    unresolved_endpoint_candidates: candidate.unresolved_endpoint_candidates ?? [],
    counter_queries: buildCounterQueries(candidate, rcaContext),
  }
}
