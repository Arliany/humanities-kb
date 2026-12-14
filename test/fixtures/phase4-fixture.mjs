/**
 * Phase 4 fixture and deterministic multi-stage fake model.
 */

import { createRcaFixture } from './rca-fixture.mjs'

function parseBlock(prompt, name) {
  const start = prompt.lastIndexOf(`<${name}>`)
  const end = prompt.indexOf(`</${name}>`, start)
  if (start === -1 || end === -1) return null
  try { return JSON.parse(prompt.slice(start + name.length + 2, end).trim()) } catch { return null }
}

export function phase4Request(fixture, overrides = {}) {
  return {
    request_id: 'phase4-test',
    scope: {
      cards: [{ ref_type: 'knowledge_card', ref_id: fixture.cardId }],
      concepts: [
        { ref_type: 'hce_concept', ref_id: fixture.concepts.A.object_id },
        { ref_type: 'hce_concept', ref_id: fixture.concepts.B.object_id },
      ],
      claims: [{ ref_type: 'epistemic_claim', ref_id: fixture.claimId }],
      allow_cross_book: false,
      discipline_filter: ['sociology'],
    },
    focus_snapshot_ref: fixture.snapshot.object_id,
    limits: {
      max_sources: 10, max_theories: 4, max_lenses: 4, max_applications: 6,
      max_bridges: 4, max_framework_candidates: 2, max_model_calls: 20,
      max_context_chars: 60000, model_timeout_ms: 1000, max_concurrent_applications: 2,
    },
    policy: { interpret_with_model: false, require_adversarial_review: true, auto_publish: false },
    dry_run: true,
    ...overrides,
  }
}

export function createPhase4Chat(fixture) {
  const calls = []
  const chat = async (prompt, options = {}) => {
    calls.push({ prompt, options })
    if (prompt.includes('Theory Profile Prompt')) {
      return JSON.stringify({ candidates: [{
        theory_key: 'theory_identity_a',
        theory_label: '认同形成理论',
        alternative_names: [],
        central_problem: '集体认同如何形成并维持',
        discipline_contexts: ['sociology'],
        ontological_commitments: ['认同是关系性过程'],
        epistemological_commitments: ['以可观察符号实践为证据'],
        value_commitments: [],
        explanatory_targets: ['群体动员'],
        methods_and_evidence_standards: ['文本与民族志'],
        scope_conditions: ['现代社会运动'],
        known_limits: ['不解释面对面小群体'],
        internal_debates: ['符号与实践权重不同'],
        external_criticisms: ['低估制度强制'],
        core_concept_refs: [{ ref_type: 'hce_concept', ref_id: fixture.concepts.A.object_id }],
        core_claim_refs: [{ ref_type: 'epistemic_claim', ref_id: fixture.claimId }],
        mechanism_refs: [],
        schema_refs: [],
        source_card_refs: [{ ref_type: 'knowledge_card', ref_id: fixture.cardId }],
        generation_basis: 'cross_source_synthesis',
        unresolved_fields: ['value_commitments'],
      }] })
    }
    if (prompt.includes('Cognitive Lens Prompt')) {
      const data = parseBlock(prompt, 'DATA') ?? {}
      const theoryRefs = (data.theories ?? []).map(theory => theory.ref).filter(Boolean)
      const lens = (key, name, extra) => ({
        lens_key: key,
        lens_name: name,
        lens_kind: 'disciplinary_method',
        theory_refs: theoryRefs,
        tradition_refs: [],
        ontological_assumptions: ['社会事实是关系性的'],
        epistemological_assumptions: ['解释必须回到可定位材料'],
        value_assumptions: [],
        typical_questions: ['材料中哪些因素被强调？'],
        attention_targets: ['符号边界', '制度条件'],
        analysis_procedure: ['定位材料', '识别因素', '比较替代解释'],
        interpretation_rules: ['不得把相关写成因果'],
        admissible_evidence: ['可回查文本'],
        forbidden_inferences: ['不得由相似性推出影响'],
        known_blind_spots: ['可能忽略物质条件'],
        scope_and_limits: '仅限现代社会群体',
        source_refs: [],
        unresolved_fields: [],
        ...extra,
      })
      return JSON.stringify({ candidates: [lens('lens_symbolic', '符号边界视角'), lens('lens_institutional', '制度条件视角', { attention_targets: ['制度条件', '资源分配'] })] })
    }
    if (prompt.includes('Independent Lens Application')) {
      const data = parseBlock(prompt, 'DATA') ?? {}
      const allowedEvidence = parseBlock(prompt, 'ALLOWED_EVIDENCE') ?? []
      const lensName = data.lens?.name ?? 'unknown'
      const isSymbolic = lensName.includes('符号')
      return JSON.stringify({
        lens_ref: data.lens?.lens_ref,
        explanandum: '集体认同的形成',
        observations: isSymbolic ? ['共同符号把成员联系起来'] : ['制度条件塑造群体边界'],
        salient_factors: isSymbolic ? ['符号边界'] : ['制度条件'],
        interpretations: isSymbolic ? ['认同通过符号实践形成'] : ['认同受制度安排约束'],
        interpretation_claims: [{
          target: '集体认同的形成机制',
          stance: isSymbolic ? 'supports' : 'challenges',
          statement: isSymbolic ? '符号实践是认同形成的主要机制' : '制度条件才是认同边界的主要机制',
          rationale: isSymbolic ? '材料显示符号被反复使用' : '材料显示制度分配边界',
          claim_refs: [{ ref_type: 'epistemic_claim', ref_id: fixture.claimId }],
          evidence_refs: allowedEvidence.length > 0 ? [{ evidence_ref_id: allowedEvidence[0].evidence_ref_id }] : [],
        }],
        supporting_claim_refs: [{ ref_type: 'epistemic_claim', ref_id: fixture.claimId }],
        evidence_refs: allowedEvidence.length > 0 ? [{ evidence_ref_id: allowedEvidence[0].evidence_ref_id }] : [],
        excluded_or_unexplained_material: isSymbolic ? ['制度条件未被充分解释'] : ['符号意义未被充分解释'],
        known_blind_spots_triggered: [],
        unresolved_questions: ['两种解释如何互补？'],
        scope_and_confidence_notes: '候选解释，范围有限',
      })
    }
    if (prompt.includes('Interdisciplinary Bridge Discovery')) {
      const allowedEvidence = parseBlock(prompt, 'ALLOWED_EVIDENCE') ?? []
      return JSON.stringify({ candidates: [{
        bridge_id: 'bridge_symbol_identity',
        source_concept_ref: { ref_type: 'hce_concept', ref_id: fixture.concepts.A.object_id },
        target_concept_ref: { ref_type: 'hce_concept', ref_id: fixture.concepts.B.object_id },
        source_theory_ref: null,
        target_theory_ref: null,
        bridge_type: 'partially_overlaps',
        bridge_rule: '仅在“维持群体边界”这一功能上可比较，不主张概念等同。',
        additional_assumptions: ['两个概念都接受符号边界可观察'],
        non_equivalences: ['制度维度不能还原为符号维度'],
        claim_id: fixture.claimId,
        evidence_refs: allowedEvidence.length > 0 ? [{ evidence_ref_id: allowedEvidence[0].evidence_ref_id }] : [],
        scope: ['现代社会群体'],
        exclusions: [],
        unresolved: [],
      }] })
    }
    if (prompt.includes('Integrative Framework Assembly')) {
      const data = parseBlock(prompt, 'DATA') ?? {}
      return JSON.stringify({ candidates: [{
        framework_key: 'framework_identity_a',
        title: '认同的符号—制度框架',
        central_problem: '集体认同如何形成并维持',
        framework_scope: { disciplines: ['sociology', 'anthropology'], topics: ['集体认同'], excluded_questions: ['个体神经机制'] },
        theory_refs: (data.theories ?? []).map(theory => theory.ref).filter(Boolean),
        lens_refs: (data.lenses ?? []).map(lens => lens.ref).filter(Boolean),
        structure_refs: [], mechanism_refs: [],
        concept_refs: [
          { ref_type: 'hce_concept', ref_id: fixture.concepts.A.object_id },
          { ref_type: 'hce_concept', ref_id: fixture.concepts.B.object_id },
        ],
        constituent_schema_refs: [], claim_refs: [{ ref_type: 'epistemic_claim', ref_id: fixture.claimId }],
        disciplinary_bridges: data.bridges ?? [],
        shared_commitments: ['认同是关系性过程'],
        unresolved_disagreements: ['符号与制度的解释权重不同'],
        open_questions: ['制度如何改变符号实践？'],
        coverage_gaps: [],
        explanatory_limits: ['不解释个体心理机制'],
        evolution_notes: [],
        claims_unified_theory: false,
      }] })
    }
    return JSON.stringify({ verdict: 'keep', issues: [] })
  }
  return { chat, calls }
}

export async function createPhase4Fixture() {
  const base = await createRcaFixture()
  return { ...base, phase4Request: (overrides) => phase4Request(base, overrides), phase4Chat: () => createPhase4Chat(base) }
}
