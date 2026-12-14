/**
 * Typed reference resolution.
 *
 * A reference is a routing decision plus an existence check. This module is the
 * only place that knows which module owns which id prefix, so "the target does
 * not exist" cannot be confused with "I looked in the wrong file and found
 * nothing". Every failure returns a named status:
 *
 *   unsupported_type · malformed_id · type_mismatch · missing ·
 *   version_missing · withdrawn · corrupt · resolved
 *
 * @module humanities-kb/lib/hce/references
 */

import { readText, sha256 } from '../core/fsx.js'
import { layout } from '../core/paths.js'
import { OBJECT_TYPES, REF_TYPES } from './constants.js'
import { cardVersionExists, resolveBook, resolveCard, resolveChapter } from './adapters/knowledge.js'
import { resolveClaim, resolveObservation } from './adapters/epistemic.js'
import { resolveSchema } from './adapters/schema.js'
import { resolveGenealogyEdge } from './adapters/genealogy.js'
import { resolveLinguisticUnit } from './adapters/linguistics.js'

/** Normalize the stored shape of a reference; unknown extra keys are kept. */
export function normalizeReference(input) {
  const source = input !== null && typeof input === 'object' ? input : {}
  const normalized = {
    ref_type: String(source.ref_type ?? '').trim(),
    ref_id: String(source.ref_id ?? '').trim(),
    ref_version: source.ref_version === undefined || source.ref_version === null || source.ref_version === ''
      ? null
      : String(source.ref_version).trim(),
  }
  if (source.role !== undefined && source.role !== null) normalized.role = String(source.role)
  if (source.ref_revision !== undefined && source.ref_revision !== null) normalized.ref_revision = String(source.ref_revision)
  return normalized
}

/** Stable cache/group key for a reference. */
export function referenceKey(ref) {
  const value = normalizeReference(ref)
  return `${value.ref_type}:${value.ref_id}:${value.ref_version ?? '-'}`
}

/** Find a ref type whose id pattern matches, used for mismatch diagnostics. */
function matchingType(refId) {
  return Object.keys(REF_TYPES).find(type => REF_TYPES[type].pattern.test(refId)) ?? null
}

/**
 * Resolve a reference that the caller declared as "pending in this transaction".
 *
 * Phase 1 has no multi-object transaction. RCA needs to validate a candidate
 * relation against a Claim it has drafted but must not save during a dry run, so
 * a context-only pending map is consulted before the filesystem. Nothing is
 * written; the resolved target is explicitly marked `pending`.
 */
function pendingTarget(context, ref) {
  const pending = context?.pendingObjects
  if (!(pending instanceof Map)) return null
  const entry = pending.get(`${ref.ref_type}:${ref.ref_id}`) ?? pending.get(ref.ref_id)
  if (entry === undefined || entry === null) return null
  const record = entry.record ?? entry
  return {
    ok: true,
    exists: true,
    status: 'resolved',
    ref,
    target: {
      ...(record.claim_id === undefined ? {} : { claim_id: record.claim_id }),
      ...(record.observation_id === undefined ? {} : { observation_id: record.observation_id }),
      record,
      pending: true,
    },
    revision: null,
    warnings: [],
    errors: [],
  }
}

function failure(status, ref, message, extra = {}) {
  return {
    ok: false,
    exists: status === 'withdrawn' || status === 'version_missing',
    status,
    ref,
    target: null,
    revision: null,
    warnings: [],
    errors: message === null ? [] : [message],
    ...extra,
  }
}

async function resolveStored(context, ref, route) {
  const definition = OBJECT_TYPES[route.object_type]
  const snapshot = ref.ref_version !== null
  const file = snapshot
    ? layout(context.root).hceSnapshot(definition.dir, ref.ref_id, ref.ref_version)
    : layout(context.root).hceRecord(definition.dir, ref.ref_id)
  const text = await readText(file)
  if (text === undefined) {
    return snapshot
      ? failure('version_missing', ref, `引用对象 ${ref.ref_id} 没有版本 ${ref.ref_version}`)
      : failure('missing', ref, `引用的 HCE 对象不存在：${ref.ref_id}`)
  }
  let record
  try {
    record = JSON.parse(text)
  } catch {
    return failure('corrupt', ref, `引用的 HCE 记录无法解析：${ref.ref_id}`)
  }
  if (record.lifecycle_status === 'withdrawn') {
    return {
      ok: false,
      exists: true,
      status: 'withdrawn',
      ref,
      target: { object_id: record.object_id, object_type: record.object_type, title: record.title ?? null },
      revision: sha256(text),
      warnings: [`引用的对象已撤回，不能作为有效节点：${ref.ref_id}`],
      errors: [],
    }
  }
  return {
    ok: true,
    exists: true,
    status: 'resolved',
    ref,
    target: { object_id: record.object_id, object_type: record.object_type, title: record.title ?? null, lifecycle_status: record.lifecycle_status },
    revision: sha256(text),
    warnings: [],
    errors: [],
  }
}

/**
 * Resolve one typed reference against the live knowledge base.
 * @param {object} input reference (`ref_type`, `ref_id`, optional `ref_version`, `ref_revision`).
 * @param {object} context `{ root }`.
 */
export async function resolveHceReference(input, context = {}) {
  const ref = normalizeReference(input)
  if (ref.ref_type === '') return failure('unsupported_type', ref, '引用缺少 ref_type')
  const route = REF_TYPES[ref.ref_type]
  if (route === undefined) {
    return failure('unsupported_type', ref, `未知的 ref_type：${ref.ref_type}（允许：${Object.keys(REF_TYPES).join(', ')}）`)
  }
  if (ref.ref_id === '') return failure('malformed_id', ref, `引用 ${ref.ref_type} 缺少 ref_id`)
  if (!route.pattern.test(ref.ref_id)) {
    const actual = matchingType(ref.ref_id)
    if (actual !== null) {
      return failure('type_mismatch', ref, `ref_type=${ref.ref_type} 与目标 ${ref.ref_id} 的实际类型 ${actual} 不匹配`, { actual_type: actual })
    }
    return failure('malformed_id', ref, `ref_id 格式不合法：${ref.ref_id}（${ref.ref_type}）`)
  }
  if (context.root === undefined || context.root === null) return failure('missing', ref, '解析引用需要知识库 root')

  const pending = pendingTarget(context, ref)
  if (pending !== null) return pending

  let resolved
  if (route.module === 'hce') {
    resolved = await resolveStored(context, ref, route)
  } else if (ref.ref_type === 'knowledge_card') {
    if (ref.ref_version !== null && !(await cardVersionExists(context.root, ref.ref_id, ref.ref_version))) {
      resolved = failure('version_missing', ref, `知识卡 ${ref.ref_id} 没有版本 ${ref.ref_version}`)
    } else {
      resolved = await resolveCard(context, ref.ref_id)
    }
  } else if (ref.ref_type === 'book') {
    resolved = await resolveBook(context, ref.ref_id)
  } else if (ref.ref_type === 'chapter') {
    resolved = await resolveChapter(context, ref.ref_id)
  } else if (ref.ref_type === 'epistemic_claim') {
    resolved = await resolveClaim(context, ref.ref_id)
  } else if (ref.ref_type === 'epistemic_observation') {
    resolved = await resolveObservation(context, ref.ref_id)
  } else if (ref.ref_type === 'ideational_schema') {
    resolved = await resolveSchema(context, ref.ref_id)
  } else if (ref.ref_type === 'genealogy_edge') {
    resolved = await resolveGenealogyEdge(context, ref.ref_id)
  } else if (ref.ref_type === 'linguistic_unit') {
    resolved = await resolveLinguisticUnit(context, ref.ref_id)
  } else {
    resolved = failure('unsupported_type', ref, `未实现的 ref_type：${ref.ref_type}`)
  }

  // Adapter results use the same status vocabulary; missing targets become a
  // named failure here so callers never see `undefined` and call it "no result".
  if (resolved.status === 'resolved') {
    const warnings = [...(resolved.warnings ?? [])]
    if (ref.ref_revision !== undefined && resolved.revision !== null && ref.ref_revision !== resolved.revision) {
      warnings.push(`source_revision_changed: ${ref.ref_id} 的来源内容已变化（记录 ${String(ref.ref_revision).slice(0, 12)}… 当前 ${String(resolved.revision).slice(0, 12)}…），依赖对象需重新评估`)
    }
    return {
      ok: true,
      exists: true,
      status: 'resolved',
      ref,
      target: resolved.target,
      revision: resolved.revision,
      warnings,
      errors: [],
    }
  }
  const status = resolved.status === 'resolved' ? 'resolved' : (resolved.status ?? 'missing')
  const messages = {
    missing: `引用的对象不存在：${ref.ref_type}:${ref.ref_id}`,
    corrupt: `引用的记录无法解析：${ref.ref_type}:${ref.ref_id}`,
    withdrawn: `引用的对象已撤回：${ref.ref_type}:${ref.ref_id}`,
  }
  return {
    ok: false,
    exists: resolved.status === 'withdrawn',
    status,
    ref,
    target: null,
    revision: null,
    warnings: resolved.status === 'withdrawn' ? [messages.withdrawn] : [],
    errors: status === 'withdrawn' ? [] : [messages[status] ?? `无法解析引用：${ref.ref_id}`],
  }
}

/** Resolve many references; returns one result per input in the same order. */
export async function resolveRefs(refs, context) {
  const out = []
  for (const ref of Array.isArray(refs) ? refs : []) out.push(await resolveHceReference(ref, context))
  return out
}

/**
 * Resolver bound to one context.
 * The indirection exists so validation code can take a resolver and tests can
 * supply a fake without importing every adapter.
 */
export function createResolver(context) {
  return ref => resolveHceReference(ref, context)
}
