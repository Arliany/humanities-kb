/**
 * RCA counterevidence search.
 *
 * The result of this module is never a "counterexample" by itself: search hits
 * only tell a reviewer where to look. A hit becomes evidence only when the model
 * cites its snippet key as `counterevidence_refs`, and then it goes through the
 * same Phase 1 evidence verifier as support evidence.
 *
 * @module humanities-kb/lib/hce/rca/counterevidence
 */

import { searchKnowledge } from '../../search/hybrid.js'
import { createScopeFilter, filterSearchHit } from './scope-filter.js'
import { HIGH_RISK_RELATION_TYPES, RCA_CODES } from './constants.js'

function labelOf(rcaContext, ref) {
  return rcaContext?.endpoints?.find(entry => entry.ref_type === ref.ref_type && entry.ref_id === ref.ref_id)?.label ?? ref.ref_id
}

/** Deterministic challenge queries derived from the candidate, not from a score. */
export function buildCounterQueries(candidate, rcaContext) {
  const labels = (candidate.participants ?? []).map(participant => labelOf(rcaContext, participant.ref))
  const relationType = candidate.relation_type ?? '关系'
  const queries = [`${labels.join(' ')} ${relationType} 反例 争议 不同解释`]
  if (relationType === 'causes') queries.push(`${labels.join(' ')} 混杂因素 替代解释 因果识别`)
  if (['partially_equivalent_to', 'functionally_analogous_to', 'incommensurable_with'].includes(relationType)) {
    queries.push(`${labels.join(' ')} 定义差异 不可通约 翻译 等价`)
  }
  if (relationType === 'feeds_back_to') queries.push(`${labels.join(' ')} 反向因果 单向影响`)
  return queries
}

/**
 * Search for material that might challenge a candidate.
 * @returns {Promise<object>} `{ attempted, coverage, queries, hits, warnings, high_risk }`.
 */
export async function searchRcaCounterevidence(context, candidate, rcaContext, resolved, state = {}) {
  const highRisk = HIGH_RISK_RELATION_TYPES.includes(candidate.relation_type)
  const queries = buildCounterQueries(candidate, rcaContext)
  const warnings = []
  if (state.signal?.aborted === true) {
    return { attempted: false, coverage: 'cancelled', queries, hits: [], warnings, high_risk: highRisk }
  }
  if (typeof context.index === 'undefined') {
    warnings.push({ code: RCA_CODES.EVIDENCE_UNVERIFIABLE, message: '没有索引，无法执行反证检索；本候选不能视为已完成反例检查' })
    return { attempted: false, coverage: 'no_index', queries, hits: [], warnings, high_risk: highRisk }
  }
  const hits = []
  let excluded = 0
  let unresolved = 0
  let coverage = 'fulltext_only'
  const filter = createScopeFilter(resolved ?? {})
  for (const query of queries) {
    try {
      const result = await searchKnowledge(context, {
        query,
        limit: 5,
        ownerKinds: ['item', 'chapter'],
        useVector: context.allowVectorSearch === true,
      })
      if (result.vector?.available === true) coverage = 'hybrid'
      for (const hit of result.hits ?? []) {
        const gate = await filterSearchHit(context, hit, filter)
        if (gate.allowed !== true) {
          if (gate.reason === 'scope_unresolved') unresolved += 1
          else excluded += 1
          continue
        }
        if (!hits.some(entry => entry.owner_kind === hit.owner_kind && entry.owner_id === hit.owner_id)) {
          hits.push({
            owner_kind: hit.owner_kind,
            owner_id: hit.owner_id,
            score: hit.score ?? null,
            note: '检索命中只供复核，不是证据',
          })
        }
      }
    } catch (error) {
      warnings.push({ code: RCA_CODES.EVIDENCE_UNVERIFIABLE, message: `反证检索失败：${String(error?.message ?? error)}` })
    }
  }
  if (excluded > 0) warnings.push({ code: RCA_CODES.EVIDENCE_UNVERIFIABLE, message: `反证检索命中 ${excluded} 条超出授权书籍范围，已排除` })
  if (unresolved > 0) warnings.push({ code: RCA_CODES.EVIDENCE_UNVERIFIABLE, message: `反证检索命中 ${unresolved} 条无法解析来源 lineage，已排除` })
  if (highRisk && hits.length === 0) {
    warnings.push({ code: RCA_CODES.EVIDENCE_UNVERIFIABLE, message: '高风险关系未检索到挑战材料；这不等于反例不存在，发布前需人工复核' })
  }
  if (coverage === 'fulltext_only' && highRisk) {
    warnings.push({ code: RCA_CODES.EVIDENCE_UNVERIFIABLE, message: '高风险关系的反证检索只使用全文覆盖：未完成向量语义检索，不声称多源验证' })
  }
  return {
    attempted: true,
    coverage,
    queries,
    hits: hits.slice(0, 10),
    excluded,
    unresolved,
    warnings,
    high_risk: highRisk,
    searched_sources: new Set(hits.map(hit => hit.owner_id)).size,
  }
}
