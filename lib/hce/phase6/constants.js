/**
 * HCE Phase 6 (research loop) constants.
 *
 * @module humanities-kb/lib/hce/phase6/constants
 */

export const PHASE6_PROTOCOL_VERSION = 'research-loop/1.0.0'

export const PHASE6_CODES = Object.freeze({
  GAP_NOT_APPROVED: 'R6_GAP_NOT_APPROVED',
  SNAPSHOT_REQUIRED: 'R6_SNAPSHOT_REQUIRED',
  PLAN_NOT_APPROVED: 'R6_PLAN_NOT_APPROVED',
  PLAN_INVALID: 'R6_PLAN_INVALID',
  PRACTICE_INVALID: 'R6_PRACTICE_INVALID',
  OBSERVATION_INVALID: 'R6_OBSERVATION_INVALID',
  REVIEW_INVALID: 'R6_REVIEW_INVALID',
  CLOSE_INVALID: 'R6_CLOSE_INVALID',
  STATE_INVALID: 'R6_STATE_INVALID',
  REFERENCE_UNRESOLVED: 'R6_REFERENCE_UNRESOLVED',
  MODEL_FAILED: 'R6_MODEL_FAILED',
})

export const EXECUTION_STATUSES = Object.freeze([
  'draft', 'plan_review', 'approved_to_execute', 'executing',
  'awaiting_adjudication', 'review_pending', 'closed',
  'cancelled', 'blocked', 'failed', 'superseded',
])

export const TRANSITIONS = Object.freeze({
  draft: ['plan_review', 'cancelled', 'blocked'],
  plan_review: ['approved_to_execute', 'blocked', 'cancelled'],
  approved_to_execute: ['executing', 'blocked', 'cancelled'],
  executing: ['awaiting_adjudication', 'blocked', 'failed', 'cancelled'],
  awaiting_adjudication: ['review_pending', 'blocked', 'failed'],
  review_pending: ['closed', 'awaiting_adjudication', 'blocked'],
  closed: ['superseded'],
  blocked: ['draft', 'cancelled'],
  failed: ['cancelled'],
  cancelled: [],
  superseded: [],
})

export const OBSERVATION_KINDS = Object.freeze(['observed', 'not_observed', 'not_recorded', 'not_applicable', 'negative_result', 'anomaly'])
