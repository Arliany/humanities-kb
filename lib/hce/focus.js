/**
 * Three-level learning focus and immutable task snapshots.
 *
 * A user's research target exists at three levels (long-term, current book,
 * current task) and they can disagree. Resolution is field-by-field rather than
 * "the newest profile wins": a task may narrow attention without erasing a
 * long-term priority, and when it tries to erase one the resolver keeps the
 * long-term value and records the conflict. Attention may change; evidence
 * standards may not — this module never touches a claim's epistemic status.
 *
 * A task snapshot is written once. Later changes to a profile must not rewrite
 * what an already-running task meant, so resuming a job reuses its snapshot.
 *
 * @module humanities-kb/lib/hce/focus
 */

import { CODES, HkbError } from '../core/errors.js'
import { appendJsonl, ensureDir, exists, listDir, readJson, writeJson } from '../core/fsx.js'
import { shortHash } from '../core/ids.js'
import { layout } from '../core/paths.js'
import { withFileLock } from '../core/lock.js'
import { FOCUS_LEVELS, FOCUS_PRIORITY, OBJECT_TYPES } from './constants.js'
import { normalizeHceObject } from './model.js'
import { validateHceObject } from './validate.js'
import { NO_REASON } from './store.js'

const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/

function nextVersion(version) {
  const match = SEMVER.exec(String(version ?? ''))
  if (match === null) return '1.1.0'
  return `${Number(match[1])}.${Number(match[2]) + 1}.0`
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

function anchorId(ref) {
  if (typeof ref === 'string') return ref
  if (ref !== null && typeof ref === 'object' && typeof ref.ref_id === 'string') return ref.ref_id
  if (ref !== null && typeof ref === 'object' && typeof ref.object_id === 'string') return ref.object_id
  if (ref !== null && typeof ref === 'object' && typeof ref.id === 'string') return ref.id
  return null
}

function focusObject(input) {
  const object = normalizeHceObject(input)
  if (object.object_type !== 'learning_focus') throw new HkbError(CODES.BAD_ARGUMENT, '学习侧重档案的 object_type 必须是 learning_focus')
  return object
}

/**
 * Create a learning focus profile.
 * @param {object} context `{ root }`.
 * @param {object} input focus payload.
 */
export async function createLearningFocusProfile(context, input) {
  const object = focusObject(input)
  if (!object.provenance.change_reason) object.provenance.change_reason = '用户设定研究目标'
  const validation = await validateHceObject(object, context)
  if (validation.fatal === true || (validation.ok !== true && object.lifecycle_status === 'published')) {
    throw new HkbError(CODES.VALIDATION_FAILED, '学习侧重档案未通过校验', { problems: validation.errors })
  }
  const stored = withValidation(object, validation)
  const file = layout(context.root).hceFocusProfile(object.object_id)
  return withFileLock(file, async () => {
    const existing = await readJson(file)
    if (existing !== undefined) {
      return { ok: true, created: false, duplicate: true, object: existing, validation: existing.validation }
    }
    await writeJson(file, stored)
    const history = layout(context.root).hceFocusHistory(object.object_id)
    await ensureDir(history)
    await appendJsonl(`${history}/versions.jsonl`, {
      version: stored.object_version,
      at: stored.provenance.created_at,
      reason: stored.provenance.change_reason,
      lifecycle_status: stored.lifecycle_status,
    })
    await writeJson(`${history}/snapshots/v${stored.object_version}.json`, stored)
    return { ok: true, created: true, duplicate: false, object: stored, validation }
  })
}

/** Read one learning focus profile. */
export async function getLearningFocusProfile(root, focusId) {
  return readJson(layout(root).hceFocusProfile(focusId))
}

/** List every learning focus profile. */
export async function listLearningFocusProfiles(root) {
  const entries = await listDir(layout(root).hceFocusProfiles)
  const out = []
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue
    const record = await readJson(layout(root).hceFocusProfile(entry.name.replace(/\.json$/, '')))
    if (record !== undefined) out.push(record)
  }
  return out.sort((left, right) => String(right.provenance?.updated_at ?? '').localeCompare(String(left.provenance?.updated_at ?? '')))
}

function splitPatch(patch) {
  const envelopeKeys = new Set(['title', 'scope', 'lifecycle_status', 'claim_refs', 'source_refs', 'evidence_refs', 'provenance', 'extensions', 'data'])
  const envelope = {}
  const data = {}
  for (const [key, value] of Object.entries(patch ?? {})) {
    if (envelopeKeys.has(key)) envelope[key] = value
    else data[key] = value
  }
  return { envelope, data }
}

/** Revise a learning focus profile; the history is kept. */
export async function reviseLearningFocusProfile(context, focusId, patch, changeReason) {
  const reason = String(changeReason ?? '').trim()
  if (reason === '' || reason === NO_REASON) throw new HkbError(CODES.BAD_ARGUMENT, '修改学习侧重必须提供 change_reason')
  const file = layout(context.root).hceFocusProfile(focusId)
  return withFileLock(file, async () => {
    const existing = await readJson(file)
    if (existing === undefined) throw new HkbError(CODES.ITEM_NOT_FOUND, `学习侧重档案不存在：${focusId}`)
    const { envelope, data } = splitPatch(patch)
    const merged = {
      ...existing,
      ...envelope,
      data: { ...existing.data, ...data },
      object_version: nextVersion(existing.object_version),
      provenance: {
        ...existing.provenance,
        ...(envelope.provenance ?? {}),
        created_at: existing.provenance?.created_at ?? new Date().toISOString(),
        updated_at: new Date().toISOString(),
        change_reason: reason,
      },
    }
    const object = focusObject(merged)
    const validation = await validateHceObject(object, context)
    if (validation.fatal === true || (validation.ok !== true && object.lifecycle_status === 'published')) {
      throw new HkbError(CODES.VALIDATION_FAILED, '学习侧重档案未通过校验', { problems: validation.errors })
    }
    const stored = withValidation(object, validation)
    await writeJson(file, stored)
    const history = layout(context.root).hceFocusHistory(focusId)
    await ensureDir(history)
    await appendJsonl(`${history}/versions.jsonl`, {
      version: stored.object_version,
      at: stored.provenance.updated_at,
      reason,
      lifecycle_status: stored.lifecycle_status,
    })
    await writeJson(`${history}/snapshots/v${stored.object_version}.json`, stored)
    return { ok: true, created: false, object: stored, validation }
  })
}

function mergeUnique(target, source) {
  const out = [...target]
  for (const value of source) if (!out.includes(value)) out.push(value)
  return out
}

const ARRAY_FIELDS = [
  'research_questions', 'attention_priorities', 'theoretical_lens_refs', 'expected_transfer',
  'expected_outputs', 'epistemic_constraints', 'excluded_focus', 'applies_to_topics',
  'applies_to_disciplines', 'applies_to_book_ids',
]

const SCALAR_FIELDS = ['primary_focus', 'focus_level']

/**
 * Resolve profiles into the focus that is actually in force.
 * Priority (low → high): long_term, book, task. Explicit user instruction wins.
 * @param {object} request `{ profiles, instruction, jobId, bookId }`.
 */
export function resolveLearningFocus(request = {}) {
  const profiles = (Array.isArray(request.profiles) ? request.profiles : [])
    .filter(profile => profile !== null && typeof profile === 'object' && FOCUS_LEVELS.includes(profile.data?.focus_level))
  const applied = []
  const conflicts = []
  const resolutionTrace = []
  const resolved = {}

  const ordered = [...profiles].sort((left, right) =>
    FOCUS_PRIORITY.indexOf(left.data.focus_level) - FOCUS_PRIORITY.indexOf(right.data.focus_level))

  for (const profile of ordered) {
    const level = profile.data.focus_level
    // A book/task profile only applies to its own book/job.
    if (level === 'book' && request.bookId !== undefined && profile.data.target_book_id !== null && profile.data.target_book_id !== request.bookId) continue
    if (level === 'task' && request.jobId !== undefined && profile.data.target_job_id !== null && profile.data.target_job_id !== request.jobId) continue
    applied.push({ level, profile_id: profile.object_id })

    for (const field of SCALAR_FIELDS) {
      const value = profile.data[field]
      if (value === undefined || value === null || value === '') continue
      if (resolved[field] === undefined) {
        resolved[field] = value
        resolutionTrace.push({ field, value, level, profile_id: profile.object_id, explicit: false })
      } else if (resolved[field] !== value && level !== 'long_term') {
        resolutionTrace.push({ field, from: resolved[field], value, level, profile_id: profile.object_id, overridden: true, explicit: false })
        resolved[field] = value
      }
    }
    for (const field of ARRAY_FIELDS) {
      const values = Array.isArray(profile.data[field]) ? profile.data[field] : []
      if (values.length === 0) continue
      if (resolved[field] === undefined) {
        resolved[field] = [...values]
        resolutionTrace.push({ field, value: resolved[field], level, profile_id: profile.object_id, explicit: false })
      } else {
        const merged = mergeUnique(resolved[field], values)
        if (merged.length !== resolved[field].length) {
          resolutionTrace.push({ field, added: merged.filter(item => !resolved[field].includes(item)), level, profile_id: profile.object_id, explicit: false })
        }
        resolved[field] = merged
      }
    }
  }

  // A lower level may not silently delete a priority the long-term profile holds.
  for (const profile of ordered) {
    const excluded = profile.data.excluded_focus ?? []
    for (const value of excluded) {
      if ((resolved.attention_priorities ?? []).includes(value)) {
        conflicts.push({
          field: 'attention_priorities',
          kept: value,
          excluded_by_level: profile.data.focus_level,
          excluded_by_profile: profile.object_id,
          resolution: '保留长期目标，记录冲突；如需移除，请用户明确修改长期档案',
        })
      }
      if ((resolved.research_questions ?? []).includes(value)) {
        conflicts.push({
          field: 'research_questions',
          kept: value,
          excluded_by_level: profile.data.focus_level,
          excluded_by_profile: profile.object_id,
          resolution: '保留长期问题，记录冲突',
        })
      }
    }
  }

  const instruction = request.instruction ?? null
  if (instruction !== null && typeof instruction === 'object') {
    for (const field of SCALAR_FIELDS) {
      if (instruction[field] === undefined) continue
      resolutionTrace.push({
        field,
        from: resolved[field],
        value: instruction[field],
        level: 'user_instruction',
        explicit: instruction.explicit === true,
        source: instruction.source ?? null,
      })
      resolved[field] = instruction[field]
    }
    for (const field of ARRAY_FIELDS) {
      if (!Array.isArray(instruction[field])) continue
      resolved[field] = mergeUnique(resolved[field] ?? [], instruction[field])
      resolutionTrace.push({ field, value: instruction[field], level: 'user_instruction', explicit: instruction.explicit === true })
    }
  }

  return {
    ok: true,
    resolved_focus: resolved,
    resolution_trace: resolutionTrace,
    conflicts,
    applied_profiles: applied,
    job_id: request.jobId ?? null,
    book_id: request.bookId ?? null,
  }
}

function snapshotHash(snapshotData) {
  return shortHash(JSON.stringify({
    job_id: snapshotData.job_id,
    active_focus_refs: snapshotData.active_focus_refs,
    resolved_focus: snapshotData.resolved_focus,
    resolution_trace: snapshotData.resolution_trace,
    conflicts: snapshotData.conflicts,
  }), 16)
}

/**
 * Write the intent snapshot for one task, or reuse the existing one.
 * @param {object} context `{ root }`.
 * @param {string} jobId learning job id.
 * @param {Array<string|object>} focusRefs focus profile ids (or refs).
 * @param {object} [rawIntent] `{ raw_text, source, fields }` supplied by the Harness.
 */
export async function createLearningIntentSnapshot(context, jobId, focusRefs, rawIntent) {
  const id = String(jobId ?? '').trim()
  if (id === '') throw new HkbError(CODES.BAD_ARGUMENT, '创建学习意图快照必须提供 job_id')
  const existing = await findSnapshotByJob(context.root, id)
  if (existing !== undefined) return { ok: true, created: false, reused: true, snapshot: existing }

  const profileIds = (Array.isArray(focusRefs) ? focusRefs : []).map(anchorId).filter(value => value !== null)
  const profiles = []
  for (const profileId of profileIds) {
    const profile = await getLearningFocusProfile(context.root, profileId)
    if (profile === undefined) throw new HkbError(CODES.ITEM_NOT_FOUND, `学习侧重档案不存在：${profileId}`)
    profiles.push(profile)
  }

  const resolution = resolveLearningFocus({
    profiles,
    jobId: id,
    instruction: rawIntent?.fields ?? null,
  })
  const data = {
    job_id: id,
    active_focus_refs: profileIds,
    resolved_focus: resolution.resolved_focus,
    resolution_trace: resolution.resolution_trace,
    conflicts: resolution.conflicts,
    snapshot_hash: '',
    protocol_snapshot_ref: rawIntent?.protocol_snapshot_ref ?? null,
    user_instruction_origin: rawIntent === undefined || rawIntent === null ? null : {
      raw_text: rawIntent.raw_text ?? null,
      source: rawIntent.source ?? 'harness',
      received_at: new Date().toISOString(),
    },
  }
  data.snapshot_hash = snapshotHash(data)
  const object = normalizeHceObject({
    object_type: 'learning_snapshot',
    lifecycle_status: 'published',
    title: `学习意图快照 ${id}`,
    scope: { disciplines: [] },
    data,
    provenance: {
      created_by: 'agent',
      derivation_kind: rawIntent === undefined || rawIntent === null ? 'direct_extraction' : 'user_supplied',
      derived_from: [],
      change_reason: '为学习任务固定当时生效的学习目标',
    },
    extensions: {},
  })
  const validation = await validateHceObject(object, context)
  if (validation.fatal === true || validation.ok !== true) {
    throw new HkbError(CODES.VALIDATION_FAILED, '学习意图快照未通过校验', { problems: validation.errors })
  }
  const stored = withValidation(object, validation)
  const file = layout(context.root).hceFocusSnapshot(object.object_id)
  return withFileLock(file, async () => {
    const again = await findSnapshotByJob(context.root, id)
    if (again !== undefined) return { ok: true, created: false, reused: true, snapshot: again }
    await writeJson(file, stored)
    return { ok: true, created: true, reused: false, snapshot: stored, validation }
  })
}

async function findSnapshotByJob(root, jobId) {
  const entries = await listDir(layout(root).hceFocusSnapshots)
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue
    const record = await readJson(layout(root).hceFocusSnapshot(entry.name.replace(/\.json$/, '')))
    if (record?.data?.job_id === jobId) return record
  }
  return undefined
}

/** Read one learning intent snapshot. */
export async function getLearningIntentSnapshot(root, snapshotId) {
  return readJson(layout(root).hceFocusSnapshot(snapshotId))
}

/** List every stored snapshot (newest first). */
export async function listLearningIntentSnapshots(root) {
  const entries = await listDir(layout(root).hceFocusSnapshots)
  const out = []
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue
    const record = await readJson(layout(root).hceFocusSnapshot(entry.name.replace(/\.json$/, '')))
    if (record !== undefined) out.push(record)
  }
  return out.sort((left, right) => String(right.provenance?.created_at ?? '').localeCompare(String(left.provenance?.created_at ?? '')))
}

/** True when a focus id is stored. */
export async function focusProfileExists(root, focusId) {
  return exists(layout(root).hceFocusProfile(focusId))
}
