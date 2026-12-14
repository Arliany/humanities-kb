/**
 * ETSD nine-layer cognitive validation.
 *
 * Topology correctness, scope containment, semantic compatibility, mechanism
 * integrity, evidence, countermodels and identity are checked separately.
 * `ok` never means the theory is true.
 *
 * @module humanities-kb/lib/hce/etsd/validator
 */

import { normalizeHceObject } from '../model.js'
import { validateHceObject } from '../validate.js'
import { readJson } from '../../core/fsx.js'
import { layout } from '../../core/paths.js'
import { ETSD_CODES, MECHANISM_TYPES } from './constants.js'
import { findExistingMechanism, findExistingStructure } from './deduplicator.js'

function issue(collection, code, message, layer, extra = {}) {
  collection.push({ code, message, layer, ...extra })
}

function refKey(ref) {
  return `${ref?.ref_type}:${ref?.ref_id}`
}

function allEdges(candidate) {
  return candidate.pattern?.directed_edges ?? candidate.topology?.directed_edges ?? []
}

async function validateMechanismSemantics(context, object, errors, warnings) {
  const data = object.data ?? {}
  if (!MECHANISM_TYPES.includes(data.mechanism_type)) {
    issue(errors, ETSD_CODES.MECHANISM_INVALID, `mechanism_type 不在受控枚举：${data.mechanism_type}`, 'layer6')
  }
  if ((data.alternative_mechanisms ?? []).length === 0) {
    issue(warnings, ETSD_CODES.COUNTERMODEL_MISSING, '机制没有替代机制；只能作为候选，不能发布', 'layer6')
  }
  if (object.extensions?.etsd?.mechanism_grade === 'scaffold') {
    issue(warnings, ETSD_CODES.MECHANISM_INVALID, '机制是由拓扑生成的 scaffold，不是完整机制提案；不能作为理论结论', 'layer6')
  }
  const causalClaims = []
  for (const [index, stage] of (data.stages ?? []).entries()) {
    const linked = stage.claim_id !== null || (stage.relation_refs ?? []).length > 0 || (stage.evidence_refs ?? []).length > 0
    if (!linked) issue(errors, ETSD_CODES.MECHANISM_INVALID, `机制第 ${index + 1} 阶段没有 Claim / Relation / Evidence 连接`, 'layer6')
    if (!stage.claim_id) continue
    const claim = await readJson(layout(context.root).epistemicClaim(stage.claim_id)).catch(() => undefined)
    if (claim !== undefined) causalClaims.push({ index, claim })
  }
  if (data.mechanism_type === 'causal_candidate') {
    for (const { index, claim } of causalClaims) {
      if (claim.claim_type !== 'causal') {
        issue(errors, ETSD_CODES.SEMANTIC_UPGRADE, `causal_candidate 的第 ${index + 1} 阶段 Claim 不是 causal：${claim.claim_type}`, 'layer6')
      }
    }
    if (causalClaims.length === 0) issue(errors, ETSD_CODES.SEMANTIC_UPGRADE, 'causal_candidate 没有任何 causal Claim', 'layer6')
    if ((data.failure_conditions ?? []).length === 0) issue(errors, ETSD_CODES.CAUSAL_GATE_FAILED ?? ETSD_CODES.SEMANTIC_UPGRADE, 'causal_candidate 缺少 failure conditions / 混杂分析', 'layer6')
  }
}

/**
 * Validate one ETSD candidate.
 * @param {object} context `{ root }`.
 * @param {object} candidate `{ kind, object, pattern, topology, structure? }`.
 * @param {object} options `{ allowedRelationIds, policy, resolved, runId }`.
 */
export async function validateEtsdCandidate(context, candidate, options = {}) {
  const errors = []
  const warnings = []
  const checks = {}
  const object = candidate.object
  const phase1 = await validateHceObject(object, context)
  for (const message of phase1.errors) issue(errors, /无法解析|不存在/.test(message) ? ETSD_CODES.REFERENCE_UNRESOLVED : ETSD_CODES.TOPOLOGY_INVALID, message, 'layer1')
  for (const message of phase1.warnings) warnings.push({ code: ETSD_CODES.TOPOLOGY_INVALID, message, layer: 'layer1' })
  checks.layer1 = { ok: phase1.ok, fatal: phase1.fatal, error_count: phase1.errors.length }

  if (phase1.fatal === true) {
    return {
      ok: false,
      candidate_status: 'blocked',
      suggested_lifecycle_status: 'draft',
      publish_eligible: false,
      errors,
      warnings,
      checks,
      duplicate: { exists: false, duplicate: false, conflict: false },
    }
  }

  const edges = allEdges(candidate)
  const allowedRelationIds = options.allowedRelationIds ?? null
  const layer2Errors = []
  for (const edge of edges) {
    if (!edge.relation_ref) layer2Errors.push('topology edge 缺少 relation_ref')
    if (allowedRelationIds !== null && edge.relation_ref !== undefined && !allowedRelationIds.has(edge.relation_ref.ref_id)) {
      layer2Errors.push(`topology edge 引用了范围外关系：${edge.relation_ref.ref_id}`)
    }
  }
  for (const error of layer2Errors) issue(errors, ETSD_CODES.REFERENCE_UNRESOLVED, error, 'layer2')
  checks.layer2 = { ok: layer2Errors.length === 0, errors: layer2Errors }

  const layer3Errors = []
  const books = new Set([...(object.scope?.books ?? []), ...(options.scope?.books ?? [])])
  const allowedBooks = new Set(options.scope?.books ?? [])
  if (allowedBooks.size > 0 && options.scope?.allow_cross_book !== true) {
    for (const book of object.scope?.books ?? []) if (!allowedBooks.has(book)) layer3Errors.push(`结构包含范围外书籍：${book}`)
  }
  for (const error of layer3Errors) issue(errors, ETSD_CODES.SCOPE_LEAK, error, 'layer3')
  checks.layer3 = { ok: layer3Errors.length === 0, books: [...books] }

  const layer5Errors = []
  const topology = candidate.topology ?? candidate.object.extensions?.etsd?.topology ?? {}
  if (candidate.pattern?.pattern_type === 'chain' && candidate.pattern.semantic_chain_kind === 'causal_candidate') {
    const allCausal = edges.every(edge => edge.relation_type === 'causes' && (edge.claim_types ?? []).includes('causal'))
    if (!allCausal) issue(layer5Errors, ETSD_CODES.SEMANTIC_UPGRADE, 'chain 被声明为 causal_candidate，但不是每条边都有 causal Claim', 'layer5')
  }
  if (candidate.pattern?.pattern_type === 'feedback_loop') {
    if (topology.cycle_detected !== true) issue(layer5Errors, ETSD_CODES.TOPOLOGY_INVALID, 'feedback_loop 缺少 cycle_detected=true', 'layer5')
    if (topology.feedback_interpretation_supported === true && topology.independent_claim_and_evidence !== true) {
      issue(layer5Errors, ETSD_CODES.SEMANTIC_UPGRADE, '反馈机制声称成立，但 Claim/证据不独立', 'layer5')
    }
  }
  if (candidate.pattern?.pattern_type === 'conditional_structure' && (candidate.pattern.gaps ?? []).length > 0) {
    issue(warnings, ETSD_CODES.PATTERN_INVALID, `条件结构存在缺口：${candidate.pattern.gaps.join(', ')}`, 'layer5')
  }
  if (candidate.pattern?.pattern_type === 'multi_level' && (candidate.pattern.levels ?? []).length < 2) {
    issue(layer5Errors, ETSD_CODES.SEMANTIC_UPGRADE, 'multi_level 缺少两个以上显式层次来源', 'layer5')
  }
  if (candidate.pattern?.pattern_type === 'network' && candidate.pattern.low_quality === true) {
    issue(warnings, ETSD_CODES.PATTERN_INVALID, 'network 主要由低质量 candidate 边构成，只能作为候选', 'layer5')
  }
  if (candidate.pattern?.pattern_type === 'contradictory_structure') {
    if (candidate.pattern.scope_comparable === false) {
      issue(warnings, ETSD_CODES.PATTERN_INVALID, '竞争结构涉及的 scope 不可直接比较，不能宣称逻辑矛盾', 'layer5')
    }
    if (candidate.pattern.claim_comparison_available !== true) {
      issue(warnings, ETSD_CODES.PATTERN_INVALID, '支持/挑战关系针对同一 target，但未做命题级比较；只能作为 opposing arguments candidate', 'layer5')
    }
  }
  for (const error of layer5Errors) errors.push(error)
  checks.layer5 = { ok: layer5Errors.length === 0 }

  if (candidate.kind === 'mechanism') await validateMechanismSemantics(context, object, errors, warnings)
  checks.layer6 = { ok: !errors.some(error => error.layer === 'layer6') }

  const layer7Errors = []
  for (const edge of edges) {
    if ((edge.evidence_refs ?? []).length === 0 && (edge.claim_refs ?? []).length === 0) layer7Errors.push(`关系 ${edge.relation_ref?.ref_id} 没有证据或 Claim`)
  }
  if ((object.provenance?.derived_from ?? []).length === 0) layer7Errors.push('ETSD 对象缺少 derived_from 推论链')
  for (const error of layer7Errors) issue(errors, ETSD_CODES.EVIDENCE_MISSING, error, 'layer7')
  checks.layer7 = { ok: layer7Errors.length === 0 }

  const layer8Warnings = []
  const reviewStatus = object.extensions?.etsd?.adversarial_review?.status
  const adversarialChecked = ['passed', 'passed_with_warnings'].includes(reviewStatus)
  const hasCounter = (object.data?.counterevidence_refs ?? []).length > 0
  const hasAlternative = (object.data?.alternative_structure_refs ?? []).length > 0
  if (options.policy?.require_adversarial_review !== false && !adversarialChecked && !hasCounter && !hasAlternative) {
    issue(layer8Warnings, ETSD_CODES.COUNTERMODEL_MISSING, '未执行对抗复核，也没有反证或替代结构；只能 under_review', 'layer8')
  }
  warnings.push(...layer8Warnings)
  checks.layer8 = { ok: layer8Warnings.length === 0 }

  const duplicate = candidate.kind === 'mechanism'
    ? await findExistingMechanism(context, object)
    : await findExistingStructure(context, object)
  const layer9Errors = []
  if (duplicate.conflict === true) layer9Errors.push(`对象 ID 冲突：${duplicate.object_id} 已存在但内容不同`)
  if (candidate.kind === 'structure' && (object.data?.structure_key ?? '') === '') layer9Errors.push('structure_key 不能为空')
  if (candidate.kind === 'mechanism' && (object.data?.mechanism_key ?? '') === '') layer9Errors.push('mechanism_key 不能为空')
  for (const error of layer9Errors) issue(errors, ETSD_CODES.IDENTITY_CONFLICT, error, 'layer9')
  checks.layer9 = { ok: layer9Errors.length === 0, duplicate }

  const blocked = errors.length > 0
  let candidateStatus = blocked ? 'blocked' : duplicate.duplicate ? 'duplicate' : warnings.length > 0 ? 'needs_review' : 'ready'
  const suggested = blocked ? 'draft' : candidateStatus === 'needs_review' ? 'under_review' : 'candidate'
  return {
    ok: !blocked,
    candidate_status: candidateStatus,
    suggested_lifecycle_status: suggested,
    publish_eligible: false,
    errors,
    warnings,
    checks,
    duplicate,
  }
}
