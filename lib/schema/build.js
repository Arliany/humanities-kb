/**
 * Build (or evolve) one integrated ideational schema.
 *
 * The tool does not invent scholarship: the caller supplies the layered analysis,
 * relations and disagreements. What this module adds is discipline — resolving the
 * material and card references against the library, running the ten quality
 * checks, and refusing to save a schema that is a graph without an explanation.
 *
 * @module humanities-kb/lib/schema/build
 */

import { CODES } from '../core/errors.js'
import { readJsonl } from '../core/fsx.js'
import { layout } from '../core/paths.js'
import { normalizeSchema, validateSchema, SCHEMA_STATUSES } from './model.js'
import { getSchema, saveSchema } from './store.js'
import { loadChapterMap } from '../ingest/import.js'
import { verifyEvidence } from '../knowledge/quality.js'

/**
 * Check the quoted snippets in a schema's key relations against the book text.
 *
 * A schema is the most synthesis-heavy artifact in the system, so it is also the
 * easiest place for a plausible-looking citation to hide. Every `anchor_snippet`
 * must exist in the chapter it names — the same rule knowledge cards follow.
 */
async function checkRelationEvidence(root, schema) {
  const findings = []
  const mapCache = new Map()
  const verify = async (evidence, where) => {
    const bookId = evidence?.book_id
    if (typeof bookId !== 'string' || bookId === '') return
    if (!mapCache.has(bookId)) mapCache.set(bookId, await loadChapterMap(root, bookId))
    const map = mapCache.get(bookId)
    if (map === undefined) return
    const result = await verifyEvidence(root, { ...evidence, chapter_id: evidence.chapter_id ?? '' }, map)
    if (result.status === 'snippet_missing') {
      findings.push({ dimension: 'traceability', message: `${where} 引文在本章正文中找不到：${String(evidence.anchor_snippet ?? '').slice(0, 40)}` })
    } else if (result.status === 'page_out_of_range') {
      findings.push({ dimension: 'traceability', message: `${where} ${result.detail}` })
    } else if (result.status === 'chapter_missing') {
      findings.push({ dimension: 'traceability', message: `${where} 章节不存在：${evidence.chapter_id ?? '(空)'}` })
    }
  }

  for (const [relationIndex, relation] of schema.key_relations.entries()) {
    for (const [evidenceIndex, evidence] of relation.evidence.entries()) {
      await verify(evidence, `key_relations[${relationIndex}].evidence[${evidenceIndex}]`)
    }
  }
  // Layer entries quote the book too, so they follow the same rule. Without this,
  // a layer could carry a plausible-looking passage that no chapter contains.
  for (const [layerId, entries] of Object.entries(schema.layers ?? {})) {
    for (const [entryIndex, entry] of (entries ?? []).entries()) {
      for (const [evidenceIndex, evidence] of (entry.evidence ?? []).entries()) {
        await verify(evidence, `layers.${layerId}[${entryIndex}].evidence[${evidenceIndex}]`)
      }
    }
  }
  return findings
}

/**
 * Build or update a schema.
 * @param {object} context `{ root, index }`.
 * @param {object} input caller payload (title, question, materials, layers, relations…).
 * @param {object} [options] `{ force }`.
 */
export async function buildSchema(context, input, options = {}) {
  const { root, index } = context
  const schema = normalizeSchema(input)
  if (!SCHEMA_STATUSES.includes(schema.status)) schema.status = 'draft'
  // Resolve references against the library.
  const items = new Map(index.listItems({}).map(item => [item.id, item]))
  const books = new Map(index.listBooks().map(book => [book.book_id, book]))
  const genealogy = await readJsonl(layout(root).genealogy)
  const genealogyIds = new Set(genealogy.map(edge => edge.edge_id).filter(Boolean))

  const existing = typeof input.schema_id === 'string' && input.schema_id !== '' ? await getSchema(root, input.schema_id) : undefined
  if (typeof input.schema_id === 'string' && input.schema_id !== '' && existing === undefined) {
    throw Object.assign(new Error(`找不到要更新的图式：${input.schema_id}`), { code: CODES.ITEM_NOT_FOUND })
  }
  if (existing !== undefined) {
    // A partial update should adjust what it names and leave the rest of the
    // figure intact. Wiping omitted sections would make every revision a rewrite.
    schema.schema_id = existing.schema_id
    for (const key of ['layers', 'key_relations', 'competing_views', 'counterexamples', 'open_questions', 'retrieval_keywords', 'genealogy_paths']) {
      if (input[key] === undefined) schema[key] = existing[key] ?? schema[key]
    }
    if (input.scope === undefined) schema.scope = existing.scope
    if (input.title === undefined) schema.title = existing.title
    if (input.status === undefined) schema.status = existing.status
    // Layers merge per layer: sending only `concepts` updates that layer and
    // leaves the other nine untouched, so fixing one quote is not a rewrite.
    if (input.layers !== undefined && Object.keys(input.layers).length > 0) {
      const merged = { ...(existing.layers ?? {}) }
      for (const key of Object.keys(input.layers)) merged[key] = schema.layers[key] ?? []
      schema.layers = merged
    }
    if (schema.provenance === undefined || (schema.provenance.revisions ?? []).length === 0) {
      schema.provenance = existing.provenance
    }
  }

  // A partial update inherits the title; only a create needs one supplied.
  if (typeof schema.title !== 'string' || schema.title.trim() === '') {
    throw Object.assign(new Error(input.schema_id === undefined ? 'title 不能为空' : `找不到要更新的图式：${input.schema_id}`), { code: CODES.BAD_ARGUMENT })
  }

  // Schema thresholds are governed by the approved active strategy.
  const { loadActiveStrategy } = await import('../meta/strategy.js')
  const activeStrategy = await loadActiveStrategy(root)
  // Claim references in layer entries must resolve to real claims (§20.11).
  const { listClaims } = await import('../epistemic/store.js')
  const claims = new Map((await listClaims(root, {})).map(claim => [claim.claim_id, claim]))
  const validation = validateSchema(schema, { items, books, genealogyIds, strategy: activeStrategy.strategy, claims })
  // Quoted evidence is checked against the chapters it names, exactly like a card.
  const evidenceFindings = await checkRelationEvidence(root, schema)
  for (const finding of evidenceFindings) {
    validation.errors.push(finding)
    validation.ok = false
    validation.dimensions.traceability = validation.dimensions.traceability ?? { errors: 0, warnings: 0 }
    validation.dimensions.traceability.errors += 1
  }
  if (!validation.ok && options.force !== true) {
    return {
      ok: false,
      saved: false,
      schema_id: schema.schema_id,
      errors: validation.errors,
      warnings: validation.warnings,
      how_to: '修正上述 error 后重新提交；如果确实要先落草稿，传 force: true（草稿会带未通过校验的标记，不能标记为 validated_for_scope）',
    }
  }
  if (schema.status === 'validated_for_scope' && !validation.ok) {
    schema.status = 'draft'
    validation.warnings.push({ dimension: 'evolvability', message: '校验未通过，状态已从 validated_for_scope 降为 draft' })
  }

  const saved = await saveSchema({ root, schema, validation, reason: input.change_reason })
  return {
    ok: validation.ok,
    saved: true,
    schema_id: saved.schema_id,
    version: saved.version,
    created: saved.created,
    status: schema.status,
    path: saved.path,
    layers: validation.filledLayers,
    errors: validation.errors,
    warnings: validation.warnings,
    dimensions: validation.dimensions,
  }
}
