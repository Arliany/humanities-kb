/**
 * PCD read-only source collection with coverage manifest.
 *
 * @module humanities-kb/lib/hce/pcd/source-collector
 */

import { listHceObjects } from '../store.js'
import { listClaims } from '../../epistemic/store.js'
import { PCD_CODES } from './constants.js'

function refKey(ref) { return `${ref?.ref_type}:${ref?.ref_id}` }
function booksOf(object) {
  const books = new Set()
  for (const evidence of object.evidence_refs ?? []) {
    const book = evidence.locator?.book_id
    if (book !== undefined && book !== null) books.add(String(book))
  }
  if (object.scope?.book_id !== undefined) books.add(String(object.scope.book_id))
  return books
}
function visible(object, scope) {
  if (object.lifecycle_status === 'withdrawn') return false
  if (object.validation?.status !== undefined && object.validation.status !== 'passed') return false
  if (scope.books.length === 0) return true
  const books = booksOf(object)
  if (books.size === 0) return scope.books.some(book => object.scope?.book_id === book)
  return [...books].every(book => scope.books.includes(book))
}

export async function collectPcdSources(context, resolved) {
  const errors = []
  const warnings = []
  const scope = resolved.scope
  const sources = []
  const types = { relation: 'relations', structure: 'structures', mechanism: 'mechanisms', theory: 'theories', lens: 'lenses', framework: 'frameworks' }
  if (scope.include_types.includes('claims')) {
    const claims = await listClaims(context.root)
    for (const claim of claims) {
      if (scope.claims.length > 0 && !scope.claims.some(ref => ref.ref_id === claim.claim_id)) continue
      sources.push({
        ref: { ref_type: 'epistemic_claim', ref_id: claim.claim_id },
        object_type: 'epistemic_claim',
        object_version: claim.version ?? 1,
        lifecycle_status: 'active',
        validation_status: claim.epistemic_status ?? null,
        books: [],
        claims: [claim.claim_id],
        evidence_refs: claim.evidence_links ?? [],
        source_refs: [],
        title: claim.claim_text,
        gap_fields: null,
      })
      if (sources.length >= resolved.limits.max_sources) break
    }
  }
  for (const [objectType, group] of Object.entries(types)) {
    if (!scope.include_types.includes(group)) continue
    const objects = await listHceObjects(context.root, objectType)
    for (const object of objects) {
      if (!visible(object, scope)) continue
      if (group === 'relations') {
        const concepts = new Set(scope.concepts.map(ref => ref.ref_id))
        if (concepts.size > 0 && !(object.data?.participants ?? []).some(participant => concepts.has(participant.ref?.ref_id))) continue
      }
      if (group === 'claims' && scope.claims.length > 0 && !scope.claims.some(ref => ref.ref_id === object.object_id)) continue
      if (['theories', 'lenses', 'frameworks', 'mechanisms', 'structures'].includes(group)) {
        const explicit = scope[group] ?? []
        if (explicit.length > 0 && !explicit.some(ref => ref.ref_id === object.object_id)) continue
        if (explicit.length === 0 && scope.books.length === 0) continue
      }
      sources.push({
        ref: { ref_type: `hce_${objectType === 'relation' ? 'relation' : objectType}`, ref_id: object.object_id },
        object_type: objectType,
        object_version: object.object_version,
        lifecycle_status: object.lifecycle_status,
        validation_status: object.validation?.status ?? null,
        books: [...booksOf(object)],
        claims: objectType === 'relation' ? (object.claim_refs ?? []).map(ref => ref.ref_id) : objectType === 'epistemic_claim' ? [object.object_id] : (object.claim_refs ?? []).map(ref => ref.ref_id),
        evidence_refs: object.evidence_refs ?? [],
        source_refs: object.source_refs ?? [],
        title: object.title,
        gap_fields: objectType === 'theory' ? { internal_debates: object.data?.internal_debates, external_criticisms: object.data?.external_criticisms, known_limits: object.data?.known_limits, scope_conditions: object.data?.scope_conditions }
          : objectType === 'framework' ? { open_questions: object.data?.open_questions, coverage_gaps: object.data?.coverage_gaps, unresolved_disagreements: object.data?.unresolved_disagreements, explanatory_limits: object.data?.explanatory_limits }
            : objectType === 'structure' ? { gaps: object.data?.gaps, alternative_explanations: object.data?.alternative_explanations }
              : objectType === 'mechanism' ? { alternative_mechanisms: object.data?.alternative_mechanisms, gaps: object.data?.gaps }
                : null,
      })
      if (sources.length >= resolved.limits.max_sources) break
    }
    if (sources.length >= resolved.limits.max_sources) break
  }
  if (sources.length === 0) errors.push({ code: PCD_CODES.SOURCE_EMPTY, message: '授权范围内没有可验证来源；不能创建研究缺口' })
  const includedBooks = [...new Set(sources.flatMap(source => source.books))]
  const evidenceCount = sources.reduce((sum, source) => sum + (source.evidence_refs?.length ?? 0), 0)
  const coverage = {
    method: 'explicit-locator + store scan + evidence locator filter',
    scope_books_allowed: scope.books,
    books_included: includedBooks,
    books_excluded: scope.books.filter(book => !includedBooks.includes(book)),
    chapters_included: scope.chapters.map(ref => ref.ref_id),
    source_count: sources.length,
    evidence_count: evidenceCount,
    source_versions: Object.fromEntries(sources.map(source => [refKey(source.ref), source.object_version])),
    excluded: [],
    warnings,
  }
  return { ok: errors.length === 0, sources, coverage, errors, warnings }
}
