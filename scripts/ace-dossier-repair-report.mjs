/**
 * Read-only audit for one ACE book-dossier repair run.
 *
 * Prints the dossier strategy and node tree, the coverage the code computed, the
 * downstream discipline map membership, the workspace version history and a
 * sha256 of the immutable v0003 snapshot, so a repair can be verified without
 * trusting the model's own summary.
 *
 *   node scripts/ace-dossier-repair-report.mjs --root <kb> --run <run_id> --book <book_id>
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'

import { layout } from '../lib/core/paths.js'
import { readJson, readJsonl } from '../lib/core/fsx.js'
import { readCurrent, listWorkspaceVersions } from '../lib/hce/corpus-synthesis/workspace-store.js'

function argOf(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`)
  return index === -1 ? fallback : process.argv[index + 1]
}

const root = argOf('root')
const runId = argOf('run')
const bookId = argOf('book')
if (root === null || runId === null || bookId === null) {
  console.error('用法: node scripts/ace-dossier-repair-report.mjs --root <kb> --run <run_id> --book <book_id>')
  process.exit(2)
}

const paths = layout(root)
const run = await readJson(paths.aceRunFile(runId))
const parts = await readJsonl(paths.aceBookDossierParts(runId)).catch(() => [])
const dossiers = await readJsonl(paths.aceBookDossiers(runId)).catch(() => [])
const current = await readCurrent(root)
const versions = await listWorkspaceVersions(root)

const dossier = dossiers.find(record => record.book_id === bookId) ?? (current.book_dossiers ?? []).find(record => record.book_id === bookId)
const leaves = parts.filter(record => record.node_kind === 'chapter_segment')
const merges = parts.filter(record => record.node_kind !== 'chapter_segment')
const v3 = await fs.readFile(paths.aceWorkspaceVersion(3), 'utf8').catch(() => null)

const report = {
  run: {
    run_id: run?.run_id ?? runId,
    job_id: run?.job_id ?? null,
    mode: run?.mode ?? null,
    status: run?.status ?? null,
    workspace_version: run?.workspace_version ?? null,
    repair: run?.repair ?? null,
  },
  coverage: run?.coverage ?? null,
  parts: {
    total: parts.length,
    leaves: leaves.length,
    merges: merges.length,
    root: parts.filter(record => record.node_kind === 'root_merge').length,
    by_status: parts.reduce((acc, record) => {
      acc[record.generation_status] = (acc[record.generation_status] ?? 0) + 1
      return acc
    }, {}),
    max_prompt_chars: parts.reduce((max, record) => Math.max(max, record.prompt_chars ?? 0), 0),
    model_calls: parts.reduce((sum, record) => sum + (record.model_calls ?? 0), 0),
    leaf_segments: leaves.filter(record => record.segment_total !== null).length,
  },
  dossier: dossier === undefined ? null : {
    book_id: dossier.book_id,
    title: dossier.title,
    discipline: dossier.discipline,
    generation_status: dossier.generation_status,
    stale: dossier.stale ?? false,
    strategy: dossier.dossier_strategy ?? null,
    strategy_version: dossier.dossier_strategy_version ?? null,
    source_run_id: dossier.source_run_id ?? null,
    source_batch_count: dossier.source_batch_count ?? null,
    leaf_count: dossier.dossier_leaf_count ?? null,
    merge_levels: dossier.dossier_merge_levels ?? null,
    node_refs: (dossier.dossier_node_refs ?? []).length,
    source_card_count: dossier.source_card_count,
    processed_card_count: dossier.processed_card_count,
    failed_card_count: dossier.failed_card_count,
    coverage_ratio: dossier.coverage_ratio,
    cited_cards: (dossier.source_card_refs ?? []).length,
    central_question: String(dossier.central_question ?? '').slice(0, 300),
    main_topics: (dossier.main_topics ?? []).slice(0, 10),
    core_conceptions: (dossier.core_conceptions ?? []).map(item => item.term).slice(0, 12),
    key_concepts: (dossier.key_concepts ?? []).map(item => item.term).slice(0, 12),
    arguments: (dossier.arguments ?? []).length,
    tensions: dossier.tensions ?? [],
    open_questions: (dossier.open_questions ?? []).slice(0, 8),
    fingerprint: dossier.fingerprint ?? null,
    source_coverage_summary: dossier.source_coverage_summary ?? null,
    warnings: (dossier.warnings ?? []).slice(-10),
  },
  discipline: (current.discipline_maps ?? []).filter(map => (map.book_refs ?? []).includes(bookId)).map(map => ({
    discipline_id: map.discipline_id,
    updated_at: map.updated_at,
    books: (map.book_refs ?? []).length,
    recurring_topics: (map.recurring_topics ?? []).slice(0, 8),
    generation_status: map.generation_status,
  })),
  workspace: {
    version: current.workspace_version,
    generation_status: current.generation_status,
    run_id: current.run_id,
    dossiers: (current.book_dossiers ?? []).length,
    maps: (current.discipline_maps ?? []).length,
    conceptions: (current.conceptions ?? []).length,
    versions: versions.map(entry => ({ version: entry.version, mode: entry.mode, run_id: entry.run_id })),
    v0003_sha256: v3 === null ? null : createHash('sha256').update(v3).digest('hex'),
    v0003_bytes: v3 === null ? null : Buffer.byteLength(v3),
  },
  parts_path: path.relative(root, paths.aceBookDossierParts(runId)).split(path.sep).join('/'),
}

console.log(JSON.stringify(report, null, 2))
