/**
 * Discipline epistemic profiles.
 *
 * The specification's core demand is that **one standard must not be applied to
 * every kind of claim**: a statistical correlation, a textual interpretation, a
 * normative judgment and a model derivation each need a different test. A profile
 * states, for one discipline: which claim types it recognises, what evidence a
 * claim type needs, which questions a reader must answer, and which truth
 * frameworks are legitimate to adopt explicitly.
 *
 * These are defaults, not a philosophical consensus — the file says so, and a user
 * override records who changed what and why.
 *
 * @module humanities-kb/lib/epistemic/profiles
 */

/**
 * Claim types from the specification (§20.3). `needs` lists the evidence a claim
 * of that type must point at before it may be called supported.
 */
export const CLAIM_TYPES = Object.freeze({
  'empirical-descriptive': { label: '经验描述', needs: ['来源可靠性', '测量方式', '时空范围'], upgrades: 'ok' },
  statistical: { label: '统计/分布主张', needs: ['抽样与口径', '样本代表性', '不确定区间'], upgrades: 'needs-evidence' },
  causal: { label: '因果主张', needs: ['因果识别策略', '机制说明', '混杂因素与竞争解释'], upgrades: 'needs-evidence' },
  'theoretical-mechanistic': { label: '理论/机制主张', needs: ['概念定义', '机制连贯性', '证据联系', '替代理论'], upgrades: 'needs-evidence' },
  'conceptual-analytic': { label: '概念/分析主张', needs: ['定义清晰度', '概念边界', '推论一致性'], upgrades: 'ok' },
  formal: { label: '形式/逻辑/数学主张', needs: ['前提明确', '推导有效性', '规则一致性'], upgrades: 'ok' },
  historical: { label: '历史主张', needs: ['一手史料', '来源批判', '时间语境', '互证与反证'], upgrades: 'needs-evidence' },
  'interpretive-hermeneutic': { label: '文本/诠释主张', needs: ['文本锚点', '整体结构', '历史语境', '替代阅读'], upgrades: 'ok' },
  normative: { label: '规范/价值主张', needs: ['价值前提', '规范原则', '论证有效性', '利益影响'], upgrades: 'ok' },
  'model-based': { label: '模型主张', needs: ['模型假设', '参数与边界', '外部效度'], upgrades: 'needs-evidence' },
  methodological: { label: '方法论主张', needs: ['方法目标', '数据条件', '误差与偏差'], upgrades: 'ok' },
  'metaphysical-ontological': { label: '形而上学/本体论主张', needs: ['概念承诺', '论证前提', '解释力', '反论证'], upgrades: 'ok' },
  'predictive-hypothetical': { label: '预测/假说', needs: ['假设条件', '可检验后果', '更新条件'], upgrades: 'ok' },
})

/** Epistemic statuses (§20.4). */
export const EPISTEMIC_STATUSES = Object.freeze({
  supported_under_applicable_standard: '在明确范围内、依适用标准得到充分支持（不等于无条件永恒真理）',
  provisionally_supported: '倾向支持，但仍有限制或未排除的替代解释',
  contested: '存在有分量的争论，各方都有需要正面处理的依据',
  hypothesis_or_unverified: '待检验假说或解释方案',
  unsupported_by_present_material: '当前材料不足以支持',
  contradicted_by_available_evidence: '与当前可靠证据明显冲突',
  undetermined_or_unclassifiable: '区分不清/尚不能判定',
  not_assessable_from_current_material: '当前库内没有适用证据或方法',
})

/** Statuses that assert something is settled; they need a stated basis. */
export const ASSERTIVE_STATUSES = Object.freeze(['supported_under_applicable_standard', 'contradicted_by_available_evidence'])

/** Statuses that must land in the uncertainty register. */
export const UNCERTAIN_STATUSES = Object.freeze(['undetermined_or_unclassifiable', 'not_assessable_from_current_material'])

/** Modalities (§20.4). */
export const MODALITIES = Object.freeze({
  necessary: '必要',
  contingent: '偶然/条件性',
  possible: '可能',
  probabilistic: '概率性',
  counterfactual: '反事实',
  unknown: '未知',
})

/** Who is speaking. */
export const SPEAKER_STATUSES = Object.freeze({
  author_explicit: '作者明确主张',
  author_relaying: '作者转述他人',
  text_implied: '文本隐含',
  agent_inference: '本系统综合推论',
  user_asserted: '用户提出',
})

/** Kinds of observation/phenomenon record (§20.9). */
export const OBSERVATION_TYPES = Object.freeze({
  direct_observation: '直接观察',
  reported_experience: '当事人报告',
  measurement: '测量结果',
  archive_record: '档案记载',
  textual_passage: '文本呈现',
  model_output: '模型输出',
  reconstructed_event: '重建事件',
})

/**
 * Built-in discipline profiles. Each one is a default, not a claim about what all
 * scholars in that field accept.
 */
export const DISCIPLINE_PROFILES = Object.freeze({
  philosophy: {
    profile_id: 'ep_philosophy_v1',
    version: 1,
    discipline: 'philosophy',
    label: '哲学与哲学史',
    recognises: ['conceptual-analytic', 'formal', 'metaphysical-ontological', 'normative', 'interpretive-hermeneutic', 'historical', 'empirical-descriptive'],
    checklist: [
      '概念分析、形式论证、形而上学承诺、现象学描述、规范判断、经验前提是否被区分？',
      '论证是否有效、前提是否清楚、概念是否自洽、反例是否被回应？',
      '不得把第一人称经验描述未加论证地提升为普遍本体论结论。',
      '不得要求哲学命题满足统计可重复性，也不得把自洽当作经验事实。',
    ],
    truthFrameworks: ['符合论', '融贯论', '实用主义', '解蔽/显现', '其他（须显式声明）'],
    forbiddenInference: [
      { from: 'conceptual-analytic', to: 'empirical-descriptive', why: '概念分析不能直接产出经验事实' },
      { from: 'metaphysical-ontological', to: 'empirical-descriptive', why: '本体论承诺不是观察结果' },
    ],
  },
  history: {
    profile_id: 'ep_history_v1',
    version: 1,
    discipline: 'history',
    label: '历史学与思想史',
    recognises: ['historical', 'interpretive-hermeneutic', 'theoretical-mechanistic', 'normative', 'conceptual-analytic'],
    checklist: [
      '事件发生、史料记录、行动者自我解释、后世叙述、研究者重建是否分开？',
      '史料出处、成文时间、作者位置、保存与传播条件、互证与沉默材料是否交代？',
      '历史概括是否交代时代、区域、群体与概念语境？',
      '思想影响关系是否区分直接文献证据、间接接受、学术史解释、平行发展？',
    ],
    truthFrameworks: ['史料实证', '语境主义', '其他（须显式声明）'],
    forbiddenInference: [
      { from: 'historical', to: 'causal', why: '时间先后与史料叙述不等于因果识别' },
    ],
  },
  sociology: {
    profile_id: 'ep_sociology_v1',
    version: 1,
    discipline: 'sociology',
    label: '社会学/人类学/政治学及其他社会科学',
    recognises: ['empirical-descriptive', 'statistical', 'causal', 'theoretical-mechanistic', 'interpretive-hermeneutic', 'normative', 'methodological'],
    checklist: [
      '观察记录、当事人报告、研究者解释、统计规律、因果主张、规范评价是否分开？',
      '研究对象、分析单位、抽样、测量效度、研究者位置、语境与外部效度是否说明？',
      '局部田野观察是否被自动概括为整个文化/阶层/社会的固定属性？',
      '因果主张是否给出识别策略、机制、混杂因素与竞争解释？',
    ],
    truthFrameworks: ['实证主义', '诠释主义', '批判理论', '其他（须显式声明）'],
    forbiddenInference: [
      { from: 'statistical', to: 'causal', why: '统计相关不能自动升格为因果关系' },
      { from: 'empirical-descriptive', to: 'causal', why: '一次观察不能直接给出因果机制' },
    ],
  },
  economics: {
    profile_id: 'ep_economics_v1',
    version: 1,
    discipline: 'economics',
    label: '经济学与政治经济学',
    recognises: ['model-based', 'statistical', 'causal', 'theoretical-mechanistic', 'normative', 'empirical-descriptive'],
    checklist: [
      '模型假设、数学推导、机制主张、经验估计、预测与规范评价是否分开？',
      '理性、均衡、偏好、市场、产权、效率等概念在模型中的定义是否记录（不得用日常用法替换）？',
      '识别策略、样本区间、异质性、分配效应与外部效度是否说明？',
      '「模型在假设下成立」是否被误写成「现实必然如此」？',
    ],
    truthFrameworks: ['实证经济学', '规范经济学（须声明价值前提）', '其他（须显式声明）'],
    forbiddenInference: [
      { from: 'model-based', to: 'empirical-descriptive', why: '模型内部推导不是对现实的直接观察' },
      { from: 'model-based', to: 'causal', why: '模型假设下的机制不等于已识别的因果' },
    ],
  },
  literature: {
    profile_id: 'ep_literature_v1',
    version: 1,
    discipline: 'literature',
    label: '文学、美学与文化研究',
    recognises: ['interpretive-hermeneutic', 'conceptual-analytic', 'historical', 'normative', 'empirical-descriptive'],
    checklist: [
      '文本中可定位的形式/语言事实、叙事观察、解释性主张、接受史材料、社会语境判断是否分开？',
      '解释是否由文本细节、结构关系与适当的接受史材料支撑？',
      '是否把某一种阐释标记为唯一经验事实？是否因多义性就宣称所有解释同样充分？',
      '不得用自然科学重复实验标准简单否定文本阐释，也不得把某位读者的感受直接升级为作者意图。',
    ],
    truthFrameworks: ['文本内在批评', '接受美学', '文化研究', '其他（须显式声明）'],
    forbiddenInference: [
      { from: 'interpretive-hermeneutic', to: 'empirical-descriptive', why: '文本阐释不是经验事实陈述' },
    ],
  },
  interdisciplinary: {
    profile_id: 'ep_interdisciplinary_v1',
    version: 1,
    discipline: 'interdisciplinary',
    label: '跨学科研究',
    recognises: Object.keys(CLAIM_TYPES),
    checklist: [
      '借用概念或证据标准时，是否先说明原学科中的定义、用途与方法边界？',
      '两学科对事实/解释/因果/主体/结构/证据/真理理解不同时，是否记录差异？',
      '建立桥接命题时，是否说明桥接规则、额外假设与不可互换部分？',
    ],
    truthFrameworks: ['按来源学科分别声明'],
    forbiddenInference: [],
  },
})

/** Default profile when a book/claim names no discipline. */
export const DEFAULT_PROFILE_ID = 'ep_interdisciplinary_v1'

/** Resolve a profile by discipline name or profile id. */
export function profileFor(key) {
  if (typeof key === 'string' && key !== '') {
    if (DISCIPLINE_PROFILES[key] !== undefined) return DISCIPLINE_PROFILES[key]
    const byId = Object.values(DISCIPLINE_PROFILES).find(profile => profile.profile_id === key)
    if (byId !== undefined) return byId
  }
  return Object.values(DISCIPLINE_PROFILES).find(profile => profile.profile_id === DEFAULT_PROFILE_ID)
}

/** Every profile as a list (for tool output). */
export function listProfiles() {
  return Object.values(DISCIPLINE_PROFILES).map(profile => ({
    profile_id: profile.profile_id,
    discipline: profile.discipline,
    label: profile.label,
    recognises: profile.recognises,
    truthFrameworks: profile.truthFrameworks,
    checklist_items: profile.checklist.length,
  }))
}
