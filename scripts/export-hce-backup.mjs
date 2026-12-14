/**
 * Build a migration package that also carries the HCE top-level tree.
 *
 * Usage:
 *   node --experimental-sqlite scripts/export-hce-backup.mjs \
 *     --root ../humanities-kb-live --out "E:/somewhere" [--extra hce,ocr,inbox] [--dry-run]
 *
 * Why this exists: `lib/export/pack.js` historically walked only its SECTIONS
 * list, and the HCE corpus-synthesis workspaces live in a top-level `hce/`
 * directory that was never part of it. This script passes them explicitly via
 * `extraSections` so the package really contains the HCE data it claims to.
 */
import path from 'node:path'
import fs from 'node:fs/promises'
import { normalizeConfig } from '../lib/core/config.js'
import { openIndex } from '../lib/search/index.js'
import { exportKnowledgeBase } from '../lib/export/pack.js'
import { layout } from '../lib/core/paths.js'
import { walkFiles } from '../lib/core/fsx.js'

const argv = process.argv.slice(2)
const arg = (name, fallback) => {
  const at = argv.indexOf(`--${name}`)
  return at >= 0 && argv[at + 1] !== undefined ? argv[at + 1] : fallback
}

const root = path.resolve(arg('root', path.join(import.meta.dirname, '..', '..', 'humanities-kb-live')))
const outputDir = path.resolve(arg('out', layout(root).exportsDir))
const extras = String(arg('extra', 'hce')).split(',').map(item => item.trim()).filter(item => item !== '')
const dryRun = argv.includes('--dry-run')

const sectionStats = {}
for (const section of extras) {
  const files = await walkFiles(path.join(root, section), { maxFiles: 200000 })
  let bytes = 0
  for (const file of files) bytes += (await fs.stat(file)).size
  sectionStats[section] = { files: files.length, bytes }
}

const index = await openIndex(root)
try {
  const started = Date.now()
  const report = await exportKnowledgeBase(
    { root, index, config: normalizeConfig({}) },
    { profile: 'knowledge_only', outputDir, extraSections: extras, dryRun },
  )
  const summary = {
    ok: report.ok,
    dry_run: report.dryRun === true,
    archive: report.archive ?? report.target,
    bytes: report.bytes,
    file_count: report.file_count,
    extra_section_stats: sectionStats,
    verification: report.verification === undefined ? null : {
      ok: report.verification.ok,
      checked: report.verification.checked,
      file_count: report.verification.fileCount,
      problems: report.verification.problems,
    },
    manifest: report.manifest === undefined ? null : {
      knowledge_base_id: report.manifest.knowledge_base_id,
      books: report.manifest.book_count,
      knowledge_items: report.manifest.knowledge_item_count,
      relations: report.manifest.relation_count,
      included_sections: report.manifest.included_sections,
      extra_sections: report.manifest.extra_sections,
      learning_state: report.manifest.learning_state_summary,
      stripped_secrets: report.manifest.stripped_secrets,
      skipped_files: report.manifest.skipped_files,
      warnings: report.manifest.warnings,
    },
    elapsed_ms: Date.now() - started,
  }
  console.log(JSON.stringify(summary, null, 2))
  if (report.ok !== true) process.exitCode = 1
} finally {
  index.close?.()
}
