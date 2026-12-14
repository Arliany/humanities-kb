/**
 * PCD fixture: RCA knowledge base + deterministic mining/adjudication chat.
 */

import { createRcaFixture } from './rca-fixture.mjs'

function block(prompt, name) {
  const start = prompt.lastIndexOf(`<${name}>`)
  const end = prompt.indexOf(`</${name}>`, start)
  if (start === -1 || end === -1) return null
  try { return JSON.parse(prompt.slice(start + name.length + 2, end).trim()) } catch { return null }
}

export function pcdRequest(fixture, overrides = {}) {
  return {
    request_id: 'pcd-test',
    scope: {
      cards: [{ ref_type: 'knowledge_card', ref_id: fixture.cardId }],
      concepts: [
        { ref_type: 'hce_concept', ref_id: fixture.concepts.A.object_id },
        { ref_type: 'hce_concept', ref_id: fixture.concepts.B.object_id },
      ],
      claims: [{ ref_type: 'epistemic_claim', ref_id: fixture.claimId }],
      include_types: ['claims', 'relations', 'theories', 'lenses', 'frameworks'],
      allow_cross_book: false,
      discipline_filter: ['sociology'],
    },
    focus_snapshot_ref: fixture.snapshot.object_id,
    limits: { max_sources: 10, max_claims: 10, max_candidates: 4, max_evidence: 20, max_model_calls: 10, max_context_chars: 60000, model_timeout_ms: 1000 },
    policy: { dry_run: true, auto_approve_gap: false, auto_apply_focus: false, allow_phase4_unverified_context: false },
    dry_run: true,
    ...overrides,
  }
}

export function createPcdChat(fixture, options = {}) {
  const calls = []
  const gap = {
    gap_key: 'gap:theory_conflict:identity',
    gap_type: 'theory_conflict',
    source_type: 'cross_source_conflict',
    description: '符号边界与制度条件对集体认同的解释权重存在冲突',
    detected_in_refs: [{ ref_type: 'hce_concept', ref_id: fixture.concepts.A.object_id }],
    supporting_evidence_refs: [],
    why_it_matters: '影响群体动员的解释与材料选择',
    candidate_questions: ['符号边界在什么条件下优先于制度条件？', '两种机制是否可分离检验？'],
    risk_and_uncertainty: '当前材料只覆盖单一案例，可能不是理论冲突而是范围差异。',
    scope: { disciplines: ['sociology'], conditions: ['现代社会群体'] },
    priority: { long_term_focus_match: 0.8, explanatory_impact: 0.8, evidence_strength: 0.5, counterexample_pressure: 0.7, actionability: 0.6, research_cost: 0.4, uncertainty: 0.6 },
    coverage_boundary: '当前仅覆盖本书两章',
    ...options.gap,
  }
  const chat = async (prompt, callOptions = {}) => {
    calls.push({ prompt, options: callOptions })
    if (prompt.includes('PCD Candidate Mining')) {
      const evidence = block(prompt, 'ALLOWED_EVIDENCE') ?? []
      return JSON.stringify({ candidates: [{
        source_type: options.sourceType ?? 'cross_source_conflict',
        detected_in_refs: [{ ref_type: 'hce_concept', ref_id: fixture.concepts.A.object_id }],
        supporting_evidence_refs: evidence.length > 0 ? [{ evidence_ref_id: evidence[0] }] : [],
        clue: '两种解释对同一对象的权重不同',
        scope: { disciplines: ['sociology'] },
        why_not_search_omission: '来源来自已检索并通过验证的对象，不是关键词未命中',
        uncertainty: ['范围有限'],
      }] })
    }
    if (prompt.includes('PCD Gap Adjudication')) {
      const evidence = block(prompt, 'ALLOWED_EVIDENCE') ?? []
      return JSON.stringify({ candidates: [{
        ...gap,
        supporting_evidence_refs: gap.supporting_evidence_refs.length > 0 ? gap.supporting_evidence_refs : (evidence.length > 0 ? [{ evidence_ref_id: evidence[0] }] : []),
      }] })
    }
    return JSON.stringify({})
  }
  return { chat, calls, gap }
}

export async function createPcdFixture() {
  const base = await createRcaFixture()
  return { ...base, pcdRequest: overrides => pcdRequest(base, overrides), pcdChat: options => createPcdChat(base, options) }
}
