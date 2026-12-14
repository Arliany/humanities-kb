/**
 * Gap identity, deduplication and transparent prioritisation.
 *
 * @module humanities-kb/lib/hce/pcd/gap-identity
 */

import { createHash } from 'node:crypto'

import { listHceObjects } from '../store.js'
import { PCD_CODES } from './constants.js'

export function gapContentHash(data) {
  return createHash('sha256').update(JSON.stringify({
    gap_type: data.gap_type,
    description: data.description,
    detected_in_refs: data.detected_in_refs,
    supporting_evidence_refs: data.supporting_evidence_refs,
    scope: data.scope ?? null,
    source_type: data.source_type ?? null,
  })).digest('hex').slice(0, 16)
}

export function buildGapKey(data) {
  if (typeof data.gap_key === 'string' && data.gap_key.trim() !== '') return data.gap_key
  const scope = data.scope ?? {}
  return `gap:${data.gap_type}:${createHash('sha256').update(JSON.stringify({
    description: data.description,
    disciplines: [...(scope.disciplines ?? [])].sort(),
    time_range: scope.time_range ?? null,
    population: scope.population_or_object ?? null,
    sources: [...(data.detected_in_refs ?? [])].map(ref => `${ref.ref_type}:${ref.ref_id}`).sort(),
  })).digest('hex').slice(0, 20)}`
}

export async function findExistingGap(context, gapKey) {
  const gaps = await listHceObjects(context.root, 'research_gap')
  return gaps.find(gap => gap.data?.gap_key === gapKey || gap.data?.proposed_gap_key === gapKey) ?? null
}

export function prioritizeGap(candidate, context = {}) {
  const breakdown = [
    { dimension: 'long_term_focus_match', score: candidate.priority?.long_term_focus_match ?? 0.5, reason: '与用户长期研究目标的匹配；来自显式 Focus 或快照，不自动推断' },
    { dimension: 'explanatory_impact', score: candidate.priority?.explanatory_impact ?? 0.5, reason: '对核心解释结构的影响，依据来源对象的中心问题与争论' },
    { dimension: 'evidence_strength', score: candidate.priority?.evidence_strength ?? 0.5, reason: '证据强度与可追溯程度；不是理论真假' },
    { dimension: 'counterexample_pressure', score: candidate.priority?.counterexample_pressure ?? 0.5, reason: '是否存在关键反例或理论冲突' },
    { dimension: 'actionability', score: candidate.priority?.actionability ?? 0.5, reason: '能否用现有材料继续推进' },
    { dimension: 'research_cost', score: candidate.priority?.research_cost ?? 0.5, reason: '预期研究成本；越高表示成本越高' },
    { dimension: 'uncertainty', score: candidate.priority?.uncertainty ?? 0.5, reason: '未确定因素与风险；不得被包装成把握程度' },
  ]
  const weighted = breakdown.reduce((sum, item) => sum + item.score, 0) / breakdown.length
  return {
    breakdown,
    composite: Number(weighted.toFixed(4)),
    caveat: 'priority 是可解释排序，不是研究价值或理论真实性的客观度量；不得写入 epistemic confidence。',
  }
}

export function assertNoAutoApproval(status) {
  if (!['detected', 'proposed', 'rejected', 'deferred', 'exploratory', 'approved'].includes(status)) {
    throw Object.assign(new Error(`未知 Gap 状态：${status}`), { code: PCD_CODES.DECISION_INVALID })
  }
}
