/**
 * RCA request scope resolution.
 *
 * A run must have a locatable, bounded scope before any model call. This module
 * turns ids / typed refs into a resolved scope, enforces the budget caps and
 * reads the immutable focus snapshot without touching the profiles behind it.
 *
 * @module humanities-kb/lib/hce/rca/scope
 */

import { HkbError } from '../../core/errors.js'
import { readCardFile } from '../../knowledge/store.js'
import { findCardFile } from '../adapters/knowledge.js'
import { resolveHceReference } from '../references.js'
import { getLearningIntentSnapshot } from '../focus.js'
import {
  DEFAULT_LIMITS,
  DEFAULT_POLICY,
  HARD_LIMITS,
  RCA_CODES,
} from './constants.js'

const SCOPE_REF_TYPES = Object.freeze({
  book: 'book',
  chapter: 'chapter',
  card: 'knowledge_card',
  concept: 'hce_concept',
  claim: 'epistemic_claim',
  schema: 'ideational_schema',
})

function rcaError(code, message, details = {}) {
  return { code, message, ...details }
}

function asRef(value, refType) {
  if (typeof value === 'string' && value.trim() !== '') return { ref_type: refType, ref_id: value.trim() }
  if (value !== null && typeof value === 'object' && typeof value.ref_id === 'string') {
    return {
      ref_type: typeof value.ref_type === 'string' && value.ref_type !== '' ? value.ref_type : refType,
      ref_id: value.ref_id,
      ...(value.ref_version === undefined ? {} : { ref_version: value.ref_version }),
    }
  }
  return null
}

function readLimit(limits, key, errors) {
  const requested = limits?.[key]
  if (requested === undefined || requested === null) return DEFAULT_LIMITS[key]
  const value = Number(requested)
  if (!Number.isSafeInteger(value) || value < 1) {
    errors.push(rcaError(RCA_CODES.SCOPE_TOO_LARGE, `limits.${key} 必须是正整数，收到 ${requested}`))
    return DEFAULT_LIMITS[key]
  }
  const cap = HARD_LIMITS[key]
  if (value > cap) {
    errors.push(rcaError(RCA_CODES.SCOPE_TOO_LARGE, `limits.${key}=${value} 超过硬上限 ${cap}，请缩小范围或分批运行`, { field: key, cap, requested: value }))
    return cap
  }
  return value
}

/**
 * Resolve and validate one RCA request scope.
 * @param {object} context `{ root, index }`.
 * @param {object} request RCA request.
 * @returns {Promise<object>} `{ ok, scope, limits, policy, focus_snapshot, errors, warnings }`.
 */
export async function resolveRcaScope(context, request) {
  const errors = []
  const warnings = []
  if (request === null || typeof request !== 'object') {
    return { ok: false, errors: [rcaError(RCA_CODES.SCOPE_EMPTY, 'RCA request 必须是对象')], warnings }
  }

  const limits = {}
  for (const key of Object.keys(DEFAULT_LIMITS)) limits[key] = readLimit(request.limits, key, errors)
  const policy = { ...DEFAULT_POLICY, ...(request.policy ?? {}) }
  const rawScope = request.scope !== null && typeof request.scope === 'object' ? request.scope : {}

  const resolved = {
    book_ids: [...(rawScope.book_ids ?? [])].map(String),
    chapter_refs: [],
    card_refs: [],
    concept_refs: [],
    claim_refs: [],
    schema_refs: [],
    lens_refs: [],
    allow_cross_book: rawScope.allow_cross_book === true || policy.allow_cross_book_synthesis === true,
    discipline_filter: [...(rawScope.discipline_filter ?? [])].map(String),
    time_or_context_filter: rawScope.time_or_context_filter ?? null,
    neighborhood_depth: Math.max(0, Math.min(3, Number(rawScope.neighborhood_depth ?? 0) || 0)),
    query: typeof request.query === 'string' ? request.query.trim() : '',
    query_authorized: rawScope.query_authorized === true,
  }
  const generationMode = String(request.generation_mode ?? 'within_scope')
  if (!['within_scope', 'within_book', 'within_chapter'].includes(generationMode)) {
    errors.push(rcaError(RCA_CODES.SCOPE_EMPTY, `未知的 generation_mode：${generationMode}`))
  }

  const resolvedBooks = new Set(resolved.book_ids)
  for (const bookId of resolved.book_ids) {
    if (!/^bk_[A-Za-z0-9]{6,32}$/.test(bookId)) {
      errors.push(rcaError(RCA_CODES.REFERENCE_UNRESOLVED, `book_id 格式不合法：${bookId}`))
      continue
    }
    const result = await resolveHceReference({ ref_type: 'book', ref_id: bookId }, context)
    if (!result.ok) errors.push(rcaError(RCA_CODES.REFERENCE_UNRESOLVED, result.errors.join('；'), { ref_type: 'book', ref_id: bookId }))
  }

  const refGroups = [
    ['chapter_refs', 'chapter'],
    ['card_refs', 'knowledge_card'],
    ['concept_refs', 'hce_concept'],
    ['claim_refs', 'epistemic_claim'],
    ['schema_refs', 'ideational_schema'],
  ]
  for (const [field, refType] of refGroups) {
    for (const value of rawScope[field] ?? []) {
      const ref = asRef(value, refType)
      if (ref === null) {
        errors.push(rcaError(RCA_CODES.REFERENCE_UNRESOLVED, `${field} 含无法识别的引用：${String(value)}`))
        continue
      }
      if (ref.ref_type !== refType) {
        errors.push(rcaError(RCA_CODES.REFERENCE_UNRESOLVED, `${field} 期望 ${refType}，收到 ${ref.ref_type}`, { ref }))
        continue
      }
      const result = await resolveHceReference(ref, context)
      if (!result.ok) {
        errors.push(rcaError(RCA_CODES.REFERENCE_UNRESOLVED, result.errors.join('；') || result.status, { ref }))
        continue
      }
      if (result.status === 'withdrawn') {
        errors.push(rcaError(RCA_CODES.REFERENCE_UNRESOLVED, `引用对象已撤回：${ref.ref_id}`, { ref }))
        continue
      }
      resolved[field].push(ref)
      if (refType === 'chapter') resolvedBooks.add(String(ref.ref_id).replace(/_ch\d{4}$/, ''))
    }
  }
  const lensRefs = []
  for (const value of request.lens_refs ?? []) {
    const ref = asRef(value, 'hce_lens')
    if (ref === null || ref.ref_type !== 'hce_lens') {
      errors.push(rcaError(RCA_CODES.REFERENCE_UNRESOLVED, `lens_refs 只能是 hce_lens 引用：${String(value)}`))
      continue
    }
    const result = await resolveHceReference(ref, context)
    if (!result.ok) errors.push(rcaError(RCA_CODES.REFERENCE_UNRESOLVED, result.errors.join('；'), { ref }))
    else lensRefs.push(ref)
  }
  resolved.lens_refs = lensRefs

  // Explicit cards may belong to books even when no book_id was named; cross-book
  // synthesis must be opt-in.
  for (const ref of resolved.card_refs) {
    const file = await findCardFile(context.root, ref.ref_id).catch(() => undefined)
    if (file === undefined) continue
    const card = await readCardFile(file).catch(() => undefined)
    for (const bookId of card?.meta?.book_ids ?? []) resolvedBooks.add(String(bookId))
  }

  const locatorCount = resolved.chapter_refs.length + resolved.card_refs.length + resolved.concept_refs.length
    + resolved.claim_refs.length + resolved.schema_refs.length + resolved.book_ids.length
  if (locatorCount === 0) {
    if (!(resolved.query !== '' && resolved.query_authorized)) {
      errors.push(rcaError(RCA_CODES.SCOPE_EMPTY, '缺少可定位范围：至少提供 book/chapter/card/concept/claim/schema，或 query + scope.query_authorized=true'))
    }
  }
  if (locatorCount > limits.max_sources) {
    errors.push(rcaError(RCA_CODES.SCOPE_TOO_LARGE, `范围引用 ${locatorCount} 超过 max_sources=${limits.max_sources}`, { locator_count: locatorCount, max_sources: limits.max_sources }))
  }
  if (resolvedBooks.size > 1 && !resolved.allow_cross_book) {
    errors.push(rcaError(RCA_CODES.SCOPE_TOO_LARGE, `范围涉及 ${resolvedBooks.size} 本书，但未允许跨书（allow_cross_book=false）`, { books: [...resolvedBooks] }))
  }
  if (resolved.allow_cross_book !== true && policy.allow_cross_book_synthesis === true) {
    warnings.push(rcaError(RCA_CODES.SCOPE_TOO_LARGE, 'policy.allow_cross_book_synthesis=true 但 scope.allow_cross_book 未开启；本 run 不跨书'))
  }

  // generation_mode is a hard data boundary, not a prompt hint.
  const modeBooks = [...resolvedBooks]
  const modeChapters = [...new Set(resolved.chapter_refs.map(ref => String(ref.ref_id)))]
  if (generationMode === 'within_book') {
    if (resolved.allow_cross_book === true) {
      errors.push(rcaError(RCA_CODES.SCOPE_TOO_LARGE, 'within_book 不允许同时开启跨书授权'))
    }
    if (modeBooks.length !== 1) {
      errors.push(rcaError(RCA_CODES.SCOPE_TOO_LARGE, `within_book 必须且只能涉及一本书，当前解析出 ${modeBooks.length} 本`, { books: modeBooks }))
    }
  }
  if (generationMode === 'within_chapter') {
    if (modeChapters.length === 0) {
      errors.push(rcaError(RCA_CODES.SCOPE_EMPTY, 'within_chapter 必须显式提供 chapter_refs'))
    }
    const chapterBooks = new Set(modeChapters.map(chapter => String(chapter).replace(/_ch\d{4}$/, '')))
    if (chapterBooks.size > 1 && resolved.allow_cross_book !== true) {
      errors.push(rcaError(RCA_CODES.SCOPE_TOO_LARGE, `within_chapter 涉及多本书但未开启跨书授权：${[...chapterBooks].join(', ')}`))
    }
    for (const bookId of chapterBooks) if (bookId !== '') modeBooks.push(bookId)
  }
  resolved.mode_scope = {
    books: [...new Set(modeBooks)],
    chapters: modeChapters,
    mode: generationMode,
  }

  let focusSnapshot = null
  if (request.focus_snapshot_ref !== undefined && request.focus_snapshot_ref !== null) {
    const snapshotId = typeof request.focus_snapshot_ref === 'string'
      ? request.focus_snapshot_ref
      : request.focus_snapshot_ref.ref_id
    focusSnapshot = snapshotId === undefined ? undefined : await getLearningIntentSnapshot(context.root, snapshotId)
    if (focusSnapshot === undefined) {
      errors.push(rcaError(RCA_CODES.REFERENCE_UNRESOLVED, `focus_snapshot_ref 无法解析：${String(snapshotId)}`))
    }
  }

  return {
    ok: errors.length === 0,
    scope: { ...resolved, books: [...resolvedBooks] },
    limits,
    policy,
    focus_snapshot: focusSnapshot,
    generation_mode: generationMode,
    errors,
    warnings,
  }
}

/** True when a request can proceed to a model call. */
export function scopeReady(resolved) {
  return resolved?.ok === true
}

/** Throw a structured error for API callers that want fail-fast behaviour. */
export function assertScopeReady(resolved) {
  if (!scopeReady(resolved)) {
    throw new HkbError(RCA_CODES.SCOPE_EMPTY, 'RCA 范围未通过校验', { problems: resolved?.errors ?? [] })
  }
  return resolved
}
