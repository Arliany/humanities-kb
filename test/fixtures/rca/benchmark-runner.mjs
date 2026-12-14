/**
 * Deterministic benchmark runner for the RCA normalization/validation pipeline.
 *
 * This is deliberately NOT a model-quality benchmark: candidates come from the
 * authored cases, not from an LLM. It measures whether the deterministic gate
 * classifies type, direction, family, review status and auto-publish readiness
 * as labelled. The report says so explicitly.
 */

import { RELATION_TYPES } from '../../../lib/hce/constants.js'
import { resolveRcaScope } from '../../../lib/hce/rca/scope.js'
import { buildRcaContext } from '../../../lib/hce/rca/context-builder.js'
import { normalizeRcaCandidate } from '../../../lib/hce/rca/relation-normalizer.js'
import { validateHceRelationCandidate } from '../../../lib/hce/rca/validator.js'

function ratio(numerator, denominator) {
  return denominator === 0 ? null : Number((numerator / denominator).toFixed(4))
}

export async function runBenchmark(fixture, cases) {
  const resolved = await resolveRcaScope(fixture.context, {
    scope: fixture.scope(),
    limits: { max_sources: 10, max_relation_candidates: 50, max_model_calls: 10 },
    policy: { auto_publish_explicit_relations: true },
    query: '',
  })
  const rcaContext = await buildRcaContext(fixture.context, resolved)
  const results = []
  for (const testCase of cases) {
    const normalized = await normalizeRcaCandidate(fixture.context, testCase.raw, rcaContext, resolved, { index: 0, runId: 'rca_benchmark' })
    const validation = await validateHceRelationCandidate(fixture.context, normalized, {
      resolved,
      rcaContext,
      persistClaim: false,
      runId: 'rca_benchmark',
      checkCounterevidence: true,
    })
    const predictedType = validation.relation?.data?.relation_type ?? normalized.relation_type ?? null
    const predictedFamily = validation.relation?.data?.relation_family ?? RELATION_TYPES[predictedType]?.family ?? null
    const predictedDirection = (validation.relation?.data?.participants ?? normalized.participants ?? []).map(participant => participant.ref.ref_id)
    const symmetric = (validation.relation?.data?.directionality ?? normalized.directionality) === 'symmetric'
    const expectedDirection = testCase.expected.direction
    const directionMatches = expectedDirection === undefined
      || (symmetric
        ? JSON.stringify([...predictedDirection].sort()) === JSON.stringify([...expectedDirection].sort())
        : JSON.stringify(predictedDirection) === JSON.stringify(expectedDirection))
    const publishReady = validation.candidate_status === 'ready'
      && normalized.generation_basis === 'explicit_textual'
      && resolved.policy.auto_publish_explicit_relations === true
    results.push({
      id: testCase.id,
      rationale: testCase.rationale,
      expected: testCase.expected,
      predicted: {
        status: validation.candidate_status,
        type: predictedType,
        family: predictedFamily,
        direction: predictedDirection,
        symmetric,
        publish_ready: publishReady,
        errors: validation.errors.map(entry => entry.code),
        warnings: validation.warnings.map(entry => entry.code),
      },
      type_correct: testCase.expected.type === undefined || predictedType === testCase.expected.type,
      family_correct: testCase.expected.family === undefined || predictedFamily === testCase.expected.family,
      direction_correct: directionMatches,
      status_correct: predictedType !== null && validation.candidate_status === testCase.expected.status,
    })
  }
  const total = results.length
  const expectedPublish = results.filter(entry => entry.expected.publish === true)
  const blockedLabels = results.filter(entry => entry.expected.status === 'blocked')
  const predictedPublish = results.filter(entry => entry.predicted.publish_ready === true)
  const truePositivePublish = expectedPublish.filter(entry => entry.predicted.publish_ready === true)
  const falsePositivePublish = predictedPublish.filter(entry => entry.expected.publish !== true)
  const families = new Set(results.map(entry => entry.expected.family).filter(Boolean))
  return {
    total,
    families_covered: [...families],
    family_count: families.size,
    type_accuracy: ratio(results.filter(entry => entry.type_correct).length, total),
    family_accuracy: ratio(results.filter(entry => entry.family_correct).length, total),
    direction_accuracy: ratio(
      results.filter(entry => entry.expected.direction !== undefined && entry.direction_correct).length,
      results.filter(entry => entry.expected.direction !== undefined).length,
    ),
    status_accuracy: ratio(results.filter(entry => entry.status_correct).length, total),
    publish_precision: ratio(truePositivePublish.length, predictedPublish.length),
    publish_recall: ratio(truePositivePublish.length, expectedPublish.length),
    auto_publish_false_positives: falsePositivePublish.map(entry => entry.id),
    blocked_expected: blockedLabels.length,
    blocked_correct: blockedLabels.filter(entry => entry.predicted.status === 'blocked').length,
    results,
    note: '确定性管线基准：候选由人工编写的 case 提供，不是 LLM 抽取质量；publish_ready 为门禁就绪度，dry-run 未持久化 Claim。',
  }
}
