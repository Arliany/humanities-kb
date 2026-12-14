/**
 * HCE Auto-Conception Engine (ACE) — public API.
 *
 * V1.0 turns the whole bound library into a versioned, correction-friendly
 * overall-conception workspace:
 *
 *   inventory  -> card batches -> book dossiers -> discipline maps ->
 *   cross-disciplinary synthesis -> overall conceptions -> workspace version
 *
 * The workspace is derived data. Original cards and formal HCE objects are only
 * ever read by this module.
 *
 * @module humanities-kb/lib/hce/corpus-synthesis
 */

export {
  ACE_WORKSPACE_SCHEMA,
  ACE_RUN_SCHEMA,
  ACE_JOB_SCHEMA,
  ACE_INVENTORY_SCHEMA,
  ACE_STAGES,
  ACE_STAGE_LABELS,
  ACE_JOB_STATUSES,
  ACE_ACTIVE_STATUSES,
  ACE_RESUMABLE_STATUSES,
  ACE_MODES,
  ACE_CONCEPTION_CATEGORIES,
  ACE_CONCEPTION_STATUSES,
  ACE_RELATION_TYPES,
  ACE_FEEDBACK_OPERATIONS,
  ACE_LIMITS,
  ACE_UNASSIGNED,
  ACE_UNKNOWN_DISCIPLINE,
  resolveSynthesisOptions,
} from './constants.js'

export { newRunId, newJobId, workspaceId, conceptionId, batchKey, relationId } from './ids.js'

export {
  buildInventory,
  inventorySnapshot,
  buildSourceManifest,
  groupCardsForBatching,
  disciplineOf,
} from './inventory.js'

export { planBatches, splitCard, renderCardUnit, batchSummary } from './batching.js'

export {
  createSynthesisChat,
  callJson,
  ModelBudget,
  loadPromptTemplate,
  renderPrompt,
} from './model.js'

export {
  analyzeCardBatch,
  buildBookDossier,
  buildDisciplineMap,
  buildCrossDisciplinary,
  buildOverallConceptions,
  buildFeedbackPatch,
} from './builders.js'

export {
  readManifest,
  readCurrent,
  readSourceMap,
  readWorkspaceSafe,
  listWorkspaceVersions,
  readWorkspaceVersion,
  commitWorkspace,
  restoreWorkspaceVersion,
  appendFeedbackRecord,
  readFeedback,
  workspaceExists,
} from './workspace-store.js'

export * as jobs from './job-store.js'

export {
  submitSynthesisJob,
  submitBookRepairJob,
  resumeSynthesisJob,
  pauseSynthesisJob,
  cancelSynthesisJob,
  synthesisStatus,
  listSynthesisJobs,
  resumableSynthesisJobs,
  waitForSynthesisJob,
  resolveMode,
} from './runner.js'

export {
  planDossierLeaves,
  orderBookChapters,
  orderBookBatches,
  bookCoverage,
  leafNodeId,
  leafFingerprint,
  mergeNodeId,
  mergeFingerprint,
  buildHierarchicalBookDossier,
  measureSinglePassPrompt,
  measurePrompt,
  normalizePartResult,
  readParts,
  canReusePart,
  batchDigest,
} from './hierarchical.js'

export {
  REPAIR_MODE,
  normalizeBookTitle,
  preflightBookRepair,
  prepareRepairState,
  stageRepairDossier,
  repairDossierFingerprint,
} from './repair.js'

export {
  runPaths,
  stageInventory,
  selectCards,
  stageBatches,
  stageDossiers,
  stageDisciplines,
  stageCross,
  stageOverall,
  stageCommit,
  reuseAllFromPrevious,
  mergeConceptionIdentity,
  createRunState,
  readBatchResults,
  summarizeBatchPlan,
  buildSummaryMarkdown,
} from './orchestrator.js'

export { retrieveConceptions, scoreConception, extractTokens } from './retrieval.js'

export { applySynthesisFeedback, resolveFeedbackTarget } from './feedback.js'
