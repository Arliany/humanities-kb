/**
 * Claim and observation records with epistemic guards.
 *
 * Two records are deliberately kept apart, because the specification's central
 * mistake to avoid is collapsing them: an **observation** says what was seen,
 * reported, measured or printed; a **claim** says what someone asserts on the
 * strength of it. A claim may be false while its observation is accurate, and the
 * reverse.
 *
 * The guards below enforce the specific slips the specification names: correlation
 * promoted to causation, a model derivation read as reality, a normative judgment
 * disguised as a fact, and confidence mistaken for truth. They block the write and
 * explain the rule instead of quietly downgrading it.
 *
 * @module humanities-kb/lib/epistemic/store
 */

import { CODES, HkbError } from '../core/errors.js'
import { readJson, readJsonl, writeJson, writeJsonl, ensureDir, listDir } from '../core/fsx.js'
import { layout } from '../core/paths.js'
import { shortHash } from '../core/ids.js'
import { withFileLock } from '../core/lock.js'
import {
  CLAIM_TYPES,
  EPISTEMIC_STATUSES,
  MODALITIES,
  SPEAKER_STATUSES,
  OBSERVATION_TYPES,
  ASSERTIVE_STATUSES,
  UNCERTAIN_STATUSES,
  profileFor,
} from './profiles.js'

const MIN_REASON_CHARS = 16

/** Claim id from text + type, stable across re-submission. */
export function claimId(claimText, claimType) {
  return `clm_${shortHash(`${String(claimText ?? '').trim()}::${claimType ?? ''}`)}`
}

/** Observation id from description + type. */
export function observationId(description, observationType) {
  return `obs_${shortHash(`${String(description ?? '').trim()}::${observationType ?? ''}`)}`
}

/** Read the user override file (profile substitutions with reasons). */
export async function readOverrides(root) {
  return (await readJson(layout(root).epistemicOverrides)) ?? { overrides: [] }
}

/**
 * Effective profile for one scope: a user override wins over the discipline default,
 * and the override itself is recorded so the choice is auditable.
 */
export async function effectiveProfile(root, disciplineOrId) {
  const base = profileFor(disciplineOrId)
  const overrides = await readOverrides(root)
  const override = (overrides.overrides ?? []).find(entry => entry.scope === disciplineOrId || entry.profile_id === base.profile_id)
  if (override === undefined) return { profile: base, overridden: false, override: null }
  return {
    profile: { ...base, ...(override.patch ?? {}), profile_id: base.profile_id, overridden_by: override.id },
    overridden: true,
    override,
  }
}

/**
 * Record a user's epistemic override (e.g. "demand one-hand sources for genealogy").
 * The override never silently replaces the discipline default; both stay visible.
 */
export async function setOverride(context, input) {
  const { root } = context
  // `scope` used to be read straight from a value the tool declares as an object,
  // so every override was stored as the literal "[object Object]" and never matched
  // anything. Accept a plain string first, then the single-field object form.
  const rawScope = input.override_scope ?? input.discipline ?? input.scope
  const scope = typeof rawScope === 'string'
    ? rawScope.trim()
    : rawScope !== null && typeof rawScope === 'object'
      ? String(rawScope.discipline ?? rawScope.profile_id ?? rawScope.scope ?? '').trim()
      : ''
  const reason = String(input.reason ?? '').trim()
  if (scope === '') throw new HkbError(CODES.BAD_ARGUMENT, 'scope 不能为空（学科名或 profile_id）')
  if (reason.length < MIN_REASON_CHARS) throw new HkbError(CODES.BAD_ARGUMENT, `override 必须说明理由（≥${MIN_REASON_CHARS} 字）`)
  const patch = input.patch !== null && typeof input.patch === 'object' ? input.patch : {}
  if (Object.keys(patch).length === 0) throw new HkbError(CODES.BAD_ARGUMENT, 'patch 不能为空：至少改一个字段（如 checklist 追加项）')
  const file = layout(root).epistemicOverrides
  return withFileLock(file, async () => {
    const current = (await readJson(file)) ?? { overrides: [] }
    const entry = {
      id: `ovr_${shortHash(`${scope}:${Date.now()}`)}`,
      scope,
      patch,
      reason,
      created_at: new Date().toISOString(),
      profile_before: profileFor(scope).profile_id,
    }
    const overrides = (current.overrides ?? []).filter(candidate => candidate.scope !== scope)
    overrides.push(entry)
    await writeJson(file, { overrides })
    return { ok: true, override: entry, note: 'override 只影响之后写入的评估；已存在的 claim 保留其 epistemic_profile_id 与评估历史' }
  })
}

/** Validate one observation record. */
export function validateObservation(observation) {
  const errors = []
  if (!Object.keys(OBSERVATION_TYPES).includes(observation.observation_type)) {
    errors.push(`未知 observation_type：${observation.observation_type}（允许：${Object.keys(OBSERVATION_TYPES).join(', ')}）`)
  }
  if (observation.description.length < 12) errors.push('description 太短：需要能独立读懂的观察描述（≥12 字）')
  if (observation.source_ref === null) errors.push('缺少 source_ref：观察必须有出处（书名+章节，或档案/数据来源）')
  return { ok: errors.length === 0, errors }
}

/**
 * Store an observation/phenomenon record.
 * @param {object} context `{ root, index }`.
 * @param {object} input record payload.
 */
export async function addObservation(context, input) {
  const { root } = context
  const observation = {
    observation_id: null,
    observation_type: String(input.observation_type ?? '').trim(),
    description: String(input.description ?? '').trim(),
    source_ref: input.source_ref === undefined ? null : input.source_ref,
    time_place_scope: input.time_place_scope ?? null,
    collection_method: input.collection_method ?? null,
    reliability_notes: input.reliability_notes ?? null,
    linked_claim_ids: Array.isArray(input.linked_claim_ids) ? input.linked_claim_ids.map(String) : [],
    created_at: new Date().toISOString(),
  }
  const check = validateObservation(observation)
  if (!check.ok) throw new HkbError(CODES.VALIDATION_FAILED, '观察记录未通过校验', { problems: check.errors })
  observation.observation_id = observationId(observation.description, observation.observation_type)
  await ensureDir(layout(root).epistemicObservationsDir)
  await writeJson(layout(root).epistemicObservation(observation.observation_id), observation)
  return { ok: true, observation, kind_meaning: OBSERVATION_TYPES[observation.observation_type] }
}

/** Load one observation. */
export async function getObservation(root, id) {
  return readJson(layout(root).epistemicObservation(id))
}

/** All observations, newest first. */
export async function listObservations(root) {
  const entries = await listDir(layout(root).epistemicObservationsDir)
  const out = []
  for (const entry of entries.filter(candidate => candidate.isFile() && candidate.name.endsWith('.json'))) {
    const record = await readJson(layout(root).epistemicObservation(entry.name.replace(/\.json$/, '')))
    if (record !== undefined) out.push(record)
  }
  return out.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
}

/**
 * Validate a claim against the discipline profile and the anti-upgrade rules.
 * @returns {{ok: boolean, errors: Array, warnings: Array}}
 */
export function validateClaim(claim, context = {}) {
  const errors = []
  const warnings = []
  if (claim.claim_text.length < 12) errors.push('claim_text 太短：主张必须能单独评估（≥12 字）')
  if (!Object.keys(CLAIM_TYPES).includes(claim.claim_type)) {
    errors.push(`未知 claim_type：${claim.claim_type}（允许：${Object.keys(CLAIM_TYPES).join(', ')}）`)
  }
  if (!Object.keys(EPISTEMIC_STATUSES).includes(claim.epistemic_status)) {
    errors.push(`未知 epistemic_status：${claim.epistemic_status}（允许：${Object.keys(EPISTEMIC_STATUSES).join(', ')}）`)
  }
  if (!Object.keys(MODALITIES).includes(claim.modality)) errors.push(`未知 modality：${claim.modality}`)
  if (!Object.keys(SPEAKER_STATUSES).includes(claim.speaker_status)) errors.push(`未知 speaker_status：${claim.speaker_status}`)

  const type = CLAIM_TYPES[claim.claim_type]
  const profile = context.profile
  if (profile !== undefined && !profile.recognises.includes(claim.claim_type)) {
    warnings.push(`学科配置 ${profile.profile_id} 平时不处理 ${claim.claim_type}：请说明为何用该学科标准评估它`)
  }
  if (type !== undefined && type.upgrades === 'needs-evidence' && ASSERTIVE_STATUSES.includes(claim.epistemic_status) && (claim.evidence_links ?? []).length === 0) {
    errors.push(`${claim.claim_type} 要标为「${claim.epistemic_status}」必须给出证据链接（该类型需要的：${type.needs.join('、')}）`)
  }
  if (ASSERTIVE_STATUSES.includes(claim.epistemic_status) && String(claim.assessment_basis ?? '').trim().length < MIN_REASON_CHARS) {
    errors.push(`「${claim.epistemic_status}」必须写明依据（assessment_basis ≥${MIN_REASON_CHARS} 字）：凭什么认为它在这个范围内得到了支持`)
  }
  if (UNCERTAIN_STATUSES.includes(claim.epistemic_status) && String(claim.uncertainty_reason ?? '').trim().length < 10) {
    errors.push(`「${claim.epistemic_status}」必须写明缺什么（uncertainty_reason）：缺证据、来源冲突，还是概念未定？`)
  }
  if (claim.modality === 'necessary' && String(claim.modality_basis ?? '').trim().length < MIN_REASON_CHARS) {
    errors.push('「必要」是强模态：必须给出为什么是必然而非条件成立的依据（modality_basis）')
  }
  if (claim.modality === 'necessary' && (claim.counterevidence_links ?? []).length > 0) {
    errors.push('既标「必要」又列出反证，自相矛盾：先解释反证为何不成立，或改为条件性/概率性')
  }

  // The four forbidden promotions the specification names explicitly.
  const derivedTypes = context.derivedFromTypes ?? []
  for (const sourceType of derivedTypes) {
    const forbidden = (profile?.forbiddenInference ?? []).find(rule => rule.from === sourceType && rule.to === claim.claim_type)
    if (forbidden !== undefined) {
      errors.push(`推理升格被拒绝：${forbidden.why}（${sourceType} → ${claim.claim_type}）。要么补上该类型所需的证据，要么把主张降到与材料相符的类型`)
    }
  }

  // Linked observations/cards must exist.
  for (const link of claim.observation_links ?? []) {
    if (context.observations !== undefined && context.observations.has ? !context.observations.has(link) : context.observations?.[link] === undefined) {
      errors.push(`引用了不存在的观察记录：${link}`)
    }
  }
  if ((claim.phenomenon_links ?? []).length === 0 && claim.claim_type === 'empirical-descriptive') {
    warnings.push('经验描述类主张没有关联任何观察/现象记录：读者无法核对它说的是哪份材料')
  }
  return { ok: errors.length === 0, errors, warnings }
}

/**
 * Create or update one claim.
 * @param {object} context `{ root, index }`.
 * @param {object} input claim payload.
 */
export async function saveClaim(context, input) {
  const { root } = context
  const discipline = input.discipline ?? input.epistemic_profile_id ?? undefined
  const { profile, overridden, override } = await effectiveProfile(root, discipline)
  const claims = new Map((await listClaims(root)).map(claim => [claim.claim_id, claim]))
  const observations = new Map((await listObservations(root)).map(record => [record.observation_id, record]))

  // Types this claim is derived from (for the anti-upgrade rules).
  const derivedFrom = (input.derived_from_claim_ids ?? [])
    .map(id => claims.get(String(id)))
    .filter(record => record !== undefined)
    .map(record => record.claim_type)

  const claim = {
    claim_id: null,
    claim_text: String(input.claim_text ?? '').trim(),
    claim_type: String(input.claim_type ?? '').trim(),
    speaker_status: String(input.speaker_status ?? 'author_explicit').trim(),
    epistemic_status: String(input.epistemic_status ?? 'undetermined_or_unclassifiable').trim(),
    modality: String(input.modality ?? 'unknown').trim(),
    modality_basis: input.modality_basis ?? null,
    scope: input.scope ?? null,
    assessment_basis: input.assessment_basis ?? null,
    uncertainty_reason: input.uncertainty_reason ?? null,
    phenomenon_links: Array.isArray(input.phenomenon_links) ? input.phenomenon_links.map(String) : [],
    observation_links: Array.isArray(input.observation_links) ? input.observation_links.map(String) : [],
    evidence_links: Array.isArray(input.evidence_links) ? input.evidence_links : [],
    counterevidence_links: Array.isArray(input.counterevidence_links) ? input.counterevidence_links : [],
    alternative_explanations: Array.isArray(input.alternative_explanations) ? input.alternative_explanations : [],
    derived_from_claim_ids: Array.isArray(input.derived_from_claim_ids) ? input.derived_from_claim_ids.map(String) : [],
    inference_chain: input.inference_chain ?? null,
    confidence: ['high', 'medium', 'low'].includes(input.confidence) ? input.confidence : 'low',
    confidence_reason: input.confidence_reason ?? null,
    epistemic_profile_id: profile.profile_id,
    epistemic_profile_overridden: overridden === true,
    review_status: ['pending', 'needs_review', 'passed'].includes(input.review_status) ? input.review_status : 'pending',
    assessment_history: Array.isArray(input.assessment_history) ? input.assessment_history : [],
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  }
  claim.claim_id = input.claim_id ?? claimId(claim.claim_text, claim.claim_type)
  const previous = claims.get(claim.claim_id)
  if (previous !== undefined) {
    claim.created_at = previous.created_at
    claim.assessment_history = previous.assessment_history ?? []
    if (previous.epistemic_status !== claim.epistemic_status) {
      claim.assessment_history.push({
        at: new Date().toISOString(),
        from: previous.epistemic_status,
        to: claim.epistemic_status,
        reason: input.change_reason ?? '(未说明)',
        by: 'saveClaim',
      })
    }
  }

  const validation = validateClaim(claim, { profile, derivedFromTypes: derivedFrom, observations })
  if (!validation.ok) {
    throw new HkbError(CODES.VALIDATION_FAILED, '主张未通过认识论校验', {
      problems: validation.errors,
      profile: profile.profile_id,
      profile_checklist: profile.checklist,
    })
  }

  await ensureDir(layout(root).epistemicClaimsDir)
  await writeJson(layout(root).epistemicClaim(claim.claim_id), claim)

  // Uncertainty register: the statuses that mean "cannot judge yet" must be listed
  // somewhere a reader can find them without reading every claim. One line per
  // claim — re-saving the same claim must refresh it, not append a duplicate.
  if (UNCERTAIN_STATUSES.includes(claim.epistemic_status)) {
    const registerFile = layout(root).uncertaintyRegister
    await withFileLock(registerFile, async () => {
      const register = await readJsonl(registerFile)
      const entry = {
        at: new Date().toISOString(),
        claim_id: claim.claim_id,
        claim_text: claim.claim_text.slice(0, 200),
        claim_type: claim.claim_type,
        epistemic_status: claim.epistemic_status,
        reason: claim.uncertainty_reason,
        needs: claim.scope ?? null,
      }
      const kept = register.filter(item => item.claim_id !== claim.claim_id)
      await writeJsonl(registerFile, [...kept, entry])
    })
  }
  return { ok: true, claim, profile: { id: profile.profile_id, label: profile.label, overridden }, warnings: validation.warnings }
}

/** Read one claim. */
export async function getClaim(root, id) {
  return readJson(layout(root).epistemicClaim(id))
}

/** All claims, newest first. */
export async function listClaims(root, filter = {}) {
  const entries = await listDir(layout(root).epistemicClaimsDir)
  const out = []
  for (const entry of entries.filter(candidate => candidate.isFile() && candidate.name.endsWith('.json'))) {
    const record = await readJson(layout(root).epistemicClaim(entry.name.replace(/\.json$/, '')))
    if (record === undefined) continue
    if (typeof filter.claim_type === 'string' && record.claim_type !== filter.claim_type) continue
    if (typeof filter.epistemic_status === 'string' && record.epistemic_status !== filter.epistemic_status) continue
    out.push(record)
  }
  return out.sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))
}

/** Re-read the uncertainty register. */
export async function listUncertainty(root) {
  return readJsonl(layout(root).uncertaintyRegister)
}

/**
 * Scan for epistemic conflicts: the same wording assessed differently, and claims
 * whose status outruns their evidence.
 */
export async function conflictScan(root) {
  const claims = await listClaims(root)
  const byText = new Map()
  for (const claim of claims) {
    const key = claim.claim_text.replace(/\s+/g, '').slice(0, 40)
    if (!byText.has(key)) byText.set(key, [])
    byText.get(key).push(claim)
  }
  const contradicting = []
  for (const group of byText.values()) {
    if (group.length < 2) continue
    const statuses = new Set(group.map(claim => claim.epistemic_status))
    if (statuses.has('supported_under_applicable_standard') && statuses.has('contradicted_by_available_evidence')) {
      contradicting.push({ claim_text: group[0].claim_text, claims: group.map(claim => ({ claim_id: claim.claim_id, status: claim.epistemic_status, basis: claim.assessment_basis })) })
    }
  }
  const weak = claims
    .filter(claim => ASSERTIVE_STATUSES.includes(claim.epistemic_status) && (claim.evidence_links ?? []).length === 0)
    .map(claim => ({ claim_id: claim.claim_id, claim_text: claim.claim_text.slice(0, 80), status: claim.epistemic_status, problem: '标为已支持/已反驳，但没有任何证据链接' }))
  const uncertain = claims.filter(claim => UNCERTAIN_STATUSES.includes(claim.epistemic_status)).map(claim => ({ claim_id: claim.claim_id, claim_text: claim.claim_text.slice(0, 80), status: claim.epistemic_status, reason: claim.uncertainty_reason }))
  return {
    total_claims: claims.length,
    contradicting_pairs: contradicting,
    statuses_outrunning_evidence: weak,
    undetermined_claims: uncertain,
    verdict: contradicting.length === 0 && weak.length === 0 ? 'clean' : 'needs_attention',
  }
}
