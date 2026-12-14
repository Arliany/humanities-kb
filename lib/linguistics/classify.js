/**
 * Rule-based recognition of linguistics-related questions.
 *
 * The rules only *route attention*: which of the existing ten schema layers to
 * prioritise and whether linguistic annotations are worth recalling. They never
 * create a new schema layer and never turn a similarity score into a relation.
 *
 * @module humanities-kb/lib/linguistics/classify
 */

/** Task types added by this integration (all map onto the existing ten layers). */
export const LINGUISTIC_TASK_TYPES = Object.freeze([
  'linguistic_analysis',
  'sense_disambiguation',
  'frame_analysis',
  'metaphor_metonymy_analysis',
  'pragmatic_analysis',
  'discourse_analysis',
])

/**
 * Layer priority for linguistic tasks. Values are existing `SCHEMA_LAYERS` ids;
 * the list never adds a layer. `compile.js` merges this table into its own.
 */
export const LINGUISTIC_TASK_LAYER_PRIORITY = Object.freeze({
  linguistic_analysis: ['problematic', 'concepts', 'methods_evidence', 'context'],
  sense_disambiguation: ['concepts', 'context', 'methods_evidence', 'debates'],
  frame_analysis: ['concepts', 'mechanisms', 'theories', 'context'],
  metaphor_metonymy_analysis: ['concepts', 'theories', 'mechanisms', 'methods_evidence'],
  pragmatic_analysis: ['context', 'mechanisms', 'problematic', 'debates'],
  discourse_analysis: ['context', 'traditions', 'concepts', 'debates'],
})

/**
 * Keyword rules, most specific first. Generic "语言学" is last so a question
 * about metaphor is not classified as a general linguistic question.
 */
export const LINGUISTIC_TASK_KEYWORDS = Object.freeze([
  { type: 'metaphor_metonymy_analysis', pattern: /隐喻|转喻|概念映射|映射关系|metaphor|metonym|source domain|target domain/i },
  { type: 'sense_disambiguation', pattern: /义项|多义|同形异义|一词多义|词义消歧|词汇语义|polysem|sense disambig/i },
  { type: 'frame_analysis', pattern: /框架语义|概念框架|语义框架|框架元素|frame semantics|frame element/i },
  { type: 'pragmatic_analysis', pattern: /语用|会话含义|言语行为|指示语|预设|反讽|pragmatic|implicature|speech act/i },
  { type: 'discourse_analysis', pattern: /话语分析|语域|语言意识形态|社会语言学|批评话语|discourse analysis|register/i },
  { type: 'linguistic_analysis', pattern: /语言学|构式|句法|音位|形态学|语言形式|语言符号|linguistic/i },
])

/** True when a task type belongs to this integration. */
export function isLinguisticTaskType(taskType) {
  return typeof taskType === 'string' && LINGUISTIC_TASK_TYPES.includes(taskType)
}

/**
 * Classify one question / explicit task type.
 *
 * @param {object} input `{ question, taskType }`.
 * @returns {{task_type: string|null, linguistic: boolean, explicit: boolean, matched: string[]}}
 */
export function classifyLinguisticTask(input = {}) {
  const explicit = typeof input.taskType === 'string' ? input.taskType.trim() : ''
  if (isLinguisticTaskType(explicit)) {
    return { task_type: explicit, linguistic: true, explicit: true, matched: [`task_type:${explicit}`] }
  }
  const question = String(input.question ?? '')
  if (question.trim() === '') return { task_type: null, linguistic: false, explicit: false, matched: [] }
  for (const entry of LINGUISTIC_TASK_KEYWORDS) {
    const match = entry.pattern.exec(question)
    if (match !== null) {
      return { task_type: entry.type, linguistic: true, explicit: false, matched: [match[0]] }
    }
  }
  return { task_type: null, linguistic: false, explicit: false, matched: [] }
}

/**
 * Layer priority for a task type, falling back to the caller's table.
 * @param {string} taskType task type.
 * @param {object} fallback existing priority table.
 */
export function resolveTaskLayers(taskType, fallback = {}) {
  if (isLinguisticTaskType(taskType)) return LINGUISTIC_TASK_LAYER_PRIORITY[taskType]
  return fallback[taskType] ?? fallback.explanation ?? []
}
