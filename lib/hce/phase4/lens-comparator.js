/**
 * Comparative Lens Analysis (Phase 4.4, semantic comparator).
 *
 * This is a structured semantic comparator: it compares interpretation claims
 * (same target, stance, statement), lens premises (ontology / epistemology /
 * values), evidence standards and scope. It never averages results into a
 * consensus, and any non-completed application blocks the comparison.
 *
 * @module humanities-kb/lib/hce/phase4/lens-comparator
 */

import { PHASE4_CODES } from './constants.js'

function textSet(items) { return new Set((items ?? []).map(item => String(item).trim()).filter(Boolean)) }
function normalizedTarget(value) { return String(value ?? '').trim().toLowerCase() }
function pairKey(a, b) { return `${a}::${b}` }

function assumptionDiff(left, right, field, dimension) {
  const out = []
  const leftSet = textSet(left)
  const rightSet = textSet(right)
  for (const value of leftSet) if (!rightSet.has(value)) out.push(value)
  for (const value of rightSet) if (!leftSet.has(value)) out.push(value)
  if (out.length === 0) return null
  return {
    dimension,
    lens_a: left,
    lens_b: right,
    differing_items: [...new Set(out)],
    why: `两个 Lens 在 ${field} 上不同；不能用一个视角的预设替代另一个`,
    incompatible: false,
  }
}

export async function compareLensApplications(applications) {
  const errors = []
  const list = Array.isArray(applications) ? applications : []
  if (list.length < 2) errors.push({ code: PHASE4_CODES.COMPARISON_UNFAIR, message: '比较至少需要两个独立 Lens 应用' })
  for (const application of list) {
    if (application.status !== 'completed') {
      errors.push({ code: PHASE4_CODES.APPLICATION_CONTAMINATED, message: `Lens ${application.lens_ref?.ref_id ?? '?'} 状态为 ${application.status}；未完成应用不得进入比较`, lens_ref: application.lens_ref })
    }
    if (application.errors?.length > 0) {
      errors.push({ code: PHASE4_CODES.APPLICATION_CONTAMINATED, message: `Lens ${application.lens_ref?.ref_id ?? '?'} 仍有应用错误；不得进入比较`, lens_ref: application.lens_ref })
    }
  }
  const lensRefs = new Set(list.map(application => application.lens_ref?.ref_id))
  if (lensRefs.size !== list.length) errors.push({ code: PHASE4_CODES.COMPARISON_UNFAIR, message: '同一 Lens 被重复比较，或缺少独立应用结果' })
  const coverageKeys = new Set(list.map(application => JSON.stringify(application.coverage?.scope_books_included ?? application.coverage ?? {})))
  if (coverageKeys.size > 1) errors.push({ code: PHASE4_CODES.COMPARISON_UNFAIR, message: '多个 Lens 使用的材料范围不同，不能直接比较解释力' })
  const versionKeys = new Set(list.map(application => `${application.lens_ref?.ref_id}@${application.lens_version ?? ''}`))
  if (versionKeys.size !== list.length) errors.push({ code: PHASE4_CODES.COMPARISON_UNFAIR, message: 'Lens 版本不可追溯或重复' })

  const perLens = list.map(application => ({
    lens_ref: application.lens_ref,
    lens_key: application.lens_key,
    status: application.status,
    lens_version: application.lens_version,
    observations: textSet(application.observations),
    interpretations: textSet(application.interpretations),
    excluded: textSet(application.excluded_or_unexplained_material),
    blindSpots: textSet(application.known_blind_spots_triggered),
    unresolved: textSet(application.unresolved_questions),
    scopeNote: String(application.scope_and_confidence_notes ?? '').trim(),
    profile: application.lens_profile ?? {},
    claims: (application.interpretation_claims ?? []).map(claim => ({
      target: String(claim.target ?? '').trim(),
      stance: claim.stance ?? 'ambiguous',
      statement: String(claim.statement ?? '').trim(),
      rationale: String(claim.rationale ?? '').trim(),
      claim_refs: claim.claim_refs ?? [],
      evidence_refs: claim.evidence_refs ?? [],
    })),
  }))

  const sharedObservations = []
  if (perLens.length > 0) {
    for (const observation of perLens[0].observations) if (perLens.every(lens => lens.observations.has(observation))) sharedObservations.push(observation)
  }

  const premiseDifferences = []
  const conclusionDifferences = []
  const evidenceStandardDifferences = []
  const incompatible = []
  for (let left = 0; left < perLens.length; left += 1) {
    for (let right = left + 1; right < perLens.length; right += 1) {
      const a = perLens[left]
      const b = perLens[right]
      for (const [field, dimension] of [
        ['ontological_assumptions', 'ontological_premise'],
        ['epistemological_assumptions', 'epistemological_premise'],
        ['value_assumptions', 'value_premise'],
      ]) {
        const diff = assumptionDiff(a.profile[field], b.profile[field], field, dimension)
        if (diff !== null) premiseDifferences.push({
          ...diff,
          lens_a_ref: a.lens_ref,
          lens_b_ref: b.lens_ref,
        })
      }
      const evidenceA = textSet(a.profile.admissible_evidence)
      const evidenceB = textSet(b.profile.admissible_evidence)
      if (evidenceA.size > 0 && evidenceB.size > 0 && ![...evidenceA].some(item => evidenceB.has(item))) {
        evidenceStandardDifferences.push({
          lens_a_ref: a.lens_ref,
          lens_b_ref: b.lens_ref,
          admissible_evidence_a: [...evidenceA],
          admissible_evidence_b: [...evidenceB],
          why: '两个 Lens 的可接受证据标准没有交集；一方的推论在另一方标准下可能不可接受',
          incompatible: true,
        })
        incompatible.push({ kind: 'evidence_standard_incommensurability', lens_a_ref: a.lens_ref, lens_b_ref: b.lens_ref })
      }

      const targets = new Set([...a.claims.map(claim => claim.target), ...b.claims.map(claim => claim.target)])
      for (const target of targets) {
        if (target === '') continue
        const claimA = a.claims.find(claim => claim.target === target)
        const claimB = b.claims.find(claim => claim.target === target)
        if (claimA === undefined || claimB === undefined) continue
        const key = normalizedTarget(target)
        if (claimA.stance === claimB.stance) {
          if (claimA.statement !== claimB.statement) {
            conclusionDifferences.push({
              target, target_key: key,
              lens_a_ref: a.lens_ref, lens_b_ref: b.lens_ref,
              stance_a: claimA.stance, stance_b: claimB.stance,
              statement_a: claimA.statement, statement_b: claimB.statement,
              difference_type: 'same_stance_different_formulation',
              incompatible: false,
            })
          }
          continue
        }
        const opposite = (claimA.stance === 'supports' && claimB.stance === 'challenges')
          || (claimA.stance === 'challenges' && claimB.stance === 'supports')
        if (opposite) {
          const entry = {
            target, target_key: key,
            lens_a_ref: a.lens_ref, lens_b_ref: b.lens_ref,
            stance_a: claimA.stance, stance_b: claimB.stance,
            statement_a: claimA.statement, statement_b: claimB.statement,
            difference_type: 'opposing_conclusion',
            incompatible: true,
            why: '两个 Lens 对同一解释对象给出相反结论；不能平均成中性表述',
          }
          conclusionDifferences.push(entry)
          incompatible.push({ kind: 'opposing_conclusion', target, lens_a_ref: a.lens_ref, lens_b_ref: b.lens_ref })
        } else {
          conclusionDifferences.push({
            target, target_key: key,
            lens_a_ref: a.lens_ref, lens_b_ref: b.lens_ref,
            stance_a: claimA.stance, stance_b: claimB.stance,
            statement_a: claimA.statement, statement_b: claimB.statement,
            difference_type: 'conditional_or_partial_conclusion',
            incompatible: false,
            why: '结论差异可能来自条件/范围；需要在指定条件下比较',
          })
        }
      }
    }
  }

  const complementary = []
  for (const observation of perLens.flatMap(lens => [...lens.observations])) {
    if (!sharedObservations.includes(observation) && !complementary.some(entry => entry.observation === observation)) {
      complementary.push({ observation, observed_by: perLens.filter(lens => lens.observations.has(observation)).map(lens => lens.lens_ref) })
    }
  }
  const blindSpotExplanations = []
  for (const lens of perLens) {
    for (const excluded of lens.excluded) {
      for (const other of perLens) {
        if (other.lens_ref.ref_id !== lens.lens_ref.ref_id && other.observations.has(excluded)) {
          blindSpotExplanations.push({ lens: lens.lens_ref, blind_spot: excluded, covered_by: other.lens_ref, note: '该材料被另一 Lens 观察到，可能是本 Lens 的盲点' })
        }
      }
    }
  }
  const notComparable = []
  if (coverageKeys.size > 1) notComparable.push({ reason: 'scope_mismatch', message: '材料范围不同' })
  for (const condition of []) notComparable.push(condition)
  const unresolved = [...new Set(perLens.flatMap(lens => [...lens.unresolved]))]
  return {
    ok: errors.length === 0,
    shared_observations: sharedObservations,
    shared_interpretation_targets: [...new Set(perLens.flatMap(lens => lens.claims.map(claim => claim.target)).filter(target => perLens.every(lens => lens.claims.some(claim => claim.target === target))))],
    conclusion_differences: conclusionDifferences,
    premise_differences: premiseDifferences,
    evidence_standard_differences: evidenceStandardDifferences,
    differences: [...conclusionDifferences, ...premiseDifferences, ...evidenceStandardDifferences],
    complementary,
    incompatible,
    not_comparable: notComparable,
    blind_spot_explanations: blindSpotExplanations,
    evidence_gaps: perLens.flatMap(lens => [...lens.excluded].map(text => ({ lens_ref: lens.lens_ref, text }))),
    unresolved,
    source_applications: list.map(application => ({ lens_ref: application.lens_ref, lens_version: application.lens_version, status: application.status })),
    errors,
    method: 'structured-semantic/v2',
  }
}
