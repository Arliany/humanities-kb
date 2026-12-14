/**
 * ETSD vocabulary, detector versions and hard limits.
 *
 * Pattern types come from `lib/hce/constants.js`; this module only adds the
 * Phase 3 run/limits/error vocabulary and the controlled mechanism types.
 *
 * @module humanities-kb/lib/hce/etsd/constants
 */

import { PATTERN_TYPES } from '../constants.js'

export const ETSD_PROTOCOL_VERSION = 'etsd/1.0.0'

export const ETSD_PATTERN_TYPES = PATTERN_TYPES

export const DETECTOR_VERSIONS = Object.freeze({
  chain: 'etsd.chain/1.0.0',
  branching: 'etsd.branching/1.0.0',
  convergence: 'etsd.convergence/1.0.0',
  feedback_loop: 'etsd.feedback/1.0.0',
  conditional_structure: 'etsd.conditional/1.0.0',
  multi_level: 'etsd.multilevel/1.0.0',
  network: 'etsd.network/1.0.0',
  contradictory_structure: 'etsd.contradiction/1.0.0',
})

export const MECHANISM_TYPES = Object.freeze([
  'process',
  'causal_candidate',
  'constitutive',
  'interpretive',
  'functional',
  'undetermined',
])

export const DEFAULT_LIMITS = Object.freeze({
  max_relations: 500,
  max_nodes: 300,
  max_pattern_candidates: 100,
  max_model_calls: 30,
  max_context_chars: 40000,
  max_depth: 4,
  batch_size: 30,
  model_timeout_ms: 90000,
})

export const HARD_LIMITS = Object.freeze({
  max_relations: 1000,
  max_nodes: 500,
  max_pattern_candidates: 300,
  max_model_calls: 100,
  max_context_chars: 120000,
  max_depth: 6,
  batch_size: 100,
  model_timeout_ms: 600000,
})

export const DEFAULT_POLICY = Object.freeze({
  allow_candidate_relations: true,
  allow_under_review_relations: true,
  allow_published_relations: false,
  allow_cross_book: false,
  create_mechanisms: true,
  create_structure_candidates: true,
  auto_publish_structures: false,
  require_adversarial_review: true,
  interpret_with_model: false,
})

export const ETSD_CODES = Object.freeze({
  SCOPE_EMPTY: 'ETSD_SCOPE_EMPTY',
  SCOPE_TOO_LARGE: 'ETSD_SCOPE_TOO_LARGE',
  REFERENCE_UNRESOLVED: 'ETSD_REFERENCE_UNRESOLVED',
  GRAPH_EMPTY: 'ETSD_GRAPH_EMPTY',
  GRAPH_TRUNCATED: 'ETSD_GRAPH_TRUNCATED',
  PATTERN_INVALID: 'ETSD_PATTERN_INVALID',
  TOPOLOGY_INVALID: 'ETSD_TOPOLOGY_INVALID',
  SCOPE_LEAK: 'ETSD_SCOPE_LEAK',
  SEMANTIC_UPGRADE: 'ETSD_SEMANTIC_UPGRADE',
  MECHANISM_INVALID: 'ETSD_MECHANISM_INVALID',
  EVIDENCE_MISSING: 'ETSD_EVIDENCE_MISSING',
  COUNTERMODEL_MISSING: 'ETSD_COUNTERMODEL_MISSING',
  IDENTITY_CONFLICT: 'ETSD_IDENTITY_CONFLICT',
  MODEL_TIMEOUT: 'ETSD_MODEL_TIMEOUT',
  MODEL_INVALID_JSON: 'ETSD_MODEL_INVALID_JSON',
  CANCELLED: 'ETSD_CANCELLED',
  RUN_STATE_INVALID: 'ETSD_RUN_STATE_INVALID',
  LIMIT_EXCEEDED: 'ETSD_LIMIT_EXCEEDED',
})

/** Relation types that can carry a feedback interpretation. */
export const FEEDBACK_TYPES = Object.freeze(['feeds_back_to', 'contributes_to', 'causes', 'enables', 'conditions', 'mechanism_of'])

/** Relation types that express conditions/promotion/inhibition. */
export const CONDITIONAL_TYPES = Object.freeze(['conditions', 'enables', 'inhibits', 'moderates', 'mediates', 'contributes_to'])

/** Explicit analysis levels; no discipline-based guessing. */
export const ANALYSIS_LEVELS = Object.freeze(['micro', 'meso', 'macro'])

export const LEVEL_BASES = Object.freeze(['source_explicit', 'user_supplied', 'agent_inference'])
