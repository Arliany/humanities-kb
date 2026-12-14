/**
 * PCD public API.
 *
 * @module humanities-kb/lib/hce/pcd
 */

export {
  PCD_PROTOCOL_VERSION, PCD_CODES, PCD_GAP_TYPES, PCD_PROPOSAL_STATUSES,
  GAP_SOURCE_TYPES, DEFAULT_LIMITS, HARD_LIMITS, DEFAULT_POLICY,
} from './constants.js'
export { resolvePcdScope } from './scope.js'
export { collectPcdSources } from './source-collector.js'
export { mineGapCandidates } from './gap-miner.js'
export { adjudicateGapCandidates } from './gap-adjudicator.js'
export { buildGapKey, gapContentHash, findExistingGap, prioritizeGap } from './gap-identity.js'
export { validateGapDraft, validateFocusProposal } from './validator.js'
export { decideResearchGap, getResearchGapProposal } from './approval.js'
export { proposeLearningFocusChange, approveLearningFocusChange, executeApprovedFocusChange } from './focus-proposal.js'
export {
  proposeResearchGaps, listResearchGapProposals, getPcdRunReport,
  resumePcdRun, cancelPcdRun,
} from './orchestrator.js'
export {
  createPcdRun, getPcdRun, updatePcdRun, newPcdRunId,
  readPcdGaps, readPcdDecisions, readPcdFocusProposals,
} from './run-store.js'
