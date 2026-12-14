/**
 * ETSD relation eligibility.
 *
 * A relation enters the graph only when its lifecycle/validation/references are
 * sound and its material lineage is inside the authorized scope. Everything else
 * is excluded with a named reason for the run manifest.
 *
 * @module humanities-kb/lib/hce/etsd/eligibility
 */

import { resolveHceReference } from '../references.js'
import { getHceObject } from '../store.js'
import { layout } from '../../core/paths.js'
import { readJson } from '../../core/fsx.js'
import { lineageOfCard, lineageOfClaim } from '../rca/scope-filter.js'
import { ETSD_CODES } from './constants.js'

async function conceptLineage(context, conceptId, cache) {
  if (cache.has(conceptId)) return cache.get(conceptId)
  const concept = await getHceObject(context.root, 'concept', conceptId)
  const books = new Set()
  const chapters = new Set()
  for (const ref of concept?.data?.source_card_refs ?? []) {
    if (ref.ref_type !== 'knowledge_card') continue
    const lineage = await lineageOfCard(context.root, ref.ref_id)
    for (const book of lineage.book_ids) books.add(book)
    for (const chapter of lineage.chapter_ids) chapters.add(chapter)
  }
  const result = { book_ids: [...books], chapter_ids: [...chapters], resolved: books.size > 0 || chapters.size > 0 }
  cache.set(conceptId, result)
  return result
}

async function claimRecords(context, relation) {
  const out = []
  const ids = new Set([
    ...(relation.claim_refs ?? []).map(ref => ref.ref_id),
    ...(relation.data?.claim_id ? [relation.data.claim_id] : []),
  ].filter(Boolean))
  for (const id of ids) {
    const claim = await readJson(layout(context.root).epistemicClaim(id)).catch(() => undefined)
    if (claim !== undefined) out.push(claim)
  }
  return out
}

/**
 * Check one stored relation.
 * @returns {Promise<{eligible: boolean, reasons: string[], books: string[], chapters: string[], claims: object[]}>}
 */
export async function checkRelationEligibility(context, relation, scopeFilter, policy = {}, cache = new Map(), options = {}) {
  const reasons = []
  if (relation.lifecycle_status === 'withdrawn') reasons.push('lifecycle_withdrawn')
  if (relation.lifecycle_status === 'candidate' && policy.allow_candidate_relations !== true) reasons.push('candidate_not_allowed')
  if (relation.lifecycle_status === 'under_review' && policy.allow_under_review_relations !== true) reasons.push('under_review_not_allowed')
  if (relation.lifecycle_status === 'published' && policy.allow_published_relations !== true) reasons.push('published_not_allowed')
  if (relation.validation?.status === 'failed') reasons.push('validation_failed')
  if (!['passed', 'passed_with_warnings'].includes(relation.validation?.status)) reasons.push('validation_not_passed')

  const books = new Set()
  const chapters = new Set()
  for (const participant of relation.data?.participants ?? []) {
    const resolved = await resolveHceReference(participant.ref, context)
    if (!resolved.ok) {
      reasons.push(`participant_unresolved:${participant.ref?.ref_id}`)
      continue
    }
    if (participant.ref.ref_type === 'hce_concept') {
      const lineage = await conceptLineage(context, participant.ref.ref_id, cache)
      for (const book of lineage.book_ids) books.add(book)
      for (const chapter of lineage.chapter_ids) chapters.add(chapter)
    }
  }
  for (const claim of await claimRecords(context, relation)) {
    for (const link of [...(claim.evidence_links ?? []), ...(claim.counterevidence_links ?? [])]) {
      if (link?.book_id) books.add(link.book_id)
      if (link?.chapter_id) chapters.add(link.chapter_id)
    }
  }
  for (const ref of relation.source_refs ?? []) {
    if (ref.ref_type === 'book') books.add(ref.ref_id)
    if (ref.ref_type === 'chapter') chapters.add(ref.ref_id)
  }
  for (const entry of [...(relation.evidence_refs ?? []), ...(relation.data?.counterevidence_refs ?? [])]) {
    if (entry?.locator?.book_id) books.add(entry.locator.book_id)
    if (entry?.locator?.chapter_id) chapters.add(entry.locator.chapter_id)
    if (entry?.source_revision !== undefined && entry?.source_revision !== null) {
      const current = await resolveHceReference(entry.source, context)
      if (!current.ok || current.revision !== entry.source_revision) reasons.push(`source_revision_changed:${entry.source?.ref_id}`)
    }
  }
  // Every touched book must be allowed; one outside book is a scope leak.
  for (const book of books) if (!scopeFilter.allowsBook(book)) reasons.push(`scope_book_mismatch:${book}`)
  if (scopeFilter.constrainedByChapter) {
    // Conservative chapter scope: every chapter lineage must be authorized.
    if (chapters.size === 0 || ![...chapters].every(chapter => scopeFilter.allowsChapter(chapter))) reasons.push('scope_chapter_mismatch')
  }

  // Explicit locator groups are hard constraints, not hints. When more than one
  // group is present the relation must satisfy all of them.
  const participantKeys = new Set((relation.data?.participants ?? []).map(participant => `${participant.ref?.ref_type}:${participant.ref?.ref_id}`))
  if (scopeFilter.conceptKeys.size > 0 && scopeFilter.neighborhoodDepth === 0 && options.skipConceptLocator !== true) {
    if (![...participantKeys].some(key => scopeFilter.conceptKeys.has(key))) reasons.push('concept_scope_mismatch')
  }
  const relationClaimIds = new Set([
    ...(relation.claim_refs ?? []).map(ref => ref.ref_id),
    ...(relation.data?.claim_id ? [relation.data.claim_id] : []),
    ...(await claimRecords(context, relation)).map(claim => claim.claim_id),
  ])
  if (scopeFilter.claimKeys.size > 0) {
    if (![...relationClaimIds].some(id => scopeFilter.claimKeys.has(`epistemic_claim:${id}`))) reasons.push('claim_scope_mismatch')
  }
  if (scopeFilter.cardKeys.size > 0) {
    const cardRefs = new Set([
      ...(relation.source_refs ?? []).filter(ref => ref.ref_type === 'knowledge_card').map(ref => `${ref.ref_type}:${ref.ref_id}`),
      ...(relation.evidence_refs ?? []).map(entry => entry.source).filter(ref => ref?.ref_type === 'knowledge_card').map(ref => `${ref.ref_type}:${ref.ref_id}`),
    ])
    if (![...cardRefs].some(key => scopeFilter.cardKeys.has(key))) reasons.push('card_scope_mismatch')
  }
  if (scopeFilter.schemaKeys.size > 0) {
    const schemaRefs = new Set((relation.data?.linked_schema_refs ?? []).map(ref => `${ref.ref_type}:${ref.ref_id}`))
    if (![...schemaRefs].some(key => scopeFilter.schemaKeys.has(key))) reasons.push('schema_scope_mismatch')
  }
  if (books.size === 0 && scopeFilter.enforcesBookBoundary) reasons.push('scope_lineage_unresolved')
  if (reasons.length > 0) return { eligible: false, reasons, books: [...books], chapters: [...chapters], claims: await claimRecords(context, relation) }
  if (books.size > 1 && scopeFilter.allowCross !== true) reasons.push('cross_book_relation')
  return { eligible: reasons.length === 0, reasons, books: [...books], chapters: [...chapters], claims: await claimRecords(context, relation) }
}
