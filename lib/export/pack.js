/**
 * Migration package: build, checksum, read back, verify.
 *
 * The package is the user's knowledge, in open formats, with a manifest that
 * survives leaving this machine. Two rules drive the implementation:
 *
 *   - the archive is re-read after writing and every entry's SHA-256 is compared
 *     against the manifest; any mismatch fails the export instead of reporting a
 *     success the user cannot trust;
 *   - credentials never travel. Grant records are stripped from the config so a
 *     different machine cannot silently inherit an approval, and a content scan
 *     rejects anything that looks like a key or token.
 *
 * @module humanities-kb/lib/export/pack
 */

import path from 'node:path'
import fs from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { CODES, fail } from '../core/errors.js'
import { ensureDir, readJson, walkFiles, writeAtomic, exists, listDir } from '../core/fsx.js'
import { layout } from '../core/paths.js'
import { createZip, readZip, crc32Update } from './zip.js'
import { coverage, readProgress } from '../learning/state.js'

export const PACKAGE_FORMAT = 'humanities-kb-export'
export const PACKAGE_VERSION = 1
export const SCHEMA_VERSION = 1

/** Patterns that must never appear in an exported file. */
const SECRET_PATTERNS = [
  /(?:api[_-]?key|apikey)\s*[:=]\s*["']?[A-Za-z0-9_\-]{16,}/i,
  /(?:secret|token|password|passwd)\s*[:=]\s*["']?[A-Za-z0-9_\-]{12,}/i,
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  /\bsk-[A-Za-z0-9]{16,}\b/,
  /\bBearer\s+[A-Za-z0-9._\-]{20,}\b/,
]

/** Text extensions scanned for secrets. */
const SCANNED = new Set(['.json', '.jsonl', '.md', '.txt', '.yml', '.yaml', '.csv'])

/**
 * Sections included in a knowledge-only package.
 *
 * `meta-learning` and `epistemic` are not "extras": the specification requires the
 * active strategy version, every proposal, approval/rejection records, the audit
 * log, rollback points, discipline epistemology configs, claim assessments and the
 * uncertainty register to survive migration. Leaving them out silently dropped the
 * entire governance trail.
 *
 * `hce` is here for the same reason: HCE's authoritative objects live under
 * `knowledge/hce`, but the corpus-synthesis workspaces (current analysis,
 * source map and every version snapshot) are written to the top-level `hce/`
 * tree, so a package without it silently lost the HCE working state.
 */
const SECTIONS = ['config', 'catalog', 'sources', 'knowledge', 'learning-state', 'meta-learning', 'epistemic', 'reports', 'hce']

/**
 * Sections carried by this package: the defaults plus any caller-requested extra
 * top-level directories.
 *
 * HCE already ships its authoritative objects under `knowledge/hce`, its focus
 * profiles under `learning-state/hce-focus` and every run under `reports/hce`.
 * The top-level `hce/` tree (corpus-synthesis workspaces and their version
 * history) is written outside those four roots, so it never travelled unless a
 * caller asked for it explicitly — hence this hook instead of a hard-coded entry.
 */
function resolveSections(options) {
  const sections = [...SECTIONS]
  const extra = Array.isArray(options.extraSections) ? options.extraSections : []
  for (const name of extra) {
    if (typeof name !== 'string' || !/^[A-Za-z0-9._-]+$/.test(name)) {
      fail(CODES.EXPORT_FAILED, `无效的附加导出段：${String(name)}（只允许单层目录名）`)
    }
    if (!sections.includes(name)) sections.push(name)
  }
  return sections
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

/** Relative POSIX path inside the knowledge base. */
function relative(root, file) {
  return path.relative(root, file).split(path.sep).join('/')
}

/**
 * Build a migration package.
 * @param {object} context `{ root, index, config }`.
 * @param {object} [options]
 * @param {'knowledge_only'|'full_archive'} [options.profile]
 * @param {boolean} [options.includeOriginals] copy the original books (full archives only).
 * @param {string[]} [options.originalPaths] explicit books to include.
 * @param {string} [options.outputDir] where to write the archive.
 * @param {string[]} [options.extraSections] additional top-level directories to carry (e.g. `['hce']`).
 * @param {boolean} [options.dryRun] report what would be included, write nothing.
 * @returns {Promise<object>} export report.
 */
export async function exportKnowledgeBase(context, options = {}) {
  const { root, index, config } = context
  const paths = layout(root)
  if (!(await exists(paths.config))) {
    fail(CODES.NOT_INITIALIZED, `knowledge base is not initialized at ${root}`)
  }
  const profile = options.profile === 'full_archive' ? 'full_archive' : 'knowledge_only'
  const kb = (await readJson(paths.config)) ?? {}
  const strippedSecrets = []
  const skipped = []

  // Files are collected as {archivePath, absolute} then read once.
  const collected = []
  const errors = []
  const sections = resolveSections(options)

  for (const section of sections) {
    const dir = path.join(root, section)
    const files = await walkFiles(dir, { maxFiles: 200000 })
    for (const file of files) collected.push({ archivePath: relative(root, file), absolute: file })
  }

  const entries = []
  for (const item of collected) {
    const ext = path.extname(item.absolute).toLowerCase()
    let data = await fs.readFile(item.absolute)
    if (item.archivePath === 'config/kb.json') {
      // Strip approvals and device-local paths from the exported config.
      const sanitized = { ...kb }
      if (sanitized.grants !== undefined) {
        strippedSecrets.push('config/kb.json: grants (approval records are device-local)')
        delete sanitized.grants
      }
      if (Array.isArray(sanitized.library_roots)) {
        sanitized.library_roots = sanitized.library_roots.map(entry => (typeof entry === 'string' ? '（仅本机路径，导出时移除）' : entry))
      }
      data = Buffer.from(`${JSON.stringify(sanitized, null, 2)}\n`, 'utf8')
    }
    if (item.archivePath === 'config/panel.json') {
      // Structured check first: a legacy plaintext key must block the export instead
      // of being silently dropped by the regex scan below (it would remain on disk).
      try {
        const panel = JSON.parse(data.toString('utf8'))
        if (String(panel?.cloud?.apiKey ?? '') !== '') {
          fail(CODES.EXPORT_FAILED, '知识库中仍保存明文 API Key：请先在面板重新保存密钥（会迁入系统凭据存储）再导出')
        }
      } catch (error) {
        if (error?.code !== undefined) throw error
        // Unparsable panel.json falls through to the generic secret scan.
      }
    }
    if (SCANNED.has(ext)) {
      const text = data.toString('utf8')
      const hit = SECRET_PATTERNS.find(pattern => pattern.test(text))
      if (hit !== undefined) {
        skipped.push(item.archivePath)
        strippedSecrets.push(`${item.archivePath}: matched a credential pattern, file excluded`)
        continue
      }
    }
    entries.push({ archivePath: item.archivePath, data })
  }

  // Index is derived data: state that it must be rebuilt, but do not ship it.
  entries.push({
    archivePath: 'indexes/README.md',
    data: Buffer.from(
      ['# 索引未随包携带', '', '本包的权威数据是 Markdown/JSON。全文与向量索引被视为可重建的派生数据，', '导入后由 `hkb_init` 与检索调用按需重建；这样不会带入与目标机器不兼容的索引格式。', ''].join('\n'),
      'utf8',
    ),
  })

  const books = index.listBooks()
  const items = index.listItems({})
  const relations = index.listRelations({})
  const progress = await readProgress(root)
  const covered = coverage(index)

  const manifestFiles = entries.map(entry => ({
    path: entry.archivePath,
    bytes: entry.data.length,
    sha256: sha256(entry.data),
  }))

  // v2.0: MLF lives under `meta-learning/mlf/`, so the existing section walk already
  // carries it. The manifest states explicitly what travelled, because "it should be in
  // there" is not evidence and the read-back verification below is the actual proof.
  const mlfFiles = collected.filter(item => item.archivePath.startsWith('meta-learning/mlf/'))
  const mlfSummary = {
    included: mlfFiles.length > 0,
    files: mlfFiles.length,
    has_governance: mlfFiles.some(item => item.archivePath.includes('/proposals/') || item.archivePath.includes('/approvals/') || item.archivePath.endsWith('/audit-log.jsonl')),
    has_observatory: mlfFiles.some(item => item.archivePath.includes('/observatory/')),
    has_active_pointer: mlfFiles.some(item => item.archivePath.endsWith('meta-learning/mlf/active.json')),
    note: 'MLF 理论、能力、方法、实验、审批、审计与观察台统计随 meta-learning 段迁移；观察台只含任务级统计，不含逐句分析，也不含任何凭据。',
  }

  // Original books are opt-in, and only for a full archive.
  const originals = []
  if (profile === 'full_archive' && options.includeOriginals === true) {
    const requested = Array.isArray(options.originalPaths) ? options.originalPaths : books.map(book => book.file?.source_path).filter(Boolean)
    for (const source of requested) {
      const stat = await fs.stat(source).catch(() => undefined)
      if (stat === undefined || !stat.isFile()) {
        errors.push(`原始书籍不存在，未包含：${source}`)
        continue
      }
      const data = await fs.readFile(source)
      const archivePath = `original-books/${path.basename(source)}`
      entries.push({ archivePath, data })
      manifestFiles.push({ path: archivePath, bytes: data.length, sha256: sha256(data) })
      originals.push({ path: archivePath, bytes: data.length })
    }
  } else if (profile === 'full_archive' && options.includeOriginals !== true) {
    errors.push('full_archive 需要显式 includeOriginals=true；未包含原始书籍文件')
  }
  if (profile === 'knowledge_only') {
    errors.push('未包含原始书籍：迁移后需要在新设备重新关联原书才能做原文核查（这是 knowledge_only 的预期行为）')
  }

  const readme = buildImportReadme({ kbId: kb.kb_id, profile, originals, books, items, relations, strippedSecrets, skipped })
  const readmeBuffer = Buffer.from(readme, 'utf8')
  entries.push({ archivePath: 'README_IMPORT.md', data: readmeBuffer })
  manifestFiles.push({ path: 'README_IMPORT.md', bytes: readmeBuffer.length, sha256: sha256(readmeBuffer) })

  const manifest = {
    package_format: PACKAGE_FORMAT,
    package_version: PACKAGE_VERSION,
    schema_version: SCHEMA_VERSION,
    knowledge_base_id: kb.kb_id ?? null,
    knowledge_base_name: path.basename(root),
    exported_at: new Date().toISOString(),
    exported_by_app: 'humanities-kb/DESKTOP',
    source_platform: `${process.platform}/${process.arch}`,
    export_profile: profile,
    included_sections: [...sections, 'indexes/README.md'],
    extra_sections: sections.filter(name => !SECTIONS.includes(name)),
    excluded_sections: ['indexes (derived, rebuild on import)', 'backups', 'exports', 'grants (device-local approvals)'],
    files: manifestFiles,
    book_count: books.length,
    knowledge_item_count: items.length,
    relation_count: relations.length,
    learning_state_summary: {
      completion: covered.completion,
      fully_checked_chapters: covered.fully_checked_chapters,
      total_chapters: covered.total_chapters,
      chapter_states: covered.chapter_states,
      updated_at: progress.updated_at ?? null,
    },
    originals_included: originals.length > 0,
    original_files: originals,
    mlf: mlfSummary,
    stripped_secrets: strippedSecrets,
    skipped_files: skipped,
    warnings: errors,
  }
  const manifestBuffer = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  entries.push({ archivePath: 'manifest.json', data: manifestBuffer })

  // The ZIP writer is a plain store-method implementation without ZIP64 support:
  // the entry count must fit in 16 bits and every offset in 32. Refuse early with a
  // structured error instead of a RangeError halfway through packing.
  if (entries.length > 65535) {
    fail(CODES.EXPORT_FAILED, `导出条目数 ${entries.length} 超过 ZIP 上限 65535`, {
      how_to: '先清理 knowledge/versions 旧快照或分批导出；迁移包不需要全部历史版本。',
    })
  }
  const totalEntryBytes = entries.reduce((sum, entry) => sum + entry.data.length, 0)
  if (totalEntryBytes > 4 * 1024 * 1024 * 1024) {
    fail(CODES.EXPORT_FAILED, '导出体积超过 ZIP 的 4 GiB 上限', {
      total_bytes: totalEntryBytes,
      how_to: '改用 knowledge_only 档案、剔除原始书籍，或分批导出。',
    })
  }

  const archive = createZip(entries.map(entry => ({ name: entry.archivePath, data: entry.data })))

  const outputDir = typeof options.outputDir === 'string' && options.outputDir.trim() !== '' ? options.outputDir : paths.exportsDir
  const stamp = manifest.exported_at.replace(/[:.]/g, '-')
  const fileName = `humanities-kb-export_${stamp}_${String(kb.kb_id ?? 'kb').slice(0, 12)}.zip`
  const archivePath = path.join(outputDir, fileName)

  if (options.dryRun === true) {
    return { ok: true, dryRun: true, file_count: entries.length, bytes: archive.length, manifest, target: archivePath }
  }

  await ensureDir(outputDir)
  await fs.writeFile(archivePath, archive)

  // Re-read the archive and verify every declared file against the manifest.
  const verification = await verifyArchive(archivePath)
  const report = {
    ok: verification.ok,
    archive: archivePath,
    bytes: archive.length,
    file_count: verification.fileCount,
    manifest,
    verification,
  }
  if (!verification.ok) {
    fail(CODES.EXPORT_FAILED, '导出包写入后的完整性复核失败，不能视为成功导出', { archive: archivePath, problems: verification.problems })
  }
  return report
}

/** Per-entry read window used while verifying an archive from disk. */
const VERIFY_CHUNK_BYTES = 4 * 1024 * 1024

/** Read exactly `length` bytes at `position` from an open file handle. */
async function readRange(handle, position, length) {
  const buffer = Buffer.allocUnsafe(length)
  let filled = 0
  while (filled < length) {
    const { bytesRead } = await handle.read(buffer, filled, length - filled, position + filled)
    if (bytesRead === 0) throw new Error(`归档在 ${position + filled} 处意外结束`)
    filled += bytesRead
  }
  return buffer
}

/** Locate the end-of-central-directory record by scanning the archive tail. */
async function readEndOfCentralDirectory(handle, size) {
  const tailLength = Math.min(size, 22 + 65557)
  const tail = await readRange(handle, size - tailLength, tailLength)
  for (let index = tail.length - 22; index >= 0; index -= 1) {
    if (tail.readUInt32LE(index) !== 0x06054b50) continue
    return {
      total: tail.readUInt16LE(index + 10),
      centralSize: tail.readUInt32LE(index + 12),
      centralOffset: tail.readUInt32LE(index + 16),
    }
  }
  return undefined
}

/** Parse the central directory into entry descriptors; no entry data is read. */
function parseCentralDirectory(buffer, total) {
  const entries = []
  let cursor = 0
  for (let index = 0; index < total; index += 1) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error(`中央目录在条目 ${index} 处损坏`)
    }
    const entry = {
      name: undefined,
      method: buffer.readUInt16LE(cursor + 10),
      declaredCrc: buffer.readUInt32LE(cursor + 16),
      compressedSize: buffer.readUInt32LE(cursor + 20),
      localOffset: buffer.readUInt32LE(cursor + 42),
    }
    const nameLength = buffer.readUInt16LE(cursor + 28)
    const extraLength = buffer.readUInt16LE(cursor + 30)
    const commentLength = buffer.readUInt16LE(cursor + 32)
    entry.name = buffer.slice(cursor + 46, cursor + 46 + nameLength).toString('utf8')
    cursor += 46 + nameLength + extraLength + commentLength
    entries.push(entry)
  }
  return entries
}

/** Absolute file offset where an entry's stored bytes begin. */
async function entryDataStart(handle, entry) {
  const head = await readRange(handle, entry.localOffset, 30)
  if (head.readUInt32LE(0) !== 0x04034b50) throw new Error(`条目 ${entry.name} 的本地头损坏`)
  return entry.localOffset + 30 + head.readUInt16LE(26) + head.readUInt16LE(28)
}

/** CRC-32 and SHA-256 of one entry's stored bytes, streamed in chunks. */
async function digestEntry(handle, entry, dataStart) {
  const hash = createHash('sha256')
  let crc = 0xffffffff
  let position = dataStart
  let remaining = entry.compressedSize
  while (remaining > 0) {
    const chunk = await readRange(handle, position, Math.min(VERIFY_CHUNK_BYTES, remaining))
    crc = crc32Update(crc, chunk)
    hash.update(chunk)
    position += chunk.length
    remaining -= chunk.length
  }
  return { crc: (crc ^ 0xffffffff) >>> 0, sha256: hash.digest('hex') }
}

/**
 * Verify a package: structure, manifest presence, sizes, CRCs, SHA-256.
 *
 * The archive is streamed from disk rather than read into one Buffer. That is not
 * a micro-optimisation: a knowledge base whose `sources/` grow past 2 GiB (this one
 * is ~2.5 GiB) made `fs.readFile` fail with "File size is greater than 2 GiB" on
 * Windows, so every such export finished writing the archive and then reported
 * failure — a successful package the user was told to distrust. Reading through a
 * file handle removes the ceiling without changing what is verified.
 *
 * @param {string} archivePath path to a `.zip` migration package.
 */
export async function verifyArchive(archivePath) {
  const problems = []
  const handle = await fs.open(archivePath, 'r').catch(() => undefined)
  if (handle === undefined) {
    return { ok: false, fileCount: 0, problems: [`无法读取归档：文件不可读（${archivePath}）`], checked: 0 }
  }
  try {
    let size = 0
    try {
      size = (await handle.stat()).size
    } catch (error) {
      return { ok: false, fileCount: 0, problems: [`无法读取归档：${String(error?.message ?? error)}`], checked: 0 }
    }
    let eocd
    try {
      eocd = await readEndOfCentralDirectory(handle, size)
    } catch (error) {
      return { ok: false, fileCount: 0, problems: [`无法读取归档：${String(error?.message ?? error)}`], checked: 0 }
    }
    if (eocd === undefined) {
      return { ok: false, fileCount: 0, problems: ['不是有效的迁移包：找不到中央目录结尾'], checked: 0 }
    }
    if (eocd.total === 0xffff || eocd.centralOffset === 0xffffffff || eocd.centralSize === 0xffffffff) {
      return { ok: false, fileCount: 0, problems: ['迁移包使用了 ZIP64 结构，本模块不支持（条目须 < 65535，包体须 < 4 GiB）'], checked: 0 }
    }
    let entries
    try {
      entries = parseCentralDirectory(await readRange(handle, eocd.centralOffset, eocd.centralSize), eocd.total)
    } catch (error) {
      return { ok: false, fileCount: 0, problems: [`不是有效的迁移包：${String(error?.message ?? error)}`], checked: 0 }
    }

    const manifestEntry = entries.find(entry => entry.name === 'manifest.json')
    if (manifestEntry === undefined) {
      return { ok: false, fileCount: entries.length, problems: [...problems, '缺少 manifest.json'], checked: entries.length }
    }
    let manifest
    try {
      const manifestStart = await entryDataStart(handle, manifestEntry)
      manifest = JSON.parse((await readRange(handle, manifestStart, manifestEntry.compressedSize)).toString('utf8'))
    } catch (error) {
      return { ok: false, fileCount: entries.length, problems: [...problems, `manifest.json 解析失败：${String(error?.message ?? error)}`], checked: entries.length }
    }
    if (manifest.package_format !== PACKAGE_FORMAT) problems.push(`包格式不匹配：${manifest.package_format}`)
    if (Number(manifest.package_version) > PACKAGE_VERSION) problems.push(`包版本 ${manifest.package_version} 高于本模块支持的 ${PACKAGE_VERSION}`)
    if (Number(manifest.schema_version) > SCHEMA_VERSION) problems.push(`schema 版本 ${manifest.schema_version} 高于本模块支持的 ${SCHEMA_VERSION}，需要先升级模块`)

    const declared = new Map((manifest.files ?? []).map(file => [file.path, file]))
    const badCrc = []
    const missing = []
    const checkedFiles = new Set()
    for (const entry of entries) {
      if (entry.method !== 0) {
        problems.push(`条目 ${entry.name} 使用了压缩方法 ${entry.method}，仅支持 store`)
        continue
      }
      const dataStart = await entryDataStart(handle, entry)
      const digest = await digestEntry(handle, entry, dataStart)
      if (digest.crc !== entry.declaredCrc) badCrc.push(entry.name)
      const file = declared.get(entry.name)
      if (file === undefined) continue
      checkedFiles.add(entry.name)
      if (entry.compressedSize !== file.bytes) problems.push(`文件大小不符：${entry.name}（清单 ${file.bytes}，实际 ${entry.compressedSize}）`)
      if (digest.sha256 !== file.sha256) problems.push(`SHA-256 不符：${entry.name}`)
    }
    if (badCrc.length > 0) problems.unshift(`CRC 校验失败：${badCrc.slice(0, 10).join(', ')}`)
    for (const path of declared.keys()) {
      if (path !== 'manifest.json' && !checkedFiles.has(path)) missing.push(path)
    }
    for (const path of missing) problems.push(`清单中的文件缺失：${path}`)
    for (const entry of entries) {
      if (entry.name === 'manifest.json') continue
      if (!declared.has(entry.name)) problems.push(`清单未声明的文件：${entry.name}`)
    }

    return {
      ok: problems.length === 0,
      fileCount: entries.length,
      checked: checkedFiles.size,
      problems,
      manifest: {
        knowledge_base_id: manifest.knowledge_base_id,
        export_profile: manifest.export_profile,
        book_count: manifest.book_count,
        knowledge_item_count: manifest.knowledge_item_count,
        relation_count: manifest.relation_count,
        learning_state_summary: manifest.learning_state_summary,
        stripped_secrets: manifest.stripped_secrets ?? [],
      },
    }
  } finally {
    await handle.close().catch(() => {})
  }
}

/** Human instructions shipped inside the package. */
function buildImportReadme(info) {
  const lines = [
    '# 人文社科知识库迁移包',
    '',
    `- 知识库 ID：\`${info.kbId ?? 'unknown'}\``,
    `- 导出配置：\`${info.profile}\``,
    `- 书籍：${info.books.length} 本；知识条目：${info.items.length} 条；关系：${info.relations.length} 条`,
    `- 原始书籍：${info.originals.length > 0 ? `已包含 ${info.originals.length} 个文件` : '未包含'}`,
    '',
    '## 恢复步骤',
    '',
    '1. 解压本包到新设备的任意目录，作为知识库根目录。',
    '2. 用 `hkb_init` 指向该根目录：它会重建目录、校验配置并生成索引。',
    '3. 运行一次 `hkb_status`，核对书籍数、条目数、关系数与本文件开头是否一致。',
    '4. 若本包未包含原始书籍：用 `hkb_book_import` 在书所在位置重新导入；',
    '   `book_id` 由文件哈希派生，同一文件会命中原记录，来源锚点不会被改写。',
    '5. 索引未随包携带：首次检索会自动重建；Ollama 不可用时自动降级为全文检索。',
    '',
    '## 兼容性',
    '',
    '- 知识档案为 Markdown / JSON / JSONL，可直接用文本编辑器阅读，不依赖本应用。',
    '- 本包的 schema 版本为 1；导入方 schema 版本低于此值时需先升级模块。',
    '- 打包平台信息在 `manifest.json.source_platform` 中，仅用于诊断。',
    '',
    '## 需要在新设备重新配置',
    '',
    '- 若要用向量检索：安装并启动 Ollama，拉取 `bge-m3`。',
    '- 若要做扫描页 OCR：需要 Windows（Windows.Data.Pdf + Windows.Media.Ocr）。',
    '- 若要做 OCR 后校正：需要可用的 DeepSeek 模型路由。',
    '- 审批记录**不会**随包迁移（防跨设备静默继承授权），需要在新设备重新确认。',
    '',
  ]
  if (info.strippedSecrets.length > 0) {
    lines.push('## 导出时剔除或清理的内容', '', ...info.strippedSecrets.map(item => `- ${item}`), '')
  }
  if (info.skipped.length > 0) {
    lines.push('## 因疑似凭据被排除的文件', '', ...info.skipped.map(item => `- ${item}`), '')
  }
  return lines.join('\n')
}

/** List an archive's entries (name and stored size) without reading their data. */
export async function listArchiveEntries(archivePath) {
  const handle = await fs.open(archivePath, 'r')
  try {
    const size = (await handle.stat()).size
    const eocd = await readEndOfCentralDirectory(handle, size)
    if (eocd === undefined) throw new Error('not a zip archive: end of central directory not found')
    if (eocd.total === 0xffff || eocd.centralOffset === 0xffffffff) throw new Error('zip64 is not supported')
    const entries = parseCentralDirectory(await readRange(handle, eocd.centralOffset, eocd.centralSize), eocd.total)
    return entries.map(entry => ({ name: entry.name, bytes: entry.compressedSize, crc: entry.declaredCrc }))
  } finally {
    await handle.close().catch(() => {})
  }
}

/** Read one archive's manifest without verifying every file (for previews). */
export async function peekArchive(archivePath) {
  const handle = await fs.open(archivePath, 'r').catch(() => undefined)
  if (handle === undefined) return { ok: false, reason: 'archive not readable' }
  try {
    const size = (await handle.stat()).size
    const eocd = await readEndOfCentralDirectory(handle, size)
    if (eocd === undefined) return { ok: false, reason: 'not a zip archive' }
    if (eocd.total === 0xffff || eocd.centralOffset === 0xffffffff) return { ok: false, reason: 'zip64 is not supported' }
    const entries = parseCentralDirectory(await readRange(handle, eocd.centralOffset, eocd.centralSize), eocd.total)
    const manifestEntry = entries.find(entry => entry.name === 'manifest.json')
    if (manifestEntry === undefined) return { ok: false, reason: 'no manifest.json' }
    const data = await readRange(handle, await entryDataStart(handle, manifestEntry), manifestEntry.compressedSize)
    return { ok: true, manifest: JSON.parse(data.toString('utf8')), fileCount: entries.length }
  } catch (error) {
    return { ok: false, reason: String(error?.message ?? error) }
  } finally {
    await handle.close().catch(() => {})
  }
}

/** List existing export archives. */
export async function listArchives(root) {
  const dir = layout(root).exportsDir
  const entries = await listDir(dir)
  const files = []
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.zip')) continue
    const stat = await fs.stat(path.join(dir, entry.name)).catch(() => undefined)
    files.push({ name: entry.name, path: path.join(dir, entry.name), bytes: stat?.size ?? 0, modified: stat?.mtime?.toISOString?.() ?? null })
  }
  return files.sort((a, b) => String(b.modified).localeCompare(String(a.modified)))
}

/** Read text from an archive entry, used by future import support. */
export async function readArchiveEntry(archivePath, entryName) {
  const buffer = await fs.readFile(archivePath)
  const parsed = readZip(buffer)
  const entry = parsed.entries.find(candidate => candidate.name === entryName)
  return entry === undefined ? undefined : entry.data
}

/** Export a single Markdown report describing what the package contains. */
export async function writeExportReport(root, report) {
  const dir = layout(root).ingestionReports
  await ensureDir(dir)
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const file = path.join(dir, `export-${stamp}.json`)
  await writeAtomic(file, `${JSON.stringify(report, null, 2)}\n`)
  return file
}

/** Sum bytes of a file list (used by dry runs). */
export async function totalBytes(files) {
  let total = 0
  for (const file of files) {
    const stat = await fs.stat(file).catch(() => undefined)
    total += stat?.size ?? 0
  }
  return total
}
