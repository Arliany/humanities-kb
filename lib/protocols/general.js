/**
 * General Reading Protocol: loading, versioning and the safe upgrade of the seven
 * user-editable discipline protocols.
 *
 * The general protocol is a new v2.0 artifact (`config-templates/protocols/general.md`).
 * A library gets its own copy at `config/protocols/general.md`; that copy is the
 * authoritative text once it exists, exactly like the discipline protocols.
 *
 * Upgrading an existing library is the part that must not be clever: a protocol the
 * user edited is their method, and overwriting it silently would be the same failure as
 * overwriting a knowledge card. So the migration compares the library copy against the
 * **pre-2.0 template hash**:
 *
 *   - unchanged  → upgrade in place, record the before/after hash;
 *   - changed    → never overwrite: write `<id>.md.v2-template` plus a diff report and
 *                  wait for the user to decide.
 *
 * @module humanities-kb/lib/protocols/general
 */

import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureDir, exists, readText, writeAtomic, sha256, listDir } from '../core/fsx.js'
import { layout, safePath } from '../core/paths.js'

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url))
const TEMPLATE_DIR = path.join(MODULE_DIR, '..', '..', 'config-templates', 'protocols')

/** Protocol id of the general cross-discipline protocol. */
export const GENERAL_PROTOCOL_ID = 'general'

/** Version string written next to the hash for job snapshots. */
export const GENERAL_PROTOCOL_VERSION = '2.0'

/**
 * Pre-2.0 template hashes for the six discipline protocols plus linguistics.
 *
 * Captured in Phase 0 from the unchanged library copies (they were byte-identical to
 * the shipped templates at that moment). This is the only fact that lets the migration
 * distinguish "the user never touched it" from "the user rewrote it".
 */
export const PRE_2_0_PROTOCOL_HASHES = Object.freeze({
  economics: '8c77bde1293b534be86091c2c9a6443a10bb8bd0c21274915487e00b51ef9151',
  interdisciplinary: '40302573878b70a30df0b3070d5053b7c22f3ec1a6ddb6030e38d07cad37d1d0',
  linguistics: '3c6f6aad835d298aede7370b78a68dcc73711b6a77aef27d207fa76bfa9eb738',
  literature: '7cda8a659ade5c0949824e639872dae2acdada9d7de027f475cce79191ed6413',
  philosophy: '61bd43057dd8d2a35e0690c91cee3ddb99dedc53e2397a8543706db5a9266660',
  political_science: 'a0be83062e657cf8a532773e5d420e0398225021a4a5daf716598377c68e9f9d',
  social_science: '4dc4c4670153fb99e12287c06e003ab8e2b8fb51a70b691b83e11b22320e36fe',
})

/** Discipline protocols that v2.0 revises. `linguistics.md` is intentionally excluded. */
export const REVISED_DISCIPLINE_IDS = Object.freeze([
  'philosophy',
  'literature',
  'political_science',
  'economics',
  'social_science',
  'interdisciplinary',
])

/** Absolute path of one shipped template. */
export function templatePath(id) {
  return path.join(TEMPLATE_DIR, `${id}.md`)
}

/** Absolute path of the library copy. */
export function libraryProtocolPath(root, id) {
  return safePath(root, `config/protocols/${id}.md`)
}

/**
 * Resolve the general protocol for one library.
 *
 * Lookup order mirrors the discipline protocol path: library copy first, shipped
 * template as fallback. Never creates files.
 *
 * @param {string} root knowledge-base root.
 * @returns {Promise<{ok: boolean, id: string, version: string, text: string, hash: string, source: string}>}
 */
export async function resolveGeneralProtocol(root) {
  const stored = await readText(libraryProtocolPath(root, GENERAL_PROTOCOL_ID))
  if (stored !== undefined && stored.trim() !== '') {
    return { ok: true, id: GENERAL_PROTOCOL_ID, version: GENERAL_PROTOCOL_VERSION, text: stored, hash: sha256(stored), source: 'knowledge-base' }
  }
  const template = await readText(templatePath(GENERAL_PROTOCOL_ID))
  if (template !== undefined && template.trim() !== '') {
    return { ok: true, id: GENERAL_PROTOCOL_ID, version: GENERAL_PROTOCOL_VERSION, text: template, hash: sha256(template), source: 'template' }
  }
  return { ok: false, id: GENERAL_PROTOCOL_ID, version: GENERAL_PROTOCOL_VERSION, text: '', hash: sha256(''), source: 'missing' }
}

/**
 * Copy the general protocol into the library when it is absent.
 * Never overwrites an existing file.
 */
export async function ensureGeneralProtocol(root) {
  const target = libraryProtocolPath(root, GENERAL_PROTOCOL_ID)
  if (await exists(target)) return { copied: false, path: target }
  const template = await readText(templatePath(GENERAL_PROTOCOL_ID))
  if (template === undefined) return { copied: false, path: target, error: '缺少 general.md 模板' }
  await ensureDir(path.dirname(target))
  await writeAtomic(target, template)
  return { copied: true, path: target, hash: sha256(template) }
}

/** Count added/removed lines between two texts (cheap, dependency-free). */
function lineDiff(before, after) {
  const left = String(before ?? '').split(/\r?\n/)
  const right = String(after ?? '').split(/\r?\n/)
  const setLeft = new Set(left)
  const setRight = new Set(right)
  const added = right.filter(line => line.trim() !== '' && !setLeft.has(line))
  const removed = left.filter(line => line.trim() !== '' && !setRight.has(line))
  return { added, removed }
}

/**
 * Upgrade the seven discipline protocols in one library.
 *
 * @param {string} root knowledge-base root.
 * @param {object} [options] `{ apply, dryRun }` — `apply` defaults to false.
 * @returns {Promise<object>} per-protocol outcome.
 */
export async function migrateDisciplineProtocols(root, options = {}) {
  const apply = options.apply === true
  // A preview must be read-only: creating `general.md` is part of applying, not of
  // looking at what would happen.
  const general = apply ? await ensureGeneralProtocol(root) : { copied: false, preview: true, resolved: await resolveGeneralProtocol(root) }
  const results = []
  for (const id of REVISED_DISCIPLINE_IDS) {
    const libraryPath = libraryProtocolPath(root, id)
    const before = await readText(libraryPath)
    const next = await readText(templatePath(id))
    if (next === undefined) {
      results.push({ id, status: 'template_missing' })
      continue
    }
    if (before === undefined) {
      // No library copy: the worker already falls back to the template, so nothing
      // has to be written. Creating a copy would look like a user edit.
      results.push({ id, status: 'no_library_copy', template_hash: sha256(next) })
      continue
    }
    const beforeHash = sha256(before)
    const afterHash = sha256(next)
    if (beforeHash === afterHash) {
      results.push({ id, status: 'already_current', hash: afterHash })
      continue
    }
    const baseline = PRE_2_0_PROTOCOL_HASHES[id]
    const untouched = baseline !== undefined && beforeHash === baseline
    const diff = lineDiff(before, next)
    if (untouched === false) {
      // User-edited (or unknown provenance): never overwrite.
      const candidatePath = safePath(root, `config/protocols/${id}.md.v2-template`)
      const reportPath = safePath(root, `config/protocols/${id}.md.v2-diff.md`)
      if (apply) {
        await ensureDir(path.dirname(candidatePath))
        await writeAtomic(candidatePath, next)
        await writeAtomic(reportPath, [
          `# ${id} 协议 2.0 模板差异（未覆盖用户版本）`,
          '',
          `- 库内版本哈希：${beforeHash}`,
          `- 2.0 模板哈希：${afterHash}`,
          `- 判定：库内文件与 1.0 模板不一致（可能被用户编辑），因此不覆盖。`,
          '',
          '## 2.0 模板新增的行',
          '',
          ...diff.added.map(line => `+ ${line}`),
          '',
          '## 库内独有的行（2.0 模板没有）',
          '',
          ...diff.removed.map(line => `- ${line}`),
          '',
          '确认采用时，把 `.md.v2-template` 复制为 `.md`；保留本报告作为差异记录。',
          '',
        ].join('\n'))
      }
      results.push({
        id,
        status: apply ? 'user_version_kept' : 'would_keep_user_version',
        before_hash: beforeHash,
        template_hash: afterHash,
        candidate_path: apply ? candidatePath : null,
        diff_report: apply ? reportPath : null,
        added_lines: diff.added.length,
        removed_lines: diff.removed.length,
      })
      continue
    }
    if (apply) await writeAtomic(libraryPath, next)
    results.push({
      id,
      status: apply ? 'upgraded' : 'would_upgrade',
      before_hash: beforeHash,
      after_hash: afterHash,
      added_lines: diff.added.length,
      removed_lines: diff.removed.length,
    })
  }
  return {
    ok: true,
    applied: apply,
    general,
    protocols: results,
    summary: {
      upgraded: results.filter(result => result.status === 'upgraded').length,
      kept_user_version: results.filter(result => result.status === 'user_version_kept').length,
      already_current: results.filter(result => result.status === 'already_current').length,
      would_upgrade: results.filter(result => result.status === 'would_upgrade').length,
    },
  }
}

/** List protocol ids present in the library (read-only, used by the panel). */
export async function listLibraryProtocols(root) {
  const dir = path.dirname(libraryProtocolPath(root, 'x'))
  const entries = await listDir(dir)
  return entries
    .filter(entry => entry.isFile() && entry.name.endsWith('.md'))
    // `philosophy.md.v2-template` / `.md.v2-diff.md` are migration artifacts, not protocols.
    .filter(entry => !entry.name.includes('.md.'))
    .map(entry => entry.name.slice(0, -'.md'.length))
}
