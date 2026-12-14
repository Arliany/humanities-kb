/**
 * Plain HCE payloads used by the checks.
 *
 * Every factory returns an input object, not a normalized one, so the tests keep
 * exercising `normalizeHceObject` instead of a helper that already fixed things
 * up. References are wired to the fixture's real card/book/claim/schema/edge so a
 * "valid" object is valid for the actual resolver, not just on paper.
 */

import { RELATION_TYPES } from '../../lib/hce/constants.js'

export function ref(refType, refId, extra = {}) {
  return { ref_type: refType, ref_id: refId, ref_version: null, ...extra }
}

export function makeEvidence(fixture, role = 'supports', extra = {}) {
  return {
    source: ref('knowledge_card', fixture.cardId),
    locator: {
      book_id: fixture.bookId,
      chapter_id: fixture.chapterId,
      pdf_page: 12,
      printed_page: '7',
      edition: '测试版',
      anchor_snippet: '集体认同由共同符号与实践形成',
    },
    evidence_role: role,
    evidence_kind: 'textual_passage',
    note: role === 'challenges' ? '这段材料与关系描述存在张力。' : '这段材料支持对象的描述。',
    ...extra,
  }
}

export function makeConcept(fixture, options = {}) {
  const label = options.label ?? '集体认同'
  const discipline = options.discipline ?? 'sociology'
  return {
    object_type: 'concept',
    lifecycle_status: options.lifecycle ?? 'published',
    title: options.title ?? `${label}（测试语境）`,
    scope: { disciplines: [discipline], traditions: options.traditions ?? [] },
    data: {
      canonical_label: label,
      labels: [{ value: 'collective identity', language: 'en', label_type: 'translation' }],
      conceptual_definition: '在明确的群体符号与制度语境中，成员对共同归属的自我理解。',
      disciplinary_contexts: [{
        discipline,
        subfield: 'collective behavior',
        definition_note: '该学科内的用法说明。',
        theory_refs: [],
      }],
      conceptual_boundaries: ['不同于个体身份'],
      functions: ['解释群体动员的条件'],
      scope_conditions: ['现代群体与制度语境'],
      source_card_refs: [ref('knowledge_card', fixture.cardId)],
      claim_refs: [],
      related_sense_refs: [],
      unresolved_identity: false,
      ...(options.data ?? {}),
    },
    claim_refs: options.claimRefs ?? [ref('epistemic_claim', fixture.claimId)],
    source_refs: options.sourceRefs ?? [ref('knowledge_card', fixture.cardId, { role: 'source' })],
    evidence_refs: options.evidenceRefs ?? [makeEvidence(fixture)],
    provenance: {
      created_by: 'agent',
      derivation_kind: options.derivationKind ?? 'direct_extraction',
      derived_from: options.derivedFrom ?? [],
      generation_run_id: null,
      prompt_snapshot_id: null,
      change_reason: options.changeReason ?? '测试创建',
    },
    ...(options.extensions === undefined ? {} : { extensions: options.extensions }),
  }
}

export function makeRelation(fixture, options = {}) {
  const type = options.type ?? 'explains'
  const definition = RELATION_TYPES[type] ?? { family: 'explanatory', directionality: 'directed' }
  return {
    object_type: 'relation',
    lifecycle_status: options.lifecycle ?? 'published',
    title: options.title ?? `${type} 测试关系`,
    scope: { disciplines: options.disciplines ?? ['sociology'] },
    data: {
      relation_type: type,
      relation_family: options.family ?? definition.family,
      arity: options.arity ?? (definition.directionality === 'nary' ? 'nary' : 'binary'),
      directionality: options.directionality ?? definition.directionality,
      participants: options.participants ?? [],
      mechanism_explanation: options.mechanismExplanation ?? '两个概念通过共同的符号边界与制度条件形成该关系。',
      conditions: options.conditions ?? ['存在共同的符号边界'],
      scope_note: options.scopeNote ?? '仅在明确界定的现代群体语境中成立。',
      boundary_conditions: options.boundaryConditions ?? ['不能推广到所有群体'],
      reciprocal_group_id: options.reciprocalGroupId ?? null,
      related_genealogy_edge_refs: options.genealogyRefs ?? [],
      linked_schema_refs: options.schemaRefs ?? [],
      claim_id: options.claimId ?? fixture.claimId,
      alternative_explanations: options.alternatives ?? ['也可能由制度压力单独解释'],
      counterevidence_refs: options.counterevidenceRefs ?? [],
      ...(options.data ?? {}),
    },
    claim_refs: options.claimRefs ?? [ref('epistemic_claim', options.claimId ?? fixture.claimId)],
    source_refs: options.sourceRefs ?? [ref('knowledge_card', fixture.cardId, { role: 'source' })],
    evidence_refs: options.evidenceRefs ?? [makeEvidence(fixture)],
    provenance: {
      created_by: 'agent',
      derivation_kind: options.derivationKind ?? 'agent_inference',
      derived_from: options.derivedFrom ?? [ref('epistemic_claim', fixture.claimId)],
      generation_run_id: null,
      prompt_snapshot_id: null,
      change_reason: options.changeReason ?? '测试创建',
    },
    ...(options.extensions === undefined ? {} : { extensions: options.extensions }),
  }
}

export function makeMechanism(fixture, options = {}) {
  return {
    object_type: 'mechanism',
    lifecycle_status: options.lifecycle ?? 'published',
    title: options.title ?? '认同形成机制',
    scope: { disciplines: ['sociology'] },
    data: {
      explanandum: '群体成员为何形成稳定的共同归属感。',
      mechanism_type: 'social_psychological',
      inputs: [],
      stages: options.stages ?? [{
        stage_id: 'stage_01',
        ordinal: 1,
        description: '共同符号被反复使用，成员逐渐共享其意义。',
        participant_refs: [],
        relation_refs: options.relationRefs ?? [],
        claim_id: options.claimId ?? fixture.claimId,
        evidence_refs: [makeEvidence(fixture)],
      }],
      enabling_conditions: ['持续的面对面或媒介互动'],
      trigger_conditions: ['外部边界被强调'],
      moderators: [],
      mediators: [],
      feedback_relation_refs: [],
      outputs: ['稳定的群体归属感'],
      alternative_mechanisms: ['纯粹的制度强制解释'],
      failure_conditions: ['符号意义完全分裂'],
      scope_note: '现代群体语境。',
      linked_theory_refs: options.theoryRefs ?? [],
      linked_schema_refs: options.schemaRefs ?? [],
    },
    claim_refs: options.claimRefs ?? [ref('epistemic_claim', fixture.claimId)],
    source_refs: options.sourceRefs ?? [ref('knowledge_card', fixture.cardId, { role: 'source' })],
    evidence_refs: options.evidenceRefs ?? [makeEvidence(fixture)],
    provenance: {
      created_by: 'agent',
      derivation_kind: 'agent_inference',
      derived_from: options.derivedFrom ?? [ref('epistemic_claim', fixture.claimId)],
      change_reason: '测试创建',
    },
  }
}

export function makeTheory(fixture, options = {}) {
  return {
    object_type: 'theory',
    lifecycle_status: options.lifecycle ?? 'published',
    title: options.title ?? '认同形成理论',
    scope: { disciplines: ['sociology'] },
    data: {
      theory_label: '认同形成理论',
      alternative_names: [],
      author_refs: [],
      tradition_refs: [],
      discipline_contexts: ['sociology'],
      central_problem: '群体归属如何形成并维持。',
      ontological_commitments: ['认同是关系性过程而非固定实体'],
      epistemological_commitments: ['以可观察的符号实践为证据'],
      value_commitments: [],
      core_concept_refs: options.conceptRefs ?? [],
      core_claim_refs: [ref('epistemic_claim', options.claimId ?? fixture.claimId)],
      mechanism_refs: options.mechanismRefs ?? [],
      explanatory_targets: ['群体动员'],
      methods_and_evidence_standards: ['文本与民族志材料'],
      scope_conditions: ['现代社会运动'],
      known_limits: ['不解释面对面小群体'],
      internal_debates: [],
      external_criticisms: [],
      source_card_refs: [ref('knowledge_card', fixture.cardId)],
      schema_refs: options.schemaRefs ?? [],
      ...(options.data ?? {}),
    },
    claim_refs: [ref('epistemic_claim', fixture.claimId)],
    source_refs: [ref('knowledge_card', fixture.cardId, { role: 'source' })],
    evidence_refs: [makeEvidence(fixture)],
    provenance: { created_by: 'agent', derivation_kind: 'cross_source_synthesis', derived_from: [ref('epistemic_claim', fixture.claimId)], change_reason: '测试创建' },
  }
}

export function makeLens(fixture, options = {}) {
  return {
    object_type: 'lens',
    lifecycle_status: options.lifecycle ?? 'published',
    title: options.title ?? '诠释学分析视角',
    scope: { disciplines: ['philosophy'] },
    data: {
      lens_name: '诠释学分析视角',
      lens_kind: 'interpretive_approach',
      tradition_refs: [],
      theory_refs: options.theoryRefs ?? [],
      epistemic_profile_refs: [],
      ontological_assumptions: ['意义在文本与读者的交互中形成'],
      epistemological_assumptions: ['解释必须回到文本锚点'],
      value_assumptions: [],
      typical_questions: ['这段文本在什么语境中成立？'],
      attention_targets: ['文本结构与历史语境'],
      analysis_procedure: ['定位文本锚点', '重建语境', '比较替代阅读'],
      interpretation_rules: ['不得把解释写成作者原意'],
      admissible_evidence: ['可定位的文本段落'],
      forbidden_inferences: ['不得由相似性推出影响关系'],
      known_blind_spots: ['难以处理量化材料'],
      scope_and_limits: '仅适用于文本与观念材料。',
      source_refs: [],
      ...(options.data ?? {}),
    },
    claim_refs: [],
    source_refs: [ref('knowledge_card', fixture.cardId, { role: 'source' })],
    evidence_refs: [makeEvidence(fixture)],
    provenance: { created_by: 'agent', derivation_kind: 'direct_extraction', derived_from: [], change_reason: '测试创建' },
  }
}

export function makeStructure(fixture, options = {}) {
  return {
    object_type: 'structure',
    lifecycle_status: options.lifecycle ?? 'published',
    title: options.title ?? '条件性结构测试',
    scope: { disciplines: ['sociology'] },
    data: {
      pattern_type: options.patternType ?? 'conditional_structure',
      structural_question: '哪些条件共同产生稳定的群体归属？',
      component_refs: options.componentRefs ?? [],
      ordered_stages: [],
      participant_roles: [],
      conditions: ['共同符号边界'],
      boundary_conditions: ['不能推广到所有群体'],
      inference_description: '由两条关系与一个机制共同推出条件性结构。',
      derived_from_refs: options.derivedFromRefs ?? [],
      supporting_claim_refs: [ref('epistemic_claim', fixture.claimId)],
      counterevidence_refs: [],
      alternative_structure_refs: [],
      scope_and_limits: '仅限现代社会群体。',
      validation_findings: [],
      discovery_stage: options.discoveryStage ?? 'candidate_structure',
      ...(options.data ?? {}),
    },
    claim_refs: [ref('epistemic_claim', fixture.claimId)],
    source_refs: [ref('knowledge_card', fixture.cardId, { role: 'source' })],
    evidence_refs: [makeEvidence(fixture)],
    provenance: { created_by: 'agent', derivation_kind: 'agent_inference', derived_from: options.derivedFrom ?? [ref('epistemic_claim', fixture.claimId)], change_reason: '测试创建' },
  }
}

export function makeFramework(fixture, options = {}) {
  return {
    object_type: 'framework',
    lifecycle_status: options.lifecycle ?? 'published',
    title: options.title ?? '跨学科认同框架',
    scope: { disciplines: ['sociology', 'anthropology'] },
    data: {
      central_problem: '不同学科如何共同解释集体认同的形成与破裂。',
      framework_scope: {
        disciplines: ['sociology', 'anthropology'],
        topics: ['集体认同'],
        time_range: null,
        geography: null,
        excluded_questions: ['个体神经机制'],
      },
      constituent_schema_refs: options.schemaRefs ?? [ref('ideational_schema', fixture.schemaId)],
      concept_refs: options.conceptRefs ?? [],
      theory_refs: options.theoryRefs ?? [],
      mechanism_refs: options.mechanismRefs ?? [],
      structure_refs: options.structureRefs ?? [],
      lens_refs: options.lensRefs ?? [],
      claim_refs: [ref('epistemic_claim', fixture.claimId)],
      framework_relations: [],
      disciplinary_bridges: options.bridges ?? [],
      competing_framework_refs: [],
      shared_commitments: ['认同是关系性过程'],
      unresolved_disagreements: ['符号与实践的权重不同'],
      open_questions: ['制度条件如何改变机制？'],
      coverage_gaps: [],
      explanatory_limits: ['不解释个体心理机制'],
      evolution_notes: [],
      ...(options.data ?? {}),
    },
    claim_refs: [ref('epistemic_claim', fixture.claimId)],
    source_refs: options.sourceRefs ?? [ref('ideational_schema', fixture.schemaId, { role: 'source' })],
    evidence_refs: [makeEvidence(fixture)],
    provenance: { created_by: 'agent', derivation_kind: 'cross_source_synthesis', derived_from: options.derivedFrom ?? [ref('epistemic_claim', fixture.claimId)], change_reason: '测试创建' },
  }
}

export function makeBridge(fixture, sourceRef, targetRef, extra = {}) {
  return {
    bridge_id: 'bridge_01',
    source_concept_ref: sourceRef,
    target_concept_ref: targetRef,
    bridge_type: 'functionally_analogous',
    bridge_rule: '仅在“维持群体边界”这一功能上比较，不主张两概念等价。',
    additional_assumptions: ['两个学科都接受符号边界是可观察的'],
    non_equivalences: ['社会学概念带有制度维度，人类学概念带有仪式维度'],
    claim_id: fixture.claimId,
    evidence_refs: [makeEvidence(fixture)],
    ...extra,
  }
}

export function makeGap(fixture, options = {}) {
  return {
    object_type: 'research_gap',
    lifecycle_status: options.lifecycle ?? 'published',
    title: options.title ?? '制度条件缺口',
    scope: { disciplines: ['sociology'] },
    data: {
      gap_type: options.gapType ?? 'explanatory_gap',
      description: '现有材料没有说明制度条件如何改变认同形成机制。',
      detected_in_refs: options.detectedInRefs ?? [ref('ideational_schema', fixture.schemaId)],
      why_it_matters: '缺少制度维度会让机制解释无法区分不同政治环境。',
      supporting_evidence_refs: [makeEvidence(fixture)],
      candidate_questions: ['制度压力如何改变符号实践的意义？'],
      candidate_lens_refs: [],
      candidate_learning_focus: '制度与认同',
      risk_and_uncertainty: '相关材料尚未入库。',
      proposal_status: options.proposalStatus ?? 'proposed',
      user_decision: options.userDecision ?? null,
      decision_reason: options.decisionReason ?? null,
      ...(options.data ?? {}),
    },
    claim_refs: [ref('epistemic_claim', fixture.claimId)],
    source_refs: options.sourceRefs ?? [ref('ideational_schema', fixture.schemaId, { role: 'source' })],
    evidence_refs: [makeEvidence(fixture)],
    provenance: { created_by: 'agent', derivation_kind: 'agent_inference', derived_from: [ref('epistemic_claim', fixture.claimId)], change_reason: '测试创建' },
  }
}

export function makeFocus(fixture, options = {}) {
  return {
    object_type: 'learning_focus',
    lifecycle_status: options.lifecycle ?? 'published',
    title: options.title ?? '长期研究目标',
    scope: { disciplines: ['sociology'] },
    data: {
      focus_level: options.level ?? 'long_term',
      target_book_id: options.bookId ?? null,
      target_job_id: options.jobId ?? null,
      applies_to_disciplines: ['sociology'],
      applies_to_topics: options.topics ?? ['集体认同'],
      applies_to_book_ids: [],
      primary_focus: options.primaryFocus ?? '解释集体认同的形成机制',
      research_questions: options.questions ?? ['制度条件如何改变认同形成？'],
      attention_priorities: options.priorities ?? ['机制与条件'],
      theoretical_lens_refs: options.lensRefs ?? [],
      expected_transfer: ['跨案例比较'],
      expected_outputs: ['机制模型'],
      epistemic_constraints: ['不得把相关写成因果'],
      excluded_focus: options.excluded ?? [],
      parent_focus_refs: options.parentRefs ?? [],
      approval: options.approval ?? { approved: true, by: 'user', at: new Date().toISOString() },
      active_from: new Date().toISOString(),
      active_until: null,
      source_gap_refs: options.gapRefs ?? [],
    },
    claim_refs: [],
    source_refs: [],
    evidence_refs: [],
    provenance: { created_by: 'user', derivation_kind: 'user_supplied', derived_from: [], change_reason: '用户设定研究目标' },
  }
}
