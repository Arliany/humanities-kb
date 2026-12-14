/**
 * Phase 6 practice adapter over the existing five-stage practice workflow.
 *
 * @module humanities-kb/lib/hce/phase6/practice-adapter
 */

import { applyCase, getCase } from '../../practice/store.js'
import { PHASE6_CODES } from './constants.js'

export async function runPracticeStage(context, execution, stage, payload) {
  if (execution.status !== 'approved_to_execute' && execution.status !== 'executing') {
    throw Object.assign(new Error(`执行状态 ${execution.status} 不允许实践阶段`), { code: PHASE6_CODES.PLAN_NOT_APPROVED })
  }
  if (stage === 'fit') {
    if ((payload?.candidates ?? []).length < 2) throw Object.assign(new Error('Practice Fit 至少两个候选理论（含替代解释）'), { code: PHASE6_CODES.PRACTICE_INVALID })
    if (String(payload?.mismatch ?? '').trim() === '') throw Object.assign(new Error('Practice Fit 必须写明错配/不适用之处'), { code: PHASE6_CODES.PRACTICE_INVALID })
  }
  if (stage === 'design') {
    if (String(payload?.ethics ?? '').trim() === '') throw Object.assign(new Error('Practice Design 必须写伦理边界'), { code: PHASE6_CODES.PRACTICE_INVALID })
    if (String(payload?.verification ?? '').trim() === '') throw Object.assign(new Error('Practice Design 必须写验证/反证条件'), { code: PHASE6_CODES.PRACTICE_INVALID })
  }
  const result = await applyCase(context, {
    action: stage,
    ...(execution.practice_case_id === null ? {} : { case_id: execution.practice_case_id }),
    [stage]: payload,
  })
  const caseId = result.case_id ?? result.case?.case_id ?? execution.practice_case_id
  return { ok: true, stage, case_id: caseId, result, case: await getCase(context.root, caseId) }
}

export async function inspectPracticeCase(context, caseId) {
  const record = await getCase(context.root, caseId)
  if (record === undefined) throw Object.assign(new Error(`实践案例不存在：${caseId}`), { code: PHASE6_CODES.REFERENCE_UNRESOLVED })
  return record
}
