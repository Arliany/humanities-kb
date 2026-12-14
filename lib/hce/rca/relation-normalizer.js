/**
 * Map a model-proposed candidate onto the Phase 1 Relation contract.
 *
 * The model never writes ids, pages or lifecycle states. This module only maps
 * provided snippet keys and existing endpoint refs into typed references, then
 * hands the object to the Phase 1 builder/validator. Unknown types, direction
 * mismatches and missing roles are rejected here with stable RCA codes.
 *
 * @module humanities-kb/lib/hce/rca/relation-normalizer
 */

import { shortHash } from '../../core/ids.js'
import {
  EVIDENCE_KINDS,
  EVIDENCE_ROLES,
  RELATION_TYPES,
} from '../constants.js'
import { resolveHceReference } from '../references.js'
import {
  BASIS_TO_DERIVATION,
  GENERATION_BASES,
  RCA_CODES,
} from './constants.js'

const GENEALOGY_TYPES = new Set(['influenced_by', 'influenced', 'cites', 'responds_to', 'inherits', 'continues', 'borrows_from', 'transforms', 'reconceptualizes', 'criticizes', 'rejects', 'ruptures_with', 'translated_into', 'localized_as', 'received_by', 'appropriated_by'])
const FORBIDDEN_GENERIC = new Set(['related_to', 'similar_to', 'related', 'associated_with', 'influence'])

function issue(collection, code, message, extra = {}) {
  collection.push({ code, message, ...extra })
}

function candidateKey(raw, index) {
  const source = raw?.candidate_key === undefined || raw?.candidate_key === null
    ? `local_candidate_${String(index + 1).padStart(3, '0')}`
    : String(raw.candidate_key)
  return { candidate_key: source, candidate_id: `rca_cand_${shortHash(source, 12)}` }
}

function normalizeParticipantRaw(entry) {
  if (entry === null || typeof entry !== 'object') return null
  const ref = entry.ref !== null && typeof entry.ref === 'object' ? entry.ref : entry
  if (typeof ref.ref_id !== 'string' || typeof ref.ref_type !== 'string') return null
  return { role: String(entry.role ?? '').trim(), ref: { ref_type: ref.ref_type, ref_id: ref.ref_id } }
}

function evidenceInputFromSnippet(rcaContext, entry, errors, where) {
  if (entry === null || typeof entry !== 'object') {
    issue(errors, RCA_CODES.EVIDENCE_UNVERIFIABLE, `${where} 不是对象`)
    return null
  }
  const key = entry.snippet_key
  if (typeof key !== 'string' || key.trim() === '') {
    issue(errors, RCA_CODES.EVIDENCE_UNVERIFIABLE, `${where} 缺少 snippet_key：模型不得自造页码或锚点`)
    return null
  }
  const snippet = rcaContext?.snippets_by_key?.[key]
  if (snippet === undefined) {
    issue(errors, RCA_CODES.EVIDENCE_UNVERIFIABLE, `${where} 引用了不存在的 snippet_key：${key}`)
    return null
  }
  const role = entry.evidence_role ?? 'supports'
  const kind = entry.evidence_kind ?? 'textual_passage'
  if (!EVIDENCE_ROLES.includes(role)) issue(errors, RCA_CODES.EVIDENCE_UNVERIFIABLE, `${where}.evidence_role 不合法：${role}`)
  if (!EVIDENCE_KINDS.includes(kind)) issue(errors, RCA_CODES.EVIDENCE_UNVERIFIABLE, `${where}.evidence_kind 不合法：${kind}`)
  return {
    source: { ...snippet.source_ref },
    locator: snippet.locator ?? {},
    evidence_role: role,
    evidence_kind: kind,
    note: entry.note === undefined || entry.note === null ? null : String(entry.note).slice(0, 500),
    snippet_key: key,
    source_revision: snippet.source_revision ?? null,
  }
}

function uniqueRefs(refs) {
  const seen = new Set()
  return refs.filter(ref => {
    const key = `${ref.ref_type}:${ref.ref_id}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/**
 * Normalize one candidate.
 * @returns {Promise<object>} `{ ok, candidate_id, candidate_key, relation, claim_draft, errors, warnings, ... }`
 */
export async function normalizeRcaCandidate(context, raw, rcaContext, resolved, options = {}) {
  const errors = []
  const warnings = []
  const index = Number.isSafeInteger(options.index) ? options.index : 0
  const { candidate_key, candidate_id } = candidateKey(raw, index)
  const base = {
    candidate_id,
    candidate_key,
    generation_basis: raw?.generation_basis ?? null,
    relation_type: raw?.relation_type ?? null,
    directionality: raw?.directionality ?? null,
    arity: raw?.arity ?? null,
    participants: [],
    relation: null,
    claim_draft: raw?.claim_draft ?? null,
    evidence_refs: [],
    counterevidence_refs: [],
    source_refs: [],
    supports_whole_relation: raw?.supports_whole_relation === true,
    reciprocal_group_key: raw?.reciprocal_group_key ?? null,
    errors,
    warnings,
    ok: false,
  }
  if (raw === null || typeof raw !== 'object') {
    issue(errors, RCA_CODES.RELATION_TYPE_INVALID, '候选不是对象')
    return base
  }
  if (!GENERATION_BASES.includes(raw.generation_basis)) {
    issue(errors, RCA_CODES.RELATION_TYPE_INVALID, `未知的 generation_basis：${raw.generation_basis}`)
  }
  if (raw.similarity_score !== undefined || raw.vector_score !== undefined || raw.retrieval_score !== undefined) {
    issue(errors, RCA_CODES.SIMILARITY_ONLY, '检索相似度不能作为关系依据；请提供可定位证据或标为 exploratory_hypothesis')
  }
  if (FORBIDDEN_GENERIC.has(raw.relation_type)) {
    issue(errors, RCA_CODES.RELATION_TYPE_INVALID, `禁止使用泛关系 ${raw.relation_type}；必须选择具体关系类型`)
  }
  if (GENEALOGY_TYPES.has(raw.relation_type)) {
    issue(errors, RCA_CODES.RELATION_TYPE_INVALID, `${raw.relation_type} 是思想谱系关系，必须登记为 genealogy_edge，不能写进 HCE Relation`)
  }
  const definition = RELATION_TYPES[raw.relation_type]
  if (definition === undefined) {
    issue(errors, RCA_CODES.RELATION_TYPE_INVALID, `relation_type 不在 Phase 1 白名单：${raw.relation_type}`, { allowed: Object.keys(RELATION_TYPES) })
    return base
  }
  if (raw.relation_family !== undefined && raw.relation_family !== null && raw.relation_family !== definition.family) {
    issue(errors, RCA_CODES.RELATION_TYPE_INVALID, `relation_family 与类型不符：${raw.relation_family} ≠ ${definition.family}`)
  }
  const expectedArity = definition.directionality === 'nary' ? 'nary' : 'binary'
  const arity = raw.arity ?? expectedArity
  if (arity !== expectedArity) {
    issue(errors, RCA_CODES.DIRECTION_INVALID, `${raw.relation_type} 的 arity 必须是 ${expectedArity}，收到 ${arity}`)
  }
  const expectedDirection = definition.directionality === 'nary' ? 'nary' : definition.directionality
  const directionality = raw.directionality ?? expectedDirection
  if (directionality !== expectedDirection) {
    issue(errors, RCA_CODES.DIRECTION_INVALID, `${raw.relation_type} 的 directionality 必须是 ${expectedDirection}，收到 ${directionality}`)
  }
  if (arity === 'nary' && resolved.policy.allow_nary_relations !== true) {
    issue(errors, RCA_CODES.NARY_INCOMPLETE, '本次运行 policy 禁止多元关系')
  }
  if (raw.relation_type === 'causes' && resolved.policy.allow_causal_candidates !== true) {
    issue(errors, RCA_CODES.CAUSAL_GATE_FAILED, '本次运行 policy 禁止因果候选')
  }
  if (raw.relation_type === 'causes' && raw.generation_basis !== 'explicit_textual') {
    warnings.push({ code: RCA_CODES.CAUSAL_GATE_FAILED, message: '非作者明确陈述的因果候选只能作为候选假设，不能发布' })
  }
  if (directionality === 'directed' && (typeof raw.direction_basis !== 'string' || raw.direction_basis.trim() === '')) {
    issue(errors, RCA_CODES.DIRECTION_INVALID, '有向关系必须提供 direction_basis（为什么方向是 A→B）')
  }

  // Participants: existing refs only; a missing concept becomes unresolved, not invented.
  const rawParticipants = Array.isArray(raw.participants) ? raw.participants : []
  if (arity === 'nary' && rawParticipants.length < 3) {
    issue(errors, RCA_CODES.NARY_INCOMPLETE, `多元关系至少需要三个参与者，收到 ${rawParticipants.length}`)
  }
  if (arity === 'binary' && rawParticipants.length !== 2) {
    issue(errors, RCA_CODES.DIRECTION_INVALID, `二元关系必须恰好两个参与者，收到 ${rawParticipants.length}`)
  }
  const participants = []
  const unresolved = []
  for (let at = 0; at < rawParticipants.length; at += 1) {
    const participant = normalizeParticipantRaw(rawParticipants[at])
    if (participant === null) {
      issue(errors, RCA_CODES.REFERENCE_UNRESOLVED, `participants[${at}] 缺少 role/ref_type/ref_id`)
      continue
    }
    if (participant.role === '') {
      issue(errors, arity === 'nary' ? RCA_CODES.NARY_INCOMPLETE : RCA_CODES.DIRECTION_INVALID, `participants[${at}] 缺少参与角色 role`)
      continue
    }
    const resolution = await resolveHceReference(participant.ref, context)
    if (!resolution.ok) {
      issue(errors, RCA_CODES.REFERENCE_UNRESOLVED, `participants[${at}] 无法解析：${resolution.errors.join('；')}`, { ref: participant.ref, status: resolution.status })
      if (participant.ref.ref_type === 'hce_concept') unresolved.push({ label: participant.ref.ref_id, reason: resolution.status, ref: participant.ref })
      continue
    }
    participants.push(participant)
  }
  base.participants = participants

  // Evidence: only snippet keys; the locator comes from the authoritative source.
  const evidenceRefs = []
  for (let at = 0; at < (raw.evidence_refs ?? []).length; at += 1) {
    const mapped = evidenceInputFromSnippet(rcaContext, raw.evidence_refs[at], errors, `evidence_refs[${at}]`)
    if (mapped !== null) evidenceRefs.push(mapped)
  }
  const counterevidenceRefs = []
  for (let at = 0; at < (raw.counterevidence_refs ?? []).length; at += 1) {
    const mapped = evidenceInputFromSnippet(rcaContext, raw.counterevidence_refs[at], errors, `counterevidence_refs[${at}]`)
    if (mapped !== null) counterevidenceRefs.push(mapped)
  }
  base.evidence_refs = evidenceRefs
  base.counterevidence_refs = counterevidenceRefs
  const supportsEvidence = evidenceRefs.filter(entry => entry.evidence_role === 'supports' || entry.evidence_role === 'defines' || entry.evidence_role === 'exemplifies')
  if (raw.generation_basis !== 'exploratory_hypothesis' && supportsEvidence.length === 0) {
    issue(errors, RCA_CODES.EVIDENCE_UNVERIFIABLE, '候选没有可定位的支持证据；只能作为 exploratory_hypothesis')
  }
  if (arity === 'nary' && raw.supports_whole_relation !== true) {
    warnings.push({ code: RCA_CODES.NARY_INCOMPLETE, message: '多元关系没有声明整体证据（supports_whole_relation=false），不能发布' })
  }

  // Claim draft shape (profile/claim-validator checks happen in claim-linker).
  const draft = raw.claim_draft
  if (draft === null || typeof draft !== 'object') {
    issue(errors, RCA_CODES.CLAIM_INVALID, '候选缺少 claim_draft')
  } else {
    if (typeof draft.claim_text !== 'string' || draft.claim_text.trim().length < 12) {
      issue(errors, RCA_CODES.CLAIM_INVALID, 'claim_draft.claim_text 至少 12 字')
    }
    if (typeof draft.claim_type !== 'string' || draft.claim_type.trim() === '') {
      issue(errors, RCA_CODES.CLAIM_INVALID, 'claim_draft.claim_type 不能为空')
    }
    if (typeof draft.epistemic_status !== 'string' || draft.epistemic_status.trim() === '') {
      issue(errors, RCA_CODES.CLAIM_INVALID, 'claim_draft.epistemic_status 不能为空')
    }
  }

  const sourceRefs = uniqueRefs(evidenceRefs.map(entry => entry.source).concat(counterevidenceRefs.map(entry => entry.source)))
  base.source_refs = sourceRefs
  const scope = {
    disciplines: [
      ...(raw.scope?.disciplines ?? []),
      ...(resolved.scope.discipline_filter ?? []),
    ].filter((value, at, all) => value !== '' && all.indexOf(value) === at),
    traditions: [...(raw.scope?.traditions ?? [])],
    time_range: raw.scope?.time_range ?? null,
    geography: raw.scope?.geography ?? null,
    population_or_object: raw.scope?.population_or_object ?? null,
    conditions: [],
    exclusions: [],
  }
  const lensRefs = []
  for (const value of raw.lens_refs ?? []) {
    const lens = normalizeParticipantRaw(value)
    if (lens === null || lens.ref.ref_type !== 'hce_lens') {
      issue(errors, RCA_CODES.REFERENCE_UNRESOLVED, `lens_refs 只能是 hce_lens 引用：${JSON.stringify(value)}`)
      continue
    }
    const resolution = await resolveHceReference(lens.ref, context)
    if (!resolution.ok) issue(errors, RCA_CODES.REFERENCE_UNRESOLVED, `lens_refs 无法解析：${lens.ref.ref_id}`)
    else lensRefs.push(lens.ref)
  }

  const title = participants.map(participant => participant.ref.ref_id).join(' → ')
  const derivedFrom = sourceRefs.length > 0 ? sourceRefs : participants.map(participant => participant.ref)
  const relation = {
    object_type: 'relation',
    lifecycle_status: 'candidate',
    title: `RCA 候选：${title}`.slice(0, 200),
    scope,
    data: {
      relation_type: raw.relation_type,
      relation_family: definition.family,
      arity,
      directionality,
      participants: participants.map(participant => ({ role: participant.role, ref: participant.ref })),
      mechanism_explanation: String(raw.mechanism_explanation ?? '').trim(),
      conditions: Array.isArray(raw.conditions) ? raw.conditions.map(String) : [],
      scope_note: String(raw.scope_note ?? '').trim(),
      boundary_conditions: Array.isArray(raw.boundary_conditions) ? raw.boundary_conditions.map(String) : [],
      reciprocal_group_id: null,
      reciprocal_group_key: raw.reciprocal_group_key ?? null,
      related_genealogy_edge_refs: [],
      linked_schema_refs: [...resolved.scope.schema_refs],
      claim_id: null,
      alternative_explanations: Array.isArray(raw.alternative_explanations) ? raw.alternative_explanations.map(String) : [],
      counterevidence_refs: counterevidenceRefs,
      direction_basis: raw.direction_basis ?? null,
      supports_whole_relation: raw.supports_whole_relation === true,
      generation_basis: raw.generation_basis ?? null,
      ...(lensRefs.length > 0 ? { lens_refs: lensRefs } : {}),
      ...(raw.generation_basis === 'exploratory_hypothesis'
        ? { assumption_note: `探索性假设：${String(draft?.uncertainty_reason ?? raw.mechanism_explanation ?? '').slice(0, 300)}` }
        : {}),
    },
    claim_refs: [],
    source_refs: sourceRefs,
    evidence_refs: evidenceRefs,
    provenance: {
      created_by: 'agent',
      derivation_kind: BASIS_TO_DERIVATION[raw.generation_basis] ?? 'agent_inference',
      derived_from: derivedFrom,
      generation_run_id: null,
      prompt_snapshot_id: null,
      change_reason: 'RCA 候选关系生成',
    },
    extensions: {
      rca: {
        candidate_key,
        generation_basis: raw.generation_basis ?? null,
        direction_basis: raw.direction_basis ?? null,
        unresolved_questions: Array.isArray(raw.unresolved_questions) ? raw.unresolved_questions : [],
      },
    },
  }
  base.relation = relation
  base.claim_draft = draft
  base.ok = errors.length === 0
  return { ...base, unresolved_endpoint_candidates: unresolved }
}
