/**
 * Phase 4 authority context: fixed snippets + explicit HCE objects.
 * Search scores never become evidence.
 *
 * @module humanities-kb/lib/hce/phase4/context-builder
 */

import { buildRcaContext } from '../rca/context-builder.js'
import { getHceObject } from '../store.js'
import { PHASE4_CODES } from './constants.js'

function refKey(ref) { return `${ref.ref_type}:${ref.ref_id}` }

async function loadObjects(context, resolved) {
  const objects = { theories: [], lenses: [], mechanisms: [], structures: [], frameworks: [], schemas: [] }
  for (const ref of resolved.scope.theories) {
    const object = await getHceObject(context.root, 'theory', ref.ref_id)
    if (object !== undefined) objects.theories.push(object)
  }
  for (const ref of resolved.scope.lenses) {
    const object = await getHceObject(context.root, 'lens', ref.ref_id)
    if (object !== undefined) objects.lenses.push(object)
  }
  for (const ref of resolved.scope.mechanisms) {
    const object = await getHceObject(context.root, 'mechanism', ref.ref_id)
    if (object !== undefined) objects.mechanisms.push(object)
  }
  for (const ref of resolved.scope.structures) {
    const object = await getHceObject(context.root, 'structure', ref.ref_id)
    if (object !== undefined) objects.structures.push(object)
  }
  for (const ref of resolved.scope.frameworks) {
    const object = await getHceObject(context.root, 'framework', ref.ref_id)
    if (object !== undefined) objects.frameworks.push(object)
  }
  return objects
}

export async function buildPhase4Context(context, resolved) {
  const errors = []
  const warnings = []
  let rcaContext = { snippets: [], snippets_by_key: {}, endpoints: [], coverage: {}, warnings: [] }
  if (resolved.rca !== null && resolved.rca.ok === true) {
    rcaContext = await buildRcaContext(context, resolved.rca)
    for (const warning of rcaContext.warnings ?? []) warnings.push({ code: PHASE4_CODES.SCOPE_TOO_LARGE, message: String(warning) })
  }
  const objects = await loadObjects(context, resolved)
  const allowedRefs = new Set()
  for (const ref of [...resolved.scope.theories, ...resolved.scope.lenses, ...resolved.scope.mechanisms, ...resolved.scope.structures, ...resolved.scope.frameworks]) {
    allowedRefs.add(refKey(ref))
  }
  for (const snippet of rcaContext.snippets ?? []) {
    allowedRefs.add(refKey(snippet.source_ref))
    for (const claim of snippet.meta?.claim_refs ?? []) allowedRefs.add(refKey(claim))
  }
  for (const object of [...objects.theories, ...objects.lenses, ...objects.mechanisms, ...objects.structures, ...objects.frameworks]) {
    allowedRefs.add(`hce_${object.object_type}:${object.object_id}`)
    for (const ref of object.source_refs ?? []) allowedRefs.add(refKey(ref))
    for (const ref of object.claim_refs ?? []) allowedRefs.add(refKey(ref))
  }
  const allowedEvidence = []
  for (const snippet of rcaContext.snippets ?? []) {
    allowedEvidence.push({
      evidence_ref_id: `evd_${snippet.snippet_key}`,
      snippet_key: snippet.snippet_key,
      source: snippet.source_ref,
      locator: snippet.locator,
      source_revision: snippet.source_revision ?? null,
      excerpt: snippet.excerpt,
    })
  }
  const contextChars = (rcaContext.snippets ?? []).reduce((sum, snippet) => sum + String(snippet.excerpt ?? '').length, 0)
  const truncated = contextChars > resolved.limits.max_context_chars
  if (truncated) warnings.push({ code: PHASE4_CODES.LIMIT_EXCEEDED, message: `上下文 ${contextChars} 字符超过预算 ${resolved.limits.max_context_chars}；需拆分范围` })
  return {
    ok: !truncated,
    snippets: rcaContext.snippets ?? [],
    snippets_by_key: rcaContext.snippets_by_key ?? {},
    endpoints: rcaContext.endpoints ?? [],
    objects,
    research_question: resolved.research_question ?? '',
    allowed_refs: [...allowedRefs],
    allowed_evidence: allowedEvidence.slice(0, 200),
    focus: resolved.focus_snapshot?.data?.resolved_focus ?? null,
    focus_snapshot_ref: resolved.focus_snapshot?.object_id ?? null,
    coverage: { ...(rcaContext.coverage ?? {}), context_chars: contextChars, truncated },
    errors,
    warnings,
  }
}

export { refKey }
