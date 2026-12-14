/**
 * Versioned HCE storage.
 *
 * One directory per object:
 *
 *   knowledge/hce/<type>/<object_id>/
 *     record.json            current version
 *     snapshots/v<version>.json   immutable copy of every published version
 *     versions.jsonl         audit trail (version, time, reason, refs, validation)
 *
 * Rules enforced here rather than left to callers:
 *
 *   - an object id is an identity; re-creating the same content is a duplicate,
 *     not a second object, and different content must go through `revise`;
 *   - a revision needs `change_reason` and can only move the version forward;
 *   - an old snapshot is never rewritten;
 *   - structural problems are refused even for drafts; ordinary incompleteness
 *     may be stored as a draft/candidate with the failed checks recorded;
 *   - a damaged record raises `JSON_PARSE` instead of being read as missing and
 *     overwritten;
 *   - withdrawal is soft: dependent objects stay, and references to the
 *     withdrawn object report that state.
 *
 * @module humanities-kb/lib/hce/store
 */

import { CODES, HkbError } from '../core/errors.js'
import { appendJsonl, ensureDir, exists, listDir, readJson, readJsonl, readText, writeJson } from '../core/fsx.js'
import { JsonFileError } from '../core/fsx.js'
import { shortHash } from '../core/ids.js'
import { layout } from '../core/paths.js'
import { withFileLock } from '../core/lock.js'
import { OBJECT_TYPES, STORED_OBJECT_TYPES } from './constants.js'
import { normalizeHceObject } from './model.js'
import { validateHceObject, validateReciprocalGroup as validateReciprocalRecords } from './validate.js'
import { resolveHceReference } from './references.js'

/** Marker used when a caller has no reason; the store still refuses it. */
export const NO_REASON = '(未说明变更原因)'

const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/
const STRICT_LIFECYCLES = new Set(['under_review', 'published'])

function parseVersion(version) {
  const match = SEMVER.exec(String(version ?? ''))
  return match === null ? null : [Number(match[1]), Number(match[2]), Number(match[3])]
}

function versionGreater(left, right) {
  const a = parseVersion(left)
  const b = parseVersion(right)
  if (a === null || b === null) return false
  for (let index = 0; index < 3; index += 1) {
    if (a[index] > b[index]) return true
    if (a[index] < b[index]) return false
  }
  return false
}

function nextVersion(current) {
  const parsed = parseVersion(current)
  if (parsed === null) return '1.1.0'
  return `${parsed[0]}.${parsed[1] + 1}.0`
}

/** Find the stored object type for an id prefix. */
export function typeOfObjectId(objectId) {
  const id = String(objectId ?? '')
  return Object.keys(OBJECT_TYPES).find(type => {
    const definition = OBJECT_TYPES[type]
    return definition.dir !== null && id.startsWith(definition.prefix)
  }) ?? null
}

function requireStoredType(type) {
  const definition = OBJECT_TYPES[type]
  if (definition === undefined) throw new HkbError(CODES.BAD_ARGUMENT, `未知的 HCE 对象类型：${type}`)
  if (definition.dir === null) throw new HkbError(CODES.BAD_ARGUMENT, `${type} 不使用 knowledge/hce 存储，请使用学习侧重接口`)
  return definition
}

function withValidation(object, validation) {
  return {
    ...object,
    validation: {
      status: validation.status,
      errors: validation.errors,
      warnings: validation.warnings,
      validated_at: new Date().toISOString(),
      validator_version: validation.validator_version ?? null,
    },
  }
}

function rejectIfUnstorable(object, validation) {
  if (validation.fatal === true) {
    throw new HkbError(CODES.VALIDATION_FAILED, 'HCE 对象存在结构性错误，不能写入', { problems: validation.errors, object_id: object.object_id })
  }
  if (validation.ok !== true && STRICT_LIFECYCLES.has(object.lifecycle_status)) {
    throw new HkbError(CODES.VALIDATION_FAILED, `HCE 对象未通过校验，不能标记为 ${object.lifecycle_status}`, { problems: validation.errors, object_id: object.object_id })
  }
}

/** Signature used to decide whether a repeated create is the same object. */
function contentSignature(object) {
  const copy = JSON.parse(JSON.stringify(object))
  delete copy.validation
  if (copy.provenance !== undefined) {
    delete copy.provenance.created_at
    delete copy.provenance.updated_at
    delete copy.provenance.change_reason
  }
  return JSON.stringify(copy)
}

/** Deep merge for revisions; arrays replace, plain objects merge. */
function mergePatch(base, patch) {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return patch
  const out = base !== null && typeof base === 'object' && !Array.isArray(base) ? { ...base } : {}
  for (const [key, value] of Object.entries(patch)) {
    if (value !== null && typeof value === 'object' && !Array.isArray(value) && out[key] !== null && typeof out[key] === 'object' && !Array.isArray(out[key])) {
      out[key] = mergePatch(out[key], value)
    } else {
      out[key] = value
    }
  }
  return out
}

async function updateManifest(root) {
  const file = layout(root).hceManifest
  return withFileLock(file, async () => {
    const counts = {}
    let total = 0
    for (const type of STORED_OBJECT_TYPES) {
      const entries = await listDir(layout(root).hceTypeDir(OBJECT_TYPES[type].dir))
      const count = entries.filter(entry => entry.isDirectory()).length
      counts[type] = count
      total += count
    }
    await writeJson(file, {
      model_version: 'hce-object/1.0.0',
      hce_model_version: 'hce-object/1.0.0',
      updated_at: new Date().toISOString(),
      counts,
      total,
    })
    return counts
  })
}

/**
 * Persist a new object.
 * @param {object} context `{ root }`.
 * @param {object} input raw object.
 * @returns {Promise<object>} `{ ok, created, duplicate, object, validation }`.
 */
export async function createHceObject(context, input) {
  const type = String(input?.object_type ?? '')
  const definition = requireStoredType(type)
  const object = normalizeHceObject(input)
  if (!object.provenance.change_reason) object.provenance.change_reason = '首次创建'
  const validation = await validateHceObject(object, context)
  rejectIfUnstorable(object, validation)
  const stored = withValidation(object, validation)
  const file = layout(context.root).hceRecord(definition.dir, object.object_id)

  return withFileLock(file, async () => {
    const existing = await readJson(file)
    if (existing !== undefined) {
      if (contentSignature(existing) === contentSignature(stored)) {
        return { ok: true, created: false, duplicate: true, object: existing, validation: existing.validation, path: relativePath(context.root, file) }
      }
      throw new HkbError(CODES.DUPLICATE, `对象已存在且内容不同：${object.object_id}。请用 reviseHceObject 说明变更原因`, { object_id: object.object_id })
    }
    const snapshot = layout(context.root).hceSnapshot(definition.dir, object.object_id, stored.object_version)
    if (await exists(snapshot)) {
      throw new HkbError(CODES.DUPLICATE, `版本快照已存在，拒绝覆盖：v${stored.object_version}`, { object_id: object.object_id })
    }
    await writeJson(file, stored)
    await writeJson(snapshot, stored)
    await appendJsonl(layout(context.root).hceVersions(definition.dir, object.object_id), {
      version: stored.object_version,
      at: stored.provenance.created_at,
      reason: stored.provenance.change_reason,
      lifecycle_status: stored.lifecycle_status,
      source_refs: stored.source_refs,
      evidence_refs: stored.evidence_refs.map(entry => entry.evidence_ref_id),
      claim_refs: stored.claim_refs,
      validation: { status: stored.validation.status, errors: stored.validation.errors.length, warnings: stored.validation.warnings.length },
    })
    await updateManifest(context.root)
    return { ok: true, created: true, duplicate: false, object: stored, validation, path: relativePath(context.root, file) }
  })
}

function relativePath(root, file) {
  return String(file).slice(String(root).length).replace(/\\/g, '/').replace(/^\//, '')
}

/**
 * Revise one existing object.
 * @param {object} context `{ root }`.
 * @param {string} objectId object id (the type is derived from its prefix).
 * @param {object} patch partial envelope/data; arrays replace.
 * @param {string} changeReason why the revision exists (required).
 */
export async function reviseHceObject(context, objectId, patch, changeReason) {
  const type = typeOfObjectId(objectId)
  if (type === null) throw new HkbError(CODES.BAD_ARGUMENT, `无法从 id 判断对象类型：${objectId}`)
  const definition = requireStoredType(type)
  const reason = String(changeReason ?? '').trim()
  if (reason === '' || reason === NO_REASON) {
    throw new HkbError(CODES.BAD_ARGUMENT, '修改变更必须提供 change_reason（为什么改、依据是什么）')
  }
  const file = layout(context.root).hceRecord(definition.dir, objectId)
  return withFileLock(file, async () => {
    const existing = await readJson(file)
    if (existing === undefined) throw new HkbError(CODES.ITEM_NOT_FOUND, `HCE 对象不存在：${objectId}`)
    const merged = mergePatch(existing, patch ?? {})
    merged.object_id = existing.object_id
    merged.object_type = existing.object_type
    if (patch?.object_version !== undefined && !versionGreater(patch.object_version, existing.object_version)) {
      throw new HkbError(CODES.VALIDATION_FAILED, `object_version 只能递增：${existing.object_version} → ${patch.object_version}`)
    }
    const requested = merged.object_version
    merged.object_version = requested !== undefined && versionGreater(requested, existing.object_version) ? requested : nextVersion(existing.object_version)
    merged.provenance = {
      ...(existing.provenance ?? {}),
      ...(merged.provenance ?? {}),
      created_at: existing.provenance?.created_at ?? new Date().toISOString(),
      updated_at: new Date().toISOString(),
      change_reason: reason,
    }
    const object = normalizeHceObject(merged)
    const validation = await validateHceObject(object, context)
    rejectIfUnstorable(object, validation)
    const stored = withValidation(object, validation)
    const snapshot = layout(context.root).hceSnapshot(definition.dir, objectId, stored.object_version)
    if (await exists(snapshot)) {
      throw new HkbError(CODES.DUPLICATE, `版本快照已存在，拒绝覆盖：v${stored.object_version}`, { object_id: objectId })
    }
    await writeJson(file, stored)
    await writeJson(snapshot, stored)
    await appendJsonl(layout(context.root).hceVersions(definition.dir, objectId), {
      version: stored.object_version,
      at: stored.provenance.updated_at,
      reason,
      lifecycle_status: stored.lifecycle_status,
      source_refs: stored.source_refs,
      evidence_refs: stored.evidence_refs.map(entry => entry.evidence_ref_id),
      claim_refs: stored.claim_refs,
      validation: { status: stored.validation.status, errors: stored.validation.errors.length, warnings: stored.validation.warnings.length },
    })
    await updateManifest(context.root)
    return { ok: true, created: false, duplicate: false, object: stored, validation, path: relativePath(context.root, file) }
  })
}

/**
 * Read one object, current or a pinned version.
 * @returns {Promise<object|undefined>} the stored object, undefined when absent.
 * @throws {JsonFileError} when an existing record cannot be parsed.
 */
export async function getHceObject(root, objectType, objectId, version) {
  const definition = requireStoredType(objectType)
  const file = version === undefined || version === null
    ? layout(root).hceRecord(definition.dir, objectId)
    : layout(root).hceSnapshot(definition.dir, objectId, String(version))
  return readJson(file)
}

/** List current objects of one type. */
export async function listHceObjects(root, objectType, filters = {}) {
  const definition = requireStoredType(objectType)
  const base = layout(root).hceTypeDir(definition.dir)
  const entries = await listDir(base)
  const out = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const record = await readJson(layout(root).hceRecord(definition.dir, entry.name)).catch(error => {
      if (error instanceof JsonFileError) throw error
      throw error
    })
    if (record === undefined) continue
    if (filters.lifecycle_status !== undefined && record.lifecycle_status !== filters.lifecycle_status) continue
    if (filters.discipline !== undefined && !(record.scope?.disciplines ?? []).includes(filters.discipline)) continue
    if (filters.titleIncludes !== undefined && !String(record.title).includes(filters.titleIncludes)) continue
    out.push(record)
  }
  return out.sort((left, right) => String(right.provenance?.updated_at ?? '').localeCompare(String(left.provenance?.updated_at ?? '')))
}

/** Read the audit trail of one object. */
export async function getHceObjectHistory(root, objectType, objectId) {
  const definition = requireStoredType(objectType)
  return readJsonl(layout(root).hceVersions(definition.dir, objectId))
}

/**
 * Bounded, deterministic page over one object type.
 *
 * Phase 3 graph building must never read the whole HCE store into memory. This
 * helper reads only the requested slice; callers can page until `next_offset`
 * is null or their own budget is exhausted.
 */
export async function listHceObjectsPage(root, objectType, options = {}) {
  const definition = requireStoredType(objectType)
  const base = layout(root).hceTypeDir(definition.dir)
  const entries = (await listDir(base))
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
    .sort((left, right) => left.localeCompare(right))
  const offset = Number.isSafeInteger(options.offset) && options.offset >= 0 ? options.offset : 0
  const limit = Number.isSafeInteger(options.limit) && options.limit > 0 ? Math.min(500, options.limit) : 100
  const slice = entries.slice(offset, offset + limit)
  const items = []
  for (const name of slice) {
    const record = await readJson(layout(root).hceRecord(definition.dir, name))
    if (record === undefined) continue
    if (options.lifecycle_status !== undefined && record.lifecycle_status !== options.lifecycle_status) continue
    if (options.validation_status !== undefined && record.validation?.status !== options.validation_status) continue
    if (options.discipline !== undefined && !(record.scope?.disciplines ?? []).includes(options.discipline)) continue
    items.push(record)
  }
  const next = offset + limit < entries.length ? offset + limit : null
  return { items, total: entries.length, offset, limit, next_offset: next }
}

/** Soft-delete: mark withdrawn, keep every version and every dependent object. */
export async function withdrawHceObject(context, objectId, reason) {
  return reviseHceObject(context, objectId, { lifecycle_status: 'withdrawn' }, reason)
}

/**
 * Restore an old version's content as a new current version.
 *
 * History is append-only: restoring never deletes the versions written after
 * the one being restored, so the trail still shows how the object moved.
 */
export async function restoreHceObjectVersion(context, objectId, version, reason) {
  const type = typeOfObjectId(objectId)
  if (type === null) throw new HkbError(CODES.BAD_ARGUMENT, `无法从 id 判断对象类型：${objectId}`)
  const snapshot = await getHceObject(context.root, type, objectId, version)
  if (snapshot === undefined) throw new HkbError(CODES.ITEM_NOT_FOUND, `没有版本 ${version}：${objectId}`)
  const current = await getHceObject(context.root, type, objectId)
  if (current === undefined) throw new HkbError(CODES.ITEM_NOT_FOUND, `HCE 对象不存在：${objectId}`)
  const patch = {
    title: snapshot.title,
    scope: snapshot.scope,
    data: snapshot.data,
    claim_refs: snapshot.claim_refs,
    source_refs: snapshot.source_refs,
    evidence_refs: snapshot.evidence_refs,
    lifecycle_status: snapshot.lifecycle_status,
    extensions: snapshot.extensions,
  }
  return reviseHceObject(context, objectId, patch, `恢复到 v${version} 的内容：${reason}`)
}

/** Validate one reciprocal feedback group across all stored relations. */
export async function validateReciprocalGroup(root, groupId) {
  const relations = await listHceObjects(root, 'relation')
  return validateReciprocalRecords(relations, groupId)
}

/**
 * Report references whose pinned source revision has changed.
 * @returns {{ok: boolean, warnings: string[], checked: number}}.
 */
export async function detectStaleReferences(root, object) {
  const warnings = []
  let checked = 0
  const candidates = [
    ...(object.source_refs ?? []),
    ...(object.claim_refs ?? []),
    ...(object.provenance?.derived_from ?? []),
    ...(object.evidence_refs ?? []).map(entry => entry.source).filter(Boolean),
  ]
  for (const ref of candidates) {
    if (ref.ref_revision === undefined || ref.ref_revision === null) continue
    checked += 1
    const resolved = await resolveHceReference(ref, root === undefined ? {} : { root })
    for (const warning of resolved.warnings) {
      if (warning.includes('source_revision_changed')) warnings.push(warning)
    }
    if (!resolved.ok) warnings.push(`引用已不可解析：${ref.ref_type}:${ref.ref_id}`)
  }
  return { ok: warnings.length === 0, warnings, checked }
}

/** Ensure the HCE directory tree and manifest exist (idempotent). */
export async function ensureHceLayout(root) {
  for (const type of STORED_OBJECT_TYPES) {
    await ensureDir(layout(root).hceTypeDir(OBJECT_TYPES[type].dir))
  }
  if (!(await exists(layout(root).hceManifest))) await updateManifest(root)
}

/** Stable hash helper used by focus snapshots and manifest tests. */
export function objectHash(object) {
  return shortHash(JSON.stringify(object), 16)
}

/** Read raw text of a record, used by diagnostics that must not parse it. */
export async function readRecordText(root, objectType, objectId) {
  const definition = requireStoredType(objectType)
  return readText(layout(root).hceRecord(definition.dir, objectId))
}
