/**
 * PCD scope resolution.
 *
 * @module humanities-kb/lib/hce/pcd/scope
 */

import { resolveHceReference } from '../references.js'
import { readCardFile } from '../../knowledge/store.js'
import { findCardFile } from '../adapters/knowledge.js'
import { getLearningIntentSnapshot } from '../focus.js'
import { DEFAULT_LIMITS, DEFAULT_POLICY, HARD_LIMITS, PCD_CODES } from './constants.js'

const REF_GROUPS = {
  books: 'book', chapters: 'chapter', cards: 'knowledge_card', concepts: 'hce_concept',
  claims: 'epistemic_claim', schemas: 'ideational_schema', theories: 'hce_theory',
  lenses: 'hce_lens', mechanisms: 'hce_mechanism', structures: 'hce_structure', frameworks: 'hce_framework',
}

function asRef(value, type) {
  if (typeof value === 'string') return { ref_type: type, ref_id: value }
  if (value !== null && typeof value === 'object' && typeof value.ref_id === 'string') return { ref_type: value.ref_type ?? type, ref_id: value.ref_id }
  return null
}

function limit(limits, key, errors) {
  const value = limits?.[key]
  if (value === undefined) return DEFAULT_LIMITS[key]
  const n = Number(value)
  if (!Number.isSafeInteger(n) || n < 1) { errors.push({ code: PCD_CODES.LIMIT_EXCEEDED, message: `limits.${key} 必须是正整数` }); return DEFAULT_LIMITS[key] }
  return Math.min(n, HARD_LIMITS[key])
}

export async function resolvePcdScope(context, request) {
  const errors = []
  const warnings = []
  if (request === null || typeof request !== 'object') return { ok: false, errors: [{ code: PCD_CODES.SCOPE_EMPTY, message: 'request 必须是对象' }], warnings }
  const limits = Object.fromEntries(Object.keys(DEFAULT_LIMITS).map(key => [key, limit(request.limits, key, errors)]))
  const policy = { ...DEFAULT_POLICY, ...(request.policy ?? {}) }
  const raw = request.scope ?? {}
  const scope = {
    books: [...(raw.books ?? raw.book_ids ?? [])].map(String),
    chapters: [], cards: [], concepts: [], claims: [], schemas: [], theories: [], lenses: [], mechanisms: [], structures: [], frameworks: [],
    allow_cross_book: raw.allow_cross_book === true || policy.allow_cross_book === true,
    include_types: [...(raw.include_types ?? ['relations', 'claims', 'structures', 'mechanisms', 'theories', 'lenses', 'frameworks'])].map(String),
    discipline_filter: [...(raw.discipline_filter ?? [])].map(String),
  }
  for (const [group, type] of Object.entries(REF_GROUPS)) {
    if (group === 'books') continue
    for (const value of raw[group] ?? []) {
      const ref = asRef(value, type)
      if (ref === null || ref.ref_type !== type) { errors.push({ code: PCD_CODES.REFERENCE_UNRESOLVED, message: `${group} 引用格式不合法` }); continue }
      const result = await resolveHceReference(ref, context)
      if (!result.ok) { errors.push({ code: PCD_CODES.REFERENCE_UNRESOLVED, message: `${group} 无法解析：${ref.ref_id}` }); continue }
      scope[group].push(ref)
      if (group === 'chapters') scope.books.push(String(ref.ref_id).replace(/_ch\d{4}$/, ''))
    }
  }
  for (const ref of scope.cards) {
    const file = await findCardFile(context.root, ref.ref_id)
    const card = file === undefined ? undefined : await readCardFile(file)
    for (const book of card?.meta?.book_ids ?? []) scope.books.push(String(book))
  }
  scope.books = [...new Set(scope.books)]
  if (scope.books.length > 1 && !scope.allow_cross_book) errors.push({ code: PCD_CODES.SCOPE_TOO_LARGE, message: `范围涉及 ${scope.books.length} 本书，未授权跨书` })
  const locatorKeys = ['books', 'chapters', 'cards', 'concepts', 'claims', 'schemas', 'theories', 'lenses', 'mechanisms', 'structures', 'frameworks']
  const locators = locatorKeys.reduce((sum, key) => sum + scope[key].length, 0)
  if (locators === 0) errors.push({ code: PCD_CODES.SCOPE_EMPTY, message: 'PCD 需要至少一个显式 locator；query-only 不触发全库缺口检测' })
  if (locators > limits.max_sources) errors.push({ code: PCD_CODES.SCOPE_TOO_LARGE, message: `locator ${locators} 超过 max_sources` })
  if (scope.include_types.includes('phase4') && policy.allow_phase4_unverified_context !== true) {
    errors.push({ code: PCD_CODES.SOURCE_UNVERIFIED, message: 'Phase 4 产物默认不得作为正式 Gap 来源；如仅作 unverified_context 必须显式允许' })
  }
  let snapshot = null
  if (request.focus_snapshot_ref !== undefined && request.focus_snapshot_ref !== null) {
    const id = typeof request.focus_snapshot_ref === 'string' ? request.focus_snapshot_ref : request.focus_snapshot_ref.ref_id
    snapshot = await getLearningIntentSnapshot(context.root, id)
    if (snapshot === undefined) errors.push({ code: PCD_CODES.REFERENCE_UNRESOLVED, message: `focus_snapshot_ref 无法解析：${id}` })
  }
  return { ok: errors.length === 0, protocol_version: 'pcd/1.0.0', scope, limits, policy, focus_snapshot: snapshot, errors, warnings }
}
