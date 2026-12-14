/**
 * RCA (Relational Cognition Architecture) vocabulary and hard limits.
 *
 * Everything here belongs to the *run* layer, not the cognitive object layer:
 * generation bases, run states, error codes and budget caps. The relation types
 * themselves stay in `lib/hce/constants.js` and are never redefined here.
 *
 * @module humanities-kb/lib/hce/rca/constants
 */

export const RCA_PROTOCOL_VERSION = 'rca/1.0.0'

/** How a candidate came to be proposed. */
export const GENERATION_BASES = Object.freeze([
  'explicit_textual',
  'contextual_inference',
  'cross_source_synthesis',
  'exploratory_hypothesis',
])

/** Candidate disposition produced by the validator (not a lifecycle status). */
export const CANDIDATE_STATUSES = Object.freeze(['ready', 'needs_review', 'duplicate', 'blocked', 'rejected'])

/** RCA run states. `interrupted` is recoverable. */
export const RUN_STATUSES = Object.freeze([
  'queued',
  'running',
  'completed',
  'completed_with_warnings',
  'failed',
  'cancelled',
  'interrupted',
])

/** Allowed transitions; anything else is refused instead of silently coerced. */
export const RUN_TRANSITIONS = Object.freeze({
  queued: ['running', 'cancelled', 'failed'],
  running: ['completed', 'completed_with_warnings', 'failed', 'cancelled', 'interrupted'],
  interrupted: ['running', 'failed', 'cancelled'],
  completed: [],
  completed_with_warnings: [],
  failed: [],
  cancelled: [],
})

/** Default and hard maxima. Unlimited budgets are never accepted. */
export const DEFAULT_LIMITS = Object.freeze({
  max_sources: 20,
  max_relation_candidates: 30,
  max_model_calls: 40,
  max_concurrent_calls: 1,
  model_timeout_ms: 60000,
  batch_size: 8,
  max_context_chars: 48000,
})

export const HARD_LIMITS = Object.freeze({
  max_sources: 100,
  max_relation_candidates: 100,
  max_model_calls: 200,
  max_concurrent_calls: 4,
  model_timeout_ms: 600000,
  batch_size: 50,
  max_context_chars: 200000,
})

/** Default policy: conservative; auto-publish is explicitly off. */
export const DEFAULT_POLICY = Object.freeze({
  auto_publish_explicit_relations: false,
  allow_agent_inference: true,
  allow_nary_relations: true,
  allow_causal_candidates: true,
  allow_cross_book_synthesis: false,
  allow_revise_existing: false,
  adjudicate_with_model: false,
})

/** Relation types that trigger an explicit counterevidence query and stricter gating. */
export const HIGH_RISK_RELATION_TYPES = Object.freeze([
  'causes',
  'partially_equivalent_to',
  'functionally_analogous_to',
  'incommensurable_with',
  'feeds_back_to',
  'jointly_contributes_to',
])

/** Stable error codes owned by RCA. Existing module codes stay untouched. */
export const RCA_CODES = Object.freeze({
  SCOPE_EMPTY: 'RCA_SCOPE_EMPTY',
  SCOPE_TOO_LARGE: 'RCA_SCOPE_TOO_LARGE',
  REFERENCE_UNRESOLVED: 'RCA_REFERENCE_UNRESOLVED',
  CLAIM_INVALID: 'RCA_CLAIM_INVALID',
  EVIDENCE_UNVERIFIABLE: 'RCA_EVIDENCE_UNVERIFIABLE',
  RELATION_TYPE_INVALID: 'RCA_RELATION_TYPE_INVALID',
  DIRECTION_INVALID: 'RCA_DIRECTION_INVALID',
  NARY_INCOMPLETE: 'RCA_NARY_INCOMPLETE',
  RECIPROCAL_INCOMPLETE: 'RCA_RECIPROCAL_INCOMPLETE',
  CAUSAL_GATE_FAILED: 'RCA_CAUSAL_GATE_FAILED',
  SOURCE_CHANGED: 'RCA_SOURCE_CHANGED',
  MODEL_TIMEOUT: 'RCA_MODEL_TIMEOUT',
  MODEL_INVALID_JSON: 'RCA_MODEL_INVALID_JSON',
  MODEL_UNAVAILABLE: 'RCA_MODEL_UNAVAILABLE',
  CANCELLED: 'RCA_CANCELLED',
  INTERRUPTED: 'RCA_INTERRUPTED',
  STORE_CONFLICT: 'RCA_STORE_CONFLICT',
  DUPLICATE: 'RCA_DUPLICATE',
  LIMIT_EXCEEDED: 'RCA_LIMIT_EXCEEDED',
  RUN_STATE_INVALID: 'RCA_RUN_STATE_INVALID',
  SIMILARITY_ONLY: 'RCA_SIMILARITY_ONLY',
  STRUCTURAL_INVALID: 'RCA_STRUCTURAL_INVALID',
  LAYER_FAILED: 'RCA_LAYER_FAILED',
})

/**
 * Map a generation basis to the Phase 1 provenance kind.
 * This is the only place the two vocabularies meet.
 */
export const BASIS_TO_DERIVATION = Object.freeze({
  explicit_textual: 'direct_extraction',
  contextual_inference: 'textual_interpretation',
  cross_source_synthesis: 'cross_source_synthesis',
  exploratory_hypothesis: 'agent_inference',
})

/** Map a generation basis to the claim speaker identity that is legal to persist. */
export const BASIS_TO_SPEAKER = Object.freeze({
  explicit_textual: 'author_explicit',
  contextual_inference: 'text_implied',
  cross_source_synthesis: 'agent_inference',
  exploratory_hypothesis: 'agent_inference',
})
