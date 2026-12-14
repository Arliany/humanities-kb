/**
 * Phase 6 research plan builder and validator.
 *
 * @module humanities-kb/lib/hce/phase6/plan-builder
 */

import { PHASE6_CODES } from './constants.js'

export function validateResearchPlan(plan) {
  const errors = []
  if (plan === null || typeof plan !== 'object') return { ok: false, errors: [{ code: PHASE6_CODES.PLAN_INVALID, message: '缺少研究计划' }] }
  if (String(plan.research_question ?? '').trim() === '') errors.push({ code: PHASE6_CODES.PLAN_INVALID, message: '缺少 research_question' })
  if ((plan.theory_candidates ?? []).length < 2) errors.push({ code: PHASE6_CODES.PLAN_INVALID, message: '至少两个理论候选（含替代解释）' })
  if (String(plan.alternative_explanation ?? '').trim() === '') errors.push({ code: PHASE6_CODES.PLAN_INVALID, message: '缺少替代解释' })
  if ((plan.methods ?? []).length === 0) errors.push({ code: PHASE6_CODES.PLAN_INVALID, message: '缺少方法' })
  if ((plan.falsification_conditions ?? []).length === 0) errors.push({ code: PHASE6_CODES.PLAN_INVALID, message: '缺少反证条件' })
  if ((plan.risks ?? []).length === 0) errors.push({ code: PHASE6_CODES.PLAN_INVALID, message: '缺少风险' })
  if ((plan.materials ?? []).length === 0) errors.push({ code: PHASE6_CODES.PLAN_INVALID, message: '缺少材料范围' })
  return { ok: errors.length === 0, errors }
}

export function buildResearchPlan(request) {
  const plan = {
    research_question: request.research_question ?? '',
    theory_candidates: request.theory_candidates ?? [],
    alternative_explanation: request.alternative_explanation ?? '',
    materials: request.materials ?? [],
    methods: request.methods ?? [],
    falsification_conditions: request.falsification_conditions ?? [],
    risks: request.risks ?? [],
    expected_observations: request.expected_observations ?? [],
    ethics: request.ethics ?? [],
    version: 1,
  }
  return { plan, validation: validateResearchPlan(plan) }
}
