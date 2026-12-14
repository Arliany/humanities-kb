/**
 * The common HCE object envelope and the ten object builders.
 *
 * Every object is stored in one shape: identity and lifecycle outside, the
 * type-specific payload inside `data`. That separation is what lets later phases
 * add a capability without changing how objects are found, versioned, validated
 * or migrated.
 *
 * Normalization is deliberately idempotent: `normalize(normalize(x))` equals
 * `normalize(x)`. Otherwise reading a file and writing it back would change a
 * stored object, which is exactly the silent churn versioning is meant to expose.
 *
 * @module humanities-kb/lib/hce/model
 */

import { CODES, HkbError } from '../core/errors.js'
import {
  DERIVATION_KINDS,
  ENVELOPE_FIELDS,
  HCE_MODEL_VERSION,
  LIFECYCLE_STATUSES,
  OBJECT_TYPES,
  SCOPE_FIELDS,
  VALIDATION_STATUSES,
  RELATION_TYPES,
} from './constants.js'
import { defaultObjectId, participantIdentity, stableKey } from './ids.js'
import { normalizeEvidenceRef } from './evidence.js'
import { normalizeReference } from './references.js'

const arr = value => (Array.isArray(value) ? value : [])
const obj = value => (value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {})
const str = (value, fallback = null) => {
  if (value === undefined || value === null) return fallback
  const text = String(value).trim()
  return text === '' ? fallback : text
}
const strings = value => arr(value).map(item => str(item)).filter(item => item !== null)
const refs = value => arr(value).filter(item => item !== null && typeof item === 'object').map(normalizeReference)

function withExtras(base, input) {
  for (const key of Object.keys(input)) {
    if (!(key in base)) base[key] = input[key]
  }
  return base
}

/** Normalize the scope block; unknown scope fields are preserved. */
export function normalizeScope(input) {
  const source = obj(input)
  const scope = {
    disciplines: strings(source.disciplines),
    traditions: strings(source.traditions),
    time_range: source.time_range ?? null,
    geography: source.geography ?? null,
    population_or_object: source.population_or_object ?? null,
    conditions: strings(source.conditions),
    exclusions: strings(source.exclusions),
  }
  for (const [key, value] of Object.entries(source)) {
    if (!SCOPE_FIELDS.includes(key)) scope[key] = value
  }
  return scope
}

function normalizeProvenance(input) {
  const source = obj(input)
  const now = new Date().toISOString()
  const createdAt = str(source.created_at) ?? now
  const provenance = {
    created_by: str(source.created_by),
    derivation_kind: str(source.derivation_kind),
    derived_from: refs(source.derived_from),
    generation_run_id: str(source.generation_run_id),
    prompt_snapshot_id: str(source.prompt_snapshot_id),
    created_at: createdAt,
    updated_at: str(source.updated_at) ?? createdAt,
    change_reason: str(source.change_reason),
  }
  for (const [key, value] of Object.entries(source)) {
    if (!(key in provenance)) provenance[key] = value
  }
  return provenance
}

function normalizeValidation(input) {
  const source = obj(input)
  return {
    status: VALIDATION_STATUSES.includes(source.status) ? source.status : 'not_run',
    errors: strings(source.errors),
    warnings: strings(source.warnings),
    validated_at: str(source.validated_at),
    validator_version: str(source.validator_version),
  }
}

function normalizeLabel(entry) {
  const source = obj(entry)
  return withExtras({
    value: str(source.value) ?? '',
    language: str(source.language),
    label_type: str(source.label_type),
  }, source)
}

function normalizeTheoryContext(entry) {
  const source = obj(entry)
  return withExtras({
    discipline: str(source.discipline),
    subfield: str(source.subfield),
    definition_note: str(source.definition_note),
    theory_refs: refs(source.theory_refs),
  }, source)
}

function sortParticipants(participants, { symmetric = false, nary = false } = {}) {
  const list = participants.map(entry => ({ ...entry }))
  if (!symmetric && !nary) return list
  return [...list].sort((left, right) => stableKey(participantIdentity(left)).localeCompare(stableKey(participantIdentity(right))))
}

/**
 * Framework relations may be typed references or richer inline relation
 * objects. Normalize the reference form and keep the inline form verbatim so an
 * unknown shape is preserved rather than silently emptied.
 */
function relationRefs(value) {
  return arr(value).filter(Boolean).map(entry => {
    if (entry !== null && typeof entry === 'object' && (entry.ref_type !== undefined || entry.ref_id !== undefined)) {
      return normalizeReference(entry)
    }
    return entry
  })
}

function normalizeParticipants(input, directionality, arity) {
  const participants = arr(input).map(entry => {
    const source = obj(entry)
    return withExtras({
      role: str(source.role) ?? '',
      ref: normalizeReference(obj(source.ref)),
    }, source)
  })
  return sortParticipants(participants, { symmetric: directionality === 'symmetric', nary: arity === 'nary' })
}

function normalizeStage(entry, index) {
  const source = obj(entry)
  return withExtras({
    stage_id: str(source.stage_id) ?? `stage_${String(index + 1).padStart(2, '0')}`,
    ordinal: Number.isInteger(source.ordinal) ? source.ordinal : index + 1,
    description: str(source.description) ?? '',
    participant_refs: refs(source.participant_refs),
    relation_refs: refs(source.relation_refs),
    claim_id: str(source.claim_id),
    evidence_refs: arr(source.evidence_refs).map(normalizeEvidenceRef),
  }, source)
}

function normalizeBridge(entry, index) {
  const source = obj(entry)
  return withExtras({
    bridge_id: str(source.bridge_id) ?? `bridge_${String(index + 1).padStart(2, '0')}`,
    source_concept_ref: normalizeReference(obj(source.source_concept_ref)),
    target_concept_ref: normalizeReference(obj(source.target_concept_ref)),
    bridge_type: str(source.bridge_type),
    bridge_rule: str(source.bridge_rule),
    additional_assumptions: strings(source.additional_assumptions),
    non_equivalences: strings(source.non_equivalences),
    evidence_refs: arr(source.evidence_refs).map(normalizeEvidenceRef),
    claim_id: str(source.claim_id),
  }, source)
}

/** Builders keyed by object type. Each is idempotent. */
export const builders = Object.freeze({
  concept(input) {
    return withExtras({
      canonical_label: str(input.canonical_label ?? input.label) ?? '',
      labels: arr(input.labels).map(normalizeLabel),
      conceptual_definition: str(input.conceptual_definition) ?? '',
      disciplinary_contexts: arr(input.disciplinary_contexts).map(normalizeTheoryContext),
      conceptual_boundaries: strings(input.conceptual_boundaries),
      functions: strings(input.functions),
      scope_conditions: strings(input.scope_conditions),
      source_card_refs: refs(input.source_card_refs),
      claim_refs: refs(input.claim_refs),
      related_sense_refs: refs(input.related_sense_refs),
      unresolved_identity: input.unresolved_identity === true,
    }, input)
  },

  relation(input) {
    const relationType = str(input.relation_type) ?? ''
    const definition = RELATION_TYPES[relationType] ?? {}
    const arity = str(input.arity) ?? (definition.directionality === 'nary' ? 'nary' : 'binary')
    const directionality = str(input.directionality) ?? definition.directionality ?? 'directed'
    return withExtras({
      relation_type: relationType,
      relation_family: str(input.relation_family) ?? definition.family ?? null,
      arity,
      directionality,
      participants: normalizeParticipants(input.participants, directionality, arity),
      mechanism_explanation: str(input.mechanism_explanation) ?? '',
      conditions: strings(input.conditions),
      scope_note: str(input.scope_note) ?? '',
      boundary_conditions: strings(input.boundary_conditions),
      reciprocal_group_id: str(input.reciprocal_group_id),
      related_genealogy_edge_refs: refs(input.related_genealogy_edge_refs),
      linked_schema_refs: refs(input.linked_schema_refs),
      claim_id: str(input.claim_id),
      alternative_explanations: strings(input.alternative_explanations),
      counterevidence_refs: arr(input.counterevidence_refs).map(normalizeEvidenceRef),
    }, input)
  },

  mechanism(input) {
    return withExtras({
      explanandum: str(input.explanandum) ?? '',
      mechanism_type: str(input.mechanism_type) ?? '',
      inputs: strings(input.inputs),
      stages: arr(input.stages).map(normalizeStage),
      enabling_conditions: strings(input.enabling_conditions),
      trigger_conditions: strings(input.trigger_conditions),
      moderators: strings(input.moderators),
      mediators: strings(input.mediators),
      feedback_relation_refs: refs(input.feedback_relation_refs),
      outputs: strings(input.outputs),
      alternative_mechanisms: strings(input.alternative_mechanisms),
      failure_conditions: strings(input.failure_conditions),
      scope_note: str(input.scope_note) ?? '',
      linked_theory_refs: refs(input.linked_theory_refs),
      linked_schema_refs: refs(input.linked_schema_refs),
    }, input)
  },

  theory(input) {
    return withExtras({
      theory_label: str(input.theory_label) ?? '',
      alternative_names: strings(input.alternative_names),
      author_refs: refs(input.author_refs),
      tradition_refs: refs(input.tradition_refs),
      discipline_contexts: strings(input.discipline_contexts),
      central_problem: str(input.central_problem) ?? '',
      ontological_commitments: strings(input.ontological_commitments),
      epistemological_commitments: strings(input.epistemological_commitments),
      value_commitments: strings(input.value_commitments),
      core_concept_refs: refs(input.core_concept_refs),
      core_claim_refs: refs(input.core_claim_refs),
      mechanism_refs: refs(input.mechanism_refs),
      explanatory_targets: strings(input.explanatory_targets),
      methods_and_evidence_standards: strings(input.methods_and_evidence_standards),
      scope_conditions: strings(input.scope_conditions),
      known_limits: strings(input.known_limits),
      internal_debates: strings(input.internal_debates),
      external_criticisms: strings(input.external_criticisms),
      source_card_refs: refs(input.source_card_refs),
      schema_refs: refs(input.schema_refs),
    }, input)
  },

  lens(input) {
    return withExtras({
      lens_name: str(input.lens_name) ?? '',
      lens_kind: str(input.lens_kind) ?? '',
      tradition_refs: refs(input.tradition_refs),
      theory_refs: refs(input.theory_refs),
      epistemic_profile_refs: strings(input.epistemic_profile_refs),
      ontological_assumptions: strings(input.ontological_assumptions),
      epistemological_assumptions: strings(input.epistemological_assumptions),
      value_assumptions: strings(input.value_assumptions),
      typical_questions: strings(input.typical_questions),
      attention_targets: strings(input.attention_targets),
      analysis_procedure: strings(input.analysis_procedure),
      interpretation_rules: strings(input.interpretation_rules),
      admissible_evidence: strings(input.admissible_evidence),
      forbidden_inferences: strings(input.forbidden_inferences),
      known_blind_spots: strings(input.known_blind_spots),
      scope_and_limits: str(input.scope_and_limits) ?? '',
      source_refs: refs(input.source_refs),
    }, input)
  },

  structure(input) {
    return withExtras({
      pattern_type: str(input.pattern_type) ?? '',
      structural_question: str(input.structural_question) ?? '',
      component_refs: refs(input.component_refs),
      ordered_stages: arr(input.ordered_stages).map(normalizeStage),
      participant_roles: arr(input.participant_roles).map(entry => ({
        role: str(obj(entry).role) ?? '',
        ref: normalizeReference(obj(entry).ref ?? {}),
      })),
      conditions: strings(input.conditions),
      inference_description: str(input.inference_description) ?? '',
      derived_from_refs: refs(input.derived_from_refs),
      supporting_claim_refs: refs(input.supporting_claim_refs),
      counterevidence_refs: arr(input.counterevidence_refs).map(normalizeEvidenceRef),
      alternative_structure_refs: refs(input.alternative_structure_refs),
      scope_and_limits: str(input.scope_and_limits) ?? '',
      validation_findings: arr(input.validation_findings).map(entry => obj(entry)),
      discovery_stage: str(input.discovery_stage) ?? '',
    }, input)
  },

  framework(input) {
    return withExtras({
      central_problem: str(input.central_problem) ?? '',
      framework_scope: normalizeScope(input.framework_scope),
      constituent_schema_refs: refs(input.constituent_schema_refs),
      concept_refs: refs(input.concept_refs),
      theory_refs: refs(input.theory_refs),
      mechanism_refs: refs(input.mechanism_refs),
      structure_refs: refs(input.structure_refs),
      lens_refs: refs(input.lens_refs),
      claim_refs: refs(input.claim_refs),
      framework_relations: relationRefs(input.framework_relations),
      disciplinary_bridges: arr(input.disciplinary_bridges).map(normalizeBridge),
      competing_framework_refs: refs(input.competing_framework_refs),
      shared_commitments: strings(input.shared_commitments),
      unresolved_disagreements: strings(input.unresolved_disagreements),
      open_questions: strings(input.open_questions),
      coverage_gaps: strings(input.coverage_gaps),
      explanatory_limits: strings(input.explanatory_limits),
      evolution_notes: strings(input.evolution_notes),
    }, input)
  },

  research_gap(input) {
    return withExtras({
      gap_type: str(input.gap_type) ?? '',
      description: str(input.description) ?? '',
      detected_in_refs: refs(input.detected_in_refs),
      why_it_matters: str(input.why_it_matters) ?? '',
      supporting_evidence_refs: arr(input.supporting_evidence_refs).map(normalizeEvidenceRef),
      candidate_questions: strings(input.candidate_questions),
      candidate_lens_refs: refs(input.candidate_lens_refs),
      candidate_learning_focus: str(input.candidate_learning_focus),
      risk_and_uncertainty: str(input.risk_and_uncertainty),
      proposal_status: str(input.proposal_status) ?? 'detected',
      user_decision: input.user_decision === undefined || input.user_decision === null ? null : obj(input.user_decision),
      decision_reason: str(input.decision_reason),
    }, input)
  },

  learning_focus(input) {
    return withExtras({
      focus_level: str(input.focus_level) ?? '',
      target_book_id: str(input.target_book_id),
      target_job_id: str(input.target_job_id),
      applies_to_disciplines: strings(input.applies_to_disciplines),
      applies_to_topics: strings(input.applies_to_topics),
      applies_to_book_ids: strings(input.applies_to_book_ids),
      primary_focus: str(input.primary_focus) ?? '',
      research_questions: strings(input.research_questions),
      attention_priorities: strings(input.attention_priorities),
      theoretical_lens_refs: refs(input.theoretical_lens_refs),
      expected_transfer: strings(input.expected_transfer),
      expected_outputs: strings(input.expected_outputs),
      epistemic_constraints: strings(input.epistemic_constraints),
      excluded_focus: strings(input.excluded_focus),
      parent_focus_refs: strings(input.parent_focus_refs),
      approval: input.approval === undefined || input.approval === null ? null : obj(input.approval),
      active_from: str(input.active_from),
      active_until: str(input.active_until),
      source_gap_refs: refs(input.source_gap_refs),
    }, input)
  },

  learning_snapshot(input) {
    return withExtras({
      job_id: str(input.job_id) ?? '',
      active_focus_refs: strings(input.active_focus_refs),
      resolved_focus: obj(input.resolved_focus),
      resolution_trace: arr(input.resolution_trace).map(entry => obj(entry)),
      conflicts: arr(input.conflicts).map(entry => obj(entry)),
      snapshot_hash: str(input.snapshot_hash) ?? '',
      protocol_snapshot_ref: str(input.protocol_snapshot_ref),
      user_instruction_origin: input.user_instruction_origin === undefined || input.user_instruction_origin === null
        ? null
        : obj(input.user_instruction_origin),
    }, input)
  },
})

/**
 * Normalize any HCE object into the common envelope.
 * @param {object} input raw object.
 * @returns {object} normalized object (not yet validated).
 * @throws {HkbError} when the object type is unknown.
 */
export function normalizeHceObject(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new HkbError(CODES.BAD_ARGUMENT, 'HCE 对象必须是一个 JSON 对象')
  }
  const type = str(input.object_type) ?? ''
  const definition = OBJECT_TYPES[type]
  if (definition === undefined) {
    throw new HkbError(CODES.BAD_ARGUMENT, `未知的 HCE 对象类型：${type || '(空)'}（允许：${Object.keys(OBJECT_TYPES).join(', ')}）`, { object_type: type })
  }

  const scope = normalizeScope(input.scope)
  const data = builders[type](obj(input.data))
  const extensions = { ...obj(input.extensions) }
  const known = new Set(ENVELOPE_FIELDS)
  for (const key of Object.keys(input)) {
    if (!known.has(key)) extensions[key] = input[key]
  }

  return {
    hce_model_version: str(input.hce_model_version) ?? HCE_MODEL_VERSION,
    object_type: type,
    object_id: str(input.object_id) ?? defaultObjectId(type, data, scope),
    object_version: str(input.object_version) ?? '1.0.0',
    lifecycle_status: str(input.lifecycle_status) ?? 'draft',
    title: str(input.title) ?? '',
    scope,
    data,
    claim_refs: refs(input.claim_refs),
    source_refs: refs(input.source_refs),
    evidence_refs: arr(input.evidence_refs).map(normalizeEvidenceRef),
    provenance: normalizeProvenance(input.provenance),
    validation: normalizeValidation(input.validation),
    extensions,
  }
}

/** Enumerations a caller may want to assert against when building fixtures. */
export const MODEL_ENUMS = Object.freeze({
  LIFECYCLE_STATUSES,
  DERIVATION_KINDS,
  VALIDATION_STATUSES,
})
