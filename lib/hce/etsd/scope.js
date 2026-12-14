/**
 * ETSD request scope.
 *
 * ETSD does not invent a second scope system: it delegates to the fixed RCA
 * resolver (which enforces generation_mode and book lineage) and only adds
 * Phase 3 pattern/limits policy.
 *
 * @module humanities-kb/lib/hce/etsd/scope
 */

import { resolveRcaScope } from '../rca/scope.js'
import { DEFAULT_LIMITS, DEFAULT_POLICY, ETSD_CODES, ETSD_PATTERN_TYPES, ETSD_PROTOCOL_VERSION, HARD_LIMITS } from './constants.js'

function issue(list, code, message, extra = {}) {
  list.push({ code, message, ...extra })
}

function clampLimit(limits, key, errors) {
  const requested = limits?.[key]
  if (requested === undefined || requested === null) return DEFAULT_LIMITS[key]
  const value = Number(requested)
  if (!Number.isSafeInteger(value) || value < 1) {
    issue(errors, ETSD_CODES.SCOPE_TOO_LARGE, `limits.${key} 必须是正整数`)
    return DEFAULT_LIMITS[key]
  }
  if (value > HARD_LIMITS[key]) {
    issue(errors, ETSD_CODES.SCOPE_TOO_LARGE, `limits.${key}=${value} 超过硬上限 ${HARD_LIMITS[key]}`, { field: key, cap: HARD_LIMITS[key] })
    return HARD_LIMITS[key]
  }
  return value
}

/**
 * Resolve an ETSD request.
 * @param {object} context `{ root, index }`.
 * @param {object} request ETSD request.
 */
export async function resolveEtsdScope(context, request) {
  const errors = []
  const warnings = []
  if (request === null || typeof request !== 'object') {
    return { ok: false, errors: [{ code: ETSD_CODES.SCOPE_EMPTY, message: 'ETSD request 必须是对象' }], warnings }
  }
  const limits = {}
  for (const key of Object.keys(DEFAULT_LIMITS)) limits[key] = clampLimit(request.limits, key, errors)
  const policy = { ...DEFAULT_POLICY, ...(request.policy ?? {}) }
  const patternTypes = Array.isArray(request.pattern_types) && request.pattern_types.length > 0
    ? request.pattern_types
    : [...ETSD_PATTERN_TYPES]
  for (const pattern of patternTypes) {
    if (!ETSD_PATTERN_TYPES.includes(pattern)) issue(errors, ETSD_CODES.PATTERN_INVALID, `未知的 pattern_type：${pattern}`)
  }
  const generationMode = String(request.generation_mode ?? 'within_scope')
  const scope = { ...(request.scope ?? {}), query_authorized: request.query_authorized === true || request.scope?.query_authorized === true }
  const rca = await resolveRcaScope(context, {
    request_id: request.request_id,
    scope,
    query: request.query ?? '',
    query_authorized: request.query_authorized === true,
    focus_snapshot_ref: request.focus_snapshot_ref ?? null,
    lens_refs: request.lens_refs ?? [],
    generation_mode: generationMode,
    limits: {
      max_sources: Math.min(limits.max_nodes, 100),
      max_relation_candidates: Math.min(limits.max_pattern_candidates, 100),
      max_model_calls: limits.max_model_calls,
      model_timeout_ms: limits.model_timeout_ms,
      batch_size: limits.batch_size,
      max_context_chars: limits.max_context_chars,
      max_concurrent_calls: 1,
    },
    policy: {
      allow_cross_book_synthesis: request.scope?.allow_cross_book === true || policy.allow_cross_book === true,
      allow_agent_inference: true,
      allow_nary_relations: true,
      allow_causal_candidates: true,
    },
  })
  for (const error of rca.errors ?? []) issue(errors, error.code ?? ETSD_CODES.SCOPE_EMPTY, error.message, error)
  for (const warning of rca.warnings ?? []) warnings.push(warning)

  // ETSD builds a graph from stored relations, so a query-only scope would turn
  // into an unbounded whole-store read. Require at least one explicit locator.
  const locatorCount = (scope.book_ids ?? []).length
    + (scope.chapter_refs ?? []).length
    + (scope.card_refs ?? []).length
    + (scope.concept_refs ?? []).length
    + (scope.claim_refs ?? []).length
    + (scope.schema_refs ?? []).length
  if (locatorCount === 0) {
    issue(errors, ETSD_CODES.SCOPE_EMPTY, 'ETSD 需要至少一个显式 locator（book/chapter/card/concept/claim/schema）；query-only 不能直接扫描全库关系')
  }
  return {
    ok: errors.length === 0 && rca.ok === true,
    protocol_version: ETSD_PROTOCOL_VERSION,
    scope: rca.scope,
    focus_snapshot: rca.focus_snapshot,
    limits,
    policy,
    pattern_types: [...new Set(patternTypes)],
    generation_mode: generationMode,
    rca,
    errors,
    warnings,
  }
}
