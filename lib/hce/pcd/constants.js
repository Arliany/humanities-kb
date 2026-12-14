/**
 * PCD protocol constants.
 *
 * @module humanities-kb/lib/hce/pcd/constants
 */

import { GAP_TYPES, PROPOSAL_STATUSES } from '../constants.js'

export const PCD_PROTOCOL_VERSION = 'pcd/1.0.0'

export const PCD_CODES = Object.freeze({
  SCOPE_EMPTY: 'PCD_SCOPE_EMPTY',
  SCOPE_TOO_LARGE: 'PCD_SCOPE_TOO_LARGE',
  SOURCE_EMPTY: 'PCD_SOURCE_EMPTY',
  SOURCE_UNVERIFIED: 'PCD_SOURCE_UNVERIFIED',
  GAP_INVALID: 'PCD_GAP_INVALID',
  GAP_DUPLICATE: 'PCD_GAP_DUPLICATE',
  GAP_NOT_APPROVED: 'PCD_GAP_NOT_APPROVED',
  DECISION_INVALID: 'PCD_DECISION_INVALID',
  FOCUS_CHANGE_INVALID: 'PCD_FOCUS_CHANGE_INVALID',
  FOCUS_NOT_APPROVED: 'PCD_FOCUS_NOT_APPROVED',
  FOCUS_CONFLICT: 'PCD_FOCUS_CONFLICT',
  REFERENCE_UNRESOLVED: 'PCD_REFERENCE_UNRESOLVED',
  REFERENCE_NOT_ALLOWED: 'PCD_REFERENCE_NOT_ALLOWED',
  MODEL_FAILED: 'PCD_MODEL_FAILED',
  LIMIT_EXCEEDED: 'PCD_LIMIT_EXCEEDED',
  RUN_STATE_INVALID: 'PCD_RUN_STATE_INVALID',
  CANCELLED: 'PCD_CANCELLED',
})

export const PCD_GAP_TYPES = GAP_TYPES
export const PCD_PROPOSAL_STATUSES = PROPOSAL_STATUSES

export const GAP_SOURCE_TYPES = Object.freeze([
  'explicit_source_gap',
  'cross_source_conflict',
  'scope_boundary',
  'counterevidence',
  'method_limit',
  'coverage_unknown',
])

/** coverage_unknown cannot become a formal theoretical gap. */
export const COVERAGE_ONLY_SOURCE = 'coverage_unknown'

export const DEFAULT_LIMITS = Object.freeze({
  max_sources: 40,
  max_claims: 60,
  max_candidates: 12,
  max_evidence: 120,
  max_model_calls: 20,
  max_context_chars: 60000,
  model_timeout_ms: 90000,
})

export const HARD_LIMITS = Object.freeze({
  max_sources: 120,
  max_claims: 200,
  max_candidates: 40,
  max_evidence: 400,
  max_model_calls: 100,
  max_context_chars: 160000,
  model_timeout_ms: 600000,
})

export const DEFAULT_POLICY = Object.freeze({
  dry_run: true,
  auto_approve_gap: false,
  auto_apply_focus: false,
  allow_phase4_unverified_context: false,
  allow_cross_book: false,
})

export const FOCUS_CHANGE_LEVELS = Object.freeze(['long_term', 'book', 'task'])
