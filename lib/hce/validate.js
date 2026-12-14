/**
 * HCE object validation.
 *
 * Three kinds of state are kept apart on purpose:
 *
 *   - lifecycle says how far an object has got (`draft` … `published`);
 *   - epistemic status lives on the referenced claim and is never re-decided here;
 *   - validation says whether the object's own structure, references and evidence
 *     pass programmatic checks.
 *
 * So an object can be `published` with an unresolved scholarly disagreement, and
 * a `passed` validation never means "the claim is true".
 *
 * `fatal` marks issues that make the object unreadable or unsafe to store at all
 * (unknown type, bad id, unknown enum, a two-participant hyperedge). Ordinary
 * incompleteness is an error, but a draft may still be saved while recording it.
 *
 * @module humanities-kb/lib/hce/validate
 */

import { CODES, HkbError } from '../core/errors.js'
import { readJson } from '../core/fsx.js'
import { layout } from '../core/paths.js'
import {
  BRIDGE_TYPES,
  CONDITIONAL_RELATION_TYPES,
  DERIVATION_KINDS,
  DERIVATION_REQUIRES_UPSTREAM,
  DISCOVERY_STAGES,
  EVIDENCE_ROLES,
  FOCUS_LEVELS,
  GAP_TYPES,
  HCE_MODEL_VERSION,
  LENS_KINDS,
  LIFECYCLE_STATUSES,
  OBJECT_TYPES,
  PATTERN_TYPES,
  PROPOSAL_STATUSES,
  RELATION_TYPES,
  SUPPORTED_MODEL_VERSIONS,
  VALIDATOR_VERSION,
} from './constants.js'
import { isObjectIdOfType } from './ids.js'
import { resolveHceReference } from './references.js'
import { validateEvidenceRefs } from './evidence.js'
import { loadClaim } from './adapters/epistemic.js'

const GENEALOGY_VOCABULARY = new Set([
  'influenced_by', 'influenced', 'cites', 'responds_to', 'inherits', 'continues',
  'borrows_from', 'transforms', 'reconceptualizes', 'criticizes', 'rejects',
  'ruptures_with', 'translated_into', 'localized_as', 'received_by', 'appropriated_by',
])

const SEMVER = /^\d+\.\d+\.\d+$/
const STRICT_LIFECYCLES = new Set(['under_review', 'published'])

function pushIssue(collection, message, fatal) {
  collection.push(message)
  return fatal === true
}

async function checkRefList(refs, context, errors, warnings, label, expected = null) {
  const results = []
  for (let index = 0; index < (Array.isArray(refs) ? refs.length : 0); index += 1) {
    const ref = refs[index]
    const result = await resolveHceReference(ref, context)
    results.push(result)
    if (result.status === 'withdrawn') {
      warnings.push(`${label}[${index}] 指向已撤回对象：${ref.ref_id}（不能作为有效节点）`)
    } else if (!result.ok) {
      errors.push(`${label}[${index}] 无法解析：${result.errors.join('；')}`)
    } else if (expected !== null && result.ref.ref_type !== expected) {
      errors.push(`${label}[${index}] 应为 ${expected}，实际 ${result.ref.ref_type}`)
    }
    for (const warning of result.warnings) {
      if (!warnings.includes(warning)) warnings.push(warning)
    }
  }
  return results
}

async function checkEvidence(refs, context, errors, warnings, label) {
  const result = await validateEvidenceRefs(refs, context)
  for (const error of result.errors) errors.push(`${label}: ${error}`)
  for (const warning of result.warnings) warnings.push(`${label}: ${warning}`)
  return result
}

/** Validate the outer envelope; returns structural problems (all fatal). */
function checkEnvelope(object, errors) {
  let fatal = false
  if (!SUPPORTED_MODEL_VERSIONS.includes(object.hce_model_version)) {
    fatal = pushIssue(errors, `不支持的 hce_model_version：${object.hce_model_version}（支持：${SUPPORTED_MODEL_VERSIONS.join(', ')}）`, true) || fatal
  }
  const definition = OBJECT_TYPES[object.object_type]
  if (definition === undefined) {
    fatal = pushIssue(errors, `未知的 object_type：${object.object_type}`, true) || fatal
  } else if (!isObjectIdOfType(object.object_type, object.object_id)) {
    fatal = pushIssue(errors, `object_id 不符合 ${object.object_type} 的前缀/格式：${object.object_id}`, true) || fatal
  }
  if (!SEMVER.test(String(object.object_version))) {
    fatal = pushIssue(errors, `object_version 必须是 x.y.z：${object.object_version}`, true) || fatal
  }
  if (!LIFECYCLE_STATUSES.includes(object.lifecycle_status)) {
    fatal = pushIssue(errors, `未知的 lifecycle_status：${object.lifecycle_status}（允许：${LIFECYCLE_STATUSES.join(', ')}）`, true) || fatal
  }
  if (typeof object.title !== 'string' || object.title.trim() === '') {
    fatal = pushIssue(errors, '缺少必填字段：title', true) || fatal
  }
  if (object.scope === null || typeof object.scope !== 'object' || Array.isArray(object.scope)) {
    fatal = pushIssue(errors, '缺少必填字段：scope', true) || fatal
  }
  if (object.data === null || typeof object.data !== 'object' || Array.isArray(object.data)) {
    fatal = pushIssue(errors, '缺少必填字段：data', true) || fatal
  }
  if (object.extensions === null || typeof object.extensions !== 'object' || Array.isArray(object.extensions)) {
    fatal = pushIssue(errors, 'extensions 必须是对象', true) || fatal
  }
  const provenance = object.provenance ?? {}
  if (!DERIVATION_KINDS.includes(provenance.derivation_kind)) {
    fatal = pushIssue(errors, `未知的 derivation_kind：${provenance.derivation_kind ?? '(空)'}（允许：${DERIVATION_KINDS.join(', ')}）`, true) || fatal
  }
  return fatal
}

async function validateConcept(object, context, errors, warnings, strict) {
  const data = object.data
  if (!data.unresolved_identity && (typeof data.canonical_label !== 'string' || data.canonical_label.trim() === '')) {
    errors.push('Concept 缺少 canonical_label')
  }
  if (!data.unresolved_identity && (typeof data.conceptual_definition !== 'string' || data.conceptual_definition.trim().length < 10)) {
    // A concept without a definition is incomplete content, not a structural
    // failure: a draft may keep it, but the gap is recorded as an error so it
    // cannot silently pass as a finished object.
    errors.push('Concept 的 conceptual_definition 至少需要 10 个字，或标记 unresolved_identity=true')
  }
  if (data.unresolved_identity === true) warnings.push('概念身份尚未确定：不得据此自动合并同名词项')
  if (data.similarity_score !== undefined || data.merged_from_similarity === true || data.auto_merged === true) {
    errors.push('检索相似度只能召回候选，不能作为概念合并的依据（移除 similarity_score / auto_merged）')
  }
  await checkRefList(data.source_card_refs, context, errors, warnings, 'concept.source_card_refs', 'knowledge_card')
  await checkRefList(data.claim_refs, context, errors, warnings, 'concept.claim_refs')
  await checkRefList(data.related_sense_refs, context, errors, warnings, 'concept.related_sense_refs')
}

async function validateRelation(object, context, errors, warnings, strict) {
  const data = object.data
  let fatal = false
  if (Object.prototype.hasOwnProperty.call(data, 'similarity_score') || object.extensions?.retrieval_similarity !== undefined) {
    fatal = pushIssue(errors, '检索相似度不能直接写入 HCE relation：先找到可评估主张与证据', true) || fatal
  }
  if (GENEALOGY_VOCABULARY.has(data.relation_type)) {
    fatal = pushIssue(errors, `思想影响关系不能由 HCE relation 表达：${data.relation_type} 必须登记为 genealogy_edge（E1–E5 规则）`, true) || fatal
    return fatal
  }
  const definition = RELATION_TYPES[data.relation_type]
  if (definition === undefined) {
    return pushIssue(errors, `未知的 relation_type：${data.relation_type}（允许：${Object.keys(RELATION_TYPES).join(', ')}）`, true)
  }
  if (data.relation_family !== definition.family) {
    errors.push(`relation_family 与类型不符：${data.relation_family} ≠ ${definition.family}`)
  }
  if (!['binary', 'nary'].includes(data.arity)) fatal = pushIssue(errors, `未知的 arity：${data.arity}`, true) || fatal
  if (!['directed', 'symmetric', 'nary'].includes(data.directionality)) fatal = pushIssue(errors, `未知的 directionality：${data.directionality}`, true) || fatal
  if (definition.directionality === 'symmetric' && data.directionality !== 'symmetric') {
    fatal = pushIssue(errors, `对称关系 ${data.relation_type} 的 directionality 必须是 symmetric`, true) || fatal
  }
  if (definition.directionality !== 'symmetric' && definition.directionality !== 'nary' && data.directionality === 'symmetric') {
    fatal = pushIssue(errors, `有向关系 ${data.relation_type} 不能标记为 symmetric`, true) || fatal
  }
  if (data.arity === 'nary' && data.directionality !== 'nary') {
    errors.push('arity=nary 的关系 directionality 必须是 nary')
  }

  const participants = Array.isArray(data.participants) ? data.participants : []
  if (data.arity === 'nary') {
    if (participants.length < 3) fatal = pushIssue(errors, `多元关系至少需要三个参与者，当前 ${participants.length} 个`, true) || fatal
    participants.forEach((participant, index) => {
      if (typeof participant.role !== 'string' || participant.role.trim() === '') {
        fatal = pushIssue(errors, `多元关系 participants[${index}] 缺少参与角色（role）`, true) || fatal
      }
    })
  } else if (participants.length !== 2) {
    fatal = pushIssue(errors, `二元关系必须恰好有两个参与者，当前 ${participants.length} 个`, true) || fatal
  }
  for (let index = 0; index < participants.length; index += 1) {
    const resolved = await resolveHceReference(participants[index].ref, context)
    if (!resolved.ok) errors.push(`participants[${index}] 无法解析：${resolved.errors.join('；')}`)
    for (const warning of resolved.warnings) warnings.push(`participants[${index}]: ${warning}`)
  }

  if (typeof data.mechanism_explanation !== 'string' || data.mechanism_explanation.trim().length < 12) {
    errors.push('关系必须说明机制或理由（mechanism_explanation ≥12 字）')
  }
  if (typeof data.scope_note !== 'string' || data.scope_note.trim() === '') {
    errors.push('关系必须说明适用范围（scope_note）')
  }
  if (CONDITIONAL_RELATION_TYPES.includes(data.relation_type)) {
    if ((data.conditions ?? []).length === 0) errors.push(`关系 ${data.relation_type} 必须写出成立条件（conditions）`)
    if ((data.boundary_conditions ?? []).length === 0) errors.push(`关系 ${data.relation_type} 必须写出边界或限制因素（boundary_conditions）`)
  }
  if (data.reciprocal === true) {
    errors.push('不能用一条双向边表达互惠反馈：请保存两条各有方向、证据和主张的关系，并用 reciprocal_group_id 关联')
  }
  if (data.reciprocal_group_id !== null && data.reciprocal_group_id !== undefined && data.directionality !== 'directed') {
    errors.push('reciprocal_group_id 只能用于有向关系')
  }

  const claimRefs = Array.isArray(object.claim_refs) ? object.claim_refs : []
  if (claimRefs.length === 0 && (data.claim_id === null || data.claim_id === undefined)) {
    errors.push('关系必须引用一条认识论主张（claim_refs / data.claim_id）')
  }
  const claimResults = await checkRefList(claimRefs, context, errors, warnings, 'relation.claim_refs')
  for (const result of claimResults) {
    if (result.ok && result.target?.record !== undefined && result.ref.ref_type === 'epistemic_claim') {
      const claim = result.target.record
      if (data.relation_type === 'causes' && claim.claim_type !== 'causal') {
        errors.push(`因果关系的 claim 必须是 causal 类型，当前是 ${claim.claim_type}`)
      }
    }
  }

  if (data.relation_type === 'causes') {
    const claimId = data.claim_id ?? claimRefs[0]?.ref_id
    if (claimId === null || claimId === undefined) {
      errors.push('因果关系缺少认识论主张：causes 必须链接 causal claim')
    } else {
      const claim = await loadClaim(context, claimId)
      if (claim === undefined) errors.push(`因果关系引用的 claim 不存在：${claimId}`)
      else if (claim.claim_type !== 'causal') errors.push(`因果关系的 claim 必须是 causal 类型，当前是 ${claim.claim_type}`)
    }
    if (String(data.mechanism_explanation ?? '').trim().length < 20) errors.push('因果关系必须给出机制说明（≥20 字）')
    if ((data.conditions ?? []).length === 0) errors.push('因果关系必须给出适用条件')
    if ((data.alternative_explanations ?? []).length === 0) errors.push('因果关系必须给出竞争解释')
    if ((data.boundary_conditions ?? []).length === 0) errors.push('因果关系必须给出混杂/限制因素')
  }

  await checkRefList(data.related_genealogy_edge_refs, context, errors, warnings, 'relation.related_genealogy_edge_refs', 'genealogy_edge')
  await checkRefList(data.linked_schema_refs, context, errors, warnings, 'relation.linked_schema_refs', 'ideational_schema')
  await checkEvidence(data.counterevidence_refs, context, errors, warnings, 'relation.counterevidence_refs')

  // A formal relation with no evidence must say it is an assumption.
  const hasEvidence = (object.evidence_refs ?? []).length > 0
  if (!hasEvidence && strict && typeof data.assumption_note !== 'string') {
    errors.push('关系没有证据引用时，必须用 assumption_note 明确标记为假设/推论')
  }
  return fatal
}

async function validateMechanism(object, context, errors, warnings, strict) {
  const data = object.data
  if (String(data.explanandum ?? '').trim() === '') errors.push('Mechanism 缺少 explanandum：必须说明它解释什么现象')
  if (String(data.mechanism_type ?? '').trim() === '') errors.push('Mechanism 缺少 mechanism_type')
  if (String(data.scope_note ?? '').trim() === '') errors.push('Mechanism 缺少 scope_note')
  const stages = Array.isArray(data.stages) ? data.stages : []
  if (stages.length === 0) errors.push('Mechanism 至少需要一个阶段（stages）')
  for (let index = 0; index < stages.length; index += 1) {
    const stage = stages[index]
    if (String(stage.description ?? '').trim() === '') errors.push(`mechanism.stages[${index}] 缺少 description`)
    const linked = stage.claim_id !== null || (stage.relation_refs ?? []).length > 0 || (stage.evidence_refs ?? []).length > 0
    if (!linked) {
      const message = `mechanism.stages[${index}] 必须链接 claim、relation 或 evidence，不能只是一句描述`
      if (strict) errors.push(message)
      else warnings.push(message)
    }
    if (stage.claim_id !== null && stage.claim_id !== undefined) {
      const claim = await resolveHceReference({ ref_type: 'epistemic_claim', ref_id: stage.claim_id }, context)
      if (!claim.ok) errors.push(`mechanism.stages[${index}] 的 claim_id 无法解析：${stage.claim_id}`)
    }
    for (const ref of stage.relation_refs ?? []) {
      const resolved = await resolveHceReference(ref, context)
      if (!resolved.ok) errors.push(`mechanism.stages[${index}] 的关系引用无法解析：${ref.ref_id}`)
      else if (resolved.ref.ref_type !== 'hce_relation') errors.push(`mechanism.stages[${index}] 的关系引用必须是 hce_relation：${ref.ref_id}`)
    }
    for (const ref of stage.participant_refs ?? []) {
      const resolved = await resolveHceReference(ref, context)
      if (!resolved.ok) errors.push(`mechanism.stages[${index}] 的参与者引用无法解析：${ref.ref_id}`)
    }
    if ((stage.evidence_refs ?? []).length > 0) {
      const stageEvidence = await validateEvidenceRefs(stage.evidence_refs, context)
      for (const message of stageEvidence.errors) errors.push(`mechanism.stages[${index}] 证据：${message}`)
      for (const message of stageEvidence.warnings) warnings.push(`mechanism.stages[${index}] 证据：${message}`)
    }
  }
  if ((data.alternative_mechanisms ?? []).length === 0) {
    const message = 'Mechanism 没有替代机制：至少说明一个竞争解释，或明确标记为未发现'
    if (strict) errors.push(message)
    else warnings.push(message)
  }
  await checkRefList(data.feedback_relation_refs, context, errors, warnings, 'mechanism.feedback_relation_refs', 'hce_relation')
  await checkRefList(data.linked_theory_refs, context, errors, warnings, 'mechanism.linked_theory_refs', 'hce_theory')
  await checkRefList(data.linked_schema_refs, context, errors, warnings, 'mechanism.linked_schema_refs', 'ideational_schema')
}

async function validateTheory(object, context, errors, warnings, strict) {
  const data = object.data
  if (String(data.theory_label ?? '').trim() === '') errors.push('Theory 缺少 theory_label')
  if (String(data.central_problem ?? '').trim() === '') errors.push('Theory 缺少 central_problem')
  if ((data.ontological_commitments ?? []).length === 0 && (data.epistemological_commitments ?? []).length === 0) {
    const message = 'Theory 必须记录本体论或认识论前提'
    if (strict) errors.push(message)
    else warnings.push(message)
  }
  if ((data.explanatory_targets ?? []).length === 0) errors.push('Theory 必须说明解释目标（explanatory_targets）')
  if ((data.methods_and_evidence_standards ?? []).length === 0) errors.push('Theory 必须说明方法与证据标准')
  if ((data.scope_conditions ?? []).length === 0 && (data.known_limits ?? []).length === 0) {
    errors.push('Theory 必须说明适用范围或已知限制')
  }
  await checkRefList(data.core_concept_refs, context, errors, warnings, 'theory.core_concept_refs', 'hce_concept')
  await checkRefList(data.core_claim_refs, context, errors, warnings, 'theory.core_claim_refs', 'epistemic_claim')
  await checkRefList(data.mechanism_refs, context, errors, warnings, 'theory.mechanism_refs', 'hce_mechanism')
  await checkRefList(data.source_card_refs, context, errors, warnings, 'theory.source_card_refs', 'knowledge_card')
  await checkRefList(data.schema_refs, context, errors, warnings, 'theory.schema_refs', 'ideational_schema')
}

async function validateLens(object, context, errors, warnings, strict) {
  const data = object.data
  if (String(data.lens_name ?? '').trim() === '') errors.push('Lens 缺少 lens_name')
  let fatal = false
  if (!LENS_KINDS.includes(data.lens_kind)) {
    fatal = pushIssue(errors, `未知的 lens_kind：${data.lens_kind}（允许：${LENS_KINDS.join(', ')}）`, true) || fatal
  }
  const required = [
    ['typical_questions', '典型问题'],
    ['analysis_procedure', '分析程序'],
    ['admissible_evidence', '可接受证据'],
    ['forbidden_inferences', '禁止推论'],
    ['known_blind_spots', '已知盲点'],
  ]
  for (const [field, label] of required) {
    if ((data[field] ?? []).length === 0) {
      const message = `Lens 缺少 ${label}（${field}）：仅凭名称不能构成可复用的认知工具`
      if (strict) errors.push(message)
      else warnings.push(message)
    }
  }
  if (String(data.scope_and_limits ?? '').trim() === '') {
    const message = 'Lens 缺少 scope_and_limits'
    if (strict) errors.push(message)
    else warnings.push(message)
  }
  await checkRefList(data.theory_refs, context, errors, warnings, 'lens.theory_refs', 'hce_theory')
  return fatal
}

async function validateStructure(object, context, errors, warnings, strict) {
  const data = object.data
  let fatal = false
  if (!PATTERN_TYPES.includes(data.pattern_type)) {
    fatal = pushIssue(errors, `未知的 pattern_type：${data.pattern_type}`, true) || fatal
  }
  if (!DISCOVERY_STAGES.includes(data.discovery_stage)) {
    fatal = pushIssue(errors, `未知的 discovery_stage：${data.discovery_stage}`, true) || fatal
  }
  if (String(data.structural_question ?? '').trim() === '') errors.push('Structure 缺少 structural_question')
  if (String(data.inference_description ?? '').trim() === '') errors.push('Structure 缺少 inference_description：必须说明如何从组件推导出该结构')
  const components = Array.isArray(data.component_refs) ? data.component_refs : []
  if (components.length < 2) errors.push('Structure 至少需要两个组件引用（component_refs）')
  if (data.pattern_type === 'chain' && (data.ordered_stages ?? []).length < 2) {
    errors.push('chain 模式必须给出至少两个有序阶段（ordered_stages）')
  }
  for (let index = 0; index < components.length; index += 1) {
    const resolved = await resolveHceReference(components[index], context)
    if (!resolved.ok) errors.push(`structure.component_refs[${index}] 无法解析：${resolved.errors.join('；')}`)
  }

  // Every stage is a claim: its claim/relation/participant/evidence refs must
  // resolve individually; a non-empty array is not proof of a valid link.
  const stages = Array.isArray(data.ordered_stages) ? data.ordered_stages : []
  for (let index = 0; index < stages.length; index += 1) {
    const stage = stages[index]
    if (String(stage.description ?? '').trim() === '') errors.push(`structure.ordered_stages[${index}] 缺少 description`)
    for (const ref of stage.participant_refs ?? []) {
      const resolved = await resolveHceReference(ref, context)
      if (!resolved.ok) errors.push(`structure.ordered_stages[${index}] 的 participant_ref 无法解析：${ref.ref_id}`)
    }
    for (const ref of stage.relation_refs ?? []) {
      const resolved = await resolveHceReference(ref, context)
      if (!resolved.ok) errors.push(`structure.ordered_stages[${index}] 的 relation_ref 无法解析：${ref.ref_id}`)
      else if (resolved.ref.ref_type !== 'hce_relation') errors.push(`structure.ordered_stages[${index}] 的 relation_ref 必须是 hce_relation：${ref.ref_id}`)
    }
    if (stage.claim_id !== null && stage.claim_id !== undefined) {
      const claim = await resolveHceReference({ ref_type: 'epistemic_claim', ref_id: stage.claim_id }, context)
      if (!claim.ok) errors.push(`structure.ordered_stages[${index}] 的 claim_id 无法解析：${stage.claim_id}`)
    }
    if ((stage.evidence_refs ?? []).length > 0) {
      const stageEvidence = await validateEvidenceRefs(stage.evidence_refs, context)
      for (const message of stageEvidence.errors) errors.push(`structure.ordered_stages[${index}] 证据：${message}`)
      for (const message of stageEvidence.warnings) warnings.push(`structure.ordered_stages[${index}] 证据：${message}`)
    }
    const linked = stage.claim_id !== null || (stage.relation_refs ?? []).length > 0 || (stage.evidence_refs ?? []).length > 0
    if (!linked) errors.push(`structure.ordered_stages[${index}] 必须链接 claim、relation 或 evidence 之一`)
  }
  for (const [index, role] of (data.participant_roles ?? []).entries()) {
    if (String(role?.role ?? '').trim() === '') errors.push(`structure.participant_roles[${index}] 缺少 role`)
    const resolved = await resolveHceReference(role?.ref, context)
    if (!resolved.ok) errors.push(`structure.participant_roles[${index}] 的 ref 无法解析：${role?.ref?.ref_id ?? '(空)'}`)
  }

  await checkRefList(data.derived_from_refs, context, errors, warnings, 'structure.derived_from_refs')
  await checkRefList(data.supporting_claim_refs, context, errors, warnings, 'structure.supporting_claim_refs', 'epistemic_claim')
  await checkRefList(data.alternative_structure_refs, context, errors, warnings, 'structure.alternative_structure_refs', 'hce_structure')
  await checkEvidence(data.counterevidence_refs, context, errors, warnings, 'structure.counterevidence_refs')

  // Pattern-specific topology. ETSD writes extensions.etsd.topology; older
  // structures fall back to the weaker envelope checks for compatibility.
  const topology = object.extensions?.etsd?.topology ?? null
  const conditionalTypes = new Set(['conditions', 'enables', 'inhibits', 'moderates', 'mediates'])
  if (topology === null) {
    if (data.pattern_type === 'conditional_structure') {
      if ((data.conditions ?? []).length === 0) errors.push('conditional_structure 必须写出条件（conditions）')
      if (stringList(data.boundary_conditions).length === 0) errors.push('conditional_structure 必须写出边界（boundary_conditions）')
    }
    if (data.pattern_type === 'network' && components.length < 4) errors.push('network 至少需要四个组件引用')
    if (data.pattern_type === 'multi_level' && (data.participant_roles ?? []).length < 2) errors.push('multi_level 至少需要两个带层次的角色')
    if (data.pattern_type === 'contradictory_structure'
      && (data.alternative_structure_refs ?? []).length === 0
      && (data.counterevidence_refs ?? []).length === 0) {
      errors.push('contradictory_structure 必须保留竞争结构或反证')
    }
    if (data.pattern_type === 'feedback_loop' && components.length < 2) errors.push('feedback_loop 至少需要两条关系')
    return fatal
  }
  const edges = Array.isArray(topology.directed_edges) ? topology.directed_edges : []
  for (const [index, edge] of edges.entries()) {
    const resolved = await resolveHceReference(edge.relation_ref, context)
    if (!resolved.ok) errors.push(`topology.directed_edges[${index}] 的 relation_ref 无法解析：${edge.relation_ref?.ref_id ?? '(空)'}`)
    else if (resolved.ref.ref_type !== 'hce_relation') errors.push(`topology.directed_edges[${index}] 的 relation_ref 必须是 hce_relation`)
    if (edge.from_ref !== undefined) {
      const from = await resolveHceReference(edge.from_ref, context)
      if (!from.ok) errors.push(`topology.directed_edges[${index}] 的 from_ref 无法解析`)
    }
    if (edge.to_ref !== undefined) {
      const to = await resolveHceReference(edge.to_ref, context)
      if (!to.ok) errors.push(`topology.directed_edges[${index}] 的 to_ref 无法解析`)
    }
  }
  const refKey = ref => `${ref?.ref_type}:${ref?.ref_id}`
  if (data.pattern_type === 'chain') {
    if (edges.length < 2) errors.push('chain 拓扑至少需要两条有向边')
    const seen = new Set()
    for (let index = 0; index < edges.length; index += 1) {
      const key = refKey(edges[index].relation_ref)
      if (seen.has(key)) errors.push('chain 不能重复使用同一条关系')
      seen.add(key)
      if (index > 0 && refKey(edges[index - 1].to_ref) !== refKey(edges[index].from_ref)) {
        errors.push(`chain 在第 ${index} 条边处断开：上一条 to 与下一条 from 不一致`)
      }
    }
  }
  if (data.pattern_type === 'branching') {
    const grouped = new Map()
    for (const edge of edges) {
      const from = refKey(edge.from_ref)
      if (!grouped.has(from)) grouped.set(from, new Set())
      grouped.get(from).add(refKey(edge.to_ref))
    }
    if (![...grouped.values()].some(targets => targets.size >= 2)) errors.push('branching 拓扑必须存在同一 source 的两个以上目标')
  }
  if (data.pattern_type === 'convergence') {
    const grouped = new Map()
    for (const edge of edges) {
      const to = refKey(edge.to_ref)
      if (!grouped.has(to)) grouped.set(to, new Set())
      grouped.get(to).add(refKey(edge.from_ref))
    }
    if (![...grouped.values()].some(sources => sources.size >= 2)) errors.push('convergence 拓扑必须存在同一 target 的两个以上来源')
  }
  if (data.pattern_type === 'feedback_loop') {
    if (edges.length < 2) errors.push('feedback_loop 至少包含两条有向关系')
    if (topology.cycle_detected !== true) errors.push('feedback_loop 必须记录 cycle_detected=true')
    if (edges.length >= 2 && refKey(edges[edges.length - 1].to_ref) !== refKey(edges[0].from_ref)) {
      errors.push('feedback_loop 的边没有首尾相接形成闭环')
    }
    if (topology.feedback_interpretation_supported === true && topology.independent_claim_and_evidence !== true) {
      errors.push('feedback_loop 声称反馈机制成立，但未证明各边 Claim 与证据独立')
    }
  }
  if (data.pattern_type === 'conditional_structure') {
    if ((data.conditions ?? []).length === 0) errors.push('conditional_structure 必须写出条件（conditions）')
    if (stringList(data.boundary_conditions).length === 0) errors.push('conditional_structure 必须写出边界（boundary_conditions）')
    const types = edges.map(edge => edge.relation_type).filter(Boolean)
    if (!types.some(type => conditionalTypes.has(type))) errors.push('conditional_structure 的边必须包含条件/促进/抑制/调节类关系')
  }
  if (data.pattern_type === 'multi_level') {
    const levels = new Set((topology.levels ?? []).map(entry => entry.level).filter(Boolean))
    if (levels.size < 2) errors.push('multi_level 必须提供至少两个有来源的分析层次标签')
  }
  if (data.pattern_type === 'network') {
    if ((topology.node_count ?? 0) < 4) errors.push('network 至少需要四个不同概念节点')
    if (edges.length < 4) errors.push('network 至少需要四条有效关系')
  }
  if (data.pattern_type === 'contradictory_structure') {
    if ((data.alternative_structure_refs ?? []).length === 0
      && (data.counterevidence_refs ?? []).length === 0
      && (topology.contradictions ?? []).length === 0) {
      errors.push('contradictory_structure 必须保留竞争结构、反证或矛盾记录')
    }
  }
  return fatal
}

function stringList(value) {
  return Array.isArray(value) ? value.filter(item => String(item ?? '').trim() !== '') : []
}

async function validateFramework(object, context, errors, warnings, strict) {
  const data = object.data
  if (String(data.central_problem ?? '').trim() === '') errors.push('Framework 缺少 central_problem')
  if ((data.framework_scope?.disciplines ?? []).length === 0) errors.push('Framework 缺少 framework_scope.disciplines')
  const constituentGroups = [
    ['constituent_schema_refs', 'ideational_schema'],
    ['concept_refs', 'hce_concept'],
    ['theory_refs', 'hce_theory'],
    ['mechanism_refs', 'hce_mechanism'],
    ['structure_refs', 'hce_structure'],
    ['lens_refs', 'hce_lens'],
  ]
  let constituentCount = 0
  for (const [field, expected] of constituentGroups) {
    const list = Array.isArray(data[field]) ? data[field] : []
    constituentCount += list.length
    await checkRefList(list, context, errors, warnings, `framework.${field}`, expected)
  }
  if (constituentCount === 0) errors.push('Framework 至少引用一个已有图式、理论、机制或结构；只有标题的框架不能发布')

  const bridges = Array.isArray(data.disciplinary_bridges) ? data.disciplinary_bridges : []
  for (let index = 0; index < bridges.length; index += 1) {
    const bridge = bridges[index]
    const where = `framework.disciplinary_bridges[${index}]`
    if (!BRIDGE_TYPES.includes(bridge.bridge_type)) errors.push(`${where}.bridge_type 不合法：${bridge.bridge_type}`)
    if (String(bridge.bridge_rule ?? '').trim().length < 10) errors.push(`${where}.bridge_rule 必须说明如何进行有限度的跨学科转译`)
    if ((bridge.additional_assumptions ?? []).length === 0) errors.push(`${where}.additional_assumptions 不能为空`)
    if ((bridge.non_equivalences ?? []).length === 0) errors.push(`${where}.non_equivalences 不能为空：必须保留理论差异`)
    for (const [field, expected] of [['source_concept_ref', 'hce_concept'], ['target_concept_ref', 'hce_concept']]) {
      const resolved = await resolveHceReference(bridge[field], context)
      if (!resolved.ok) errors.push(`${where}.${field} 无法解析：${resolved.errors.join('；')}`)
      else if (resolved.ref.ref_type !== expected) errors.push(`${where}.${field} 必须是 ${expected}`)
    }
    if (bridge.claim_id === null || bridge.claim_id === undefined) {
      errors.push(`${where} 缺少 claim_id`)
    } else {
      const claim = await resolveHceReference({ ref_type: 'epistemic_claim', ref_id: bridge.claim_id }, context)
      if (!claim.ok) errors.push(`${where}.claim_id 无法解析：${bridge.claim_id}`)
    }
    await checkEvidence(bridge.evidence_refs, context, errors, warnings, `${where}.evidence_refs`)
  }

  if ((data.unresolved_disagreements ?? []).length === 0 && (data.explanatory_limits ?? []).length === 0) {
    errors.push('Framework 必须保留关键分歧或解释边界，不能把「全部一致」作为默认状态')
  }
  const theories = Array.isArray(data.theory_refs) ? data.theory_refs : []
  const uniqueTheories = new Set(theories.map(ref => ref?.ref_id))
  if (data.claims_unified_theory === true && uniqueTheories.size > 1) {
    errors.push('引用多个理论不等于获得统一理论：不得用 claims_unified_theory 宣称已经统一')
  }
  await checkRefList(data.competing_framework_refs, context, errors, warnings, 'framework.competing_framework_refs', 'hce_framework')
  await checkRefList(data.framework_relations, context, errors, warnings, 'framework.framework_relations')
  return false
}

async function validateGap(object, context, errors, warnings, strict) {
  const data = object.data
  let fatal = false
  if (!GAP_TYPES.includes(data.gap_type)) fatal = pushIssue(errors, `未知的 gap_type：${data.gap_type}`, true) || fatal
  if (!PROPOSAL_STATUSES.includes(data.proposal_status)) fatal = pushIssue(errors, `未知的 proposal_status：${data.proposal_status}`, true) || fatal
  if (String(data.description ?? '').trim() === '') errors.push('Research Gap 缺少 description')
  if (String(data.why_it_matters ?? '').trim() === '') errors.push('Research Gap 缺少 why_it_matters')
  if (data.proposal_status === 'approved') {
    if (data.user_decision === null || data.user_decision?.approved !== true) errors.push('已批准的 Research Gap 必须保留用户批准记录（user_decision）')
    if (String(data.decision_reason ?? '').trim() === '') errors.push('已批准的 Research Gap 必须记录 decision_reason')
  }
  await checkRefList(data.detected_in_refs, context, errors, warnings, 'research_gap.detected_in_refs')
  await checkRefList(data.candidate_lens_refs, context, errors, warnings, 'research_gap.candidate_lens_refs', 'hce_lens')
  return fatal
}

async function validateFocus(object, context, errors, warnings, strict) {
  const data = object.data
  let fatal = false
  if (!FOCUS_LEVELS.includes(data.focus_level)) {
    fatal = pushIssue(errors, `未知的 focus_level：${data.focus_level}（允许：${FOCUS_LEVELS.join(', ')}）`, true) || fatal
  }
  if (String(data.primary_focus ?? '').trim() === '') errors.push('Learning Focus 缺少 primary_focus')
  if (data.focus_level === 'book' && (data.target_book_id === null || data.target_book_id === undefined)) {
    errors.push('book 级学习侧重必须给出 target_book_id')
  }
  if (data.focus_level === 'task' && (data.target_job_id === null || data.target_job_id === undefined)) {
    errors.push('task 级学习侧重必须给出 target_job_id')
  }
  if (strict && data.approval?.approved !== true) errors.push('已发布的学习侧重必须保留用户批准记录（approval.approved=true）')
  for (const ref of data.source_gap_refs ?? []) {
    const resolved = await resolveHceReference(ref, context)
    if (!resolved.ok) {
      errors.push(`learning_focus.source_gap_refs 无法解析：${ref.ref_id}`)
      continue
    }
    const gap = await readJson(layout(context.root).hceRecord('research-gaps', ref.ref_id))
    if (gap === undefined) {
      errors.push(`learning_focus.source_gap_refs 指向的缺口不存在：${ref.ref_id}`)
    } else if (gap.data?.proposal_status !== 'approved') {
      errors.push(`未批准的 Research Gap 不能改变正式学习侧重：${ref.ref_id}（当前 ${gap.data?.proposal_status}）`)
    }
  }
  return fatal
}

async function validateSnapshot(object, context, errors, warnings) {
  const data = object.data
  if (String(data.job_id ?? '').trim() === '') errors.push('Learning Intent Snapshot 缺少 job_id')
  if (String(data.snapshot_hash ?? '').trim() === '') errors.push('Learning Intent Snapshot 缺少 snapshot_hash')
  if (data.resolved_focus === null || typeof data.resolved_focus !== 'object' || Array.isArray(data.resolved_focus)) {
    errors.push('Learning Intent Snapshot 缺少 resolved_focus')
  }
  if ((data.active_focus_refs ?? []).length === 0) warnings.push('快照没有关联任何学习侧重档案')
  if (data.user_instruction_origin === null) warnings.push('快照没有记录用户指令来源：插件不能自行读取聊天历史，需由 Harness 传入')
  return false
}

/**
 * Validate one normalized HCE object.
 * @param {object} object normalized object.
 * @param {object} context `{ root }`.
 * @returns {Promise<{ok: boolean, fatal: boolean, status: string, errors: string[], warnings: string[], checks: object}>}
 */
export async function validateHceObject(object, context = {}) {
  const errors = []
  const warnings = []
  const checks = {}
  const fatal = checkEnvelope(object, errors)
  const strict = STRICT_LIFECYCLES.has(object.lifecycle_status)

  // Shared lists.
  checks.source_refs = await checkRefList(object.source_refs, context, errors, warnings, 'source_refs')
  checks.claim_refs = await checkRefList(object.claim_refs, context, errors, warnings, 'claim_refs')
  checks.evidence = await checkEvidence(object.evidence_refs, context, errors, warnings, 'evidence_refs')

  const provenance = object.provenance ?? {}
  if (DERIVATION_REQUIRES_UPSTREAM.includes(provenance.derivation_kind) && (provenance.derived_from ?? []).length === 0) {
    errors.push(`${provenance.derivation_kind} 必须列出推论来源（provenance.derived_from），不能把推论写成原文`)
  }
  if ((provenance.derived_from ?? []).length > 0) {
    checks.derived_from = await checkRefList(provenance.derived_from, context, errors, warnings, 'provenance.derived_from')
  }
  if (provenance.change_reason === null) warnings.push('缺少 change_reason：更新对象时必须说明变更原因')

  const validators = {
    concept: validateConcept,
    relation: validateRelation,
    mechanism: validateMechanism,
    theory: validateTheory,
    lens: validateLens,
    structure: validateStructure,
    framework: validateFramework,
    research_gap: validateGap,
    learning_focus: validateFocus,
    learning_snapshot: validateSnapshot,
  }
  const semanticFatal = await validators[object.object_type](object, context, errors, warnings, strict)

  const status = errors.length > 0 ? 'failed' : warnings.length > 0 ? 'passed_with_warnings' : 'passed'
  return {
    ok: errors.length === 0,
    fatal: fatal || semanticFatal === true,
    status,
    errors,
    warnings,
    checks,
    validator_version: VALIDATOR_VERSION,
    model_version: HCE_MODEL_VERSION,
  }
}

function reciprocalEvidenceKey(entry) {
  if (entry === null || entry === undefined) return 'missing'
  const source = entry.source ?? {}
  const locator = entry.locator ?? {}
  return [entry.evidence_ref_id ?? '', `${source.ref_type ?? ''}:${source.ref_id ?? ''}`, locator.book_id ?? '', locator.chapter_id ?? '', locator.pdf_page ?? '', locator.printed_page ?? '', locator.edition ?? '', String(locator.anchor_snippet ?? '').slice(0, 120)].join('|')
}

function strictDisjoint(sets) {
  for (const set of sets) if (set.size === 0) return false
  for (let left = 0; left < sets.length; left += 1) {
    for (let right = left + 1; right < sets.length; right += 1) {
      for (const item of sets[left]) if (sets[right].has(item)) return false
    }
  }
  return true
}

/**
 * Validate a reciprocal-feedback group.
 * A single edge cannot be mutual: two independent directed edges are required.
 */
export function validateReciprocalGroup(records, groupId) {
  const errors = []
  const warnings = []
  const members = (Array.isArray(records) ? records : []).filter(record => record?.data?.reciprocal_group_id === groupId)
  if (members.length !== 2) errors.push(`互惠反馈组 ${groupId} 必须恰好包含两条有向关系，当前 ${members.length} 条`)
  if (members.some(member => member.data?.directionality !== 'directed')) {
    errors.push(`互惠反馈组 ${groupId} 中的每条关系都必须是有向的`)
  }
  if (new Set(members.map(member => member.object_id)).size !== members.length) {
    errors.push(`互惠反馈组 ${groupId} 含重复对象`)
  }
  let opposite = false
  let independentEvidence = false
  let independentClaim = false
  if (members.length === 2) {
    const endpoints = members.map(member => (member.data?.participants ?? []).map(entry => `${entry.ref?.ref_type}:${entry.ref?.ref_id}`))
    opposite = endpoints[0].length === 2 && endpoints[1].length === 2
      && endpoints[0][0] === endpoints[1][1] && endpoints[0][1] === endpoints[1][0]
    if (!opposite) errors.push(`互惠反馈组 ${groupId} 的端点不是严格反向（A→B 与 B→A）`)
    const evidenceKeys = members.map(member => new Set((member.evidence_refs ?? []).map(entry => reciprocalEvidenceKey(entry))))
    independentEvidence = strictDisjoint(evidenceKeys)
    const claims = members.map(member => new Set([
      ...(member.claim_refs ?? []).map(ref => ref.ref_id),
      ...(member.data?.claim_id ? [member.data.claim_id] : []),
    ].filter(Boolean)))
    independentClaim = strictDisjoint(claims)
    if (!independentClaim) warnings.push(`互惠反馈组 ${groupId} 的两个方向共用同一主张；不能证明反向关系独立成立`)
    if (!independentEvidence) warnings.push(`互惠反馈组 ${groupId} 的两个方向共用同一证据；不能证明反向关系独立成立`)
  }
  return { ok: errors.length === 0, errors, warnings, count: members.length, group_id: groupId, opposite, independent_evidence: independentEvidence, independent_claim: independentClaim }
}

/** Convenience guard used by tools that want to refuse before doing work. */
export function assertValid(validation) {
  if (validation.ok !== true) {
    throw new HkbError(CODES.VALIDATION_FAILED, 'HCE 对象未通过校验', { problems: validation.errors, fatal: validation.fatal })
  }
  return validation
}
