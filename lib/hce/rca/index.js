/**
 * RCA public API.
 *
 * Phase 2 exposes programmatic functions only; no Harness tool is registered.
 * All entry points return structured results and stable codes.
 *
 * @module humanities-kb/lib/hce/rca
 */

export {
  RCA_PROTOCOL_VERSION,
  RCA_CODES,
  GENERATION_BASES,
  CANDIDATE_STATUSES,
  RUN_STATUSES,
  RUN_TRANSITIONS,
  DEFAULT_LIMITS,
  HARD_LIMITS,
  DEFAULT_POLICY,
  HIGH_RISK_RELATION_TYPES,
  BASIS_TO_DERIVATION,
  BASIS_TO_SPEAKER,
} from './constants.js'

export {
  resolveRcaScope,
  scopeReady,
  assertScopeReady,
} from './scope.js'

export {
  buildRcaContext,
  rcaSnippetKey,
  snippetByKey,
  endpointLabel,
} from './context-builder.js'

export {
  createScopeFilter,
  filterSearchHit,
  lineageOfCard,
  lineageOfClaim,
  lineageOfChapter,
  lineageOfSearchHit,
} from './scope-filter.js'

export {
  extractRcaCandidates,
  adjudicateRcaCandidate,
  renderExtractionPrompt,
  callRcaChat,
  parseRcaJson,
} from './candidate-extractor.js'

export { normalizeRcaCandidate } from './relation-normalizer.js'
export { buildClaimDraft, planRcaClaim, withPendingClaim } from './claim-linker.js'
export { validateHceRelationCandidate } from './validator.js'
export { buildCounterQueries, searchRcaCounterevidence } from './counterevidence.js'
export {
  candidateRelationId,
  findExistingRelation,
  findRelationConflicts,
  isOppositeDirection,
} from './deduplicator.js'

export {
  proposeHceRelations,
  runRca,
  getRcaRun,
  listRcaRuns,
  listRcaCandidates,
  cancelRcaRun,
  resumeRcaRun,
  commitHceRelationCandidates,
} from './orchestrator.js'

export {
  newRunId,
  createRun,
  getRun,
  listRuns,
  updateRun,
  startRun,
  appendCheckpoint,
  appendCandidate,
  appendValidation,
  readCandidates,
  readValidation,
  readCheckpoints,
  requestCancel,
  isCancelRequested,
  markInterrupted,
  writeSummary,
  runExists,
  assertTransition,
} from './run-store.js'
