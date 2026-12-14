/**
 * Schema persistence: versioned files, never silent rewrites.
 *
 * Each save writes `structure.json` (machine), `overview.md` (readable) and one
 * line in `versions.jsonl` (audit). Updating an existing schema requires a stated
 * reason, which lands in the audit line and in `provenance.revisions`.
 *
 * @module humanities-kb/lib/schema/store
 */

import path from 'node:path'
import { CODES, fail } from '../core/errors.js'
import { ensureDir, readJson, readJsonl, appendJsonl, writeAtomic, writeJson, listDir, exists } from '../core/fsx.js'
import { layout } from '../core/paths.js'
import { shortHash } from '../core/ids.js'
import { withFileLock } from '../core/lock.js'
import { renderOverview } from './model.js'

/** Create a stable schema id from title + question. */
export function schemaId(title, question) {
  return `sch_${shortHash(`${title ?? ''}::${question ?? ''}`)}`
}

/** Read one schema (current or a specific version snapshot). */
export async function getSchema(root, id) {
  const paths = layout(root)
  const structure = await readJson(paths.schemaFile(id))
  return structure
}

/** List schema summaries. */
export async function listSchemas(root) {
  const dir = layout(root).schemasDir
  const entries = await listDir(dir)
  const out = []
  for (const entry of entries.filter(candidate => candidate.isDirectory())) {
    const structure = await readJson(layout(root).schemaFile(entry.name))
    if (structure === undefined) continue
    out.push({
      schema_id: structure.schema_id,
      title: structure.title,
      version: structure.version,
      status: structure.status,
      question: structure.scope?.question ?? null,
      materials: structure.scope?.materials ?? [],
      keywords: structure.retrieval_keywords ?? [],
      layers_filled: Object.entries(structure.layers ?? {}).filter(([, value]) => Array.isArray(value) && value.length > 0).map(([key]) => key),
      updated_at: structure.provenance?.updated_at ?? null,
    })
  }
  return out.sort((a, b) => String(b.updated_at ?? '').localeCompare(String(a.updated_at ?? '')))
}

/** Read the version log of one schema. */
export async function schemaHistory(root, id) {
  return readJsonl(layout(root).schemaVersions(id))
}

/**
 * Persist a schema.
 * @param {object} options `{ root, schema, validation, reason }`.
 */
export async function saveSchema(options) {
  const { root, schema, validation, reason } = options
  const paths = layout(root)
  const id = schema.schema_id ?? schemaId(schema.title, schema.scope?.question)
  const file = paths.schemaFile(id)

  // Serialized per schema: two concurrent saves of the same figure must not
  // overwrite each other's revision lines.
  return withFileLock(file, async () => {
    const now = new Date().toISOString()
    const existing = await getSchema(root, id)

    // Updating without a reason is exactly the silent rewrite the spec forbids.
    if (existing !== undefined && (typeof reason !== 'string' || reason.trim() === '')) {
      fail(CODES.VALIDATION_FAILED, '更新已存在的图式必须给出 change_reason（为什么改、依据是什么）', { schema_id: id })
    }

    const version = nextVersion(existing?.version, schema.version)
    schema.schema_id = id
    schema.version = version
    const revisions = Array.isArray(existing?.provenance?.revisions) ? [...existing.provenance.revisions] : []
    revisions.push({
      version,
      at: now,
      reason: existing === undefined ? '首次生成' : String(reason).trim(),
      status: schema.status,
      validation: { errors: validation.errors.length, warnings: validation.warnings.length },
    })
    schema.provenance = {
      ...(existing?.provenance ?? {}),
      created_at: existing?.provenance?.created_at ?? now,
      updated_at: now,
      built_by: 'hkb-build',
      revisions,
      last_validation: {
        ok: validation.ok,
        errors: validation.errors,
        warnings: validation.warnings,
        dimensions: validation.dimensions,
      },
    }

    await ensureDir(paths.schemaDir(id))
    await writeJson(paths.schemaFile(id), schema)
    // Keep one immutable snapshot per version: without it "compare any two
    // versions" is impossible, because structure.json only holds the latest.
    await ensureDir(path.join(paths.schemaDir(id), 'snapshots'))
    await writeJson(path.join(paths.schemaDir(id), 'snapshots', `v${version}.json`), schema)
    await writeAtomic(paths.schemaOverview(id), renderOverview(schema))
    await appendJsonl(paths.schemaVersions(id), {
      version,
      at: now,
      reason: revisions[revisions.length - 1].reason,
      status: schema.status,
      errors: validation.errors.length,
      warnings: validation.warnings.length,
      dimensions: validation.dimensions,
    })
    return { schema_id: id, version, created: existing === undefined, path: path.relative(root, paths.schemaFile(id)).split(path.sep).join('/') }
  })
}

/**
 * Resolve the next version number.
 *
 * A schema version only moves forward. An explicit request is honoured only when
 * it is strictly greater than the stored version — otherwise a caller that simply
 * omits `version` (and therefore carries a default) would silently rewind the
 * figure, which is what happened before this rule existed.
 */
function nextVersion(previous, requested) {
  const isSemver = value => typeof value === 'string' && /^\d+\.\d+\.\d+$/.test(value)
  if (previous === undefined || previous === null) return isSemver(requested) ? requested : '1.0.0'
  if (isSemver(requested) && semverGreater(requested, previous)) return requested
  const [major, minor] = String(previous).split('.').map(part => Number(part) || 0)
  return `${major}.${minor + 1}.0`
}

/** True when `a` is a strictly greater dot version than `b`. */
function semverGreater(a, b) {
  const left = String(a).split('.').map(Number)
  const right = String(b).split('.').map(Number)
  for (let index = 0; index < 3; index += 1) {
    const l = left[index] ?? 0
    const r = right[index] ?? 0
    if (l > r) return true
    if (l < r) return false
  }
  return false
}

/** True when a schema directory exists. */
export async function schemaExists(root, id) {
  return exists(layout(root).schemaFile(id))
}

/** Read every schema into memory (used by routing and validation). */
export async function loadAllSchemas(root) {
  const summaries = await listSchemas(root)
  const out = []
  for (const summary of summaries) {
    const structure = await getSchema(root, summary.schema_id)
    if (structure !== undefined) out.push(structure)
  }
  return out
}
