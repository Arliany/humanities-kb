/**
 * Durable, versioned storage for the overall-conception workspace.
 *
 * The workspace is *derived* data: it lives inside the knowledge base, it can be
 * rebuilt, and it never replaces the original cards. What it must not be is a
 * throw-away Markdown report, because members correct it over time and later
 * answers have to be able to cite the version they used.
 *
 * Layout (inside the bound KB root):
 *
 *   hce/corpus-synthesis/workspace/
 *     manifest.json          version index
 *     current.json           the workspace answers must read
 *     source-map.json        card fingerprints used for incremental updates
 *     feedback.jsonl         append-only feedback history
 *     versions/v0001.json    immutable snapshots
 *
 * Every commit writes a new snapshot and only then moves `current.json`; a crash
 * between the two leaves the previous current intact and a readable snapshot
 * behind it.
 *
 * @module humanities-kb/lib/hce/corpus-synthesis/workspace-store
 */

import path from 'node:path'

import { ensureDir, readJson, readJsonl, readText, writeAtomic, writeJson } from '../../core/fsx.js'
import { withFileLock } from '../../core/lock.js'
import { layout } from '../../core/paths.js'
import { ACE_WORKSPACE_SCHEMA } from './constants.js'

/** Version file name for one workspace ordinal. */
export function versionFileName(version) {
  return `v${String(version).padStart(4, '0')}.json`
}

/** Read the workspace manifest; `undefined` when the workspace does not exist. */
export async function readManifest(root) {
  return readJson(layout(root).aceWorkspaceManifest).catch(error => {
    if (error?.code === 'JSON_PARSE') throw error
    return undefined
  })
}

/**
 * Read the current workspace.
 * @returns {Promise<object|undefined>} workspace document.
 */
export async function readCurrent(root) {
  const current = await readJson(layout(root).aceWorkspaceCurrent)
  if (current === undefined || current === null || typeof current !== 'object') return undefined
  if (current.schema_version !== ACE_WORKSPACE_SCHEMA) {
    const error = new Error(`工作区 schema 版本不支持：${current.schema_version}（期望 ${ACE_WORKSPACE_SCHEMA}）`)
    error.code = 'WORKSPACE_SCHEMA_UNSUPPORTED'
    throw error
  }
  return current
}

/** Read the fingerprint map used by incremental runs. */
export async function readSourceMap(root) {
  return readJson(layout(root).aceWorkspaceSourceMap).catch(() => undefined)
}

/** Tolerant read for callers (hkb_ask, status tools) that must never break. */
export async function readWorkspaceSafe(root) {
  const manifest = await readManifest(root).catch(error => ({ __error: String(error?.message ?? error) }))
  if (manifest === undefined) return { available: false, reason: 'workspace_missing', manifest: null, current: null }
  if (manifest?.__error !== undefined) return { available: false, reason: `manifest_corrupt: ${manifest.__error}`, manifest: null, current: null }
  const current = await readCurrent(root).catch(error => ({ __error: String(error?.message ?? error) }))
  if (current === undefined) return { available: false, reason: 'current_missing', manifest, current: null }
  if (current?.__error !== undefined) return { available: false, reason: `current_corrupt: ${current.__error}`, manifest, current: null }
  return { available: true, reason: null, manifest, current }
}

/** List version records from the manifest (newest first). */
export async function listWorkspaceVersions(root) {
  const manifest = await readManifest(root)
  return [...(manifest?.versions ?? [])].sort((a, b) => Number(b.version) - Number(a.version))
}

/** Read one immutable snapshot. */
export async function readWorkspaceVersion(root, version) {
  const ordinal = Number(version)
  if (!Number.isSafeInteger(ordinal) || ordinal < 1) return undefined
  return readJson(layout(root).aceWorkspaceVersion(ordinal))
}

/**
 * Commit a new workspace version.
 *
 * @param {string} root knowledge-base root.
 * @param {object} input `{ current, run_id, mode, note, source_map }`.
 * @returns {Promise<{version: number, snapshot: object, manifest: object}>}
 */
export async function commitWorkspace(root, input) {
  const currentFile = layout(root).aceWorkspaceCurrent
  const manifestFile = layout(root).aceWorkspaceManifest
  return withFileLock(currentFile, async () => {
    const previousManifest = (await readJson(manifestFile).catch(() => undefined)) ?? {}
    const version = Number.isSafeInteger(previousManifest.latest_version) ? previousManifest.latest_version + 1 : 1
    const now = new Date().toISOString()
    const snapshot = {
      ...input.current,
      schema_version: ACE_WORKSPACE_SCHEMA,
      workspace_version: version,
      updated_at: now,
      generated_at: input.current?.generated_at ?? now,
    }
    await ensureDir(layout(root).aceWorkspaceVersions)
    await writeJson(layout(root).aceWorkspaceVersion(version), snapshot)
    await writeJson(currentFile, snapshot)
    if (input.source_map !== undefined && input.source_map !== null) {
      await writeJson(layout(root).aceWorkspaceSourceMap, input.source_map)
    }
    const manifest = {
      schema_version: ACE_WORKSPACE_SCHEMA,
      workspace_id: snapshot.workspace_id,
      kb_id: snapshot.kb_id ?? null,
      latest_version: version,
      created_at: previousManifest.created_at ?? now,
      updated_at: now,
      versions: [
        ...(Array.isArray(previousManifest.versions) ? previousManifest.versions : []),
        {
          version,
          file: `versions/${versionFileName(version)}`,
          created_at: now,
          mode: input.mode ?? null,
          run_id: input.run_id ?? null,
          note: input.note ?? null,
          generation_status: snapshot.generation_status ?? null,
        },
      ],
    }
    await writeJson(manifestFile, manifest)
    return { version, snapshot, manifest }
  })
}

/**
 * Restore an old snapshot as a *new* current version. History is never deleted.
 * @returns {Promise<{version: number, restored_from: number, snapshot: object}>}
 */
export async function restoreWorkspaceVersion(root, version, meta = {}) {
  const old = await readWorkspaceVersion(root, version)
  if (old === undefined) {
    const error = new Error(`找不到工作区版本 v${String(version).padStart(4, '0')}`)
    error.code = 'WORKSPACE_VERSION_NOT_FOUND'
    throw error
  }
  const committed = await commitWorkspace(root, {
    current: {
      ...old,
      generation_status: old.generation_status ?? 'working',
      restore_note: {
        restored_from: Number(version),
        restored_at: new Date().toISOString(),
        feedback: meta.feedback ?? null,
        operator: meta.operator ?? null,
      },
    },
    run_id: meta.run_id ?? null,
    mode: 'restore',
    note: meta.note ?? `restore v${String(version).padStart(4, '0')}`,
    source_map: undefined,
  })
  return { version: committed.version, restored_from: Number(version), snapshot: committed.snapshot }
}

/** Append one feedback record (append-only history). */
export async function appendFeedbackRecord(root, record) {
  const file = layout(root).aceWorkspaceFeedback
  await ensureDir(path.dirname(file))
  const line = `${JSON.stringify({ at: new Date().toISOString(), ...record })}\n`
  await withFileLock(file, async () => {
    const fs = await import('node:fs/promises')
    await fs.appendFile(file, line, 'utf8')
  })
  return record
}

/** Read feedback history (newest last, bounded). */
export async function readFeedback(root, options = {}) {
  const limit = Number.isSafeInteger(options.limit) ? Math.max(1, Math.min(500, options.limit)) : 50
  const records = await readJsonl(layout(root).aceWorkspaceFeedback).catch(() => [])
  return records.slice(-limit)
}

/** Raw text read used by the corrupt-workspace test. */
export async function readWorkspaceText(root) {
  return readText(layout(root).aceWorkspaceCurrent)
}

/** True when a current workspace document exists and parses. */
export async function workspaceExists(root) {
  const safe = await readWorkspaceSafe(root).catch(() => ({ available: false }))
  return safe.available === true
}
