/**
 * MLF method injection: turn a selected method record into executable instructions.
 *
 * The Strategy Orchestrator may select a method, but "selected" is not the same as
 * "executed": a model that only sees `method_id`/`name` cannot follow the method's
 * declared steps (§2 P1-1). This module is the single place where a method becomes a
 * prompt block, so NLCF and the discipline Worker inject the *same* operational text
 * with the same budget rules.
 *
 * Rules this module enforces:
 *  - only the methods selected for this task are injected (never the whole library);
 *  - the stage decides which layers are relevant: TLCM sees language layers, the
 *    discipline reading sees every selected layer including cross-layer checks;
 *  - steps are rendered as instructions, not as a name;
 *  - not_applicable / limitations travel with the method, and the model may answer
 *    "not applicable this time" instead of forcing the method onto the text;
 *  - competing methods are kept side by side, never merged into one anonymous method;
 *  - a per-stage character budget is enforced by skipping a whole method with a
 *    recorded reason — never by silently cutting its steps in half.
 *
 * @module humanities-kb/lib/mlf/injection
 */

/** Version of the injection audit record. */
export const METHOD_INJECTION_SCHEMA_VERSION = 'mlf-method-injection/1.0'

/** Per-stage default budgets (characters, not tokens). */
export const METHOD_BUDGETS = Object.freeze({ nlcf: 2400, discipline: 4200 })

/** Layers relevant to each stage. */
const STAGE_LAYERS = Object.freeze({
  nlcf: new Set(['surface', 'deep', 'pragmatic']),
  discipline: new Set(['surface', 'deep', 'pragmatic', 'cross_layer']),
})

/** Fields every selected method must carry into a job snapshot. */
export const EXECUTABLE_METHOD_FIELDS = Object.freeze([
  'method_id',
  'name',
  'version',
  'status',
  'layer',
  'sharing',
  'applicable_to',
  'problem',
  'steps',
  'inputs',
  'outputs',
  'not_applicable',
  'limitations',
  'relations',
  'theory_sources',
  'origin',
  'content_hash',
])

/** Trim a value to a string list of bounded length. */
function stringList(value, limit = 8, itemChars = 240) {
  if (!Array.isArray(value)) return []
  return value
    .map(item => String(item ?? '').trim())
    .filter(item => item !== '')
    .slice(0, limit)
    .map(item => item.slice(0, itemChars))
}

/** Compact theory sources: anchors only, never the full source record. */
function compactSources(value) {
  if (!Array.isArray(value)) return []
  return value.slice(0, 4).map(source => ({
    book_id: source?.book_id ?? null,
    chapter_id: source?.chapter_id ?? null,
    card_id: source?.card_id ?? null,
    title: String(source?.title ?? '').slice(0, 80),
    source_missing: source?.source_missing === true,
  }))
}

/**
 * Keep only the fields a Worker needs to *execute* a method, not just display it.
 * @param {object} method raw method record.
 * @returns {object} compact executable method.
 */
export function compactExecutableMethod(method) {
  return {
    method_id: String(method?.method_id ?? ''),
    name: String(method?.name ?? ''),
    version: String(method?.version ?? ''),
    status: String(method?.status ?? 'active'),
    layer: String(method?.layer ?? ''),
    sharing: String(method?.sharing ?? ''),
    applicable_to: {
      disciplines: stringList(method?.applicable_to?.disciplines, 12, 60),
      text_types: stringList(method?.applicable_to?.text_types, 12, 60),
    },
    problem: String(method?.problem ?? '').slice(0, 400),
    // Every declared step is kept. The taskbook's "2–5 compact steps" is a *recommendation*
    // for authoring a method, not a licence to silently drop steps 6+; the only permitted
    // way to lose a step is skipping the whole over-budget method with an audit reason.
    steps: Array.isArray(method?.steps)
      ? method.steps.map(step => String(step ?? '').trim()).filter(step => step !== '')
      : [],
    inputs: stringList(method?.inputs, 6, 160),
    outputs: stringList(method?.outputs, 6, 160),
    not_applicable: stringList(method?.not_applicable, 6, 200),
    limitations: stringList(method?.limitations, 6, 200),
    relations: stringList(method?.relations, 6, 200),
    theory_sources: compactSources(method?.theory_sources),
    origin: String(method?.origin ?? 'approved'),
    experimental: method?.experimental === true,
    content_hash: String(method?.content_hash ?? ''),
  }
}

/** One rendered method block plus its audit facts. */
function renderMethod(method) {
  const lines = []
  const identity = [
    method.name || method.method_id,
    `${method.method_id}@${method.version || '?'}`,
    method.layer === '' ? null : `层 ${method.layer}`,
    method.sharing === '' ? null : `共享 ${method.sharing}`,
    method.experimental === true ? '实验方法（仅限本任务）' : null,
  ].filter(Boolean)
  lines.push(`### 方法 ${identity.join('｜')}`)
  if (method.problem !== '') lines.push(`要解决的问题：${method.problem}`)
  const steps = method.steps.length > 0 ? method.steps : []
  if (steps.length === 0) {
    // Never let a name masquerade as an executable method: say the steps are missing.
    lines.push('可执行步骤：该方法在记录中缺少 steps，本次只能把它当作检查清单名称；不得声称已按步骤执行。')
  } else {
    lines.push('可执行步骤：')
    for (const [at, step] of steps.entries()) lines.push(`${at + 1}. ${step}`)
  }
  if (method.inputs.length > 0) lines.push(`需要的输入：${method.inputs.join('；')}`)
  if (method.outputs.length > 0) lines.push(`预期输出：${method.outputs.join('；')}`)
  if (method.not_applicable.length > 0) lines.push(`不适用条件：${method.not_applicable.join('；')}`)
  if (method.limitations.length > 0) lines.push(`局限：${method.limitations.join('；')}`)
  if (method.relations.length > 0) lines.push(`与其他方法的关系（仅供说明，不得合并成无来源的通用方法）：${method.relations.join('；')}`)
  return lines
}

/**
 * Render the method block for one stage, with a hard character budget.
 *
 * The budget is checked *before* a method is rendered. A method that does not fit is
 * skipped as a whole and reported; the next (usually smaller, always-on) method can
 * still fit. This is the difference between "budgeted injection" and the silent
 * truncation the taskbook forbids.
 *
 * @param {Array<object>} methods strategy methods (already selected, in priority order).
 * @param {object} [options] `{ stage, budget, depth }`.
 * @returns {{ lines: string[], audit: object, skipped: boolean }}
 */
export function buildMethodInjection(methods, options = {}) {
  const stage = options.stage === 'nlcf' ? 'nlcf' : 'discipline'
  const budget = Number.isSafeInteger(options.budget) && options.budget > 0 ? options.budget : METHOD_BUDGETS[stage]
  const layers = STAGE_LAYERS[stage]
  const lines = []
  const injected = []
  const skipped = []
  let used = 0
  for (const raw of Array.isArray(methods) ? methods : []) {
    const method = compactExecutableMethod(raw)
    if (method.method_id === '') continue
    if (method.layer !== '' && !layers.has(method.layer)) {
      skipped.push({ method_id: method.method_id, version: method.version, reason: `该层方法不适用于 ${stage} 阶段` })
      continue
    }
    const block = renderMethod(method)
    const blockChars = block.join('\n').length
    if (blockChars > budget) {
      skipped.push({ method_id: method.method_id, version: method.version, reason: `超出 ${stage} 方法预算（需要 ${blockChars} 字，剩余 ${Math.max(0, budget - used)} 字），未注入步骤` })
      continue
    }
    if (used + blockChars > budget) {
      skipped.push({ method_id: method.method_id, version: method.version, reason: `超出 ${stage} 方法预算（需要 ${blockChars} 字，剩余 ${Math.max(0, budget - used)} 字），未注入步骤` })
      continue
    }
    used += blockChars
    lines.push(...block, '')
    injected.push({
      method_id: method.method_id,
      version: method.version,
      content_hash: method.content_hash,
      layer: method.layer,
      steps: method.steps.length,
      chars: blockChars,
      experimental: method.experimental,
    })
  }
  const audit = {
    schema_version: METHOD_INJECTION_SCHEMA_VERSION,
    stage,
    budget_chars: budget,
    used_chars: used,
    injected,
    skipped,
    warnings: skipped.length === 0 ? [] : [`${skipped.length} 个方法因阶段/预算未注入：${skipped.map(entry => entry.method_id).join(', ')}`],
  }
  return { lines, audit, skipped: skipped.length > 0 }
}

/**
 * Render the method section shared by both prompts. When nothing was injected the
 * caller still gets an honest line instead of an empty header.
 * @param {string[]} lines injection lines.
 * @param {object} audit injection audit.
 * @param {string[]} [header] section header lines.
 * @returns {string[]}
 */
export function methodSection(lines, audit, header = []) {
  const out = [...header]
  if (lines.length === 0) {
    out.push('- （本次任务没有可注入的可执行方法：使用内置基础方法，并说明哪些方法因不适用未使用）')
  } else {
    out.push(...lines)
  }
  for (const skipped of audit.skipped ?? []) {
    out.push(`- 未注入：${skipped.method_id}（${skipped.reason}）`)
  }
  return out
}

export const _internal = { renderMethod, STAGE_LAYERS }
