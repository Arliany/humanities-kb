/**
 * Phase 4 public API: Cognitive Lens System & Integrative Framework.
 *
 * @module humanities-kb/lib/hce/phase4
 */

export {
  PHASE4_PROTOCOL_VERSION,
  PHASE4_CODES,
  PHASE4_LENS_KINDS,
  PHASE4_BRIDGE_TYPES,
  DEFAULT_LIMITS,
  HARD_LIMITS,
  DEFAULT_POLICY,
  THEORY_REQUIRED_FIELDS,
  LENS_REQUIRED_FIELDS,
  APPLICATION_FIELDS,
} from './constants.js'

export { resolvePhase4Scope } from './scope.js'
export { buildPhase4Context } from './context-builder.js'
export { proposeTheoryCandidates } from './theory-builder.js'
export { proposeLensCandidates } from './lens-builder.js'
export { applyCognitiveLens } from './lens-application.js'
export { compareLensApplications } from './lens-comparator.js'
export { proposeBridges } from './bridge-discovery.js'
export { proposeFramework, buildFrameworkCandidate } from './framework-builder.js'
export { validatePhase4Candidate } from './validator.js'
export { findExistingTheory, findExistingLens, findExistingFramework } from './deduplicator.js'
export {
  proposeTheoryProfiles,
  proposeCognitiveLenses,
  proposeDisciplinaryBridges,
  buildIntegrativeFrameworkCandidate,
  runPhase4,
  getPhase4RunReport,
  listPhase4Candidates,
  commitPhase4Candidates,
  cancelPhase4Run,
  resumePhase4Run,
  listPhase4Runs,
  reviewPhase4Candidate,
} from './orchestrator.js'
export {
  newPhase4RunId,
  createPhase4Run,
  getPhase4Run,
  updatePhase4Run,
  startPhase4Run,
  appendPhase4Checkpoint,
  appendPhase4Theory,
  appendPhase4Lens,
  appendPhase4Application,
  appendPhase4Comparison,
  appendPhase4Bridge,
  appendPhase4Framework,
  appendPhase4Validation,
  appendPhase4Review,
  readPhase4Candidates,
  readPhase4Validations,
  requestPhase4Cancel,
  isPhase4CancelRequested,
  markPhase4Interrupted,
  writePhase4Summary,
} from './run-store.js'
