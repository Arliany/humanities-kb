/**
 * Phase 6 public API (guarded research loop).
 *
 * @module humanities-kb/lib/hce/phase6
 */

export { PHASE6_PROTOCOL_VERSION, PHASE6_CODES, EXECUTION_STATUSES, TRANSITIONS, OBSERVATION_KINDS } from './constants.js'
export { validateResearchPlan, buildResearchPlan } from './plan-builder.js'
export { adjudicateObservations, proposeClaimCandidates } from './observation-adjudicator.js'
export { runPracticeStage, inspectPracticeCase } from './practice-adapter.js'
export { reviewIdentity, buildReviewItems } from './review-adapter.js'
export { buildPcdFeedbackCandidates } from './pcd-feedback.js'
export { proposeObjectReview } from './object-review.js'
export {
  createResearchExecution, approveResearchPlan, startResearchExecution,
  recordPracticeStage, adjudicateExecutionObservations, buildExecutionReviewItems,
  proposePcdFeedback, proposeExecutionObjectReview, closeResearchExecution,
  getResearchExecutionReport,
} from './execution-orchestrator.js'
export {
  newExecutionId, createExecutionRecord, getExecutionRecord, updateExecutionRecord,
  appendExecutionEvent, appendExecutionCandidate, appendReviewItem, writeExecutionSummary,
  readExecutionCandidates, readExecutionEvents,
} from './run-store.js'
