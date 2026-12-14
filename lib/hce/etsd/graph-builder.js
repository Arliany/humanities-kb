/**
 * ETSD typed graph builder.
 *
 * Loads relations page by page, checks eligibility, applies node/evidence
 * budgets, and builds a bounded graph view. Binary relations become edges;
 * n-ary relations stay hyperedges and are never expanded into pairwise edges.
 *
 * @module humanities-kb/lib/hce/etsd/graph-builder
 */

import { resolveHceReference } from '../references.js'
import { listHceObjectsPage, getHceObject } from '../store.js'
import { createScopeFilter } from '../rca/scope-filter.js'
import { checkRelationEligibility } from './eligibility.js'
import { ETSD_CODES } from './constants.js'

function refKey(ref) {
  return `${ref?.ref_type}:${ref?.ref_id}`
}

function scopeKeyOf(relation) {
  const disciplines = [...(relation.scope?.disciplines ?? [])].sort()
  return JSON.stringify({ disciplines, conditions: [...(relation.data?.conditions ?? [])].sort() })
}

function relationParticipants(relation) {
  return relation.data?.participants ?? []
}

function expandNeighborhood(eligibleRecords, startKeys, depth) {
  const adjacency = new Map()
  for (const relation of eligibleRecords) {
    const keys = relationParticipants(relation).map(participant => refKey(participant.ref))
    for (const key of keys) {
      if (!adjacency.has(key)) adjacency.set(key, new Set())
      for (const other of keys) if (other !== key) adjacency.get(key).add(other)
    }
  }
  const reached = new Set(startKeys)
  let frontier = new Set(startKeys)
  for (let hop = 0; hop < depth; hop += 1) {
    const next = new Set()
    for (const key of frontier) for (const neighbour of adjacency.get(key) ?? []) if (!reached.has(neighbour)) next.add(neighbour)
    for (const key of next) reached.add(key)
    frontier = next
    if (frontier.size === 0) break
  }
  return reached
}

/**
 * Build the scoped graph.
 * @param {object} context `{ root, index }`.
 * @param {object} resolved result of `resolveEtsdScope`.
 * @param {object} [options] internal.
 */
export async function buildEtsdGraph(context, resolved, options = {}) {
  const filter = createScopeFilter(resolved.rca ?? resolved)
  const limits = resolved.limits
  const cache = new Map()
  const exclusions = []
  const eligibleRecords = []
  let scanned = 0
  let truncated = false
  let nextOffset = null
  const pageSize = Math.max(1, Math.min(limits.batch_size, limits.max_relations))
  const neighborhood = filter.neighborhoodDepth > 0 && filter.conceptKeys.size > 0

  while (scanned < limits.max_relations) {
    const page = await listHceObjectsPage(context.root, 'relation', { offset: nextOffset ?? 0, limit: Math.min(pageSize, limits.max_relations - scanned) })
    if (page.items.length === 0) break
    for (const relation of page.items) {
      scanned += 1
      const eligibility = await checkRelationEligibility(context, relation, filter, resolved.policy, cache, { skipConceptLocator: neighborhood })
      if (!eligibility.eligible) {
        exclusions.push({ relation_id: relation.object_id, reasons: eligibility.reasons })
        continue
      }
      eligibleRecords.push({ relation, eligibility })
      if (scanned >= limits.max_relations) break
    }
    if (scanned >= limits.max_relations) {
      if (page.next_offset !== null) { truncated = true; nextOffset = page.next_offset }
      break
    }
    if (page.next_offset === null) { nextOffset = null; break }
    nextOffset = page.next_offset
  }

  let scopedRecords = eligibleRecords
  let neighborhoodReached = null
  if (neighborhood) {
    neighborhoodReached = expandNeighborhood(eligibleRecords, filter.conceptKeys, filter.neighborhoodDepth)
    scopedRecords = []
    for (const record of eligibleRecords) {
      const intersects = relationParticipants(record.relation).some(participant => neighborhoodReached.has(refKey(participant.ref)))
      if (intersects) scopedRecords.push(record)
      else exclusions.push({ relation_id: record.relation.object_id, reasons: ['outside_neighborhood'] })
    }
  }

  const nodes = new Map()
  const edges = []
  const hyperedges = []
  let evidenceBytes = 0
  const evidenceBudget = Math.min(limits.max_context_chars, 200000)
  for (const { relation, eligibility } of scopedRecords) {
    const participants = relationParticipants(relation)
    const newNodes = participants.map(participant => refKey(participant.ref)).filter(key => !nodes.has(key))
    if (nodes.size + newNodes.length > limits.max_nodes) {
      exclusions.push({ relation_id: relation.object_id, reasons: ['max_nodes_budget'] })
      truncated = true
      continue
    }
    const relationEvidenceBytes = JSON.stringify([
      relation.evidence_refs ?? [],
      relation.data?.counterevidence_refs ?? [],
    ]).length
    if (evidenceBytes + relationEvidenceBytes > evidenceBudget) {
      exclusions.push({ relation_id: relation.object_id, reasons: ['evidence_budget'] })
      truncated = true
      continue
    }
    evidenceBytes += relationEvidenceBytes
    for (const participant of participants) {
      const key = refKey(participant.ref)
      if (nodes.has(key)) continue
      const target = await resolveHceReference(participant.ref, context)
      const concept = participant.ref.ref_type === 'hce_concept'
        ? await getHceObject(context.root, 'concept', participant.ref.ref_id)
        : null
      nodes.set(key, {
        ref: participant.ref,
        ref_type: participant.ref.ref_type,
        ref_id: participant.ref.ref_id,
        label: concept?.data?.canonical_label ?? concept?.title ?? participant.ref.ref_id,
        lifecycle_status: target.target?.lifecycle_status ?? null,
        level_annotations: concept?.extensions?.etsd?.level_annotations ?? [],
        books: eligibility.books,
      })
    }
    const claims = eligibility.claims ?? []
    const base = {
      relation_ref: { ref_type: 'hce_relation', ref_id: relation.object_id },
      relation_type: relation.data?.relation_type,
      family: relation.data?.relation_family,
      directionality: relation.data?.directionality,
      arity: relation.data?.arity,
      participant_roles: participants.map(participant => ({ role: participant.role, ref: participant.ref })),
      claim_refs: relation.claim_refs ?? [],
      claim_types: claims.map(claim => claim.claim_type),
      claim_statuses: claims.map(claim => claim.epistemic_status),
      evidence_refs: relation.evidence_refs ?? [],
      counterevidence_refs: relation.data?.counterevidence_refs ?? [],
      scope_key: scopeKeyOf(relation),
      lifecycle_status: relation.lifecycle_status,
      validation_status: relation.validation?.status ?? null,
      derivation_kind: relation.provenance?.derivation_kind ?? null,
      books: eligibility.books,
      chapters: eligibility.chapters,
      conditions: relation.data?.conditions ?? [],
      boundary_conditions: relation.data?.boundary_conditions ?? [],
      mechanism_explanation: relation.data?.mechanism_explanation ?? null,
      alternative_explanations: relation.data?.alternative_explanations ?? [],
      reciprocal_group_id: relation.data?.reciprocal_group_id ?? null,
      level_annotations: relation.extensions?.etsd?.level_annotations ?? [],
    }
    if (relation.data?.arity === 'nary' || participants.length > 2) {
      hyperedges.push({ ...base, participants })
    } else if (participants.length === 2) {
      edges.push({ ...base, from_ref: participants[0].ref, to_ref: participants[1].ref })
    } else {
      exclusions.push({ relation_id: relation.object_id, reasons: ['unsupported_participant_count'] })
    }
  }
  const books = [...new Set(edges.flatMap(edge => edge.books).concat(hyperedges.flatMap(edge => edge.books)))]
  const chapters = [...new Set(edges.flatMap(edge => edge.chapters).concat(hyperedges.flatMap(edge => edge.chapters)))]
  const warnings = []
  if (truncated) warnings.push({ code: ETSD_CODES.GRAPH_TRUNCATED, message: `图读取达到资源上限，图不完整（nodes≤${limits.max_nodes}, relations≤${limits.max_relations}）` })
  return {
    ok: nodes.size > 0,
    nodes: [...nodes.values()],
    node_index: Object.fromEntries(nodes),
    edges,
    hyperedges,
    exclusions,
    graph_manifest: {
      protocol_version: resolved.protocol_version ?? null,
      relation_scan_limit: limits.max_relations,
      node_budget: limits.max_nodes,
      evidence_budget_chars: evidenceBudget,
      evidence_bytes_used: evidenceBytes,
      relations_scanned: scanned,
      relations_eligible: edges.length + hyperedges.length,
      relations_excluded: exclusions.length,
      node_count: nodes.size,
      edge_count: edges.length,
      hyperedge_count: hyperedges.length,
      books,
      chapters,
      truncated,
      next_offset: truncated ? nextOffset : null,
      scope_mode: filter.mode,
      locator_scope: {
        concepts: [...filter.conceptKeys],
        claims: [...filter.claimKeys],
        cards: [...filter.cardKeys],
        schemas: [...filter.schemaKeys],
        neighborhood_depth: filter.neighborhoodDepth,
        neighborhood_reached: neighborhoodReached === null ? null : [...neighborhoodReached],
      },
      scope_books_allowed: [...filter.allowedBooks],
      generated_at: new Date().toISOString(),
      warnings,
    },
  }
}

/** Convenience adjacency for directed topology. */
export function directedAdjacency(graph) {
  const out = new Map()
  for (const edge of graph.edges) {
    if (edge.directionality !== 'directed') continue
    const from = refKey(edge.from_ref)
    const to = refKey(edge.to_ref)
    if (!out.has(from)) out.set(from, [])
    out.get(from).push({ to, edge })
  }
  return out
}

/** Convenience undirected adjacency (symmetric edges contribute both ways). */
export function undirectedAdjacency(graph) {
  const out = new Map()
  const add = (a, b, edge) => {
    if (!out.has(a)) out.set(a, [])
    out.get(a).push({ to: b, edge })
  }
  for (const edge of graph.edges) {
    const from = refKey(edge.from_ref)
    const to = refKey(edge.to_ref)
    add(from, to, edge)
    add(to, from, edge)
  }
  return out
}

export { refKey }
