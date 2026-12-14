/**
 * Phase 4 vocabulary, limits and error codes.
 *
 * @module humanities-kb/lib/hce/phase4/constants
 */

import { BRIDGE_TYPES, LENS_KINDS } from '../constants.js'

export const PHASE4_PROTOCOL_VERSION = 'phase4/1.0.0'

export const PHASE4_LENS_KINDS = LENS_KINDS
export const PHASE4_BRIDGE_TYPES = BRIDGE_TYPES

export const PHASE4_CODES = Object.freeze({
  SCOPE_EMPTY: 'P4_SCOPE_EMPTY',
  SCOPE_TOO_LARGE: 'P4_SCOPE_TOO_LARGE',
  REFERENCE_UNRESOLVED: 'P4_REFERENCE_UNRESOLVED',
  REFERENCE_NOT_ALLOWED: 'P4_REFERENCE_NOT_ALLOWED',
  THEORY_INCOMPLETE: 'P4_THEORY_INCOMPLETE',
  LENS_INCOMPLETE: 'P4_LENS_INCOMPLETE',
  APPLICATION_CONTAMINATED: 'P4_APPLICATION_CONTAMINATED',
  COMPARISON_UNFAIR: 'P4_COMPARISON_UNFAIR',
  BRIDGE_INVALID: 'P4_BRIDGE_INVALID',
  FRAMEWORK_INVALID: 'P4_FRAMEWORK_INVALID',
  COUNTERMODEL_MISSING: 'P4_COUNTERMODEL_MISSING',
  IDENTITY_CONFLICT: 'P4_IDENTITY_CONFLICT',
  MODEL_FAILED: 'P4_MODEL_FAILED',
  LIMIT_EXCEEDED: 'P4_LIMIT_EXCEEDED',
  RUN_STATE_INVALID: 'P4_RUN_STATE_INVALID',
  CANCELLED: 'P4_CANCELLED',
  DRY_RUN: 'P4_DRY_RUN',
})

export const DEFAULT_LIMITS = Object.freeze({
  max_sources: 30,
  max_theories: 8,
  max_lenses: 8,
  max_applications: 16,
  max_bridges: 20,
  max_framework_candidates: 6,
  max_model_calls: 40,
  max_context_chars: 60000,
  model_timeout_ms: 90000,
})

export const HARD_LIMITS = Object.freeze({
  max_sources: 100,
  max_theories: 30,
  max_lenses: 30,
  max_applications: 60,
  max_bridges: 100,
  max_framework_candidates: 30,
  max_model_calls: 200,
  max_context_chars: 160000,
  model_timeout_ms: 600000,
})

export const DEFAULT_POLICY = Object.freeze({
  interpret_with_model: false,
  require_adversarial_review: true,
  auto_publish: false,
  allow_cross_book: false,
  allow_candidate_relations: true,
  allow_under_review_relations: true,
})

export const THEORY_REQUIRED_FIELDS = Object.freeze([
  'theory_label',
  'central_problem',
  'explanatory_targets',
  'methods_and_evidence_standards',
  'scope_conditions',
])

/** At least one commitment dimension must be present. */
export const THEORY_COMMITMENT_FIELDS = Object.freeze([
  'ontological_commitments',
  'epistemological_commitments',
])

export const LENS_REQUIRED_FIELDS = Object.freeze([
  'lens_name',
  'lens_kind',
  'typical_questions',
  'analysis_procedure',
  'admissible_evidence',
  'forbidden_inferences',
  'known_blind_spots',
  'scope_and_limits',
])

export const APPLICATION_REQUIRED_FIELDS = Object.freeze([
  'lens_ref',
  'explanandum',
  'observations',
  'salient_factors',
  'interpretations',
  'interpretation_claims',
  'excluded_or_unexplained_material',
  'unresolved_questions',
  'scope_and_confidence_notes',
])

/** Fields where an empty array is a valid result ("nothing was triggered"). */
export const APPLICATION_OPTIONAL_EMPTY_FIELDS = Object.freeze([
  'known_blind_spots_triggered',
])

export const APPLICATION_FIELDS = Object.freeze([
  ...APPLICATION_REQUIRED_FIELDS,
  ...APPLICATION_OPTIONAL_EMPTY_FIELDS,
  'supporting_claim_refs',
  'evidence_refs',
])

export const APPLICATION_STATUSES = Object.freeze([
  'completed',
  'insufficient_evidence',
  'under_review',
  'failed',
  'not_applicable',
])
