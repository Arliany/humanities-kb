/**
 * Phase 4 scope resolution. Explicit locators only; no query-only whole-library
 * theory synthesis.
 *
 * @module humanities-kb/lib/hce/phase4/scope
 */

import { readCardFile } from '../../knowledge/store.js'
import { findCardFile } from '../adapters/knowledge.js'
import { resolveHceReference } from '../references.js'
import { getLearningIntentSnapshot } from '../focus.js'
import { resolveRcaScope } from '../rca/scope.js'
import { DEFAULT_LIMITS, DEFAULT_POLICY, HARD_LIMITS, PHASE4_CODES } from './constants.js'

const REF_GROUPS = {
  books: 'book',
  chapters: 'chapter',
  cards: 'knowledge_card',
  concepts: 'hce_concept',
  claims: 'epistemic_claim',
  schemas: 'ideational_schema',
  theories: 'hce_theory',
  lenses: 'hce_lens',
  mechanisms: 'hce_mechanism',
  structures: 'hce_structure',
  frameworks: 'hce_framework',
}

function issue(list, code, message, extra = {}) { list.push({ code, message, ...extra }) }

function asRef(value, refType) {
  if (typeof value === 'string') return { ref_type: refType, ref_id: value }
  if (value !== null && typeof value === 'object' && typeof value.ref_id === 'string') {
    return { ref_type: value.ref_type ?? refType, ref_id: value.ref_id }
  }
  return null
}

function readLimit(limits, key, errors) {
  const requested = limits?.[key]
  if (requested === undefined || requested === null) return DEFAULT_LIMITS[key]
  const value = Number(requested)
  if (!Number.isSafeInteger(value) || value < 1) { issue(errors, PHASE4_CODES.LIMIT_EXCEEDED, `limits.${key} 必须是正整数`); return DEFAULT_LIMITS[key] }
  if (value > HARD_LIMITS[key]) { issue(errors, PHASE4_CODES.LIMIT_EXCEEDED, `limits.${key} 超过硬上限 ${HARD_LIMITS[key]}`); return HARD_LIMITS[key] }
  return value
}

export async function resolvePhase4Scope(context, request) {
  const errors = []
  const warnings = []
  if (request === null || typeof request !== 'object') return { ok: false, errors: [{ code: PHASE4_CODES.SCOPE_EMPTY, message: 'request 必须是对象' }], warnings }
  const limits = {}
  for (const key of Object.keys(DEFAULT_LIMITS)) limits[key] = readLimit(request.limits, key, errors)
  const policy = { ...DEFAULT_POLICY, ...(request.policy ?? {}) }
  const researchQuestion = typeof request.research_question === 'string' ? request.research_question.trim() : ''
  if (request.research_question !== undefined && request.research_question !== null) {
    if (typeof request.research_question !== 'string' || researchQuestion.length < 4 || researchQuestion.length > 2000) {
      issue(errors, PHASE4_CODES.SCOPE_EMPTY, 'research_question 必须是 4–2000 字符的字符串')
    }
  }
  const rawScope = request.scope ?? {}
  const scope = {
    books: [...(rawScope.books ?? rawScope.book_ids ?? [])].map(String),
    chapters: [], cards: [], concepts: [], claims: [], schemas: [], theories: [], lenses: [], mechanisms: [], structures: [], frameworks: [],
    allow_cross_book: rawScope.allow_cross_book === true || policy.allow_cross_book === true,
    discipline_filter: [...(rawScope.discipline_filter ?? [])].map(String),
    exclusions: [...(rawScope.exclusions ?? [])].map(String),
  }
  const groups = {
    chapters: rawScope.chapters ?? rawScope.chapter_refs ?? [],
    cards: rawScope.cards ?? rawScope.card_refs ?? [],
    concepts: rawScope.concepts ?? rawScope.concept_refs ?? [],
    claims: rawScope.claims ?? rawScope.claim_refs ?? [],
    schemas: rawScope.schemas ?? rawScope.schema_refs ?? [],
    theories: rawScope.theories ?? rawScope.theory_refs ?? [],
    lenses: rawScope.lenses ?? rawScope.lens_refs ?? [],
    mechanisms: rawScope.mechanisms ?? rawScope.mechanism_refs ?? [],
    structures: rawScope.structures ?? rawScope.structure_refs ?? [],
    frameworks: rawScope.frameworks ?? rawScope.framework_refs ?? [],
  }
  const books = new Set(scope.books)
  for (const [group, refType] of Object.entries(REF_GROUPS)) {
    if (group === 'books') continue
    for (const value of groups[group] ?? []) {
      const ref = asRef(value, refType)
      if (ref === null || ref.ref_type !== refType) { issue(errors, PHASE4_CODES.REFERENCE_UNRESOLVED, `${group} 引用格式不合法：${String(value)}`); continue }
      const result = await resolveHceReference(ref, context)
      if (!result.ok) { issue(errors, PHASE4_CODES.REFERENCE_UNRESOLVED, result.errors.join('；') || result.status, { ref }); continue }
      if (result.status === 'withdrawn') { issue(errors, PHASE4_CODES.REFERENCE_UNRESOLVED, `${group} 引用已撤回：${ref.ref_id}`); continue }
      scope[group].push(ref)
      if (group === 'chapters') books.add(String(ref.ref_id).replace(/_ch\d{4}$/, ''))
    }
  }
  for (const bookId of scope.books) {
    const result = await resolveHceReference({ ref_type: 'book', ref_id: bookId }, context)
    if (!result.ok) issue(errors, PHASE4_CODES.REFERENCE_UNRESOLVED, `book 无法解析：${bookId}`)
  }
  for (const ref of scope.cards) {
    const file = await findCardFile(context.root, ref.ref_id)
    const card = file === undefined ? undefined : await readCardFile(file)
    for (const book of card?.meta?.book_ids ?? []) books.add(String(book))
  }
  scope.books = [...books]
  if (scope.books.length > 1 && scope.allow_cross_book !== true) {
    issue(errors, PHASE4_CODES.SCOPE_TOO_LARGE, `范围涉及 ${scope.books.length} 本书，未授权跨书`)
  }
  const locatorCount = Object.values(scope).filter(Array.isArray).reduce((sum, list) => sum + list.length, 0)
  if (locatorCount === 0) issue(errors, PHASE4_CODES.SCOPE_EMPTY, 'Phase 4 需要至少一个显式 locator；query-only 不触发全库理论综合')
  if (locatorCount > limits.max_sources) issue(errors, PHASE4_CODES.SCOPE_TOO_LARGE, `locator ${locatorCount} 超过 max_sources=${limits.max_sources}`)

  let focusSnapshot = null
  if (request.focus_snapshot_ref !== undefined && request.focus_snapshot_ref !== null) {
    const id = typeof request.focus_snapshot_ref === 'string' ? request.focus_snapshot_ref : request.focus_snapshot_ref.ref_id
    focusSnapshot = await getLearningIntentSnapshot(context.root, id)
    if (focusSnapshot === undefined) issue(errors, PHASE4_CODES.REFERENCE_UNRESOLVED, `focus_snapshot_ref 无法解析：${String(id)}`)
  }

  let rca = null
  const rcaScope = {}
  if (scope.books.length > 0) rcaScope.book_ids = scope.books
  if (scope.chapters.length > 0) rcaScope.chapter_refs = scope.chapters
  if (scope.cards.length > 0) rcaScope.card_refs = scope.cards
  if (scope.concepts.length > 0) rcaScope.concept_refs = scope.concepts
  if (scope.claims.length > 0) rcaScope.claim_refs = scope.claims
  if (scope.schemas.length > 0) rcaScope.schema_refs = scope.schemas
  if (Object.keys(rcaScope).length > 0) {
    rca = await resolveRcaScope(context, {
      scope: { ...rcaScope, allow_cross_book: scope.allow_cross_book, discipline_filter: scope.discipline_filter },
      generation_mode: request.generation_mode ?? 'within_scope',
      limits: {
        max_sources: Math.min(limits.max_sources, 100),
        max_relation_candidates: limits.max_bridges,
        max_model_calls: limits.max_model_calls,
        max_context_chars: limits.max_context_chars,
        batch_size: 30,
        model_timeout_ms: limits.model_timeout_ms,
      },
      policy: { allow_cross_book_synthesis: scope.allow_cross_book },
    })
    for (const error of rca.errors ?? []) issue(errors, error.code ?? PHASE4_CODES.SCOPE_EMPTY, error.message)
    for (const warning of rca.warnings ?? []) warnings.push(warning)
  }
  return {
    ok: errors.length === 0,
    protocol_version: 'phase4/1.0.0',
    scope,
    research_question: researchQuestion,
    limits,
    policy,
    focus_snapshot: focusSnapshot,
    rca,
    errors,
    warnings,
  }
}
