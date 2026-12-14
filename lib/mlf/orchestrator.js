/**
 * Strategy Orchestrator: a small, explainable, task-level configuration object.
 *
 * What it may do (§14, D20): choose analysis depth, the method combination, the call
 * order and the cognitive risks to check **for this task**. What it may not do: write
 * back to Active methods, NLCF rules or discipline protocols. The object is a pure
 * function of the text and the loaded MLF set; it is snapshotted into the job so a
 * mid-run version change cannot alter a chapter that is already executing.
 *
 * "Depth" reduces analysis depth and prompt size. It never skips the TLCM layers:
 * NLCF always attempts all three (D9).
 *
 * @module humanities-kb/lib/mlf/orchestrator
 */

import { recordHash } from './records.js'
import { compactExecutableMethod } from './injection.js'
import { experimentalForTask } from './governance.js'

/** Version of the strategy object schema. */
export const STRATEGY_SCHEMA_VERSION = 'mlf-task-strategy/2.0'

/** How the text profile was produced. It is a heuristic, never a final judgement. */
export const PROFILE_SOURCE = 'heuristic'

/** Marker words used only as a cheap pre-classification, never as final judgement. */
const MARKERS = {
  argument: /因此|所以|由于|因为|前提|结论|推论|反证|归谬|不可|thus|therefore|hence|premise|conclusion|argument|contradiction/gi,
  dialectic: /辩证|扬弃|否定之否定|正题|反题|合题|aufheben|dialectic|sublat/gi,
  genealogy: /谱系|考古|知识型|装置|genealog|archaeolog|dispositif/gi,
  narrative: /叙述|叙事|他说|她说|故事|场景|narrat|story|scene/gi,
  figurative: /如同|仿佛|犹如|隐喻|象征|转喻|反讽|metaphor|symbol|metonym|irony|as if/gi,
  empirical: /数据|样本|回归|显著|变量|因果识别|p\s*值|data|sample|regression|correlation|significan/gi,
  definitional: /定义为|所谓|是指|意味着|define|defined as|refers to|denote/gi,
};

/**
 * Cheap, deterministic text profile. No model call: a task-level strategy must cost
 * nothing to compute, otherwise it defeats the lightweight requirement.
 */
export function profileText(text) {
  const source = String(text ?? '')
  const chars = source.length
  const paragraphs = source.split(/\r?\n\s*\r?\n/).filter(part => part.trim() !== '').length
  const headings = (source.match(/^#{1,6}\s+/gm) ?? []).length
  const sentences = source.split(/[。！？!?；;\n]/).filter(part => part.trim() !== '').length
  const features = {}
  for (const [name, pattern] of Object.entries(MARKERS)) {
    features[name] = (source.match(pattern) ?? []).length
  }
  const cjk = (source.match(/[\u4e00-\u9fff]/g) ?? []).length
  const latin = (source.match(/[A-Za-z]/g) ?? []).length
  const punctuation = (source.match(/[，。；：、,.;:]/g) ?? []).length
  const meanSentenceChars = sentences === 0 ? chars : Math.round(chars / sentences)
  const textTypes = []
  if (features.argument >= 3) textTypes.push('argumentative')
  if (features.dialectic + features.genealogy >= 2) textTypes.push('nonlinear_theoretical')
  if (features.narrative >= 3) textTypes.push('narrative')
  if (features.figurative >= 4) textTypes.push('figurative')
  if (features.empirical >= 4) textTypes.push('empirical')
  if (features.definitional >= 3) textTypes.push('definitional')
  if (textTypes.length === 0) textTypes.push('expository')
  let complexity = 0
  if (features.argument >= 5) complexity += 1
  if (features.dialectic + features.genealogy >= 2) complexity += 2
  if (features.figurative >= 6) complexity += 1
  if (chars > 12000) complexity += 1
  if (meanSentenceChars > 80) complexity += 1
  if (headings >= 6) complexity += 1
  return {
    chars,
    paragraphs,
    headings,
    sentences,
    mean_sentence_chars: meanSentenceChars,
    cjk_chars: cjk,
    latin_chars: latin,
    punctuation_ratio: chars === 0 ? 0 : Math.round((punctuation / chars) * 1000) / 1000,
    features,
    text_types: textTypes,
    complexity,
  }
}

/** Depth from size + complexity. Never below `light`. */
export function chooseDepth(profile) {
  if (profile.chars < 3500 && profile.complexity <= 2) return 'light'
  if (profile.chars > 12000 || profile.complexity >= 5) return 'deep'
  return 'standard'
}

/** How many methods each depth may select. */
const DEPTH_BUDGET = Object.freeze({ light: 3, standard: 5, deep: 8 })

/** Layered ordering: surface → deep → pragmatic → cross-layer checks. */
const LAYER_ORDER = Object.freeze({ surface: 0, deep: 1, pragmatic: 2, cross_layer: 3 })

/** Methods that every non-degraded task should keep if available. */
const ALWAYS_ON = Object.freeze(['m_whole_part_reciprocity', 'm_epistemic_limitation_check'])

/**
 * Choose formal methods for one task.
 *
 * Theory-specific methods are selected only when their declared discipline/text type
 * matches. Competing methods are never merged; when two share a layer and both match,
 * both are returned (the Worker may apply both and report disagreement).
 */
export function selectMethods(methods, { profile, discipline, depth, experimental = [], target = {} }) {
  const budget = DEPTH_BUDGET[depth] ?? DEPTH_BUDGET.standard
  const matches = method => {
    const disciplines = method.applicable_to?.disciplines ?? []
    const textTypes = method.applicable_to?.text_types ?? []
    const disciplineOk = disciplines.length === 0 || disciplines.includes(discipline) || disciplines.includes('all')
    const textOk = textTypes.length === 0 || textTypes.includes('all') || textTypes.some(type => profile.text_types.includes(type))
    return disciplineOk && textOk
  }
  const pool = (methods ?? []).filter(method => method?.status === 'active' && matches(method))
  const chosen = []
  const seen = new Set()
  const push = (method, why, experimentalFlag = false) => {
    if (method === undefined || seen.has(method.method_id)) return
    seen.add(method.method_id)
    // The strategy carries the *executable* method, not just its identity: the
    // snapshot is frozen per job, and both prompts render from this object (§2 P1-1).
    chosen.push({
      ...compactExecutableMethod(method),
      why,
      experimental: experimentalFlag,
      // The experiment id lets the Worker reserve the bounded usage slot without
      // re-deriving it from the method record.
      experiment_id: experimentalFlag ? (method.experiment?.experiment_id ?? null) : null,
    })
  }
  // Always-on cross-layer checks first when they exist.
  for (const id of ALWAYS_ON) push(pool.find(method => method.method_id === id), '跨层检验（整体—局部 / 认识论局限）')
  // Then one method per layer, in layer order, preferring the layer the text needs.
  const byLayer = [...pool].sort((left, right) => (LAYER_ORDER[left.layer] ?? 9) - (LAYER_ORDER[right.layer] ?? 9))
  for (const method of byLayer) {
    if (chosen.length >= budget) break
    push(method, `匹配 ${method.layer} 层与文本类型（${profile.text_types.join('/')}）`)
  }
  for (const method of experimentalForTask(experimental, { discipline, ...target })) {
    if (chosen.length >= budget + 2) break
    push(method, '限定范围实验方法（显式标记，未进入正式方法库）', true)
  }
  return chosen
}

/**
 * Build the task-level strategy snapshot.
 *
 * Never throws: a broken MLF must fall back to a default strategy, not produce an
 * empty object (§35: 不得生成空策略或错误策略).
 *
 * @param {object} input `{ text, book, chapter, mlf, jobId, discipline }`.
 * @returns {object} strategy with `strategy_hash`.
 */
export function buildTaskStrategy(input = {}) {
  const text = String(input.text ?? '')
  const mlf = input.mlf ?? { methods: [], experimental: [], versions: {} }
  const profile = profileText(text)
  const depth = chooseDepth(profile)
  const discipline = String(input.discipline ?? input.book?.primary_discipline ?? '')
  let methods = []
  try {
    methods = selectMethods(mlf.methods ?? [], {
      profile,
      discipline,
      depth,
      experimental: mlf.experimental ?? [],
      target: {
        job_id: input.jobId ?? '',
        book_id: input.book?.book_id ?? '',
        chapter_id: input.chapter?.chapter_id ?? '',
      },
    })
  } catch {
    methods = []
  }
  if (methods.length === 0) {
    // Default: the shipped baseline is always present, but if the caller passed an
    // empty set we still name the layers rather than emitting an empty plan.
    methods = [
      { method_id: 'm_surface_fact_extraction', name: '表层语言事实抽取', version: 'fallback', layer: 'surface', why: '策略生成失败时的保守默认', experimental: false, steps: ['逐句确认文本明确陈述的词语、指涉与命题。', '不得把推论写成文本事实。'], inputs: ['章节原文'], outputs: ['表层事实清单'], not_applicable: [], limitations: ['只覆盖表层，不替代深层与语用分析'] },
      { method_id: 'm_whole_part_reciprocity', name: '整体—局部双向检验', version: 'fallback', layer: 'cross_layer', why: '策略生成失败时的保守默认', experimental: false, steps: ['先写暂定整体理解。', '用局部证据检验并修正。'], inputs: ['章节原文'], outputs: ['修正后的整体理解'], not_applicable: [], limitations: ['短片段可能没有整体结构'] },
    ]
  }
  const risks = []
  if (profile.chars > 12000) risks.push('章节超长，正文可能被截断：结论需标注「超出一致性范围」')
  if (profile.text_types.includes('figurative')) risks.push('修辞密集：容易过度解释，深层意义必须有文本依据')
  if (profile.text_types.includes('nonlinear_theoretical')) risks.push('非线性理论文本：不得强制改写为标准论证')
  if (profile.text_types.includes('empirical')) risks.push('经验研究文本：不得把相关当因果，需区分识别策略与结论强度')
  if (depth === 'light') risks.push('轻量分析：不追求覆盖全部细节，允许留待复核')
  const strategy = {
    schema_version: STRATEGY_SCHEMA_VERSION,
    job_id: input.jobId ?? null,
    chapter_id: input.chapter?.chapter_id ?? null,
    book_id: input.book?.book_id ?? null,
    discipline: discipline || null,
    text_profile: profile,
    // A keyword/length pre-classification is a cheap signal, not a discipline verdict.
    // Worker or model may contradict it; the record says where it came from (§11 P2-6).
    profile_source: PROFILE_SOURCE,
    depth,
    capabilities: (mlf.capabilities ?? []).map(capability => capability.capability_id).filter(Boolean),
    methods,
    call_order: ['nlcf', 'discipline_reading', 'whole_part_recheck'],
    risks,
    rationale: [
      `篇幅 ${profile.chars} 字、复杂度 ${profile.complexity}、文本类型 ${profile.text_types.join('/')}`,
      `选择 ${depth} 深度，方法预算 ${DEPTH_BUDGET[depth]}`,
      methods.some(method => method.experimental === true) ? '包含限定范围实验方法' : '只使用正式方法',
    ],
    versions: {
      methods: mlf.versions?.methods ?? null,
      capabilities: mlf.versions?.capabilities ?? null,
      nlcf: mlf.versions?.nlcf ?? null,
    },
    created_at: new Date().toISOString(),
    created_by: 'agent',
  }
  strategy.strategy_hash = recordHash(strategy)
  return strategy
}

/** Compact one-screen description for logs and the panel. */
export function describeStrategy(strategy) {
  if (strategy === null || strategy === undefined) return '（无策略快照）'
  return `${strategy.depth}/${strategy.strategy_hash?.slice(0, 12)}：${(strategy.methods ?? []).map(method => method.method_id).join(', ')}`
}
