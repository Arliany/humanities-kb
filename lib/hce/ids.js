/**
 * Stable HCE identifiers.
 *
 * An id is an identity, not a filename. It is derived from the fields that make
 * the object *that* object — a concept's label plus its disciplinary/tradition
 * context, a relation's participants plus type plus scope — so:
 *
 *   - typing the same concept twice finds the existing object instead of
 *     creating a second one;
 *   - the same word used in two traditions produces two concepts, which is the
 *     whole point of "concept identity is not word identity";
 *   - editing a definition never changes the id, so references survive edits.
 *
 * Symmetric relations are sorted before hashing; directed relations are not.
 * Sorting a directed relation would silently turn `A explains B` into
 * `B explains A` whenever the caller reversed the participant list.
 *
 * @module humanities-kb/lib/hce/ids
 */

import { shortHash } from '../core/ids.js'
import { OBJECT_TYPES } from './constants.js'

/** Normalize a value into a comparable identity fragment. */
export function normalizeIdentity(value) {
  if (Array.isArray(value)) return value.map(item => normalizeIdentity(item))
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, normalizeIdentity(value[key])]))
  }
  return String(value ?? '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase()
}

/** Deterministic identity string used as hash input. */
export function stableKey(parts) {
  return JSON.stringify(normalizeIdentity(parts))
}

/** Derive one object id from a registered type and its identity. */
export function deriveObjectId(type, identity) {
  const definition = OBJECT_TYPES[type]
  if (definition === undefined) throw new Error(`unknown HCE object type: ${type}`)
  return `${definition.prefix}${shortHash(stableKey(identity), 12)}`
}

/** Participant identity including its role, so nary hyperedges stay distinct. */
export function participantIdentity(participant) {
  return {
    role: normalizeIdentity(participant?.role),
    ref_type: normalizeIdentity(participant?.ref?.ref_type),
    ref_id: normalizeIdentity(participant?.ref?.ref_id),
  }
}

/**
 * Canonical participant order.
 * Symmetric and nary relations are sorted; directed ones keep the caller's order.
 */
export function canonicalParticipants(data = {}) {
  const list = Array.isArray(data.participants) ? data.participants.map(participantIdentity) : []
  if (data.directionality === 'symmetric' || data.arity === 'nary') {
    return [...list].sort((left, right) => stableKey(left).localeCompare(stableKey(right)))
  }
  return list
}

/** Concept identity: label plus the disciplinary/tradition context it belongs to. */
export function conceptId(data = {}, scope = {}) {
  const contexts = Array.isArray(data.disciplinary_contexts) ? data.disciplinary_contexts : []
  return deriveObjectId('concept', {
    label: data.canonical_label ?? data.label,
    disciplines: scope?.disciplines ?? data.disciplines ?? contexts.map(context => context?.discipline),
    traditions: scope?.traditions ?? data.traditions ?? [],
    theory_contexts: contexts.map(context => ({ discipline: context?.discipline, subfield: context?.subfield })),
  })
}

/**
 * Relation identity: participants (canonical order), type, direction, arity and
 * the scope that makes two otherwise identical edges different claims.
 */
export function relationId(data = {}, scope = {}) {
  return deriveObjectId('relation', {
    type: data.relation_type,
    arity: data.arity ?? 'binary',
    directionality: data.directionality ?? 'directed',
    participants: canonicalParticipants(data),
    disciplines: [...(scope?.disciplines ?? data.disciplines ?? [])].map(normalizeIdentity).sort(),
    conditions: [...(data.conditions ?? [])].map(normalizeIdentity).sort(),
    lens_refs: [...(data.lens_refs ?? [])].map(ref => `${ref?.ref_type}:${ref?.ref_id}`).sort(),
  })
}

/** Mechanism identity: a semantic key when supplied, else the explanandum. */
export function mechanismId(data = {}) {
  return deriveObjectId('mechanism', {
    key: data.mechanism_key ?? data.explanandum ?? '',
    type: data.mechanism_type ?? '',
  })
}

/** Theory identity: explicit theory_key when present, else label + discipline. */
export function theoryId(data = {}) {
  if (typeof data.theory_key === 'string' && data.theory_key.trim() !== '') {
    return deriveObjectId('theory', { theory_key: data.theory_key })
  }
  return deriveObjectId('theory', {
    label: data.theory_label,
    disciplines: [...(data.discipline_contexts ?? [])].map(normalizeIdentity).sort(),
  })
}

/** Lens identity: explicit lens_key when present, else name + kind. */
export function lensId(data = {}) {
  if (typeof data.lens_key === 'string' && data.lens_key.trim() !== '') {
    return deriveObjectId('lens', { lens_key: data.lens_key })
  }
  return deriveObjectId('lens', { name: data.lens_name, kind: data.lens_kind })
}

/** Structure identity: an explicit semantic key when present, else legacy question+pattern. */
export function structureId(data = {}) {
  if (typeof data.structure_key === 'string' && data.structure_key.trim() !== '') {
    return deriveObjectId('structure', { structure_key: data.structure_key })
  }
  return deriveObjectId('structure', { question: data.structural_question, pattern: data.pattern_type })
}

/** Framework identity: explicit framework_key when present, else problem + scope. */
export function frameworkId(data = {}) {
  if (typeof data.framework_key === 'string' && data.framework_key.trim() !== '') {
    return deriveObjectId('framework', { framework_key: data.framework_key })
  }
  return deriveObjectId('framework', {
    problem: data.central_problem,
    disciplines: [...(data.framework_scope?.disciplines ?? [])].map(normalizeIdentity).sort(),
  })
}

/** Research-gap identity: explicit gap_key when present, else type + description. */
export function gapId(data = {}) {
  if (typeof data.gap_key === 'string' && data.gap_key.trim() !== '') {
    return deriveObjectId('research_gap', { gap_key: data.gap_key })
  }
  return deriveObjectId('research_gap', { type: data.gap_type, description: data.description })
}

/** Focus-profile identity: level, target book/job and primary focus. */
export function focusId(data = {}) {
  return deriveObjectId('learning_focus', {
    level: data.focus_level,
    book: data.target_book_id ?? null,
    job: data.target_job_id ?? null,
    focus: data.primary_focus,
  })
}

/** Snapshots are per task; each creation gets its own identity. */
export function snapshotId(data = {}) {
  const nonce = `${Date.now()}:${Math.random()}:${process.pid}`
  return deriveObjectId('learning_snapshot', { job: data.job_id ?? '', nonce })
}

/** Default id for one object type, used when the caller did not supply one. */
export function defaultObjectId(type, data = {}, scope = {}) {
  switch (type) {
    case 'concept': return conceptId(data, scope)
    case 'relation': return relationId(data, scope)
    case 'mechanism': return mechanismId(data)
    case 'theory': return theoryId(data)
    case 'lens': return lensId(data)
    case 'structure': return structureId(data)
    case 'framework': return frameworkId(data)
    case 'research_gap': return gapId(data)
    case 'learning_focus': return focusId(data)
    case 'learning_snapshot': return snapshotId(data)
    default: throw new Error(`unknown HCE object type: ${type}`)
  }
}

/** True when an id has the registered prefix and shape for a type. */
export function isObjectIdOfType(type, id) {
  const definition = OBJECT_TYPES[type]
  if (definition === undefined) return false
  const escaped = definition.prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`^${escaped}[0-9a-f]{12}$`).test(String(id ?? ''))
}
