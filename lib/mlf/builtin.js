/**
 * Shipped MLF baseline: the six base capabilities and the ten executable methods
 * that v2.0 loads before any human-approved method exists.
 *
 * Why a baseline at all: NLCF must load a versioned method package on every chapter
 * (`Worker Bootstrap`), and a fresh library has no approvals yet. The baseline is
 * **code**, reviewed as part of the release; it is not an agent-proposed method and
 * it is not presented as human-approved. Its provenance is recorded as
 * `origin: shipped_baseline` so the loader, the panel and the export all say where
 * it came from. Changing it requires a code release *and* the governance path for
 * anything the baseline cannot already express.
 *
 * The methods are engineering operations frozen in the 2.0 taskbook (D3/D9/D11/D13/
 * D17/D19). They are deliberately marked `shared_basis` and carry no fake theorist
 * citation: the source is the frozen specification, not a claim that Kant or Ricoeur
 * wrote these steps. Theory-derived methods enter through the governance path with
 * real `theory_sources`.
 *
 * @module humanities-kb/lib/mlf/builtin
 */

import { BASE_CAPABILITY_IDS, normalizeCapability, normalizeMethod, recordHash } from './records.js'

/** Version of the shipped capability package. */
export const BASELINE_CAPABILITY_VERSION = 'v2.0.0-baseline'

/** Version of the shipped method package (the NLCF "formal method" package). */
export const BASELINE_METHOD_VERSION = 'v2.0.0-baseline'

/** Human-readable names for the six base capabilities. */
const CAPABILITY_TEXT = {
  information_representation: {
    name: '信息表征',
    description: '识别文本中的对象、属性、关系与结构，并给出可回查的结构化表征。',
    operations: ['识别对象与关系', '抽取结构化表征', '标注表征所依据的文本位置'],
    scope: '全部学科文本；作为其他认知操作的前置层。',
    limitations: ['表征选择本身受分析目的影响，需在报告中说明取舍'],
  },
  natural_language_comprehension: {
    name: '自然语言理解',
    description: '执行 TLCM 三层语言理解（表层事实、深层意义、语用功能），并保留多义性与不确定性。',
    operations: ['表层语言事实分析', '深层意义结构分析', '语用功能判断'],
    scope: '全部学科文本；由 NLCF 模块实现。',
    limitations: ['深层意义必须有文本依据；不得把所有深层现象归为隐喻'],
  },
  reasoning: {
    name: '推理',
    description: '进行演绎、归纳、溯因、类比与假设形成，并说明推理前提与缺口。',
    operations: ['重建前提与结论', '区分演绎/归纳/溯因', '标出推理缺口与未解决问题'],
    scope: '以论证或解释推进的文本；非论证文本按实际组织形式处理。',
    limitations: ['不得把非论证文本强制改写成标准论证'],
  },
  epistemic_evaluation: {
    name: '认识论评价',
    description: '评价证据类型、主张支持度、适用范围与不确定性，区分文本事实与 Agent 推论。',
    operations: ['区分文本事实/作者主张/理论解释/Agent 推论', '评估主张支持度', '登记不确定性与反例'],
    scope: '全部学科文本。',
    limitations: ['无法仅凭文本确定作者心理意图时必须明说'],
  },
  critical_reflection: {
    name: '批判反思',
    description: '识别误读、偏差、确认偏误、过度概括与无证据推论，并提出自我修正。',
    operations: ['检查过度解释', '检查证据不足的结论', '提出修正或待复核项'],
    scope: '全部学科文本；在每个任务的收尾阶段执行。',
    limitations: ['自我评价不能替代人工复核，也不能直接修改正式规则'],
  },
  learning_strategy_adaptation: {
    name: '学习策略适配',
    description: '根据任务与文本特征选择、组合和配置正式方法，不把它当作一门新学科。',
    operations: ['识别文本性质', '选择方法组合与顺序', '设定分析深度并说明理由'],
    scope: '任务级配置；不得写回正式学科协议或正式方法库。',
    limitations: ['任务级调整无需审批，但正式规则变更必须经过人类审批'],
  },
}

/** Build the six shipped capabilities (normalized, hashed). */
export function baselineCapabilities() {
  return BASE_CAPABILITY_IDS.map(capabilityId => normalizeCapability({
    capability_id: capabilityId,
    name: CAPABILITY_TEXT[capabilityId]?.name ?? capabilityId,
    version: BASELINE_CAPABILITY_VERSION,
    status: 'active',
    base: true,
    description: CAPABILITY_TEXT[capabilityId]?.description ?? '',
    operations: CAPABILITY_TEXT[capabilityId]?.operations ?? [],
    method_ids: [],
    scope: CAPABILITY_TEXT[capabilityId]?.scope ?? '',
    limitations: CAPABILITY_TEXT[capabilityId]?.limitations ?? [],
    theory_sources: [],
    origin: 'shipped_baseline',
  }, { capability_id: capabilityId, version: BASELINE_CAPABILITY_VERSION }))
}

/**
 * The ten shipped methods.
 *
 * Each entry must answer: what problem, which steps, which input/output, which layer,
 * where it must **not** be used. That is the taskbook's method-object minimum (§13.2)
 * minus the theory citation, which a shipped engineering method does not have.
 */
const METHOD_SEEDS = [
  {
    method_id: 'm_surface_fact_extraction',
    name: '表层语言事实抽取',
    layer: 'surface',
    problem: '在解释之前先确定文本实际说了什么，避免把解释当成事实。',
    steps: [
      '逐句标出词语与句法上的可疑点（含否定、量词、情态、条件）。',
      '区分明确陈述与依赖上下文才能补全的省略。',
      '为每条事实给出可回查的原文片段。',
    ],
    inputs: ['章节原文'],
    outputs: ['表层事实清单', '指涉与命题摘要', '证据片段'],
    applicable_to: { disciplines: [], text_types: ['all'] },
    not_applicable: ['原文缺失或 OCR 严重损坏时（应先修复文本）'],
    limitations: ['表层事实不等于作者主张，不能直接当作结论使用'],
  },
  {
    method_id: 'm_text_form_classification',
    name: '思想组织形式识别',
    layer: 'surface',
    problem: '先判断文本实际如何组织思想，再决定用哪种分析方式，避免把一切文本压成标准论证。',
    steps: [
      '扫描章节的组织标记（论点词、转折词、叙事标记、谱系标记、辩证标记）。',
      '在论证、解释学展开、辩证运动、谱系追溯、叙述、描述、互文、概念解构等形态中选择，可多选。',
      '给出判断依据，并说明不确定之处。',
    ],
    inputs: ['章节原文'],
    outputs: ['文本形态判断', '判断依据', '不确定项'],
    applicable_to: { disciplines: [], text_types: ['all'] },
    not_applicable: ['目录页、索引页等没有思想推进的页面'],
    limitations: ['形态判断是暂定假设，后续局部分析可以推翻'],
  },
  {
    method_id: 'm_deep_figurative_analysis',
    name: '深层意义与修辞分析',
    layer: 'deep',
    problem: '识别隐喻、转喻、象征、反讽、预设、含意、概念映射与互文线索，同时不把深层意义缩减为隐喻。',
    steps: [
      '先定位有文本依据的深层现象，标注类型而非一律归为隐喻。',
      '对隐喻给出源域、目标域与至少一组映射，每组带原文证据。',
      '记录未被投射的特征与替代解释。',
    ],
    inputs: ['章节原文', '表层事实摘要'],
    outputs: ['深层现象清单', '映射结构', '替代解释与不确定项'],
    applicable_to: { disciplines: [], text_types: ['argumentative', 'literary', 'theoretical'] },
    not_applicable: ['纯数据表格或操作说明'],
    limitations: ['没有逐字证据只能标为假设，不得写成作者明确主张'],
  },
  {
    method_id: 'm_pragmatic_function_analysis',
    name: '语用功能判断',
    layer: 'pragmatic',
    problem: '判断某段表达在文本中承担什么功能，并区分文本可支持的功能判断与作者心理意图。',
    steps: [
      '标出待判断的表达或段落。',
      '在陈述、解释、论证、质疑、反驳、批判、说服、组织理论关系等功能中选择。',
      '说明文本依据；无法确定心理意图时明确写「文本不足以判断」。',
    ],
    inputs: ['章节原文'],
    outputs: ['功能假设清单', '文本依据', '意图不可判定项'],
    applicable_to: { disciplines: [], text_types: ['all'] },
    not_applicable: ['无文字内容的页面'],
    limitations: ['不得把功能判断写成对作者动机的断言'],
  },
  {
    method_id: 'm_argument_reconstruction',
    name: '论证重建',
    layer: 'cross_layer',
    problem: '当文本确实在论证时，重建问题、命题、前提、推理步骤、证据、反驳与未解决张力。',
    steps: [
      '写出作者要回答的问题与中心命题。',
      '列出显式与隐含前提，并标出哪一条依赖补充假设。',
      '重建推理步骤与证据类型，标出断点、反例与未解决张力。',
    ],
    inputs: ['章节原文', '表层事实摘要', '语用功能摘要'],
    outputs: ['论证结构', '前提与证据清单', '断点与张力'],
    applicable_to: { disciplines: ['philosophy', 'political_science', 'economics', 'social_science'], text_types: ['argumentative'] },
    not_applicable: ['抒情、叙事或纯描述文本中不存在可重建的论证时'],
    limitations: ['不得为使结构完整而补造前提'],
  },
  {
    method_id: 'm_meaning_structure_reconstruction',
    name: '意义结构重建',
    layer: 'deep',
    problem: '说明文本呈现了什么对象世界、对象如何被组织、通过哪些图式化面貌呈现、局部如何构成整体意义。',
    steps: [
      '列出文本呈现的主要对象与关系。',
      '说明这些对象通过哪些面貌/侧面被呈现（工程化借用「多重图式化面貌」，并注明这是迁移用法）。',
      '指出局部描写如何累积为整体意义，记录未被填充的空白。',
    ],
    inputs: ['章节原文', '深层意义摘要'],
    outputs: ['对象与关系清单', '图式化面貌', '整体意义假设与空白'],
    applicable_to: { disciplines: ['literature', 'philosophy', 'interdisciplinary'], text_types: ['literary', 'descriptive', 'theoretical'] },
    not_applicable: ['以公式推导为主的文本（可用但收益低，需说明）'],
    limitations: ['「图式化面貌」是工程化迁移概念，不是所有学科的通用阅读算法'],
  },
  {
    method_id: 'm_close_reading',
    name: '关键段落细读',
    layer: 'cross_layer',
    problem: '对关键段落做形式事实、词句选择、修辞、语义多义性与竞争性读法的细读。',
    steps: [
      '定位值得细读的段落并说明选择理由。',
      '记录可定位的形式事实（体裁、叙述视角、句法、用词、修辞）。',
      '提出由细节支撑的解释主张，并给出至少一个竞争读法及其依据。',
    ],
    inputs: ['章节原文', '深层意义摘要'],
    outputs: ['细读对象', '形式观察', '解释主张', '竞争读法'],
    applicable_to: { disciplines: ['literature', 'philosophy', 'interdisciplinary'], text_types: ['literary', 'theoretical'] },
    not_applicable: ['缺少可定位形式特征的纯目录或索引文本'],
    limitations: ['细读结论是解释而非事实；不得省略竞争读法'],
  },
  {
    method_id: 'm_concept_identity_disambiguation',
    name: '概念身份消歧',
    layer: 'cross_layer',
    problem: '同名概念不等于同一概念，需按作者、理论传统与用法判断是否应独立保存。',
    steps: [
      '记录概念在本章的实际用法与理论位置。',
      '与库内同名或近名概念比较语境定义、理论功能与适用范围。',
      '给出「同一/演变/不同/待判定」判断，并说明依据；不确定时保留独立记录。',
    ],
    inputs: ['章节原文', '库内同名概念卡'],
    outputs: ['消歧判断', '比较依据', '待判定项'],
    applicable_to: { disciplines: [], text_types: ['all'] },
    not_applicable: ['本章没有可识别的概念使用时'],
    limitations: ['不得仅凭标题或向量相似度合并；本次不建立跨卡关系图'],
  },
  {
    method_id: 'm_whole_part_reciprocity',
    name: '整体—局部双向检验',
    layer: 'cross_layer',
    problem: '整体理解与局部理解必须相互生成、相互修正，而不是单向流水线。',
    steps: [
      '先写出暂定的整体理解假设，并明确它是假设。',
      '用局部分析检验该假设，记录支持与反例。',
      '回到整体，写出被局部证据修正后的章节理解，并标出仍未解决的张力。',
    ],
    inputs: ['章节原文', '局部分析结果'],
    outputs: ['整体理解（暂定→修正）', '局部证据对照', '未解决张力'],
    applicable_to: { disciplines: [], text_types: ['all'] },
    not_applicable: ['短到没有整体结构的片段（可跳过并说明）'],
    limitations: ['初步整体理解不得压制局部证据；允许非线性与循环阅读'],
  },
  {
    method_id: 'm_epistemic_limitation_check',
    name: '认识论局限检查',
    layer: 'cross_layer',
    problem: '区分文本事实、作者主张、理论解释、Agent 推论与未确定判断，并说明概念的解释范围与局限。',
    steps: [
      '给每条实质判断标注知识类型（OBSERVATION/AUTHOR_CLAIM/THEORETICAL_MODEL/AGENT_INFERENCE/HYPOTHESIS/DISPUTED/UNKNOWN）。',
      '对每个概念回答：能解释什么、依赖什么前提、不能解释什么、有无反例或竞争解释、哪些局限尚无法判断。',
      '把无证据的推广降级为假设或删除。',
    ],
    inputs: ['章节原文', '概念与论证草稿'],
    outputs: ['知识类型标注', '概念边界（解释范围/条件/局限）', '降级记录'],
    applicable_to: { disciplines: [], text_types: ['all'] },
    not_applicable: [],
    limitations: ['不得为填满「概念边界」编造反例；不得把某一学科定义当作绝对真理'],
  },
]

/** Build the shipped method records (normalized, hashed, marked as baseline). */
export function baselineMethods() {
  return METHOD_SEEDS.map(seed => normalizeMethod({
    ...seed,
    version: BASELINE_METHOD_VERSION,
    status: 'active',
    sharing: 'shared_basis',
    theory_sources: [],
    relations: [],
    tests: { report_id: null, passed: 0, failed: 0, uncertain: 0 },
    origin: 'shipped_baseline',
  }, { version: BASELINE_METHOD_VERSION }))
}

/** Bundle hash: identity of one method set, independent of file order. */
export function bundleHash(records) {
  const rows = (records ?? [])
    .map(record => `${record.method_id ?? record.capability_id}@${record.version}#${record.content_hash ?? recordHash(record)}`)
    .sort()
  return recordHash({ rows })
}

/** Compact description of the shipped package for reports and the observatory. */
export function baselinePackage() {
  const methods = baselineMethods()
  const capabilities = baselineCapabilities()
  return {
    methods,
    capabilities,
    versions: {
      methods: { version: BASELINE_METHOD_VERSION, hash: bundleHash(methods), origin: 'shipped_baseline' },
      capabilities: { version: BASELINE_CAPABILITY_VERSION, hash: bundleHash(capabilities), origin: 'shipped_baseline' },
    },
  }
}
