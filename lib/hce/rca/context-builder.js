/**
 * RCA evidence-context builder.
 *
 * Search scores only choose which material to read first. The evidence itself is
 * re-read from the authoritative card / chapter / claim record, so a candidate
 * can never cite an index snippet as proof. Every snippet gets a stable
 * `snippet_key`; models may only cite those keys, never invent a page or anchor.
 *
 * @module humanities-kb/lib/hce/rca/context-builder
 */

import { readJson, sha256 } from '../../core/fsx.js'
import { layout } from '../../core/paths.js'
import { shortHash } from '../../core/ids.js'
import { readCardFile } from '../../knowledge/store.js'
import { readChapterText } from '../../ingest/import.js'
import { searchKnowledge } from '../../search/hybrid.js'
import { parseLinguisticAnnotations } from '../../linguistics/annotation.js'
import { findCardFile } from '../adapters/knowledge.js'
import { loadClaim } from '../adapters/epistemic.js'
import { listHceObjects, getHceObject } from '../store.js'
import { resolveHceReference } from '../references.js'
import { createScopeFilter, filterSearchHit, lineageOfCard, lineageOfClaim } from './scope-filter.js'

/** Deterministic snippet key for a source (and ordinal within that source). */
export function rcaSnippetKey(ref, ordinal = 0) {
  const type = typeof ref === 'string' ? ref : `${ref?.ref_type ?? 'unknown'}:${ref?.ref_id ?? ''}`
  return `src_${shortHash(`${type}::${ordinal}`, 10)}`
}

function trimExcerpt(text, limit = 4000) {
  const value = String(text ?? '').replace(/\r\n/g, '\n').trim()
  return value.length <= limit ? value : `${value.slice(0, limit)}\n…（截断）`
}

function locatorOf(evidence) {
  if (evidence === null || typeof evidence !== 'object') return null
  return {
    book_id: evidence.book_id ?? null,
    chapter_id: evidence.chapter_id ?? null,
    pdf_page: evidence.pdf_page ?? null,
    printed_page: evidence.printed_page === undefined ? null : evidence.printed_page,
    edition: evidence.edition ?? null,
    anchor_snippet: evidence.anchor_snippet ?? null,
  }
}

function addSnippet(collection, snippet) {
  const key = snippet.snippet_key
  if (collection.byKey.has(key)) return
  collection.byKey.set(key, snippet)
  collection.snippets.push(snippet)
}

async function addCardSnippets(context, collection, ref, filter) {
  const file = await findCardFile(context.root, ref.ref_id)
  if (file === undefined) return { added: 0, warning: `知识卡不存在：${ref.ref_id}` }
  const card = await readCardFile(file)
  if (card === undefined) return { added: 0, warning: `知识卡无法读取：${ref.ref_id}` }
  const lineage = await lineageOfCard(context.root, ref.ref_id)
  if (filter !== undefined && filter !== null && !filter.allowsCard(lineage)) {
    return { added: 0, excluded: 'scope_excluded', lineage }
  }
  const firstEvidence = (card.meta?.evidence ?? [])[0]
  const text = trimExcerpt(card.body ?? '')
  const units = parseLinguisticAnnotations(text).units ?? []
  addSnippet(collection, {
    snippet_key: rcaSnippetKey(ref),
    source_ref: { ref_type: 'knowledge_card', ref_id: ref.ref_id, ref_version: ref.ref_version ?? null },
    locator: locatorOf(firstEvidence),
    text_anchor: firstEvidence?.anchor_snippet ?? text.slice(0, 80),
    excerpt: text,
    content_hash: sha256(`${card.meta?.id ?? ref.ref_id}\n${card.body ?? ''}`),
    extraction_context: 'knowledge_card',
    evidence_role: 'supports',
    meta: { title: card.meta?.title ?? null, type: card.meta?.type ?? null, linguistic_unit_count: units.length },
  })
  return { added: 1, warning: null, linguistic_units: units.length }
}

async function addClaimSnippets(context, collection, ref, filter) {
  const claim = await loadClaim(context, ref.ref_id)
  if (claim === undefined) return { added: 0, warning: `Claim 不存在：${ref.ref_id}` }
  if (filter !== undefined && filter !== null) {
    const lineage = await lineageOfClaim(context, ref.ref_id)
    if (!filter.allowsClaim(lineage)) return { added: 0, excluded: 'scope_excluded', lineage }
  }
  const firstEvidence = (claim.evidence_links ?? [])[0]
  addSnippet(collection, {
    snippet_key: rcaSnippetKey(ref),
    source_ref: { ref_type: 'epistemic_claim', ref_id: ref.ref_id, ref_version: null },
    locator: locatorOf(firstEvidence),
    text_anchor: firstEvidence?.anchor_snippet ?? null,
    excerpt: trimExcerpt(claim.claim_text, 2000),
    content_hash: sha256(JSON.stringify(claim)),
    extraction_context: 'epistemic_claim',
    evidence_role: 'contextualizes',
    meta: {
      claim_type: claim.claim_type,
      epistemic_status: claim.epistemic_status,
      speaker_status: claim.speaker_status,
      modality: claim.modality,
      scope: claim.scope ?? null,
    },
  })
  return { added: 1, warning: null }
}

async function addConceptSnippets(context, collection, ref, filter) {
  const concept = await getHceObject(context.root, 'concept', ref.ref_id)
  if (concept === undefined) return { added: 0, warning: `HCE 概念不存在：${ref.ref_id}` }
  if (filter !== undefined && filter !== null && filter.mode !== 'within_scope') {
    const cards = (concept.data?.source_card_refs ?? []).filter(card => card.ref_type === 'knowledge_card')
    let linked = false
    for (const card of cards) {
      const lineage = await lineageOfCard(context.root, card.ref_id)
      if (filter.allowsCard(lineage)) { linked = true; break }
    }
    if (!linked) return { added: 0, excluded: 'scope_excluded' }
  }
  const data = concept.data ?? {}
  const excerpt = [
    `标签：${data.canonical_label ?? concept.title}`,
    `定义：${data.conceptual_definition ?? ''}`,
    `边界：${(data.conceptual_boundaries ?? []).join('；')}`,
    `功能：${(data.functions ?? []).join('；')}`,
    `范围：${(data.scope_conditions ?? []).join('；')}`,
  ].join('\n')
  addSnippet(collection, {
    snippet_key: rcaSnippetKey(ref),
    source_ref: { ref_type: 'hce_concept', ref_id: ref.ref_id, ref_version: null },
    locator: null,
    text_anchor: null,
    excerpt: trimExcerpt(excerpt),
    content_hash: sha256(JSON.stringify(concept)),
    extraction_context: 'hce_concept',
    evidence_role: 'defines',
    meta: { title: concept.title, lifecycle_status: concept.lifecycle_status },
  })
  return { added: 1, warning: null }
}

async function chapterPages(context, chapterId) {
  const bookId = String(chapterId).replace(/_ch\d{4}$/, '')
  const map = await readJson(layout(context.root).chapterMap(bookId)).catch(() => undefined)
  return (map?.chapters ?? []).find(chapter => chapter.chapter_id === chapterId) ?? null
}

async function addChapterSnippets(context, collection, ref, chunkChars, filter) {
  if (filter !== undefined && filter !== null && !filter.allowsChapter(ref.ref_id)) {
    return { added: 0, excluded: 'scope_excluded' }
  }
  const chapter = await chapterPages(context, ref.ref_id)
  const text = await readChapterText(context.root, ref.ref_id.replace(/_ch\d{4}$/, ''), ref.ref_id)
  if (text === undefined || String(text).trim() === '') return { added: 0, warning: `章节暂无正文：${ref.ref_id}` }
  const chunks = []
  const body = String(text)
  for (let start = 0, ordinal = 0; start < body.length; start += chunkChars, ordinal += 1) {
    chunks.push({ ordinal, text: body.slice(start, start + chunkChars) })
    if (chunks.length >= 3) break
  }
  for (const chunk of chunks) {
    addSnippet(collection, {
      snippet_key: rcaSnippetKey(ref, chunk.ordinal),
      source_ref: { ref_type: 'chapter', ref_id: ref.ref_id, ref_version: null },
      locator: {
        book_id: ref.ref_id.replace(/_ch\d{4}$/, ''),
        chapter_id: ref.ref_id,
        pdf_page: chapter?.pdf_pages?.[chunk.ordinal] ?? chapter?.pdf_pages?.[0] ?? null,
        printed_page: chapter?.printed_pages?.[chunk.ordinal] ?? null,
        edition: null,
        anchor_snippet: null,
      },
      text_anchor: chunk.text.slice(0, 80),
      excerpt: trimExcerpt(chunk.text, chunkChars),
      content_hash: sha256(chunk.text),
      extraction_context: 'chapter',
      evidence_role: 'supports',
      meta: { chapter_title: chapter?.title ?? null, ordinal: chunk.ordinal },
    })
  }
  return { added: chunks.length, warning: null }
}

async function addSchemaSnippets(context, collection, ref, filter) {
  if (filter !== undefined && filter !== null && filter.mode !== 'within_scope') return { added: 0, excluded: 'scope_excluded' }
  const structure = await readJson(layout(context.root).schemaFile(ref.ref_id)).catch(() => undefined)
  if (structure === undefined) return { added: 0, warning: `图式不存在：${ref.ref_id}` }
  const lines = [`图式：${structure.title ?? ref.ref_id}`, `问题：${structure.scope?.question ?? ''}`]
  for (const [layer, entries] of Object.entries(structure.layers ?? {})) {
    const texts = (entries ?? []).map(entry => entry.text).filter(Boolean)
    if (texts.length > 0) lines.push(`${layer}：${texts.join('；')}`)
  }
  addSnippet(collection, {
    snippet_key: rcaSnippetKey(ref),
    source_ref: { ref_type: 'ideational_schema', ref_id: ref.ref_id, ref_version: null },
    locator: null,
    text_anchor: null,
    excerpt: trimExcerpt(lines.join('\n'), 3000),
    content_hash: sha256(JSON.stringify(structure)),
    extraction_context: 'ideational_schema',
    evidence_role: 'contextualizes',
    meta: { title: structure.title ?? null, version: structure.version ?? null },
  })
  return { added: 1, warning: null }
}

async function addLensSnippets(context, collection, ref, filter) {
  if (filter !== undefined && filter !== null && filter.mode !== 'within_scope') return { added: 0, excluded: 'scope_excluded' }
  const lens = await getHceObject(context.root, 'lens', ref.ref_id)
  if (lens === undefined) return { added: 0, warning: `Lens 不存在：${ref.ref_id}` }
  const data = lens.data ?? {}
  addSnippet(collection, {
    snippet_key: rcaSnippetKey(ref),
    source_ref: { ref_type: 'hce_lens', ref_id: ref.ref_id, ref_version: null },
    locator: null,
    text_anchor: null,
    excerpt: trimExcerpt([
      `视角：${data.lens_name ?? lens.title}`,
      `问题：${(data.typical_questions ?? []).join('；')}`,
      `程序：${(data.analysis_procedure ?? []).join('；')}`,
      `盲点：${(data.known_blind_spots ?? []).join('；')}`,
    ].join('\n')),
    content_hash: sha256(JSON.stringify(lens)),
    extraction_context: 'hce_lens',
    evidence_role: 'contextualizes',
    meta: { lens_kind: data.lens_kind ?? null },
  })
  return { added: 1, warning: null }
}

async function addSearchSnippets(context, collection, resolved, filter) {
  if (resolved.query === '' || typeof context.index === 'undefined') {
    return { attempted: false, reason: resolved.query === '' ? 'no_query' : 'no_index', hits: 0, excluded: 0, unresolved: 0 }
  }
  let result
  try {
    result = await searchKnowledge(context, {
      query: resolved.query,
      limit: Math.min(8, resolved.limits.max_sources),
      ownerKinds: ['item', 'chapter'],
      useVector: context.allowVectorSearch === true,
    })
  } catch (error) {
    return { attempted: true, reason: String(error?.message ?? error), hits: 0, excluded: 0, unresolved: 0 }
  }
  let hits = 0
  let excluded = 0
  let unresolved = 0
  for (const hit of result.hits ?? []) {
    if (candidatesFull(collection, resolved.limits.max_sources)) break
    const gate = await filterSearchHit(context, hit, filter)
    if (gate.allowed !== true) {
      if (gate.reason === 'scope_unresolved') unresolved += 1
      else excluded += 1
      continue
    }
    if (hit.owner_kind === 'item') {
      const ref = { ref_type: 'knowledge_card', ref_id: hit.owner_id, ref_version: null }
      const added = await addCardSnippets(context, collection, ref, filter)
      if (added.added > 0) hits += 1
    } else if (hit.owner_kind === 'chapter') {
      const ref = { ref_type: 'chapter', ref_id: hit.owner_id, ref_version: null }
      const added = await addChapterSnippets(context, collection, ref, 2000, filter)
      if (added.added > 0) hits += 1
    }
  }
  return {
    attempted: true,
    reason: null,
    hits,
    excluded,
    unresolved,
    vector: result.vector ?? { available: false, reason: 'disabled' },
    coverage: result.vector?.available === true ? 'hybrid' : 'fulltext_only',
  }
}

function candidatesFull(collection, maxSources) {
  return collection.snippets.length >= maxSources
}

/**
 * Build the model-facing evidence context.
 * @param {object} context `{ root, index, config }`.
 * @param {object} resolved result of `resolveRcaScope`.
 * @param {object} [options] `{ chunkChars, useVector }`.
 */
export async function buildRcaContext(context, resolved, options = {}) {
  const collection = { snippets: [], byKey: new Map() }
  const warnings = []
  const errors = []
  const sourceStatus = []
  const maxSources = resolved.limits.max_sources
  const chunkChars = Math.max(500, Math.min(4000, options.chunkChars ?? 2000))
  const scope = resolved.scope

  const pushResult = (label, result) => {
    sourceStatus.push({ label, added: result.added ?? 0, excluded: result.excluded ?? null })
    if (result.excluded !== undefined && result.excluded !== null) excludedSources.push({ label, reason: result.excluded })
    if (result.warning !== undefined && result.warning !== null) warnings.push(result.warning)
  }
  const excludedSources = []
  const filter = createScopeFilter(resolved)

  for (const ref of scope.concept_refs) {
    if (candidatesFull(collection, maxSources)) { warnings.push('max_sources 已满，部分概念未纳入上下文'); break }
    pushResult(`concept:${ref.ref_id}`, await addConceptSnippets(context, collection, ref, filter))
  }
  for (const ref of scope.card_refs) {
    if (candidatesFull(collection, maxSources)) { warnings.push('max_sources 已满，部分卡片未纳入上下文'); break }
    pushResult(`card:${ref.ref_id}`, await addCardSnippets(context, collection, ref, filter))
  }
  for (const ref of scope.claim_refs) {
    if (candidatesFull(collection, maxSources)) { warnings.push('max_sources 已满，部分 Claim 未纳入上下文'); break }
    pushResult(`claim:${ref.ref_id}`, await addClaimSnippets(context, collection, ref, filter))
  }
  for (const ref of scope.chapter_refs) {
    if (candidatesFull(collection, maxSources)) { warnings.push('max_sources 已满，部分章节未纳入上下文'); break }
    pushResult(`chapter:${ref.ref_id}`, await addChapterSnippets(context, collection, ref, chunkChars, filter))
  }
  for (const ref of scope.schema_refs) {
    if (candidatesFull(collection, maxSources)) { warnings.push('max_sources 已满，部分图式未纳入上下文'); break }
    pushResult(`schema:${ref.ref_id}`, await addSchemaSnippets(context, collection, ref, filter))
  }
  for (const ref of scope.lens_refs) {
    if (candidatesFull(collection, maxSources)) { warnings.push('max_sources 已满，部分 Lens 未纳入上下文'); break }
    pushResult(`lens:${ref.ref_id}`, await addLensSnippets(context, collection, ref, filter))
  }

  // book-only scope must actually load the book's chapters, within budget.
  const bookExpansion = []
  for (const bookId of scope.book_ids ?? []) {
    if (!filter.allowsBook(bookId)) continue
    const map = await readJson(layout(context.root).chapterMap(bookId)).catch(() => undefined)
    const chapters = [...(map?.chapters ?? [])].sort((left, right) => Number(left.ordinal ?? 0) - Number(right.ordinal ?? 0))
    const included = []
    const omitted = []
    for (const chapter of chapters) {
      if (candidatesFull(collection, maxSources)) { omitted.push(chapter.chapter_id); continue }
      const result = await addChapterSnippets(context, collection, { ref_type: 'chapter', ref_id: chapter.chapter_id, ref_version: null }, chunkChars, filter)
      if (result.added > 0) included.push(chapter.chapter_id)
      else if (result.excluded === undefined) omitted.push(chapter.chapter_id)
    }
    bookExpansion.push({
      book_id: bookId,
      total_chapters: chapters.length,
      included_chapters: included,
      omitted_chapters: omitted,
      status: omitted.length > 0 ? 'truncated' : 'complete',
      next_cursor: omitted.length > 0 ? { book_id: bookId, chapter_id: omitted[0] } : null,
    })
    if (omitted.length > 0) {
      warnings.push(`书籍 ${bookId} 有 ${omitted.length} 个章节未纳入当前批次；请按 next_cursor 分批运行，不声称已覆盖全书`)
    }
  }

  let search = { attempted: false, reason: 'not_requested', hits: 0, excluded: 0, unresolved: 0 }
  if (scope.query !== '' && scope.query_authorized) {
    search = await addSearchSnippets(context, collection, {
      ...resolved,
      limits: resolved.limits,
      query: scope.query,
      query_authorized: scope.query_authorized,
    }, filter)
    if (search.reason !== null && search.reason !== undefined) warnings.push(`检索未完成：${search.reason}`)
    if ((search.excluded ?? 0) > 0) warnings.push(`检索命中 ${search.excluded} 条超出授权书籍范围，已排除`)
    if ((search.unresolved ?? 0) > 0) warnings.push(`检索命中 ${search.unresolved} 条无法解析来源 lineage，已排除`)
    if (search.coverage === 'fulltext_only') warnings.push('向量检索不可用或未授权：本次为全文检索覆盖，不声称多源语义验证')
  }

  // Existing endpoints and relations are context, never evidence.
  const concepts = await listHceObjects(context.root, 'concept')
  const endpoints = concepts.slice(0, maxSources * 2).map(concept => ({
    ref_type: 'hce_concept',
    ref_id: concept.object_id,
    label: concept.data?.canonical_label ?? concept.title,
    lifecycle_status: concept.lifecycle_status,
  }))
  for (const ref of scope.concept_refs) {
    if (!endpoints.some(entry => entry.ref_id === ref.ref_id)) {
      const concept = await getHceObject(context.root, 'concept', ref.ref_id)
      if (concept !== undefined) endpoints.unshift({ ref_type: 'hce_concept', ref_id: concept.object_id, label: concept.data?.canonical_label ?? concept.title, lifecycle_status: concept.lifecycle_status })
    }
  }
  const existingRelations = await listHceObjects(context.root, 'relation')
  const lensRefs = []
  for (const ref of scope.lens_refs) {
    const lens = await getHceObject(context.root, 'lens', ref.ref_id)
    if (lens !== undefined) lensRefs.push({ ref_type: 'hce_lens', ref_id: ref.ref_id, name: lens.data?.lens_name ?? lens.title })
  }

  // Budget cap: later snippets are dropped and reported rather than silently cut.
  const maxChars = Math.min(resolved.limits.max_context_chars, options.maxChars ?? resolved.limits.max_context_chars)
  let used = 0
  const kept = []
  let dropped = 0
  for (const snippet of collection.snippets) {
    const cost = snippet.excerpt.length + 200
    if (used + cost > maxChars) { dropped += 1; continue }
    kept.push(snippet)
    used += cost
  }
  if (dropped > 0) warnings.push(`上下文预算 ${maxChars} 字符：${dropped} 个片段未纳入，需缩小范围`)

  // Pin the source revision now; commit re-resolves it and refuses candidates
  // whose source changed after generation.
  for (const snippet of kept) {
    const resolvedRef = await resolveHceReference(snippet.source_ref, context)
    snippet.source_revision = resolvedRef.ok ? resolvedRef.revision : null
    snippet.source_status = resolvedRef.status
  }

  const booksIncluded = [...new Set(kept.flatMap(snippet => {
    if (snippet.source_ref.ref_type === 'chapter') return [String(snippet.source_ref.ref_id).replace(/_ch\d{4}$/, '')]
    if (snippet.locator?.book_id !== undefined && snippet.locator?.book_id !== null) return [snippet.locator.book_id]
    return []
  }))]
  const chaptersIncluded = [...new Set(kept.filter(snippet => snippet.source_ref.ref_type === 'chapter').map(snippet => snippet.source_ref.ref_id))]
  const coverage = {
    sources_requested: sourceStatus.length,
    sources_included: kept.length,
    snippets_dropped: dropped,
    retrieval: search.attempted === true ? (search.coverage ?? 'fulltext_only') : 'not_attempted',
    vector_available: search.vector?.available === true,
    degraded: search.attempted === true && search.vector?.available !== true,
    degraded_reason: search.vector?.reason ?? search.reason ?? null,
    search_hits: search.hits ?? 0,
    search_excluded: search.excluded ?? 0,
    search_unresolved: search.unresolved ?? 0,
    scope_mode: filter.mode,
    scope_books_allowed: [...filter.allowedBooks],
    scope_books_included: booksIncluded,
    scope_chapters_included: chaptersIncluded,
    scope_excluded_sources: excludedSources.slice(0, 50),
    book_expansion: bookExpansion,
    truncated: bookExpansion.some(entry => entry.status === 'truncated') || dropped > 0,
    batch_plan: bookExpansion.find(entry => entry.next_cursor !== null)?.next_cursor ?? null,
  }
  if (coverage.degraded) warnings.push(`检索覆盖降级：${coverage.degraded_reason ?? '向量不可用'}`)
  if (coverage.truncated) warnings.push('本批次覆盖不完整：book_expansion/dropped 已记录，需按 batch_plan 继续或缩小范围')

  return {
    ok: errors.length === 0,
    snippets: kept,
    snippets_by_key: Object.fromEntries(kept.map(snippet => [snippet.snippet_key, snippet])),
    endpoints,
    existing_relations: existingRelations,
    lenses: lensRefs,
    focus: resolved.focus_snapshot?.data?.resolved_focus ?? null,
    focus_snapshot_ref: resolved.focus_snapshot?.object_id ?? null,
    coverage,
    source_status: sourceStatus,
    errors,
    warnings,
  }
}

/** Resolve one snippet key back to its source, used when normalizing evidence. */
export function snippetByKey(rcaContext, key) {
  return rcaContext?.snippets_by_key?.[key] ?? null
}

/** Look up an endpoint label for prompts. */
export function endpointLabel(rcaContext, ref) {
  return rcaContext?.endpoints?.find(entry => entry.ref_id === ref?.ref_id && entry.ref_type === ref?.ref_type)?.label ?? null
}

/** Read one chapter text for evidence verification tests. */
export async function readChapterBody(root, bookId, chapterId) {
  return readChapterText(root, bookId, chapterId)
}

/** Resolve a source ref through the Phase 1 resolver (used for hash checks). */
export async function sourceRevision(context, ref) {
  const resolved = await resolveHceReference(ref, context)
  return resolved.ok ? resolved.revision : null
}
