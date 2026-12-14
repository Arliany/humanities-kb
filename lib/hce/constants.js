/**
 * HCE Phase 1 vocabulary.
 *
 * Every enum that a stored object may carry lives here and nowhere else. The
 * point is that a new relation type or bridge type is one reviewable edit plus a
 * validation test, rather than a string that quietly enters the store from three
 * different call sites. Existing modules keep owning their own vocabularies
 * (card types, claim types, schema layers, genealogy grades); this file only
 * names the typed references that point at them.
 *
 * @module humanities-kb/lib/hce/constants
 */

/** Contract version of the common object envelope. */
export const HCE_MODEL_VERSION = 'hce-object/1.0.0'

/** Versions this validator can read. A newer object is refused, never guessed. */
export const SUPPORTED_MODEL_VERSIONS = Object.freeze([HCE_MODEL_VERSION])

/** Identifies the validator run recorded in `validation.validator_version`. */
export const VALIDATOR_VERSION = 'hce-validator/1.0.0'

/**
 * Registered object types.
 *
 * `dir` is the directory under `knowledge/hce/`; focus profiles and snapshots
 * live under `learning-state/hce-focus/` and therefore have no `dir` here.
 * `ref_type` is the typed-reference name used to point at the type, if any.
 */
export const OBJECT_TYPES = Object.freeze({
  concept: { label: '语境化概念', prefix: 'hce_cpt_', dir: 'concepts', ref_type: 'hce_concept' },
  relation: { label: '关系', prefix: 'hce_rel_', dir: 'relations', ref_type: 'hce_relation' },
  mechanism: { label: '机制', prefix: 'hce_mec_', dir: 'mechanisms', ref_type: 'hce_mechanism' },
  theory: { label: '理论', prefix: 'hce_thy_', dir: 'theories', ref_type: 'hce_theory' },
  lens: { label: '认知视角', prefix: 'hce_len_', dir: 'lenses', ref_type: 'hce_lens' },
  structure: { label: '高阶结构', prefix: 'hce_str_', dir: 'structures', ref_type: 'hce_structure' },
  framework: { label: '跨学科框架', prefix: 'hce_frm_', dir: 'frameworks', ref_type: 'hce_framework' },
  research_gap: { label: '研究缺口', prefix: 'hce_gap_', dir: 'research-gaps', ref_type: 'hce_gap' },
  learning_focus: { label: '学习侧重档案', prefix: 'hce_foc_', dir: null, ref_type: null },
  learning_snapshot: { label: '学习意图快照', prefix: 'hce_snap_', dir: null, ref_type: null },
})

/** Object types that live under `knowledge/hce/`. */
export const STORED_OBJECT_TYPES = Object.freeze(
  Object.keys(OBJECT_TYPES).filter(type => OBJECT_TYPES[type].dir !== null),
)

/** Object type key for a `ref_type`, used when resolving `hce_*` references. */
export const REF_TYPE_TO_OBJECT_TYPE = Object.freeze(
  Object.fromEntries(Object.entries(OBJECT_TYPES)
    .filter(([, entry]) => entry.ref_type !== null)
    .map(([type, entry]) => [entry.ref_type, type])),
)

const HCE_ID = '[0-9a-f]{12}'

/**
 * Typed reference routes.
 *
 * `pattern` is deliberately strict: a typo such as `k_abc` must fail as a
 * malformed id instead of being looked up and reported as "missing", because
 * those two failures need different fixes.
 */
export const REF_TYPES = Object.freeze({
  knowledge_card: { module: 'knowledge', pattern: new RegExp(`^k_${HCE_ID}$`), label: '知识卡' },
  book: { module: 'knowledge', pattern: new RegExp(`^bk_[A-Za-z0-9]{6,32}$`), label: '书籍' },
  chapter: { module: 'knowledge', pattern: /^bk_[A-Za-z0-9]{6,32}_ch\d{4}$/, label: '章节' },
  epistemic_claim: { module: 'epistemic', pattern: new RegExp(`^clm_${HCE_ID}$`), label: '认识论主张' },
  epistemic_observation: { module: 'epistemic', pattern: new RegExp(`^obs_${HCE_ID}$`), label: '观察记录' },
  ideational_schema: { module: 'schema', pattern: new RegExp(`^sch_${HCE_ID}$`), label: '十层图式' },
  genealogy_edge: { module: 'genealogy', pattern: new RegExp(`^gen_${HCE_ID}$`), label: '思想谱系边' },
  linguistic_unit: { module: 'linguistics', pattern: /^la_[0-9a-f]{16}$/, label: '语言学单元' },
  hce_concept: { module: 'hce', object_type: 'concept', pattern: new RegExp(`^hce_cpt_${HCE_ID}$`), label: 'HCE 概念' },
  hce_relation: { module: 'hce', object_type: 'relation', pattern: new RegExp(`^hce_rel_${HCE_ID}$`), label: 'HCE 关系' },
  hce_mechanism: { module: 'hce', object_type: 'mechanism', pattern: new RegExp(`^hce_mec_${HCE_ID}$`), label: 'HCE 机制' },
  hce_theory: { module: 'hce', object_type: 'theory', pattern: new RegExp(`^hce_thy_${HCE_ID}$`), label: 'HCE 理论' },
  hce_lens: { module: 'hce', object_type: 'lens', pattern: new RegExp(`^hce_len_${HCE_ID}$`), label: 'HCE 认知视角' },
  hce_structure: { module: 'hce', object_type: 'structure', pattern: new RegExp(`^hce_str_${HCE_ID}$`), label: 'HCE 高阶结构' },
  hce_framework: { module: 'hce', object_type: 'framework', pattern: new RegExp(`^hce_frm_${HCE_ID}$`), label: 'HCE 跨学科框架' },
  hce_gap: { module: 'hce', object_type: 'research_gap', pattern: new RegExp(`^hce_gap_${HCE_ID}$`), label: 'HCE 研究缺口' },
})

/** Lifecycle of an object. Distinct from epistemic status and validation status. */
export const LIFECYCLE_STATUSES = Object.freeze([
  'draft',
  'candidate',
  'under_review',
  'published',
  'superseded',
  'withdrawn',
])

/** Lifecycle values for which a formal object is callable by later phases. */
export const PUBLISHED_LIFECYCLES = Object.freeze(['published'])

/** How an object came to exist. Does not replace a claim's `speaker_status`. */
export const DERIVATION_KINDS = Object.freeze([
  'direct_extraction',
  'textual_interpretation',
  'agent_inference',
  'cross_source_synthesis',
  'user_supplied',
  'user_approved_revision',
])

/** Kinds that always have to name their upstream refs in `derived_from`. */
export const DERIVATION_REQUIRES_UPSTREAM = Object.freeze(['agent_inference', 'cross_source_synthesis'])

/** Validation outcome, kept separate from lifecycle and epistemic status. */
export const VALIDATION_STATUSES = Object.freeze(['not_run', 'passed', 'passed_with_warnings', 'failed'])

/** Relation families, used to keep the type list reviewable. */
export const RELATION_FAMILIES = Object.freeze({
  concept_structure: '概念结构',
  concept_comparison: '概念比较',
  explanatory: '解释关系',
  condition: '条件与作用',
  mechanism: '机制关系',
  argumentation: '论证关系',
})

/**
 * Registered relation types.
 *
 * Genealogical influence (`influenced_by`, `inherits`, `criticizes`, …) is
 * deliberately absent: those edges carry E1–E5 grades and belong to
 * `lib/genealogy/edges.js`. A comparison type is symmetric and must be stored
 * normalized; a directed type keeps participant order.
 */
export const RELATION_TYPES = Object.freeze({
  defines: { family: 'concept_structure', directionality: 'directed' },
  is_a: { family: 'concept_structure', directionality: 'directed' },
  component_of: { family: 'concept_structure', directionality: 'directed' },
  part_of: { family: 'concept_structure', directionality: 'directed' },
  presupposes: { family: 'concept_structure', directionality: 'directed' },
  entails: { family: 'concept_structure', directionality: 'directed' },

  contrasts_with: { family: 'concept_comparison', directionality: 'symmetric' },
  overlaps_with: { family: 'concept_comparison', directionality: 'symmetric' },
  partially_equivalent_to: { family: 'concept_comparison', directionality: 'symmetric' },
  functionally_analogous_to: { family: 'concept_comparison', directionality: 'symmetric' },
  complementary_to: { family: 'concept_comparison', directionality: 'symmetric' },
  incommensurable_with: { family: 'concept_comparison', directionality: 'symmetric' },

  explains: { family: 'explanatory', directionality: 'directed' },
  exemplifies: { family: 'explanatory', directionality: 'directed' },
  constitutes: { family: 'explanatory', directionality: 'directed' },
  realizes: { family: 'explanatory', directionality: 'directed' },

  conditions: { family: 'condition', directionality: 'directed' },
  enables: { family: 'condition', directionality: 'directed' },
  inhibits: { family: 'condition', directionality: 'directed' },
  contributes_to: { family: 'condition', directionality: 'directed' },
  mediates: { family: 'condition', directionality: 'directed' },
  moderates: { family: 'condition', directionality: 'directed' },
  causes: { family: 'condition', directionality: 'directed' },

  mechanism_of: { family: 'mechanism', directionality: 'directed' },
  stage_of: { family: 'mechanism', directionality: 'directed' },
  feeds_back_to: { family: 'mechanism', directionality: 'directed' },
  jointly_contributes_to: { family: 'mechanism', directionality: 'nary' },

  supports: { family: 'argumentation', directionality: 'directed' },
  challenges: { family: 'argumentation', directionality: 'directed' },
  contradicts: { family: 'argumentation', directionality: 'directed' },
  derived_from: { family: 'argumentation', directionality: 'directed' },
})

/** Types whose meaning is symmetric, so participant order is normalized. */
export const SYMMETRIC_RELATION_TYPES = Object.freeze(
  Object.keys(RELATION_TYPES).filter(type => RELATION_TYPES[type].directionality === 'symmetric'),
)

/** Condition-family types that require explicit conditions and boundaries. */
export const CONDITIONAL_RELATION_TYPES = Object.freeze(
  Object.keys(RELATION_TYPES).filter(type => RELATION_TYPES[type].family === 'condition'),
)

/** Relation roles allowed on participants. */
export const PARTICIPANT_ROLES = Object.freeze([
  'source', 'target', 'condition', 'outcome', 'cause', 'effect',
  'explainer', 'explained', 'part', 'whole', 'left', 'right',
  'factor_1', 'factor_2', 'factor_3', 'factor_4', 'factor_5', 'factor_6',
  'constituent', 'realizer', 'mediator', 'moderator', 'mechanism', 'phenomenon',
])

/** Evidence roles: what a piece of evidence does for the object that cites it. */
export const EVIDENCE_ROLES = Object.freeze(['supports', 'challenges', 'contextualizes', 'defines', 'exemplifies', 'limits'])

/** Evidence kinds. `visual_observation` is reserved; no visual pipeline exists yet. */
export const EVIDENCE_KINDS = Object.freeze([
  'textual_passage',
  'author_claim',
  'empirical_finding',
  'historical_record',
  'reported_experience',
  'measurement',
  'visual_observation',
  'linguistic_analysis',
  'user_assertion',
  'agent_derived',
])

/** Cross-disciplinary bridge types. */
export const BRIDGE_TYPES = Object.freeze([
  'equivalent_within_scope',
  'partially_overlaps',
  'functionally_analogous',
  'complementary_explanation',
  'competing_explanation',
  'incommensurable_with',
])

/** Research-gap categories for later PCD work. */
export const GAP_TYPES = Object.freeze([
  'conceptual_gap',
  'explanatory_gap',
  'evidence_gap',
  'theory_conflict',
  'counterexample_gap',
  'cross_disciplinary_opportunity',
  'methodological_gap',
  'knowledge_transfer_gap',
])

/** Proposal status of a research gap. Only `approved` may change a focus profile. */
export const PROPOSAL_STATUSES = Object.freeze(['detected', 'proposed', 'approved', 'rejected', 'deferred', 'exploratory'])

/** Structure discovery stage, separate from claim epistemic status. */
export const DISCOVERY_STAGES = Object.freeze([
  'observed_pattern',
  'candidate_mechanism',
  'candidate_structure',
  'supported_for_scope',
  'contested',
  'rejected',
])

/** Structural pattern categories. */
export const PATTERN_TYPES = Object.freeze([
  'chain',
  'branching',
  'convergence',
  'feedback_loop',
  'conditional_structure',
  'multi_level',
  'network',
  'contradictory_structure',
])

/** What kind of cognitive tool a lens is. */
export const LENS_KINDS = Object.freeze([
  'philosophical_tradition',
  'disciplinary_method',
  'analytical_method',
  'interpretive_approach',
])

/** Three learning-focus levels. */
export const FOCUS_LEVELS = Object.freeze(['long_term', 'book', 'task'])

/** Resolution priority, lowest first. */
export const FOCUS_PRIORITY = Object.freeze(['long_term', 'book', 'task'])

/** Data fields on the common envelope. Anything else is preserved in `extensions`. */
export const ENVELOPE_FIELDS = Object.freeze([
  'hce_model_version',
  'object_type',
  'object_id',
  'object_version',
  'lifecycle_status',
  'title',
  'scope',
  'data',
  'claim_refs',
  'source_refs',
  'evidence_refs',
  'provenance',
  'validation',
  'extensions',
])

/** Scope keys the envelope always carries. */
export const SCOPE_FIELDS = Object.freeze([
  'disciplines',
  'traditions',
  'time_range',
  'geography',
  'population_or_object',
  'conditions',
  'exclusions',
])
