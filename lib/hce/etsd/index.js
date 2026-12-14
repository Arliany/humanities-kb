/**
 * ETSD public API (programmatic only).
 *
 * @module humanities-kb/lib/hce/etsd
 */

export {
  ETSD_PROTOCOL_VERSION,
  ETSD_PATTERN_TYPES,
  ETSD_CODES,
  DETECTOR_VERSIONS,
  MECHANISM_TYPES,
  DEFAULT_LIMITS,
  HARD_LIMITS,
  DEFAULT_POLICY,
  FEEDBACK_TYPES,
  CONDITIONAL_TYPES,
  ANALYSIS_LEVELS,
  LEVEL_BASES,
} from './constants.js'

export { resolveEtsdScope } from './scope.js'
export { buildEtsdGraph, directedAdjacency, undirectedAdjacency, refKey } from './graph-builder.js'
export { checkRelationEligibility } from './eligibility.js'
export { detectPatterns } from './topology/index.js'
export { detectChain } from './topology/chain.js'
export { detectBranching } from './topology/branching.js'
export { detectConvergence } from './topology/convergence.js'
export { detectFeedbackLoops } from './topology/feedback-loop.js'
export { detectConditionalStructures } from './topology/conditional.js'
export { detectMultiLevel } from './topology/multi-level.js'
export { detectNetwork } from './topology/network.js'
export { detectContradictions } from './topology/contradiction.js'
export { buildStructureCandidate, buildMechanismCandidate } from './candidate-builder.js'
export { buildStructureKey, buildMechanismKey, patternScope } from './structure-normalizer.js'
export { validateEtsdCandidate } from './validator.js'
export { findExistingStructure, findExistingMechanism } from './deduplicator.js'
export { interpretFixedPattern, adversarialReview } from './interpretation.js'
export {
  buildEtsdGraphPublic,
  detectEtsdPatterns,
  proposeEtsdStructures,
  runEtsd,
  getEtsdRunReport,
  listEtsdCandidates,
  cancelEtsdRun,
  resumeEtsdRun,
  commitEtsdCandidates,
  listEtsdRuns,
} from './orchestrator.js'
export {
  newEtsdRunId,
  createEtsdRun,
  getEtsdRun,
  listEtsdRuns as listEtsdRunRecords,
  updateEtsdRun,
  startEtsdRun,
  appendEtsdGraph,
  appendEtsdPattern,
  appendEtsdCandidate,
  appendEtsdValidation,
  appendEtsdCheckpoint,
  readEtsdCandidates,
  readEtsdValidations,
  requestEtsdCancel,
  isEtsdCancelRequested,
  markEtsdInterrupted,
  writeEtsdSummary,
} from './run-store.js'
