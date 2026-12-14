/**
 * Phase 4 cognitive validation: 11 layers over Theory / Lens / Framework.
 *
 * @module humanities-kb/lib/hce/phase4/validator
 */

import { normalizeHceObject } from '../model.js'
import { validateHceObject } from '../validate.js'
import { PHASE4_BRIDGE_TYPES, PHASE4_CODES, LENS_REQUIRED_FIELDS, THEORY_COMMITMENT_FIELDS, THEORY_REQUIRED_FIELDS } from './constants.js'
import { findExistingFramework, findExistingLens, findExistingTheory } from './deduplicator.js'

function issue(list, code, message, layer, extra = {}) { list.push({ code, message, layer, ...extra }) }

function collectRefs(value, out = []) {
  if (Array.isArray(value)) { for (const item of value) collectRefs(item, out); return out }
  if (value !== null && typeof value === 'object') {
    if (typeof value.ref_type === 'string' && typeof value.ref_id === 'string') out.push({ ref_type: value.ref_type, ref_id: value.ref_id })
    for (const child of Object.values(value)) if (child !== value) collectRefs(child, out)
  }
  return out
}

function checkAllowed(object, allowed, errors) {
  if (allowed === null) return
  for (const ref of collectRefs(object)) {
    if (!allowed.has(`${ref.ref_type}:${ref.ref_id}`) && ref.ref_type !== 'hce_framework') {
      // The framework itself and its own nested bridges are handled separately.
      issue(errors, PHASE4_CODES.REFERENCE_NOT_ALLOWED, `对象引用了未授权 ref：${ref.ref_type}:${ref.ref_id}`, 'layer2')
    }
  }
}

function checkBridge(bridge, allowed, allowedEvidence, errors) {
  if (!PHASE4_BRIDGE_TYPES.includes(bridge.bridge_type)) issue(errors, PHASE4_CODES.BRIDGE_INVALID, `bridge_type 不合法：${bridge.bridge_type}`, 'layer8')
  if (String(bridge.bridge_rule ?? '').trim().length < 10) issue(errors, PHASE4_CODES.BRIDGE_INVALID, 'Bridge bridge_rule 不足', 'layer8')
  if ((bridge.additional_assumptions ?? []).length === 0) issue(errors, PHASE4_CODES.BRIDGE_INVALID, 'Bridge 缺少 additional_assumptions', 'layer8')
  if ((bridge.non_equivalences ?? []).length === 0) issue(errors, PHASE4_CODES.BRIDGE_INVALID, 'Bridge 缺少 non_equivalences', 'layer8')
  if ((bridge.evidence_refs ?? []).length === 0) issue(errors, PHASE4_CODES.BRIDGE_INVALID, 'Bridge 缺少 evidence', 'layer8')
  if (allowed !== null && bridge.claim_id && !allowed.has(`epistemic_claim:${bridge.claim_id}`)) issue(errors, PHASE4_CODES.BRIDGE_INVALID, `Bridge claim 未授权：${bridge.claim_id}`, 'layer8')
}

/**
 * Validate one Phase 4 HCE candidate.
 * @param {object} context `{ root }`.
 * @param {object} candidate `{ kind, object, comparison?, reviews? }`.
 * @param {object} options `{ allowedRefs:Set, allowedEvidence, allowedBooks:Set, policy }`.
 */
export async function validatePhase4Candidate(context, candidate, options = {}) {
  const errors = []
  const warnings = []
  const checks = {}
  const object = candidate.object
  const phase1 = await validateHceObject(object, context)
  for (const message of phase1.errors) issue(errors, /无法解析|不存在/.test(message) ? PHASE4_CODES.REFERENCE_UNRESOLVED : PHASE4_CODES.FRAMEWORK_INVALID, message, 'layer1')
  for (const message of phase1.warnings) warnings.push({ code: PHASE4_CODES.FRAMEWORK_INVALID, message, layer: 'layer1' })
  checks.layer1 = { ok: phase1.ok, fatal: phase1.fatal }
  if (phase1.fatal) return { ok: false, candidate_status: 'blocked', suggested_lifecycle_status: 'draft', publish_eligible: false, errors, warnings, checks }

  const allowed = options.allowedRefs instanceof Set ? options.allowedRefs : null
  checkAllowed(object, allowed, errors)
  checks.layer2 = { ok: !errors.some(error => error.layer === 'layer2') }

  const allowedBooks = options.allowedBooks instanceof Set ? options.allowedBooks : null
  const layer3 = []
  for (const evidence of object.evidence_refs ?? []) {
    const book = evidence.locator?.book_id
    if (allowedBooks !== null && allowedBooks.size > 0 && book !== undefined && book !== null && !allowedBooks.has(book)) layer3.push(`evidence 来源书籍越界：${book}`)
  }
  for (const message of layer3) issue(errors, PHASE4_CODES.SCOPE_EMPTY, message, 'layer3')
  checks.layer3 = { ok: layer3.length === 0 }

  const origin = object.provenance?.derivation_kind
  if (['agent_inference', 'cross_source_synthesis'].includes(origin) && (object.provenance?.derived_from ?? []).length === 0) {
    issue(errors, PHASE4_CODES.REFERENCE_UNRESOLVED, 'Agent/综合对象缺少 derived_from', 'layer4')
  }
  checks.layer4 = { ok: !errors.some(error => error.layer === 'layer4') }

  if (candidate.kind === 'theory') {
    const layer5 = []
    const data = object.data
    for (const field of THEORY_REQUIRED_FIELDS) {
      const value = data[field]
      if (Array.isArray(value) ? value.length === 0 : String(value ?? '').trim() === '') layer5.push(`Theory 缺少 ${field}`)
    }
    if (!THEORY_COMMITMENT_FIELDS.some(field => (data[field] ?? []).length > 0)) {
      layer5.push('Theory 必须至少有 ontological_commitments 或 epistemological_commitments 之一')
    }
    for (const message of layer5) issue(errors, PHASE4_CODES.THEORY_INCOMPLETE, message, 'layer5')
    checks.layer5 = { ok: layer5.length === 0 }
  } else checks.layer5 = { ok: true }

  if (candidate.kind === 'lens') {
    const layer6 = []
    for (const field of LENS_REQUIRED_FIELDS) {
      const value = object.data[field]
      if (Array.isArray(value) ? value.length === 0 : String(value ?? '').trim() === '') layer6.push(`Lens 缺少 ${field}`)
    }
    for (const message of layer6) issue(errors, PHASE4_CODES.LENS_INCOMPLETE, message, 'layer6')
    checks.layer6 = { ok: layer6.length === 0 }
  } else checks.layer6 = { ok: true }

  if (candidate.comparison !== undefined) {
    if ((candidate.comparison.errors ?? []).length > 0) {
      for (const error of candidate.comparison.errors) issue(errors, error.code ?? PHASE4_CODES.COMPARISON_UNFAIR, error.message, 'layer7')
    }
    checks.layer7 = { ok: (candidate.comparison.errors ?? []).length === 0, source_applications: candidate.comparison.source_applications ?? [] }
  } else checks.layer7 = { ok: true }

  if (candidate.kind === 'framework') {
    const layer8ErrorsBefore = errors.filter(error => error.layer === 'layer8').length
    for (const bridge of object.data?.disciplinary_bridges ?? []) checkBridge(bridge, allowed, options.allowedEvidence, errors)
    const layer8Errors = errors.slice(layer8ErrorsBefore)
    if ((object.data?.disciplinary_bridges ?? []).length === 0) issue(errors, PHASE4_CODES.BRIDGE_INVALID, 'Framework 没有任何 disciplinary bridge', 'layer8')
    checks.layer8 = { ok: errors.filter(error => error.layer === 'layer8').length === 0, bridge_count: (object.data?.disciplinary_bridges ?? []).length }
    const layer9 = []
    if ((object.data?.unresolved_disagreements ?? []).length === 0) layer9.push('Framework 没有保留 unresolved_disagreements')
    if ((object.data?.explanatory_limits ?? []).length === 0) layer9.push('Framework 没有 explanatory_limits')
    if (object.data?.claims_unified_theory === true) layer9.push('未经统一证据不得 claims_unified_theory=true')
    if ((object.data?.theory_refs ?? []).length + (object.data?.lens_refs ?? []).length + (object.data?.structure_refs ?? []).length + (object.data?.mechanism_refs ?? []).length + (object.data?.concept_refs ?? []).length === 0) layer9.push('Framework 没有组成对象')
    for (const message of layer9) issue(errors, PHASE4_CODES.FRAMEWORK_INVALID, message, 'layer9')
    checks.layer9 = { ok: layer9.length === 0 }
  } else {
    checks.layer8 = { ok: true }
    checks.layer9 = { ok: true }
  }

  const reviewStatus = object.extensions?.phase4?.adversarial_review?.status
  const reviewed = reviewStatus === 'passed'
  if (options.policy?.require_adversarial_review !== false && !reviewed) {
    warnings.push({ code: PHASE4_CODES.COUNTERMODEL_MISSING, message: '未通过严格对抗复核（仅 passed 可清除门禁）；只能 under_review', layer: 'layer10' })
  }
  checks.layer10 = { ok: reviewed, review_status: reviewStatus ?? 'not_run' }

  const duplicate = candidate.kind === 'theory' ? await findExistingTheory(context, object)
    : candidate.kind === 'lens' ? await findExistingLens(context, object)
      : await findExistingFramework(context, object)
  if (duplicate.conflict === true) issue(errors, PHASE4_CODES.IDENTITY_CONFLICT, `对象 ID 冲突：${duplicate.object_id}`, 'layer11')
  if (candidate.kind === 'theory' && String(object.data?.theory_key ?? '') === '') issue(errors, PHASE4_CODES.IDENTITY_CONFLICT, 'theory_key 不能为空', 'layer11')
  if (candidate.kind === 'lens' && String(object.data?.lens_key ?? '') === '') issue(errors, PHASE4_CODES.IDENTITY_CONFLICT, 'lens_key 不能为空', 'layer11')
  if (candidate.kind === 'framework' && String(object.data?.framework_key ?? '') === '') issue(errors, PHASE4_CODES.IDENTITY_CONFLICT, 'framework_key 不能为空', 'layer11')
  checks.layer11 = { ok: !errors.some(error => error.layer === 'layer11'), duplicate }

  const blocked = errors.length > 0
  const candidateStatus = blocked ? 'blocked' : duplicate.duplicate ? 'duplicate' : warnings.length > 0 ? 'needs_review' : 'ready'
  const suggested = blocked ? 'draft' : candidateStatus === 'needs_review' ? 'under_review' : 'candidate'
  return {
    ok: !blocked,
    candidate_status: candidateStatus,
    suggested_lifecycle_status: suggested,
    publish_eligible: false,
    errors,
    warnings,
    checks,
    duplicate,
  }
}
