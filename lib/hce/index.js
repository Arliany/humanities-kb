/**
 * HCE module public API.
 *
 * Phase 1 exposes programmatic functions only: no Harness tool is registered,
 * because adding a tool is a user-visible surface change and this phase is about
 * a stable data contract underneath it.
 *
 * @module humanities-kb/lib/hce
 */

export {
  HCE_MODEL_VERSION,
  VALIDATOR_VERSION,
  OBJECT_TYPES,
  REF_TYPES,
  LIFECYCLE_STATUSES,
  DERIVATION_KINDS,
  RELATION_TYPES,
  EVIDENCE_ROLES,
  EVIDENCE_KINDS,
  BRIDGE_TYPES,
  GAP_TYPES,
  DISCOVERY_STAGES,
  LENS_KINDS,
  PATTERN_TYPES,
  FOCUS_LEVELS,
  PROPOSAL_STATUSES,
} from './constants.js'

export {
  conceptId,
  relationId,
  mechanismId,
  theoryId,
  lensId,
  structureId,
  frameworkId,
  gapId,
  focusId,
  snapshotId,
  defaultObjectId,
  isObjectIdOfType,
  normalizeIdentity,
} from './ids.js'

export { normalizeHceObject, normalizeScope, builders } from './model.js'
export { validateHceObject, validateReciprocalGroup as validateReciprocalRecords } from './validate.js'
export { normalizeReference, resolveHceReference, resolveRefs, createResolver } from './references.js'
export { normalizeEvidenceRef, deriveEvidenceId, validateEvidenceRefs } from './evidence.js'

export {
  NO_REASON,
  createHceObject,
  getHceObject,
  listHceObjects,
  listHceObjectsPage,
  reviseHceObject,
  getHceObjectHistory,
  withdrawHceObject,
  restoreHceObjectVersion,
  validateReciprocalGroup,
  detectStaleReferences,
  ensureHceLayout,
  typeOfObjectId,
} from './store.js'

export {
  createLearningFocusProfile,
  getLearningFocusProfile,
  listLearningFocusProfiles,
  reviseLearningFocusProfile,
  resolveLearningFocus,
  createLearningIntentSnapshot,
  getLearningIntentSnapshot,
  listLearningIntentSnapshots,
} from './focus.js'

// Phase 2: RCA relation generation and cognitive validation (programmatic API).
export * as rca from './rca/index.js'

// Phase 3: ETSD emergent structure discovery (programmatic API).
export * as etsd from './etsd/index.js'

// Phase 4: Cognitive Lens System and Integrative Framework (programmatic API).
export * as phase4 from './phase4/index.js'

// Phase 5: PCD, Research Gap governance and user-approved Focus evolution.
export * as pcd from './pcd/index.js'

// Phase 6: governed research execution / practice / review loop (guarded).
export * as phase6 from './phase6/index.js'

// ACE V1.0: whole-library auto-conception (derived, versioned, never formal objects).
export * as corpusSynthesis from './corpus-synthesis/index.js'
