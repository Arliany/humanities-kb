/**
 * Migration-package import: preview, restore into a new root, merge into an
 * existing one.
 *
 * Two rules shape this module:
 *
 *   - **never silently overwrite.** A file whose content differs from what the
 *     package carries is a conflict: the target keeps its bytes, the incoming
 *     bytes are saved beside the report, and a human decides. Knowledge cards are
 *     the strictest case — they are the user's work.
 *   - **a restore is only complete when the data is verifiably there.** After
 *     writing, the index is rebuilt from files and the resulting counts are
 *     compared against the manifest; a mismatch is reported, not rounded away.
 *
 * @module humanities-kb/lib/ingest/import-package
 */

import path from 'node:path'
import fs from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { CODES, fail } from '../core/errors.js'
import { ensureDir, exists, writeAtomic, writeJson, readJson, ensureDir as mkdir } from '../core/fsx.js'
import { layout, ensureLayout, safePath } from '../core/paths.js'
import { ensureKb } from '../core/config.js'
import { readZip } from '../export/zip.js'
import { verifyArchive, PACKAGE_VERSION, SCHEMA_VERSION } from '../export/pack.js'
import { rebuildIndex } from './rebuild.js'

/**
 * Sections whose files are additive on merge (missing → copied, different → conflict).
 *
 * Governance and epistemic records are on this list because overwriting them
 * silently on a merge would change which learning strategy is active and which
 * claim assessments exist — exactly what the specification says must never happen
 * without an explicit decision. A conflict keeps the target's bytes and saves the
 * incoming copy for review.
 */
const CONFLICT_SENSITIVE = ['knowledge/', 'meta-learning/', 'epistemic/']

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

/** Reject archive entries that could escape the destination. */
function assertArchivePath(name) {
  const normalized = String(name).replace(/\\/g, '/')
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    fail(CODES.PATH_ESCAPE, `归档内含绝对路径：${name}`)
  }
  if (normalized.split('/').includes('..')) {
    fail(CODES.PATH_ESCAPE, `归档内含路径穿越：${name}`)
  }
  if (normalized === '' || normalized.endsWith('/')) {
    fail(CODES.BAD_ARGUMENT, `归档内条目名无效：${name}`)
  }
  return normalized
}

/** Read an archive once into memory with its manifest. */
async function loadArchive(archivePath) {
  const buffer = await fs.readFile(archivePath)
  const verification = await verifyArchive(archivePath)
  let parsed
  try {
    parsed = readZip(buffer)
  } catch (error) {
    fail(CODES.EXPORT_FAILED, `无法解析迁移包：${String(error?.message ?? error)}`, { archive: archivePath })
  }
  const manifestEntry = parsed.entries.find(entry => entry.name === 'manifest.json')
  if (manifestEntry === undefined) fail(CODES.EXPORT_FAILED, '迁移包缺少 manifest.json', { archive: archivePath })
  let manifest
  try {
    manifest = JSON.parse(manifestEntry.data.toString('utf8'))
  } catch (error) {
    // A corrupt manifest is a package problem, not an internal crash.
    fail(CODES.EXPORT_FAILED, '迁移包的 manifest.json 无法解析（文件可能损坏）', {
      archive: archivePath,
      problems: [String(error?.message ?? error)],
    })
  }
  return { buffer, verification, entries: parsed.entries, manifest }
}

/** Compatibility checks that must not depend on the target's state. */
function checkCompatibility(manifest) {
  const problems = []
  const warnings = []
  if (manifest.package_format !== 'humanities-kb-export') problems.push(`包格式不符：${manifest.package_format}`)
  if (Number(manifest.package_version) > PACKAGE_VERSION) problems.push(`包版本 ${manifest.package_version} 高于本模块支持的 ${PACKAGE_VERSION}`)
  if (Number(manifest.schema_version) > SCHEMA_VERSION) problems.push(`schema 版本 ${manifest.schema_version} 高于本模块支持的 ${SCHEMA_VERSION}`)
  if (manifest.originals_included !== true) {
    warnings.push('包内不含原始书籍：导入后无法直接核查原文，需要用 hkb_book_import 重新关联同一文件（book_id 由哈希派生，会命中原记录）。')
  }
  if (Array.isArray(manifest.stripped_secrets) && manifest.stripped_secrets.length > 0) {
    warnings.push(`导出时已剔除：${manifest.stripped_secrets.join('；')}`)
  }
  warnings.push('授权记录不随包迁移：模型校正与含原书导出需在新设备重新确认。')
  return { ok: problems.length === 0, problems, warnings }
}

/**
 * Inspect a package without writing anything.
 * @param {string} archivePath path to the archive.
 * @param {object} [options] `{ root }` when previewing against a target.
 */
export async function previewArchive(archivePath, options = {}) {
  const { verification, entries, manifest } = await loadArchive(archivePath)
  if (!verification.ok) {
    fail(CODES.EXPORT_FAILED, '迁移包校验失败，不能预览', { problems: verification.problems })
  }
  const compatibility = checkCompatibility(manifest)
  const plan = { create: [], identical: [], conflict: [], kept: [] }
  if (typeof options.root === 'string' && options.root !== '') {
    for (const entry of entries) {
      if (entry.name === 'manifest.json') continue
      const target = path.join(options.root, ...assertArchivePath(entry.name).split('/'))
      if (!(await exists(target))) {
        plan.create.push(entry.name)
        continue
      }
      const existing = await fs.readFile(target)
      if (sha256(existing) === sha256(entry.data)) plan.identical.push(entry.name)
      else if (CONFLICT_SENSITIVE.some(prefix => entry.name.startsWith(prefix))) plan.conflict.push(entry.name)
      else plan.kept.push(entry.name)
    }
  }
  const knowledgeFiles = entries.filter(entry => entry.name.startsWith('knowledge/') && entry.name.endsWith('.md') && !entry.name.startsWith('knowledge/versions/'))
  return {
    ok: compatibility.ok,
    archive: archivePath,
    bytes: entries.reduce((sum, entry) => sum + entry.data.length, 0),
    package: {
      format: manifest.package_format,
      version: manifest.package_version,
      schema_version: manifest.schema_version,
      kb_id: manifest.knowledge_base_id,
      profile: manifest.export_profile,
      exported_at: manifest.exported_at,
      source_platform: manifest.source_platform,
    },
    counts: {
      books: manifest.book_count ?? 0,
      knowledge_items: manifest.knowledge_item_count ?? 0,
      relations: manifest.relation_count ?? 0,
      files: entries.length,
      knowledge_card_files: knowledgeFiles.length,
    },
    learning_state: manifest.learning_state_summary ?? null,
    originals_included: manifest.originals_included === true,
    compatibility,
    plan: options.root === undefined ? null : {
      create: plan.create.length,
      identical: plan.identical.length,
      conflict: plan.conflict.length,
      kept: plan.kept.length,
      conflicts: plan.conflict.slice(0, 50),
      kept_files: plan.kept.slice(0, 20),
    },
  }
}

/**
 * Restore or merge a package into a knowledge-base root.
 * @param {object} context `{ root, index, config }`.
 * @param {object} options `{ archive, mode: 'new'|'merge', embed }`.
 */
export async function importArchive(context, options) {
  const { root, index, config } = context
  const archivePath = String(options.archive ?? '')
  if (archivePath === '') fail(CODES.BAD_ARGUMENT, 'archive 参数必须给出迁移包路径')
  const mode = options.mode === 'merge' ? 'merge' : 'new'
  const { entries, manifest, verification } = await loadArchive(archivePath)
  if (!verification.ok) {
    fail(CODES.EXPORT_FAILED, '迁移包校验失败，未写入任何文件', { problems: verification.problems })
  }
  const compatibility = checkCompatibility(manifest)
  if (!compatibility.ok) {
    fail(CODES.VALIDATION_FAILED, '迁移包与当前模块不兼容', { problems: compatibility.problems })
  }

  const alreadyInitialized = await exists(layout(root).config)
  if (mode === 'new' && alreadyInitialized && options.overwrite !== true) {
    fail(CODES.VALIDATION_FAILED, '目标目录已是一个知识库；新建恢复需要空目录，或改用 mode="merge"', {
      root,
      how_to: '换一个空目录，或用 mode: "merge" 合并进现有知识库（冲突会报告，不会静默覆盖）。',
    })
  }

  await ensureLayout(root)
  // Merge needs a local config before writing; a new restore must NOT create one
  // first, otherwise the freshly generated kb_id would shadow the package's stable
  // identity (and the package's config would be reported as a conflict).
  if (mode === 'merge') await ensureKb(root)

  const timestamp = new Date().toISOString().replace(/[:.]/g, '-')
  const reportDir = path.join(layout(root).ingestionReports)
  const conflictDir = path.join(reportDir, 'conflicts', timestamp)
  await ensureDir(reportDir)

  const written = []
  const identical = []
  const kept = []
  const conflicts = []

  for (const entry of entries) {
    const name = entry.name
    if (name === 'manifest.json') continue
    assertArchivePath(name)
    const target = safePath(root, name.split('/').join(path.sep))
    const targetExists = await exists(target)
    if (!targetExists) {
      await writeAtomic(target, entry.data)
      written.push(name)
      continue
    }
    const existing = await fs.readFile(target)
    if (sha256(existing) === sha256(entry.data)) {
      identical.push(name)
      continue
    }
    const critical = CONFLICT_SENSITIVE.some(prefix => name.startsWith(prefix))
    if (critical) {
      // The target keeps its bytes; the incoming version is preserved for a human.
      const conflictCopy = path.join(conflictDir, name.split('/').join(path.sep))
      await ensureDir(path.dirname(conflictCopy))
      await fs.writeFile(conflictCopy, entry.data)
      conflicts.push({
        path: name,
        kind: 'knowledge-content',
        resolution: 'kept-target',
        existing_bytes: existing.length,
        existing_sha256: sha256(existing),
        incoming_bytes: entry.data.length,
        incoming_sha256: sha256(entry.data),
        incoming_saved_at: path.relative(root, conflictCopy).split(path.sep).join('/'),
      })
    } else {
      kept.push({ path: name, resolution: 'kept-target', existing_sha256: sha256(existing), incoming_sha256: sha256(entry.data) })
    }
  }

  // Keep the package's own manifest as part of this knowledge base's history.
  const manifestEntry = entries.find(entry => entry.name === 'manifest.json')
  if (manifestEntry !== undefined) {
    await writeJson(path.join(reportDir, `imported-manifest-${timestamp}.json`), manifest)
  }

  // A new restore adopts the package's identity; only the package's config file
  // decides it. A merge already had one and must keep its own.
  const kb = await ensureKb(root)
  const identityPreserved = manifest.knowledge_base_id === undefined || kb.kb_id === manifest.knowledge_base_id

  const rebuild = await rebuildIndex({ root, index, config }, { embed: options.embed === true })

  // Post-restore verification against the manifest.
  const actual = {
    books: index.listBooks().length,
    knowledge_items: index.listItems({}).length,
    relations: index.listRelations({}).length,
    chapters: rebuild.chapters,
    chunks: rebuild.chapterChunks + rebuild.itemChunks,
    half_missing: 0,
  }
  const expected = {
    books: manifest.book_count ?? 0,
    knowledge_items: manifest.knowledge_item_count ?? 0,
    relations: manifest.relation_count ?? 0,
  }
  const mismatches = []
  for (const key of ['books', 'knowledge_items', 'relations']) {
    if (actual[key] !== expected[key]) mismatches.push({ key, expected: expected[key], actual: actual[key] })
  }
  // Spot-check: every knowledge card in the archive is readable in the target.
  const cardPaths = entries.filter(entry => /^knowledge\/(concepts|arguments|close-readings|chapter-notes)\/[^/]+\.md$/.test(entry.name))
  const missingCards = []
  for (const card of cardPaths) {
    const target = path.join(root, card.name.split('/').join(path.sep))
    if (!(await exists(target))) missingCards.push(card.name)
  }
  actual.half_missing = missingCards.length

  const report = {
    ok: mismatches.length === 0 && missingCards.length === 0,
    mode,
    archive: archivePath,
    root,
    package: { kb_id: manifest.knowledge_base_id, schema_version: manifest.schema_version, profile: manifest.export_profile },
    knowledge_base_id: kb.kb_id,
    identity_preserved: identityPreserved,
    written_files: written.length,
    identical_files: identical.length,
    kept_files: kept.length,
    conflicts,
    conflict_count: conflicts.length,
    conflict_dir: conflicts.length > 0 ? path.relative(root, conflictDir).split(path.sep).join('/') : null,
    rebuild,
    verification: { expected, actual, mismatches, missing_card_files: missingCards.slice(0, 20) },
    warnings: compatibility.warnings,
    generated_at: new Date().toISOString(),
  }
  await writeJson(path.join(reportDir, `import-${timestamp}.json`), report)
  if (conflicts.length > 0) {
    await writeAtomic(path.join(reportDir, `conflicts-${timestamp}.md`), renderConflicts(report))
  }
  return report
}

/** Human-readable conflict report. */
function renderConflicts(report) {
  const lines = [
    '# 合并冲突报告',
    '',
    `- 迁移包：\`${report.archive}\``,
    `- 目标知识库：\`${report.root}\``,
    `- 冲突数：${report.conflict_count}`,
    `- 归档侧版本副本目录：\`${report.conflict_dir}\``,
    '',
    '> 处理方式：目标文件保持不变，归档中的版本另存到上述目录，由使用者决定保留哪一份。',
    '> 不做自动合并，也不按时间戳猜哪边更新。',
    '',
    '| 文件 | 目标 SHA-256（前 12） | 归档 SHA-256（前 12） | 归档副本 |',
    '|---|---|---|---|',
    ...report.conflicts.map(conflict =>
      `| ${conflict.path} | \`${conflict.existing_sha256.slice(0, 12)}\` | \`${conflict.incoming_sha256.slice(0, 12)}\` | ${conflict.incoming_saved_at} |`,
    ),
    '',
  ]
  return lines.join('\n')
}

/** Read the most recent import reports. */
export async function listImportReports(root) {
  const dir = layout(root).ingestionReports
  const { listDir, readJson: read } = await import('../core/fsx.js')
  const entries = await listDir(dir)
  const reports = []
  for (const entry of entries.filter(candidate => candidate.isFile() && /^import-.*\.json$/.test(candidate.name))) {
    const data = await read(path.join(dir, entry.name))
    if (data === undefined) continue
    reports.push({
      file: entry.name,
      ok: data.ok,
      mode: data.mode,
      archive: data.archive,
      generated_at: data.generated_at,
      written_files: data.written_files,
      conflicts: data.conflict_count ?? 0,
    })
  }
  return reports.sort((a, b) => String(b.generated_at).localeCompare(String(a.generated_at)))
}

/** Restore into a directory that is expected to be new; fails when it is not. */
export async function isKnowledgeBaseRoot(root) {
  return exists(layout(root).config)
}

/** Ensure a directory exists before a restore (kept separate for readability). */
export async function prepareRoot(root) {
  await mkdir(root)
  return root
}

/** Re-export the connector used by tools so the module stays dependency-light. */
export { readJson as readJsonFile }
