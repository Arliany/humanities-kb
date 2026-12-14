/**
 * Knowledge-base layout and path safety.
 *
 * The knowledge base is a directory the user can move between machines. All
 * internal references are relative to that root; absolute machine paths appear
 * only in the read-only "where the original book lives on this device" field.
 *
 * Every write path is resolved and checked against the root before use: a
 * path that escapes the root, or one that looks like a credential file, is
 * refused rather than written.
 *
 * @module humanities-kb/lib/core/paths
 */

import path from 'node:path'
import { CODES, fail } from './errors.js'
import { ensureDir } from './fsx.js'
import { resolveDeploymentRoot } from './root.js'

/** File names that must never be written by this module. */
const SECRET_NAME = /(^|[\\/])(\.env(\..*)?|\.credentials.*|.*\.pem|.*\.key|id_rsa.*|id_ed25519.*|.*secret.*|.*token.*)$/i

/**
 * Resolve the knowledge-base root.
 * @param {object} options
 * @param {string} [options.configured] plugin config `root` (`workspace` or a path).
 * @param {string} [options.workspace] session workspace directory.
 * @param {string} [options.envRoot] `HKB_ROOT` environment value.
 * @param {string} [options.cwd] fallback base directory.
 * @param {string} [options.override] explicit per-call root argument.
 * @returns {string} absolute root path.
 */
export function resolveRoot(options) {
  // Delegate to the single resolver so canonicalisation and precedence exist in
  // one place; the old `<cwd>/humanities-kb` fallback stays as the last resort for
  // library consumers that never bind a host root.
  const base = typeof options.cwd === 'string' && options.cwd.trim() !== '' ? options.cwd : process.cwd()
  const resolved = resolveDeploymentRoot({
    override: options.override,
    envRoot: options.envRoot,
    configured: options.configured,
    workspace: options.workspace,
    cwd: base,
    pluginDefault: options.pluginDefault ?? path.resolve(base, 'humanities-kb'),
  })
  return resolved.root
}

/**
 * Refuse a path that escapes `root` or names a credential file.
 * @param {string} root knowledge-base root.
 * @param {string} relative path relative to the root.
 * @returns {string} the resolved absolute path.
 */
export function safePath(root, relative) {
  if (typeof relative !== 'string' || relative.trim() === '') fail(CODES.BAD_ARGUMENT, 'path must be a non-empty string')
  const resolvedRoot = path.resolve(root)
  const resolved = path.resolve(resolvedRoot, relative)
  const relativeToRoot = path.relative(resolvedRoot, resolved)
  if (relativeToRoot === '' || relativeToRoot.startsWith('..') || path.isAbsolute(relativeToRoot)) {
    fail(CODES.PATH_ESCAPE, `refusing to touch a path outside the knowledge-base root: ${relative}`, { root: resolvedRoot, path: resolved })
  }
  if (SECRET_NAME.test(resolved)) {
    fail(CODES.SECRET_PATH, `refusing to write a credential-shaped path: ${relativeToRoot}`, { path: resolved })
  }
  return resolved
}

/** Named locations inside one knowledge base. */
export function layout(root) {
  const at = relative => path.join(root, ...relative.split('/'))
  return {
    root,
    readme: at('README.md'),
    config: at('config/kb.json'),
    disciplines: at('config/disciplines.json'),
    protocol: id => at(`config/protocols/${id}.md`),
    catalog: at('catalog/books.jsonl'),
    sourceDir: bookId => at(`sources/${bookId}`),
    metadata: bookId => at(`sources/${bookId}/metadata.json`),
    toc: bookId => at(`sources/${bookId}/toc.json`),
    chapterMap: bookId => at(`sources/${bookId}/chapter-map.json`),
    parsingReport: bookId => at(`sources/${bookId}/parsing-report.md`),
    ocrPage: (bookId, page) => at(`sources/${bookId}/ocr/page-${String(page).padStart(4, '0')}.json`),
    ocrDir: bookId => at(`sources/${bookId}/ocr`),
    bookOverview: bookId => at(`knowledge/books/${bookId}/overview.md`),
    chapterNote: (bookId, chapterId) => at(`knowledge/books/${bookId}/chapter-notes/${chapterId}.md`),
    itemsDir: type => at(`knowledge/${type === 'concept' ? 'concepts' : type === 'argument' ? 'arguments' : type === 'close_reading' ? 'close-readings' : 'chapter-notes'}`),
    item: (type, itemId) => {
      const dir = type === 'concept' ? 'concepts' : type === 'argument' ? 'arguments' : type === 'close_reading' ? 'close-readings' : 'chapter-notes'
      return at(`knowledge/${dir}/${itemId}.md`)
    },
    relations: at('knowledge/relations/relations.jsonl'),
    genealogy: at('knowledge/relations/genealogy.jsonl'),
    schemaDir: schemaId => at(`knowledge/schemas/${schemaId}`),
    schemaFile: schemaId => at(`knowledge/schemas/${schemaId}/structure.json`),
    schemaOverview: schemaId => at(`knowledge/schemas/${schemaId}/overview.md`),
    schemaVersions: schemaId => at(`knowledge/schemas/${schemaId}/versions.jsonl`),
    schemasDir: at('knowledge/schemas'),
    packetsDir: at('knowledge/context-packets'),
    packet: packetId => at(`knowledge/context-packets/${packetId}.json`),
    epistemicClaim: claimId => at(`epistemic/claims/${claimId}.json`),
    epistemicClaimsDir: at('epistemic/claims'),
    epistemicObservation: observationId => at(`epistemic/observations/${observationId}.json`),
    epistemicObservationsDir: at('epistemic/observations'),
    uncertaintyRegister: at('epistemic/uncertainty-register.jsonl'),
    epistemicOverrides: at('epistemic/user-overrides/overrides.json'),
    applicationCase: caseId => at(`knowledge/application-cases/${caseId}.json`),
    applicationCasesDir: at('knowledge/application-cases'),
    // HCE cognitive layer (Phase 1). Authoritative JSON lives inside the
    // knowledge base so the existing migration package carries it; the SQLite
    // index remains derived data and is never HCE's source of truth.
    hceDir: at('knowledge/hce'),
    hceManifest: at('knowledge/hce/manifest.json'),
    hceTypeDir: typeDir => at(`knowledge/hce/${typeDir}`),
    hceObjectDir: (typeDir, objectId) => at(`knowledge/hce/${typeDir}/${objectId}`),
    hceRecord: (typeDir, objectId) => at(`knowledge/hce/${typeDir}/${objectId}/record.json`),
    hceSnapshot: (typeDir, objectId, version) => at(`knowledge/hce/${typeDir}/${objectId}/snapshots/v${version}.json`),
    hceVersions: (typeDir, objectId) => at(`knowledge/hce/${typeDir}/${objectId}/versions.jsonl`),
    // Learning focus profiles and immutable task snapshots.
    hceFocusDir: at('learning-state/hce-focus'),
    hceFocusProfiles: at('learning-state/hce-focus/profiles'),
    hceFocusProfile: focusId => at(`learning-state/hce-focus/profiles/${focusId}.json`),
    hceFocusHistory: focusId => at(`learning-state/hce-focus/profile-history/${focusId}`),
    hceFocusSnapshots: at('learning-state/hce-focus/snapshots'),
    hceFocusSnapshot: snapshotId => at(`learning-state/hce-focus/snapshots/${snapshotId}.json`),
    // RCA run reports are derived audit records, never cognitive objects.
    rcaRunsDir: at('reports/hce/rca-runs'),
    rcaRunDir: runId => at(`reports/hce/rca-runs/${runId}`),
    rcaRunFile: runId => at(`reports/hce/rca-runs/${runId}/run.json`),
    rcaCheckpoints: runId => at(`reports/hce/rca-runs/${runId}/checkpoints.jsonl`),
    rcaCandidates: runId => at(`reports/hce/rca-runs/${runId}/candidates.jsonl`),
    rcaValidation: runId => at(`reports/hce/rca-runs/${runId}/validation.jsonl`),
    rcaSummary: runId => at(`reports/hce/rca-runs/${runId}/summary.md`),
    // ETSD structure-discovery runs are derived audit records too.
    etsdRunsDir: at('reports/hce/etsd-runs'),
    etsdRunDir: runId => at(`reports/hce/etsd-runs/${runId}`),
    etsdRunFile: runId => at(`reports/hce/etsd-runs/${runId}/run.json`),
    etsdGraphManifest: runId => at(`reports/hce/etsd-runs/${runId}/graph-manifest.json`),
    etsdGraphNodes: runId => at(`reports/hce/etsd-runs/${runId}/graph-nodes.jsonl`),
    etsdGraphEdges: runId => at(`reports/hce/etsd-runs/${runId}/graph-edges.jsonl`),
    etsdPatterns: runId => at(`reports/hce/etsd-runs/${runId}/patterns.jsonl`),
    etsdCandidates: runId => at(`reports/hce/etsd-runs/${runId}/candidates.jsonl`),
    etsdValidations: runId => at(`reports/hce/etsd-runs/${runId}/validations.jsonl`),
    etsdCheckpoints: runId => at(`reports/hce/etsd-runs/${runId}/checkpoints.jsonl`),
    etsdSummary: runId => at(`reports/hce/etsd-runs/${runId}/summary.md`),
    phase4RunsDir: at('reports/hce/phase4-runs'),
    phase4RunDir: runId => at(`reports/hce/phase4-runs/${runId}`),
    phase4RunFile: runId => at(`reports/hce/phase4-runs/${runId}/run.json`),
    phase4ScopeSnapshot: runId => at(`reports/hce/phase4-runs/${runId}/scope-snapshot.json`),
    phase4SourceManifest: runId => at(`reports/hce/phase4-runs/${runId}/source-manifest.json`),
    phase4ContextManifest: runId => at(`reports/hce/phase4-runs/${runId}/context-manifest.json`),
    phase4Theories: runId => at(`reports/hce/phase4-runs/${runId}/candidate-theories.jsonl`),
    phase4Lenses: runId => at(`reports/hce/phase4-runs/${runId}/candidate-lenses.jsonl`),
    phase4Applications: runId => at(`reports/hce/phase4-runs/${runId}/lens-applications.jsonl`),
    phase4Comparisons: runId => at(`reports/hce/phase4-runs/${runId}/lens-comparisons.jsonl`),
    phase4Bridges: runId => at(`reports/hce/phase4-runs/${runId}/bridge-candidates.jsonl`),
    phase4Frameworks: runId => at(`reports/hce/phase4-runs/${runId}/framework-candidates.jsonl`),
    phase4Validations: runId => at(`reports/hce/phase4-runs/${runId}/validations.jsonl`),
    phase4Reviews: runId => at(`reports/hce/phase4-runs/${runId}/reviews.jsonl`),
    phase4Checkpoints: runId => at(`reports/hce/phase4-runs/${runId}/checkpoints.jsonl`),
    phase4Summary: runId => at(`reports/hce/phase4-runs/${runId}/summary.md`),
    pcdRunsDir: at('reports/hce/pcd-runs'),
    pcdRunDir: runId => at(`reports/hce/pcd-runs/${runId}`),
    pcdRunFile: runId => at(`reports/hce/pcd-runs/${runId}/run.json`),
    pcdSourceManifest: runId => at(`reports/hce/pcd-runs/${runId}/source-manifest.json`),
    pcdCoverageManifest: runId => at(`reports/hce/pcd-runs/${runId}/coverage-manifest.json`),
    pcdClues: runId => at(`reports/hce/pcd-runs/${runId}/clues.jsonl`),
    pcdGaps: runId => at(`reports/hce/pcd-runs/${runId}/gap-drafts.jsonl`),
    pcdDecisions: runId => at(`reports/hce/pcd-runs/${runId}/decisions.jsonl`),
    pcdFocusProposals: runId => at(`reports/hce/pcd-runs/${runId}/focus-proposals.jsonl`),
    pcdFocusApprovals: runId => at(`reports/hce/pcd-runs/${runId}/focus-approvals.jsonl`),
    pcdCheckpoints: runId => at(`reports/hce/pcd-runs/${runId}/checkpoints.jsonl`),
    pcdSummary: runId => at(`reports/hce/pcd-runs/${runId}/summary.md`),
    researchRunsDir: at('reports/hce/research-runs'),
    researchRunDir: runId => at(`reports/hce/research-runs/${runId}`),
    researchRunFile: runId => at(`reports/hce/research-runs/${runId}/execution.json`),
    researchEvents: runId => at(`reports/hce/research-runs/${runId}/events.jsonl`),
    researchCandidates: runId => at(`reports/hce/research-runs/${runId}/candidates.jsonl`),
    researchReviewItems: runId => at(`reports/hce/research-runs/${runId}/review-items.jsonl`),
    researchSummary: runId => at(`reports/hce/research-runs/${runId}/summary.md`),
    // ACE (HCE Auto-Conception Engine): corpus-synthesis runs are derived audit
    // records; the workspace they produce is versioned derived state, never a card.
    aceRunsDir: at('reports/hce/corpus-synthesis/runs'),
    aceRunDir: runId => at(`reports/hce/corpus-synthesis/runs/${runId}`),
    aceRunFile: runId => at(`reports/hce/corpus-synthesis/runs/${runId}/run.json`),
    aceInventory: runId => at(`reports/hce/corpus-synthesis/runs/${runId}/inventory.json`),
    aceSourceManifest: runId => at(`reports/hce/corpus-synthesis/runs/${runId}/source-manifest.json`),
    aceBatchResults: runId => at(`reports/hce/corpus-synthesis/runs/${runId}/batch-results.jsonl`),
    aceBookDossiers: runId => at(`reports/hce/corpus-synthesis/runs/${runId}/book-dossiers.jsonl`),
    // Intermediate nodes of a hierarchical book dossier (leaf segments and merge
    // levels). Kept in their own file so `book-dossiers.jsonl` keeps exactly one
    // record per book and downstream readers do not have to filter node kinds.
    aceBookDossierParts: runId => at(`reports/hce/corpus-synthesis/runs/${runId}/book-dossier-parts.jsonl`),
    aceDisciplineMaps: runId => at(`reports/hce/corpus-synthesis/runs/${runId}/discipline-maps.jsonl`),
    aceCrossResults: runId => at(`reports/hce/corpus-synthesis/runs/${runId}/cross-disciplinary-results.jsonl`),
    aceOverallConceptions: runId => at(`reports/hce/corpus-synthesis/runs/${runId}/overall-conceptions.jsonl`),
    aceCheckpoints: runId => at(`reports/hce/corpus-synthesis/runs/${runId}/checkpoints.jsonl`),
    aceErrors: runId => at(`reports/hce/corpus-synthesis/runs/${runId}/errors.jsonl`),
    aceSummary: runId => at(`reports/hce/corpus-synthesis/runs/${runId}/summary.md`),
    aceJobsDir: at('learning-state/ace-jobs'),
    aceJob: jobId => at(`learning-state/ace-jobs/${jobId}.json`),
    aceActive: at('learning-state/ace-jobs/active.json'),
    aceWorkspaceDir: at('hce/corpus-synthesis/workspace'),
    aceWorkspaceManifest: at('hce/corpus-synthesis/workspace/manifest.json'),
    aceWorkspaceCurrent: at('hce/corpus-synthesis/workspace/current.json'),
    aceWorkspaceSourceMap: at('hce/corpus-synthesis/workspace/source-map.json'),
    aceWorkspaceFeedback: at('hce/corpus-synthesis/workspace/feedback.jsonl'),
    aceWorkspaceVersions: at('hce/corpus-synthesis/workspace/versions'),
    aceWorkspaceVersion: version => at(`hce/corpus-synthesis/workspace/versions/v${String(version).padStart(4, '0')}.json`),
    queue: at('learning-state/queue.json'),
    progress: at('learning-state/progress.json'),
    reviewQueue: at('learning-state/review-queue.json'),
    checkpoint: bookId => at(`learning-state/checkpoints/${bookId}.json`),
    index: at('indexes/hkb.sqlite'),
    indexDir: at('indexes'),
    ingestionReports: at('reports/ingestion'),
    qualityReports: at('reports/quality'),
    auditLog: at('reports/audit-log.jsonl'),
    exportsDir: at('exports'),
  }
}

/** Directories created by `hkb_init`. */
const REQUIRED_DIRS = [
  'config/protocols',
  'catalog',
  'sources',
  'knowledge/books',
  'knowledge/concepts',
  'knowledge/arguments',
  'knowledge/close-readings',
  'knowledge/chapter-notes',
  'knowledge/relations',
  // Reserved for later phases; empty now so a later upgrade needs no migration.
  'knowledge/theories',
  'knowledge/methods',
  'knowledge/debates',
  'knowledge/schemas',
  'knowledge/context-packets',
  'knowledge/genealogies',
  'knowledge/application-cases',
  // HCE Phase 1: reserved cognitive-layer directories. Creating them at init
  // means a later phase needs no migration just to start writing objects.
  'knowledge/hce/concepts',
  'knowledge/hce/relations',
  'knowledge/hce/mechanisms',
  'knowledge/hce/theories',
  'knowledge/hce/lenses',
  'knowledge/hce/structures',
  'knowledge/hce/frameworks',
  'knowledge/hce/research-gaps',
  'learning-state/checkpoints',
  'learning-state/hce-focus/profiles',
  'learning-state/hce-focus/profile-history',
  'learning-state/hce-focus/snapshots',
  'reports/hce/rca-runs',
  'reports/hce/etsd-runs',
  'reports/hce/phase4-runs',
  'reports/hce/pcd-runs',
  'reports/hce/research-runs',
  'reports/hce/corpus-synthesis/runs',
  'hce/corpus-synthesis/workspace/versions',
  'learning-state/ace-jobs',
  'indexes',
  'reports/ingestion',
  'reports/quality',
  'epistemic/claims',
  'epistemic/observations',
  'meta-learning/proposals',
  'meta-learning/approvals',
  'backups',
  'exports',
]

/** Create the standard directory tree. */
export async function ensureLayout(root) {
  await ensureDir(root)
  for (const dir of REQUIRED_DIRS) await ensureDir(path.join(root, ...dir.split('/')))
}
