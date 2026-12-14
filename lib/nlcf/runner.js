/**
 * NLCF / TLCM execution: attempt all three layers, verify every citation, degrade
 * honestly.
 *
 * Fault isolation is the primary design constraint (D9, §35):
 *
 *  - one model call carries all three layers, so a chapter does not multiply into
 *    three sequential calls;
 *  - each layer is validated on its own, so a broken `deep` layer still leaves
 *    `surface` and `pragmatic` usable (status `partial`);
 *  - every failure path returns a contract-shaped `unavailable` object instead of
 *    throwing, so the Worker can keep reading the original text;
 *  - fabricated evidence is dropped before it can reach a knowledge card, and the
 *    rejection is counted rather than hidden.
 *
 * No sentence-level analysis is persisted. The observatory gets task-level counters,
 * layer statuses and bounded excerpts only (§20).
 *
 * @module humanities-kb/lib/nlcf/runner
 */

import { sha256 } from '../core/fsx.js'
import {
  emptyNlcfOutput,
  normalizeLayer,
  summarizeLayers,
  validateNlcfOutput,
} from './contract.js'
import { CONTRACT_VERSION, LAYER_LABELS, NLCF_LAYERS, NLCF_VERSION, TLCM_VERSION } from './version.js'
import { buildMethodInjection, methodSection } from '../mlf/injection.js'
import { recordRun } from './observatory.js'

/** Collapse whitespace so OCR line breaks do not defeat a verbatim check. */
function squeeze(text) {
  return String(text ?? '').replace(/\s+/g, '')
}

/** Pull the first JSON object out of a model reply. */
export function parseJsonReply(reply) {
  const raw = String(reply ?? '')
  const cleaned = raw.replace(/```(?:json)?/gi, '').trim()
  const start = cleaned.indexOf('{')
  const end = cleaned.lastIndexOf('}')
  if (start < 0 || end <= start) return undefined
  try {
    return JSON.parse(cleaned.slice(start, end + 1))
  } catch {
    return undefined
  }
}

/**
 * Build the TLCM prompt.
 *
 * The wording is deliberately operational: each layer names the evidence it must
 * quote, the failure mode it must avoid, and the right to return `not_applicable`.
 * Reliability and meaningful openness are given equal weight in the instructions
 * (D4) without demanding 50/50 output on every sentence.
 */
export function buildNlcfPrompt({ book, chapter, text, strategy }) {
  const depth = strategy?.depth ?? 'standard'
  const injection = buildMethodInjection(strategy?.methods ?? [], { stage: 'nlcf', depth })
  const methodLines = methodSection(injection.lines, injection.audit, [
    '=== 本次加载的基础方法（只注入 TLCM 语言层方法；请按其步骤执行，不必逐条输出） ===',
  ])
  return [
    '你是 NLCF（自然语言理解基础层）的执行器。请对给定章节做一次三层语言理解，只输出 JSON。',
    `契约版本：${CONTRACT_VERSION}；NLCF 版本：${NLCF_VERSION}；TLCM 版本：${TLCM_VERSION}；分析深度：${depth}。`,
    '',
    '=== 书目 ===',
    `书名：${book?.title ?? '(未知)'}`,
    `章节：${chapter?.title ?? '(未知)'}`,
    `页码范围：${(chapter?.pdf_pages ?? []).join('-')}`,
    '',
    '=== 章节正文（可能被截断，但你必须只依据下面这段文字） ===',
    text,
    '',
    ...methodLines,
    '',
    '方法使用规则：按上面给出的可执行步骤做；若本章文本不满足某方法的不适用条件，可以在 warnings 中写「本次不适用」并说明依据，不得强行套用不适用的方法。',
    '',
    '=== 三层任务（三层都必须尝试；不适用要明说 not_applicable，不能省略） ===',
    '1. surface 表层语言事实：词语、句法、指涉、命题、情态、否定、限定与明确陈述。只写文本确实说了什么。',
    '2. deep 深层意义结构：隐喻、转喻、象征、反讽、预设、含意、概念映射、互文线索。必须区分有文本依据的深层现象与没有依据的联想；不得把所有深层意义都判为隐喻；没有依据就降低确定性或不填。',
    '3. pragmatic 语用功能与推理：该表达在文本中承担陈述、解释、论证、质疑、反驳、批判、说服、组织理论关系等哪种功能。必须区分「文本可支持的功能判断」与「无法仅凭文本确定的作者心理意图」。',
    '可靠解释与意义开放性同等重要：既要给出有证据的解释，也要保留有依据的竞争解释、歧义和不确定。',
    '',
    '=== 输出 JSON（只输出这一个对象，不要解释、不要代码围栏） ===',
    '{',
    `  "contract_version": "${CONTRACT_VERSION}",`,
    `  "nlcf_version": "${NLCF_VERSION}",`,
    `  "tlcm_version": "${TLCM_VERSION}",`,
    '  "status": "complete|partial|unavailable",',
    '  "layers": {',
    '    "surface":   { "status": "success|failed|not_applicable", "summary": "≤200字的结构化简述", "observations": ["关键表层事实"] },',
    '    "deep":      { "status": "success|failed|not_applicable", "summary": "≤200字", "alternative_analyses": ["有依据的替代解释"] },',
    '    "pragmatic": { "status": "success|failed|not_applicable", "summary": "≤200字", "function_hypotheses": ["功能判断，注明依据"] }',
    '  },',
    '  "ambiguities": ["文本中真实存在的多义或悬而未决处"],',
    '  "uncertainties": ["哪些判断材料不足"],',
    '  "evidence_refs": [{ "pdf_page": 数字或null, "anchor_snippet": "从正文逐字复制的6–120字引文", "layer": "surface|deep|pragmatic" }],',
    '  "warnings": ["执行中的问题"]',
    '}',
    '规则：',
    '- anchor_snippet 必须逐字出现在上面的正文里；找不到就少给，绝不允许改写或编造。至少给 2 条，最多 12 条。',
    '- 某一层确实无法执行时，status 写 failed 并在 warnings 说明缺什么，不要用套话填充 summary。',
    '- 不确定的判断放进 uncertainties，不要写成结论。',
  ].join('\n')
}

/** Call the model with a hard deadline and honour outer cancellation. */
async function callModelWithDeadline(context, prompt, options, numPredict, timeoutMs, outerSignal) {
  if (outerSignal?.aborted === true) {
    const error = new Error('任务已取消，未发起 NLCF 请求')
    error.code = 'CANCELLED'
    throw error
  }
  const controller = new AbortController()
  const onAbort = () => controller.abort()
  outerSignal?.addEventListener('abort', onAbort, { once: true })
  let timer
  let timedOut = false
  const deadline = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true
      controller.abort()
      const error = new Error(`NLCF 模型请求超时（${timeoutMs}ms）`)
      error.code = 'MODEL_TIMEOUT'
      error.request_may_still_run = true
      reject(error)
    }, timeoutMs)
  })
  try {
    return await Promise.race([
      context.chat(prompt, { ...options, timeoutMs, signal: controller.signal }, numPredict),
      deadline,
    ])
  } finally {
    clearTimeout(timer)
    outerSignal?.removeEventListener('abort', onAbort)
    if (!timedOut && controller.signal.aborted) {
      const error = new Error('任务已取消')
      error.code = 'CANCELLED'
      throw error
    }
  }
}

/** Keep only evidence that is literally present in the chapter text. */
export function verifyEvidenceRefs(refs, text, chapter) {
  const haystack = squeeze(text)
  const [from, to] = chapter?.pdf_pages ?? [null, null]
  const kept = []
  const rejected = []
  for (const ref of Array.isArray(refs) ? refs : []) {
    const snippet = String(ref?.anchor_snippet ?? '').trim()
    if (snippet === '') continue
    if (snippet.length < 6) {
      rejected.push({ snippet: snippet.slice(0, 60), reason: '片段过短，无法核对' })
      continue
    }
    if (!haystack.includes(squeeze(snippet))) {
      rejected.push({ snippet: snippet.slice(0, 60), reason: '正文中找不到该引文（可能被模型改写）' })
      continue
    }
    let page = Number.isSafeInteger(ref.pdf_page) ? ref.pdf_page : null
    if (page !== null && Number.isSafeInteger(from) && Number.isSafeInteger(to) && (page < from || page > to)) page = null
    kept.push({ pdf_page: page, anchor_snippet: snippet.slice(0, 200), layer: ref.layer ?? null })
    if (kept.length >= 8) break
  }
  return { kept, rejected }
}

/**
 * Run TLCM for one chapter.
 *
 * @param {object} context `{ root, book, chapter, chat, modelLabel, signal }`.
 * @param {object} options `{ text, mlf, strategy, maxChars, timeoutMs, numPredict, jobId, observatory }`.
 * @returns {Promise<{output: object, stats: object, rejected_refs: Array<object>}>}
 */
export async function runNlcf(context, options = {}) {
  const startedAt = Date.now()
  const book = context.book ?? {}
  const chapter = context.chapter ?? {}
  const maxChars = Number.isSafeInteger(options.maxChars) ? options.maxChars : 6000
  const timeoutMs = Number.isSafeInteger(options.timeoutMs) ? options.timeoutMs : 180000
  const numPredict = Number.isSafeInteger(options.numPredict) ? options.numPredict : 1600
  const text = String(options.text ?? '')
  const strategy = options.strategy ?? null
  const methodInjection = buildMethodInjection(strategy?.methods ?? [], { stage: 'nlcf', depth: strategy?.depth })
  const stats = {
    run_id: `nlc_${sha256(`${chapter.chapter_id ?? ''}|${Date.now()}|${Math.random()}`).slice(0, 16)}`,
    at: new Date().toISOString(),
    job_id: options.jobId ?? null,
    book_id: book.book_id ?? null,
    chapter_id: chapter.chapter_id ?? null,
    model: String(context.modelLabel ?? 'unknown-model'),
    versions: {
      nlcf_version: NLCF_VERSION,
      tlcm_version: TLCM_VERSION,
      contract_version: CONTRACT_VERSION,
      methods_version: options.mlf?.versions?.methods?.version ?? null,
      methods_hash: options.mlf?.versions?.methods?.hash ?? null,
    },
    depth: strategy?.depth ?? 'standard',
    strategy_hash: strategy?.strategy_hash ?? null,
    // Audit: which method versions actually reached this prompt, with their content
    // hashes. A name alone is not evidence that a method was executed (§2 P1-1).
    methods_injected: methodInjection.audit,
    duration_ms: 0,
    llm_requests: 0,
    input_tokens: null,
    output_tokens: null,
    contract_ok: false,
    status: 'unavailable',
    layers: { attempted: 0, success: 0, failed: 0, not_applicable: 0 },
    layer_status: {},
    evidence_verified: 0,
    evidence_rejected: 0,
    warnings: [],
    errors: [],
    source_hash: sha256(text),
  }
  const finish = async (output, extra = {}) => {
    stats.duration_ms = Date.now() - startedAt
    stats.status = output.status
    stats.layers = summarizeLayers(output)
    stats.layer_status = Object.fromEntries(NLCF_LAYERS.map(name => [name, output?.layers?.[name]?.status ?? 'failed']))
    stats.warnings = Array.isArray(output?.warnings) ? output.warnings : []
    Object.assign(stats, extra)
    // The observatory is best-effort by design: a statistics write must never be able
    // to fail a chapter (§35). It stores bounded, task-level data only (§20).
    if (options.observatory !== false) await recordRun(context.root, stats, output).catch(() => null)
    return { output, stats, rejected_refs: extra.rejected_refs ?? [] }
  }

  if (text.trim() === '') {
    stats.errors.push('章节正文为空，NLCF 未执行')
    return finish(emptyNlcfOutput({ reason: '章节正文为空，NLCF 未执行' }))
  }
  if (typeof context.chat !== 'function') {
    stats.errors.push('没有可用的模型，NLCF 未执行')
    return finish(emptyNlcfOutput({ reason: '没有可用的模型，NLCF 未执行（降级为无 NLCF 支持）' }))
  }

  const basePrompt = buildNlcfPrompt({ book, chapter, text: text.slice(0, maxChars), strategy })
  let reply = ''
  let parsed
  // One explicit-format retry on unparsable JSON (2.0.3). Real runs showed ~28% of
  // NLCF calls returning prose / truncated JSON from deepseek-flash; the discipline
  // reading path already retries once with a strict "start with {" instruction, and
  // NLCF must not silently degrade on a recoverable formatting failure. This is not
  // a second semantic analysis: the prompt is identical apart from the format demand.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const prompt = attempt === 0
      ? basePrompt
      : `${basePrompt}\n\n【重要】直接以 { 开头输出 JSON 对象，不要任何分析过程、解释或代码围栏。`
    try {
      stats.llm_requests += 1
      if (attempt > 0) stats.format_retry = true
      reply = await callModelWithDeadline(
        context,
        prompt,
        {
          label: 'nlcf',
          onUsage: usage => {
            if (Number.isFinite(usage?.input_tokens)) stats.input_tokens = (stats.input_tokens ?? 0) + usage.input_tokens
            if (Number.isFinite(usage?.output_tokens)) stats.output_tokens = (stats.output_tokens ?? 0) + usage.output_tokens
          },
        },
        attempt === 0 ? numPredict : Math.max(numPredict, 2000),
        timeoutMs,
        context.signal,
      )
    } catch (error) {
      const reason = String(error?.message ?? error).slice(0, 200)
      stats.errors.push(reason)
      if (error?.code !== undefined) stats.error_code = error.code
      if (error?.request_may_still_run === true) stats.request_may_still_run = true
      return finish(emptyNlcfOutput({ reason: `NLCF 模型调用失败：${reason}` }))
    }
    parsed = parseJsonReply(reply)
    if (parsed !== undefined) break
  }

  if (parsed === undefined) {
    stats.errors.push('模型连续两次没有返回可解析的 JSON')
    return finish(emptyNlcfOutput({ reason: 'NLCF 输出无法解析为 JSON（已重试一次格式要求；降级为无 NLCF 支持）' }))
  }
  const validation = validateNlcfOutput(parsed, { bookId: book.book_id, chapterId: chapter.chapter_id })
  stats.contract_ok = validation.ok
  if (!validation.ok) {
    // An incompatible contract must not be interpreted: guessing at changed fields would
    // let a discipline Worker read fabricated structure as authoritative (§8). Degrade
    // to `unavailable` with the compatibility error attached.
    stats.errors.push(...validation.errors.slice(0, 4))
    return finish(emptyNlcfOutput({ reason: `NLCF 输出不符合契约（${validation.errors.slice(0, 2).join('；')}）：已拒绝该输出并按降级处理` }))
  }
  const { kept, rejected } = verifyEvidenceRefs(validation.output.evidence_refs, text, chapter)
  stats.evidence_verified = kept.length
  stats.evidence_rejected = rejected.length
  const output = { ...validation.output, evidence_refs: kept }
  if (kept.length === 0) {
    output.warnings.push('NLCF 的引文没有任何一条能在正文中逐字核对：已清空引用，解释需按低置信度使用')
  }
  if (rejected.length > 0) output.warnings.push(`${rejected.length} 条引文无法核对，已丢弃（不进入知识卡）`)
  // A contract whose every layer failed is `unavailable`, even if the model said
  // `partial`. Keep the attempt record either way.
  if (output.status === 'unavailable' && output.warnings.length === 0) {
    output.warnings.push('三层均未产出可用结果，NLCF 记为不可用')
  }
  return finish(output, { rejected_refs: rejected, warnings: output.warnings })
}

/** Build a compact block for the discipline prompt. Bounded so prompt length stays sane. */
export function nlcfForPrompt(output, maxChars = 2600) {
  const lines = [`【NLCF/TLCM 输出】status=${output.status}（契约 ${output.contract_version}）`]
  for (const name of NLCF_LAYERS) {
    const layer = output.layers?.[name]
    if (layer === undefined) continue
    const details = [
      ...(layer.observations ?? []).slice(0, 3),
      ...(layer.alternative_analyses ?? []).slice(0, 2),
      ...(layer.function_hypotheses ?? []).slice(0, 2),
    ]
    lines.push(`- ${LAYER_LABELS[name]}（${name}）：${layer.status}${layer.summary === '' ? '' : `｜${layer.summary}`}`)
    for (const detail of details) lines.push(`  · ${detail}`)
  }
  if ((output.evidence_refs ?? []).length > 0) {
    lines.push('- 可核对引文：')
    for (const ref of output.evidence_refs.slice(0, 4)) {
      lines.push(`  · [${ref.layer ?? 'layer'}${ref.pdf_page === null ? '' : ` p.${ref.pdf_page}`}] ${ref.anchor_snippet}`)
    }
  }
  if ((output.ambiguities ?? []).length > 0) lines.push(`- 多义/歧义：${output.ambiguities.slice(0, 3).join('；')}`)
  if ((output.uncertainties ?? []).length > 0) lines.push(`- 不确定：${output.uncertainties.slice(0, 3).join('；')}`)
  const joined = lines.join('\n')
  return joined.length > maxChars ? `${joined.slice(0, maxChars)}…（已截断）` : joined
}
