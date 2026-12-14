/**
 * One chapter at a time: read the text, hand it to the configured model together
 * with the discipline protocol, get structured JSON back, verify every quoted
 * snippet against the chapter text, then stage the cards for a single writer.
 *
 * Phase 1 splits "prepare" from "commit":
 *  - `prepareChapter` does the expensive, read-only part (model call, JSON parse,
 *    verbatim evidence check) and returns card inputs; it writes no card;
 *  - `commitPrepared` writes the cards through `saveCardsBatch`, advances the
 *    chapter and persists progress.
 *
 * `learnChapter` remains the single-chapter entry point (prepare + commit) so the
 * manual tool path and older callers keep their exact behaviour.
 *
 * What it deliberately does NOT do:
 *  - mark anything `qa_passed` (a model draft is a draft; a human or a later review
 *    pass decides),
 *  - keep an anchor snippet that is not literally present in the chapter,
 *  - invent a page number outside the chapter's own page range.
 *
 * @module humanities-kb/lib/learn/worker
 */

import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { appendJsonl, readText, ensureDir, sha256 } from '../core/fsx.js'
import { layout } from '../core/paths.js'
import { loadKb } from '../core/config.js'
import { classifyChapter } from '../learning/state.js'
import { loadChapterMap, readChapterText } from '../ingest/import.js'
import { saveCard, saveCardsBatch } from '../knowledge/store.js'
import { transitionChapter, persistProgress } from '../learning/state.js'
import { learningTextForChapter } from '../pages/view.js'
import { assertSourceUnchanged, withChapterSourceLock, withChapterSourceLocks } from './source-version.js'
import {
  ANNOTATION_SCHEMA_VERSION,
  normalizeLinguisticUnit,
  summarizeUnits,
  upsertAnnotationSection,
} from '../linguistics/annotation.js'
import { protocolHash } from '../linguistics/protocol.js'
import { validateLinguisticAnnotations } from '../linguistics/validate.js'
import { loadActiveMlf } from '../mlf/governance.js'
import { buildTaskStrategy, describeStrategy } from '../mlf/orchestrator.js'
import { buildMethodInjection, methodSection } from '../mlf/injection.js'
import {
  experimentInScope,
  markExperimentModelStarted,
  reserveExperimentSlot,
  settleExperimentReservation,
} from '../mlf/experiment-ledger.js'
import {
  SEGMENTATION_VERSION,
  clearPassageCheckpoint,
  loadPassageCheckpoint,
  passageCheckpointFile,
  passageMaterial,
  savePassageCheckpoint,
  segmentChapter,
} from './chapter-segment.js'
import { nlcfForPrompt, runNlcf } from '../nlcf/runner.js'
import { NLCF_VERSION, TLCM_VERSION } from '../nlcf/version.js'
import { GENERAL_PROTOCOL_VERSION, resolveGeneralProtocol } from '../protocols/general.js'

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url))
const PROTOCOL_DIR = path.join(MODULE_DIR, '..', '..', 'config-templates', 'protocols')

/**
 * Chapters a worker may pick up, in reading order.
 * @param {object} index open index.
 * @param {number} limit how many to return.
 * @param {Set<string>} [exclude] chapter ids already known to be unlearnable
 *   (cover pages, scanned pages). Excluding them stops "learn one chapter" from
 *   spending its budget on a page with no body text every single time.
 */
export function pickPendingChapters(index, limit = 1, exclude = new Set(), options = {}) {
  const allowedIds = options.allowedIds instanceof Set ? options.allowedIds : null
  const force = options.force === true
  const picked = []
  for (const book of index.listBooks()) {
    for (const chapter of index.listChapters(book.book_id)) {
      // `analyzed`/`needs_review` already have a draft card: re-learning them would
      // spend tokens to redo work and would move a review back to `analyzed` — unless
      // the caller explicitly asked for a controlled re-review (§10 P2-5).
      if (!force && (chapter.status === 'qa_passed' || chapter.status === 'analyzed' || chapter.status === 'needs_review')) continue
      if (allowedIds !== null && !allowedIds.has(chapter.chapter_id)) continue
      // Cover / copyright / blank / unparsable chapters are not study material. The
      // panel reports them as 无效章节, so the queue must agree instead of burning a
      // run on them and leaving 未学章节 stuck at a number nobody can finish.
      if (!classifyChapter(chapter).learnable) continue
      if (exclude.has(chapter.chapter_id)) continue
      picked.push({ book, chapter })
      if (picked.length >= limit) return picked
    }
  }
  return picked
}

/** Collapse whitespace so OCR line breaks do not defeat a verbatim check. */
function squeeze(text) {
  return String(text ?? '').replace(/\s+/g, '')
}

/** Read the protocol for one discipline, falling back to the generic reminder. */
async function protocolFor(root, discipline) {
  const id = typeof discipline === 'string' && discipline !== '' ? discipline : null
  if (id !== null) {
    const stored = await readText(layout(root).protocol(id))
    if (stored !== undefined) return stored
    const template = await readText(path.join(PROTOCOL_DIR, `${id}.md`))
    if (template !== undefined) return template
  }
  return [
    '（通用人文社科流程）',
    '1. 先定位本章要回答的问题与它在全书结构中的位置。',
    '2. 概念给语境定义、边界、理论功能、适用范围，不得用日常近义词替代。',
    '3. 论证要写清前提、推理步骤、证据类型与未解决的张力。',
    '4. 每条实质判断都要有原文依据；页码不可用就写 null，不得编造。',
  ].join('\n')
}

/**
 * Build the discipline reading prompt.
 *
 * Inputs are deliberately four separate things, not one merged blob (D7):
 *   1. the original chapter text (authoritative evidence),
 *   2. the NLCF/TLCM structured output (a hint that may be questioned),
 *   3. the general reading protocol (cross-discipline principles),
 *   4. the discipline protocol (evidence standards for this field).
 *
 * Plus a compact task strategy (depth + selected formal methods) so a light chapter does
 * not pay for deep-analysis instructions it will not use.
 */
function buildPrompt({ book, chapter, text, protocol, generalProtocol, nlcf, strategy, linguistic, methodInjection, textLabel, synthesisNote }) {
  const depth = strategy?.depth ?? 'standard'
  const injection = methodInjection ?? buildMethodInjection(strategy?.methods ?? [], { stage: 'discipline', depth })
  const degradation = nlcf === null || nlcf?.status === 'unavailable'
  const lines = [
    '你是一位严谨的人文社科研究助教。请依据下面的阅读协议、NLCF 语言理解结果和章节原文，对给定章节做一次结构化精读，只输出 JSON。',
    '',
    '=== 总阅读协议（跨学科共同原则） ===',
    String(generalProtocol ?? '').slice(0, 3200),
    '',
    '=== 学科阅读协议 ===',
    protocol.slice(0, 5000),
    '',
    '=== 书目信息 ===',
    `书名：${book.title ?? '(未知)'}`,
    `章节：${chapter.title ?? '(未知)'}`,
    `PDF 页码范围：${(chapter.pdf_pages ?? []).join('-')}`,
    '',
  ]
  if (degradation) {
    // Honest degradation: the Worker still reads the text, but it must not pretend the
    // language-comprehension layer ran.
    lines.push(
      '=== NLCF 状态：不可用（降级阅读） ===',
      '本次没有可用的 NLCF/TLCM 输出。请只依据原文阅读，并在「待复核」中明确写出：哪些判断因为缺少语言层支持而置信度更低。不要假装做过三层分析。',
      '',
    )
  } else {
    lines.push('=== NLCF/TLCM 语言理解结果（结构化摘要，可供参考，也可以在原文证据前被质疑或修正） ===')
    lines.push(nlcfForPrompt(nlcf))
    lines.push('')
  }
  lines.push('=== 本次任务策略 ===')
  lines.push(`分析深度：${depth}；文本性质：${(strategy?.text_profile?.text_types ?? []).join('/') || '未判定'}（profile_source=${strategy?.profile_source ?? 'heuristic'}：这只是关键词/长度的启发式初判，不是最终学科判断；如与实际不符，请在「待复核」指出）`)
  const methodLines = methodSection(injection.lines, injection.audit, ['本次选用方法的可执行步骤（按步骤执行；不适用要说明，不得强行套用）：'])
  lines.push(...methodLines)
  lines.push('方法使用规则：按上面给出的可执行步骤做；若本章文本不满足某方法的不适用条件，可以在「待复核」写「本次不适用」并说明依据，不得强行套用不适用的方法。')
  if ((strategy?.risks ?? []).length > 0) {
    lines.push('本任务需要重点防范的风险：')
    for (const risk of strategy.risks) lines.push(`- ${risk}`)
  }
  lines.push('')
  if (typeof synthesisNote === 'string' && synthesisNote !== '') lines.push(...synthesisNote.split('\n'), '')
  lines.push(textLabel ?? '=== 章节正文（可能因长度被截断；只依据下面这段文字） ===')
  lines.push(text)
  lines.push('')
  lines.push('=== 阅读要求 ===')
  lines.push('1. 整体与局部双向：先在「关键论点」写出暂定的整体理解，再用局部证据检验；被局部证据修正后的整体理解仍写在「关键论点」，未解决的张力写进「待复核」。不得让初步整体压过局部证据。')
  lines.push('2. 先识别本章实际的思想组织形式（论证、解释学展开、辩证运动、谱系追溯、叙述、描述、互文、概念解构等），再选择分析方式；不得把所有文本强制改写成标准论证。')
  lines.push('3. 区分文本事实、作者主张、理论解释、Agent 推论与未确定判断；没有证据的判断进「待复核」。')
  lines.push('4. 概念分析不能替代整体理解；「概念边界」要写解释范围、适用条件、不能解释什么、有无反例或竞争解释、哪些尚无法判断。不得为填满而编造反例。')
  lines.push('5. 允许有依据的竞争性解释与多义性；不允许以「开放性」为借口任意联想。')
  lines.push('')
  lines.push('=== 输出要求 ===')
  lines.push('1. 只输出一个 JSON 对象，不要解释、不要代码围栏。')
  lines.push('2. 结构：')
  lines.push('{')
  lines.push('  "text_form": { "forms": ["argumentative|hermeneutic|dialectical|genealogical|narrative|descriptive|intertextual|deconstructive"], "basis": "判断依据（≤80字）", "uncertain": "不确定处" },')
  lines.push('  "chapter_note": {')
  lines.push('    "核心问题": "…", "本章功能": "…", "关键论点": "…（含暂定整体→被局部证据修正后的整体）", "概念与用法": "…（概念在本章的用法与意义结构）", "与前后的关系": "…", "待复核": "…（含未解决的张力）"')
  lines.push('  },')
  lines.push('  "concepts": [{ "title": "概念名", "语境定义": "…", "概念边界": "…", "理论功能": "…", "适用范围": "…" }],')
  lines.push('  "argument": { "中心命题": "…", "前提": "…", "推理步骤": "…", "证据": "…", "未解决问题": "…" } 或 null,')
  lines.push('  "close_readings": [{ "文本定位": "…", "形式观察": "…", "解释主张": "…", "其他可能解释": "…" }],')
  lines.push('  "evidence": [{ "pdf_page": 数字或 null, "anchor_snippet": "从正文逐字复制的一句短引文（10–60 字）" }],')
  lines.push('  "confidence": "high|medium|low",')
  lines.push('  "confidence_reason": "为什么是这个置信度"')
  lines.push('}')
  lines.push('3. 六个小节每节至少 60 字，写具体内容；写不出就直说「正文未涉及」，不要用套话填充。')
  lines.push('4. anchor_snippet 必须逐字出现在上面的正文里；至少给 2 条，找不到就少给，绝不允许改写或编造。')
  lines.push('5. 没有把握的判断写进「待复核」，不要写成结论。')
  lines.push('6. concepts 最多 3 个，只挑本章真正展开的；每个概念的四节各至少 50 字，做不到就给空数组。概念身份按作者与用法判断，同名不代表同一概念；不确定就分别保留并在「概念边界」说明差异。')
  lines.push('7. 不要使用「必然」「普遍」「总是」这类强模态，除非正文明确论证。')
  lines.push('8. argument：只有当本章确实在展开一个可独立表达的论证时才给（五节每节至少 40 字）；否则给 null。不得为使结构完整而补造前提。**只有 text_form.forms 含 argumentative 时才允许给 argument；否则必须为 null**——先判定思想组织形式，再选择分析方式。')
  lines.push('9. close_readings：只有当某一处文本值得细读时才给（0–2 条，四节每节至少 30 字，且必须给至少一个竞争读法）；没有就给空数组。不得把情节摘要当细读。**每条细读必须同时给 anchor_snippet（从正文逐字复制的 6–120 字引文）与 pdf_page（可为 null）；「文本定位」里若引用原文，引号内必须是原文逐字；锚点在正文中找不到就不允许生成该卡**。竞争读法也必须说明文本依据，不得为凑格式编造替代解释。')
  // The linguistics protocol asks for machine-readable analysis as a *second*
  // output field. It rides in the same JSON object, so the existing parse and the
  // verbatim-evidence check stay the only gates; it never becomes a new card type.
  if (linguistic === true) {
    lines.push(
      '10. 另给 "linguistic_units" 数组（0–4 条），只放本章材料真正支持的分析；没有就空数组。每条字段：',
      '{ "unit_type": "expression|lexeme|sense|construction|frame|frame_element|metaphor_mapping|metonymy_mapping|pragmatic_inference|discourse_pattern|theory_concept",',
      '  "analysis_origin": "author_explicit|corpus_observation|agent_analysis|agent_hypothesis",',
      '  "expression": "原文语言表达", "language": "undetermined", "context_summary": "上下文",',
      '  "basic_sense": "基本义；不确定就写空字符串", "contextual_sense": "当前语境义",',
      '  "mechanism": "literal|metaphor|metonymy|irony|other|undetermined",',
      '  "source_domain": "源域；非隐喻留空", "target_domain": "目标域；非隐喻留空",',
      '  "mapping_pairs": [{ "source_element": "源域元素", "target_element": "目标域元素", "anchor_snippet": "逐字原文" }],',
      '  "inferences": [], "non_projected_features": [], "context_conditions": [], "alternative_analyses": [], "limitations": [],',
      '  "knowledge_kind": "OBSERVATION|AUTHOR_CLAIM|THEORETICAL_MODEL|EMPIRICAL_FINDING|AGENT_INFERENCE|HYPOTHESIS|DISPUTED|UNKNOWN",',
      '  "support_status": "supported|contested|hypothesized|undetermined", "confidence_label": "high|medium|low",',
      '  "anchor_snippet": "该表达所在原文引文（逐字，6–120 字）" }',
      '11. 隐喻必须给源域、目标域和至少一组映射；没有逐字证据只能标 hypothesized/undetermined；不要把转喻、反讽或惯用表达硬判为隐喻；不确定就写 mechanism=undetermined。',
    )
  }
  return lines.join('\n')
}

/** Pull the first JSON object out of a model reply (handles stray prose/fences). */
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

/** Keep only evidence that is literally present in the chapter text. */
function verifyEvidence(entries, text, chapter) {
  const haystack = squeeze(text)
  const [from, to] = chapter.pdf_pages ?? [null, null]
  const kept = []
  const rejected = []
  for (const entry of Array.isArray(entries) ? entries : []) {
    const snippet = typeof entry?.anchor_snippet === 'string' ? entry.anchor_snippet.trim() : ''
    if (snippet === '') continue
    if (snippet.length < 6) {
      rejected.push({ snippet, reason: '片段过短，无法核对' })
      continue
    }
    if (!haystack.includes(squeeze(snippet))) {
      rejected.push({ snippet: snippet.slice(0, 60), reason: '正文中找不到该引文（可能被模型改写）' })
      continue
    }
    let page = Number.isSafeInteger(entry.pdf_page) ? entry.pdf_page : null
    if (page !== null && Number.isSafeInteger(from) && Number.isSafeInteger(to) && (page < from || page > to)) page = null
    kept.push({ pdf_page: page, anchor_snippet: snippet.slice(0, 200) })
    if (kept.length >= 3) break
  }
  return { kept, rejected }
}

async function callModel(context, prompt, options, numPredict) {
  if (typeof context.chat !== 'function') {
    throw new Error('没有可用的模型：调用方必须提供 context.chat（见 lib/learn/providers.js）')
  }
  return context.chat(prompt, { ...options, numPredict })
}

/** Keep only strings from a model-supplied list. */
function stringList(value) {
  if (!Array.isArray(value)) return []
  return value.map(item => String(item ?? '').trim()).filter(item => item !== '')
}

/** Verified evidence refs for one snippet, or [] when the snippet is not verbatim. */
function verifiedRefsForSnippet(snippet, { text, chapter, book }) {
  if (typeof snippet !== 'string' || snippet.trim() === '') return []
  const { kept } = verifyEvidence([{ anchor_snippet: snippet, pdf_page: null }], text, chapter)
  return kept.map(entry => ({
    book_id: book.book_id,
    chapter_id: chapter.chapter_id,
    pdf_page: entry.pdf_page ?? null,
    printed_page: null,
    anchor_snippet: entry.anchor_snippet,
  }))
}

/** Quoted spans inside prose: 「…」『…』“…”及 ASCII 引号。 */
function quotedSpans(value) {
  const spans = []
  const source = String(value ?? '')
  const patterns = [/「([^」]{2,200})」/g, /『([^』]{2,200})』/g, /“([^”]{2,200})”/g, /"([^"\n]{2,200})"/g]
  for (const pattern of patterns) {
    let match
    while ((match = pattern.exec(source)) !== null) spans.push(match[1].trim())
  }
  return spans.filter(span => span !== '')
}

/**
 * Verify a Close Reading's own text anchor (§7 P2-2).
 *
 * A close reading is a claim about *specific wording*. The card may only exist when:
 *  - it carries an `anchor_snippet` that is literally present in the chapter text;
 *  - every quoted span inside `文本定位` is also literally present — a "quote" that is
 *    only a model paraphrase is not evidence.
 * The verified anchor becomes the card's first evidence entry, so the explanation is
 * bound to the words it interprets instead of reusing the chapter's generic evidence.
 *
 * @returns {{ ok: boolean, ref: object|null, reason?: string, checked_quotes: number }}
 */
function verifyCloseReadingAnchor(raw, { text, chapter, book }) {
  const located = String(raw?.['文本定位'] ?? '')
  const anchor = typeof raw?.anchor_snippet === 'string' ? raw.anchor_snippet.trim() : ''
  if (anchor === '') {
    return { ok: false, reason: '细读缺少 anchor_snippet：没有可逐字核对的原文锚点，不得写成有证据的细读成果', checked_quotes: 0 }
  }
  const verified = verifyEvidence([{ anchor_snippet: anchor, pdf_page: raw?.pdf_page ?? null }], text, chapter)
  if (verified.kept.length === 0) {
    return { ok: false, reason: `细读锚点在正文中找不到（可能被改写）：${anchor.slice(0, 40)}`, checked_quotes: 0 }
  }
  const haystack = squeeze(text)
  const quotes = quotedSpans(located)
  for (const quote of quotes) {
    if (!haystack.includes(squeeze(quote))) {
      return { ok: false, reason: `「文本定位」中的引文无法在正文逐字核对：${quote.slice(0, 40)}`, checked_quotes: quotes.length }
    }
  }
  const kept = verified.kept[0]
  return {
    ok: true,
    ref: { book_id: book.book_id, chapter_id: chapter.chapter_id, pdf_page: kept.pdf_page ?? null, anchor_snippet: kept.anchor_snippet },
    checked_quotes: quotes.length,
  }
}

/**
 * Turn a model's `linguistic_units` into contract-shaped units.
 *
 * This is the narrow waist between a free-form model reply and the versioned card
 * annotation: every kept unit must quote the chapter verbatim, and every unit is
 * validated on its own before it reaches the card. Rejected units are reported,
 * never silently kept.
 */
function buildLinguisticUnits(rawUnits, { text, chapter, book }) {
  const units = []
  const skipped = []
  const haystack = squeeze(text)
  const list = Array.isArray(rawUnits) ? rawUnits.slice(0, 4) : []
  for (const raw of list) {
    if (raw === null || typeof raw !== 'object') {
      skipped.push({ reason: '单元不是对象' })
      continue
    }
    const expression = String(raw.expression ?? '').trim()
    if (expression === '') {
      skipped.push({ reason: '缺少 expression' })
      continue
    }
    if (!haystack.includes(squeeze(expression))) {
      skipped.push({ expression: expression.slice(0, 60), reason: '表达未逐字出现在本章正文' })
      continue
    }
    const snippets = []
    if (typeof raw.anchor_snippet === 'string') snippets.push(raw.anchor_snippet)
    for (const pair of Array.isArray(raw.mapping_pairs) ? raw.mapping_pairs : []) {
      if (pair !== null && typeof pair === 'object' && typeof pair.anchor_snippet === 'string') snippets.push(pair.anchor_snippet)
    }
    const refs = []
    const seen = new Set()
    for (const snippet of snippets) {
      for (const ref of verifiedRefsForSnippet(snippet, { text, chapter, book })) {
        const key = `${ref.pdf_page ?? ''}/${ref.anchor_snippet.slice(0, 40)}`
        if (seen.has(key)) continue
        seen.add(key)
        refs.push(ref)
      }
    }
    if (refs.length === 0) {
      skipped.push({ expression: expression.slice(0, 60), reason: '没有可在正文逐字核对的引文' })
      continue
    }
    const unit = normalizeLinguisticUnit({
      unit_type: raw.unit_type,
      analysis_origin: raw.analysis_origin ?? 'agent_analysis',
      expression,
      language: raw.language ?? 'undetermined',
      context_summary: raw.context_summary ?? '',
      basic_sense: raw.basic_sense ?? '',
      contextual_sense: raw.contextual_sense ?? '',
      mechanism: raw.mechanism ?? 'undetermined',
      source_domain: raw.source_domain ?? '',
      target_domain: raw.target_domain ?? '',
      mapping_pairs: (Array.isArray(raw.mapping_pairs) ? raw.mapping_pairs : []).map(pair => ({
        source_element: String(pair?.source_element ?? ''),
        target_element: String(pair?.target_element ?? ''),
        evidence_refs: verifiedRefsForSnippet(pair?.anchor_snippet, { text, chapter, book }),
      })),
      inferences: stringList(raw.inferences),
      non_projected_features: stringList(raw.non_projected_features),
      context_conditions: stringList(raw.context_conditions),
      alternative_analyses: stringList(raw.alternative_analyses),
      limitations: stringList(raw.limitations),
      knowledge_kind: raw.knowledge_kind ?? 'HYPOTHESIS',
      support_status: raw.support_status ?? 'hypothesized',
      confidence_label: raw.confidence_label ?? 'low',
      theory_refs: [],
      evidence_refs: refs,
    }, { book_id: book.book_id, chapter_id: chapter.chapter_id })
    units.push(unit)
  }
  return { units, skipped }
}

/**
 * Call the model with a hard deadline.
 *
 * `Promise.race` alone only stops the *caller* from waiting: an underlying request
 * may still run. We abort the shared signal first, then reject with a code that says
 * the request may still be running, so retry logic and job state never pretend the
 * call was cleanly cancelled.
 */
async function callModelWithDeadline(context, prompt, options, numPredict, timeoutMs, outerSignal) {
  if (outerSignal?.aborted === true) {
    const error = new Error('任务已取消，未发起模型请求')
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
      const error = new Error(`模型请求超时（${timeoutMs}ms）；底层请求可能仍在运行，已记录该风险`)
      error.code = 'MODEL_TIMEOUT'
      error.request_may_still_run = true
      reject(error)
    }, timeoutMs)
  })
  try {
    return await Promise.race([
      callModel(context, prompt, { ...options, timeoutMs, signal: controller.signal }, numPredict),
      deadline,
    ])
  } finally {
    clearTimeout(timer)
    outerSignal?.removeEventListener('abort', onAbort)
    if (!timedOut && controller.signal.aborted) {
      // Outer cancellation: keep the code so the job can record "cancelled".
      const error = new Error('任务已取消')
      error.code = 'CANCELLED'
      throw error
    }
  }
}

/** Turn a model-call failure into a chapter log entry (never advances the chapter). */
function modelFailureLog(log, error) {
  log.status = error?.code === 'CANCELLED' ? 'cancelled' : 'failed'
  log.reason = String(error?.message ?? error).slice(0, 300)
  if (error?.code !== undefined) log.code = error.code
  if (error?.request_may_still_run === true) log.request_may_still_run = true
  return log
}

/** Existing chapter-note card for the same fingerprint (idempotent retry). */
function fingerprintCard(index, fingerprint) {
  try {
    const cards = typeof index?.listItems === 'function' ? index.listItems({}) : []
    return cards.find(card => card.type === 'chapter_note' && Array.isArray(card.tags) && card.tags.includes(`fingerprint:${fingerprint}`))
  } catch {
    return undefined
  }
}

const NOTE_SECTIONS = ['核心问题', '本章功能', '关键论点', '概念与用法', '与前后的关系', '待复核']
const CONCEPT_SECTIONS = ['语境定义', '概念边界', '理论功能', '适用范围']
// These two reuse the shipped templates exactly: v2.0 adds *generation*, not schema
// (D14/D15). The section names come from knowledge/schema.js and must stay in sync.
const ARGUMENT_SECTIONS = ['中心命题', '前提', '推理步骤', '证据', '未解决问题']
const CLOSE_READING_SECTIONS = ['文本定位', '形式观察', '解释主张', '其他可能解释']

/**
 * Render the required sections of an optional card type, or report why it is skipped.
 *
 * Argument / close reading are generated only when the text actually supports them; a
 * thin draft is skipped with a reason instead of being written as a template-shaped
 * empty card.
 */
function optionalCardSections(raw, sectionNames, minChars) {
  const values = sectionNames.map(name => [name, String(raw?.[name] ?? '').trim()])
  const missing = values.filter(([, value]) => value.length < minChars).map(([name]) => name)
  return {
    ok: missing.length === 0,
    missing,
    body: values.map(([name, value]) => `## ${name}\n${value}`).join('\n\n'),
    raw: Object.fromEntries(values),
  }
}

function emptyTimings() {
  return {
    llm_request_count: 0,
    llm_attempts: 0,
    input_tokens: null,
    output_tokens: null,
    llm_latency_ms: 0,
    json_parse_ms: 0,
    evidence_validation_ms: 0,
    card_validation_ms: 0,
    retry_count: 0,
    rate_limit_count: 0,
    evidence_verified: 0,
    evidence_rejected: 0,
    total_duration_ms: 0,
  }
}

/**
 * Aggregate per-passage TLCM runs into one chapter-level NLCF view.
 *
 * A layer is `success` only when every passage produced it; one failed passage makes it
 * `partial` unless no passage produced it (`failed`). The chapter status follows the
 * same rule, so "complete" always means "all three layers on every passage".
 */
function aggregateNlcfRuns(runs, segmentation) {
  const layerNames = ['surface', 'deep', 'pragmatic']
  const layerStatusByPassage = runs.map((run, at) => ({ passage_id: segmentation.passages[at]?.passage_id ?? null, ordinal: at + 1, layers: run.stats.layer_status ?? {}, status: run.output.status }))
  const layers = {}
  for (const name of layerNames) {
    const statuses = layerStatusByPassage.map(entry => entry.layers?.[name] ?? 'failed')
    // Truthful aggregation (2.0.1 repair): a layer that failed on one passage and
    // succeeded on another is `partial`, never `success`. The taskbook forbids
    // presenting a failed layer as delivered (§2.5, §8).
    const status = statuses.every(value => value === 'success')
      ? 'success'
      : statuses.every(value => value === 'not_applicable') ? 'not_applicable'
        : statuses.some(value => value === 'success') ? 'partial'
          : 'failed'
    const summaries = runs.map((run, at) => `[段 ${at + 1}] ${run.output.layers?.[name]?.summary ?? ''}`.trim()).filter(line => line !== '')
    const detail = statuses.map((value, at) => `段${at + 1}:${value}`).join(' ')
    layers[name] = {
      status,
      summary: `${detail}${summaries.length === 0 ? '' : `｜${summaries.join(' ')}`.slice(0, 900)}`,
      observations: runs.flatMap(run => run.output.layers?.[name]?.observations ?? []).slice(0, 6),
      alternative_analyses: runs.flatMap(run => run.output.layers?.[name]?.alternative_analyses ?? []).slice(0, 4),
      function_hypotheses: runs.flatMap(run => run.output.layers?.[name]?.function_hypotheses ?? []).slice(0, 4),
      per_passage_status: statuses,
    }
  }
  const completeCount = runs.filter(run => run.output.status === 'complete').length
  const usableCount = runs.filter(run => run.output.status !== 'unavailable').length
  const status = completeCount === runs.length ? 'complete' : usableCount > 0 ? 'partial' : 'unavailable'
  const output = {
    contract_version: runs[0]?.output?.contract_version ?? 'nlcf-output/1.0',
    nlcf_version: runs[0]?.output?.nlcf_version ?? NLCF_VERSION,
    tlcm_version: runs[0]?.output?.tlcm_version ?? TLCM_VERSION,
    status,
    layers,
    ambiguities: [...new Set(runs.flatMap(run => run.output.ambiguities ?? []))].slice(0, 12),
    uncertainties: [...new Set(runs.flatMap(run => run.output.uncertainties ?? []))].slice(0, 12),
    evidence_refs: runs.flatMap(run => run.output.evidence_refs ?? []).slice(0, 12),
    warnings: [...new Set(runs.flatMap(run => run.output.warnings ?? []))].slice(0, 12),
  }
  const stats = {
    run_id: `nlc_multi_${sha256(`${segmentation.passages.length}|${Date.now()}`).slice(0, 12)}`,
    at: new Date().toISOString(),
    contract_ok: runs.every(run => run.stats.contract_ok === true),
    status,
    layers: {
      attempted: runs.length * 3,
      success: layerStatusByPassage.reduce((sum, entry) => sum + Object.values(entry.layers).filter(value => value === 'success').length, 0),
      failed: layerStatusByPassage.reduce((sum, entry) => sum + Object.values(entry.layers).filter(value => value === 'failed').length, 0),
      not_applicable: layerStatusByPassage.reduce((sum, entry) => sum + Object.values(entry.layers).filter(value => value === 'not_applicable').length, 0),
    },
    layer_status: Object.fromEntries(layerNames.map(name => [name, layers[name].status])),
    layer_status_by_passage: layerStatusByPassage,
    evidence_verified: runs.reduce((sum, run) => sum + (run.stats.evidence_verified ?? 0), 0),
    evidence_rejected: runs.reduce((sum, run) => sum + (run.stats.evidence_rejected ?? 0), 0),
    duration_ms: runs.reduce((sum, run) => sum + (run.stats.duration_ms ?? 0), 0),
    versions: runs[0]?.stats?.versions ?? {},
    passage_count: runs.length,
    passage_statuses: runs.map((run, at) => ({ passage_id: segmentation.passages[at]?.passage_id ?? null, status: run.output.status })),
    errors: runs.flatMap(run => run.stats.errors ?? []).slice(0, 8),
  }
  return { output, stats }
}

/**
 * Compact local-analysis prompt for one passage. It explicitly forbids writing chapter
 * conclusions here: passage results are inputs to the chapter synthesis, not cards.
 */
function buildPassagePrompt({ book, chapter, passage, total, protocol, generalProtocol, nlcf, strategy, methodInjection }) {
  const injection = methodInjection ?? buildMethodInjection(strategy?.methods ?? [], { stage: 'discipline', depth: strategy?.depth })
  const lines = [
    '你是人文社科精读的局部分析器。下面只是一章中的一个文本单元（不是整章），请只分析这一段，输出 JSON。',
    `书目：${book?.title ?? '(未知)'}；章节：${chapter?.title ?? '(未知)'}；本段：第 ${passage.ordinal}/${total} 段（offset ${passage.char_start}-${passage.char_end}${passage.page_start === null ? '' : `；p.${passage.page_start}-${passage.page_end}`}）。`,
    '',
    '=== 本段原文 ===',
    passage.text,
    '',
    '=== 本段的 NLCF/TLCM 结果（可质疑） ===',
    nlcf === null || nlcf?.status === 'unavailable' ? '（本段无可用 NLCF 结果，只依据原文）' : nlcfForPrompt(nlcf, 1200),
    '',
    '=== 本次任务策略（局部应用） ===',
    `分析深度：${strategy?.depth ?? 'standard'}；文本性质（启发式初判）：${(strategy?.text_profile?.text_types ?? []).join('/') || '未判定'}`,
    ...methodSection(injection.lines, injection.audit, ['方法步骤（按需在本段应用；不适用就说明）：']),
    '',
    '=== 输出 JSON（只输出这一个对象） ===',
    '{',
    '  "status": "ok|partial|unavailable",',
    '  "summary": "≤160字的本段内容与功能",',
    '  "key_claims": ["本段提出的判断，≤4条"],',
    '  "concepts": ["本段概念及其用法，≤3条"],',
    '  "tensions": ["本段出现的转折、张力或未决问题，≤3条"],',
    '  "evidence": [{ "pdf_page": 数字或null, "anchor_snippet": "从本段逐字复制的6–120字引文" }],',
    '  "not_applicable_reason": "若整段无实质内容则说明"',
    '}',
    '规则：anchor_snippet 必须逐字出现在本段原文；至少 1 条，找不到就少给，绝不改写或编造。不要写章节结论、不要输出知识卡格式。',
    '本段若确实没有可分析内容，status 写 not_applicable 并说明；不要用套话填充。',
  ]
  return lines.join('\n')
}

/**
 * Expensive, read-only half of learning one chapter.
 *
 * @param {object} context `{ root, index, config, chat, modelLabel }`.
 * @param {object} target `{ book, chapter }`.
 * @param {object} [options] `{ timeoutMs, maxCharsPerChapter, signal, label }`.
 * @returns {Promise<object>} prepared result; `status` is one of
 *   `ready | skipped | failed | cancelled | already_learned`.
 */
export async function prepareChapter(context, target, options = {}) {
  const { root, index } = context
  const modelLabel = String(context.modelLabel ?? context.model?.name ?? options.modelLabel ?? 'unknown-model')
  const { book, chapter } = target
  const startedAt = Date.now()
  const timings = emptyTimings()
  const log = { book_id: book.book_id, chapter_id: chapter.chapter_id, title: chapter.title, at: new Date().toISOString(), model: modelLabel }

  const finish = (status, extra = {}) => {
    timings.total_duration_ms = Date.now() - startedAt
    return { status, log, timings, target, fingerprint: log.fingerprint ?? null, source_hash: log.source_hash ?? null, ...extra }
  }

  const text = await readChapterText(root, book.book_id, chapter.chapter_id)
  if (typeof text !== 'string' || text.trim().length < 200) {
    log.status = 'skipped'
    log.reason = '本章没有可用正文（可能是扫描页）：用 hkb_ocr_book 做章节级 OCR，或先跑 hkb_ocr_page 补文本'
    return finish('skipped')
  }
  // The model must read the *derived* view when confirmed noise pages exist; hiding
  // them from a list does not remove their text from the chapter blob. The original
  // body is never modified and the view keeps page anchors for evidence.
  let learningText = text
  let learningView = null
  try {
    const map = await loadChapterMap(root, book.book_id).catch(() => undefined)
    const chapterEntry = map?.chapters?.find(entry => entry.chapter_id === chapter.chapter_id) ?? chapter
    const view = await learningTextForChapter({ root }, { bookId: book.book_id, chapterId: chapter.chapter_id, chapter: chapterEntry, body: text })
    learningText = view.text
    learningView = view.view
    if (view.used_derived === true) {
      log.noise_filtered_pages = view.view?.excluded_pages ?? []
    }
  } catch {
    // A view problem must not stop learning: fall back to the original body.
    learningText = text
    learningView = null
  }
  const sourceHash = sha256(learningText)
  log.source_hash = sourceHash
  const maxChars = Number.isSafeInteger(options.maxCharsPerChapter) ? options.maxCharsPerChapter : 12000
  // A task-creation snapshot wins over the live file: every chapter of one job must
  // use the same protocol text even if the user edits it mid-run. Without a
  // snapshot this is the exact pre-existing discipline lookup.
  const protocolSnapshot = options.protocolSnapshot !== null && typeof options.protocolSnapshot === 'object' ? options.protocolSnapshot : null
  const protocol = typeof protocolSnapshot?.text === 'string' && protocolSnapshot.text.trim() !== ''
    ? protocolSnapshot.text
    : await protocolFor(root, book.primary_discipline)
  const protocolId = protocolSnapshot?.id ?? book.primary_discipline ?? null
  const protocolDigest = protocolSnapshot?.hash ?? protocolHash(protocol)
  const linguistic = options.linguistic === true || protocolId === 'linguistics'
  const timeoutMs = Number.isSafeInteger(options.timeoutMs) ? options.timeoutMs : 300000
  // Idempotency fingerprint: same library, book, chapter, source text, protocol and
  // model means the same learning result; retrying must not create a second card.
  // Extension protocols additionally bind protocol **id**; the six shipped
  // disciplines keep the original five-hash formula so old chapters stay "learned".
  const kbId = (await loadKb(root).catch(() => undefined))?.kb_id ?? ''
  const fingerprintProtocol = protocolSnapshot?.extension === true
    ? `ext:${protocolSnapshot.id}:${protocolDigest}`
    : sha256(protocol ?? '')
  const fingerprint = sha256([kbId, book.book_id, chapter.chapter_id, sourceHash, fingerprintProtocol, modelLabel].join('|'))
  log.fingerprint = fingerprint
  log.protocol_id = protocolId
  log.protocol_hash = protocolDigest === null ? null : String(protocolDigest).slice(0, 16)
  log.job_id = options.jobId ?? null
  if (options.signal?.aborted === true) {
    log.status = 'cancelled'
    log.reason = '任务已取消，未发起模型请求'
    return finish('cancelled')
  }
  const duplicate = options.forceRelearn === true ? undefined : fingerprintCard(index, fingerprint)
  if (duplicate !== undefined) {
    log.status = 'already_learned'
    log.reason = '同一章节/正文/协议/模型已有卡片（fingerprint 命中），不重复生成'
    log.item_id = duplicate.id
    log.nlcf_skipped = true
    // A degraded card is a labelled result, not a finished one. Say how to repair it
    // instead of pretending the NLCF layer will be retried on the next resume.
    const degradedTag = (Array.isArray(duplicate.tags) ? duplicate.tags : []).find(tag => tag === 'nlcf:partial' || tag === 'nlcf:unavailable')
    if (degradedTag !== undefined) {
      log.degraded_card_id = duplicate.id
      log.hint = `该章已有降级卡片（${degradedTag}）。指纹不变时不会自动重跑 NLCF；如需重试：先在面板删除该卡、或有意新建学习任务，再重新学习本章。`
    }
    return finish('already_learned', { duplicate_item_id: duplicate.id })
  }

  // ── v2.0 Worker Bootstrap ──────────────────────────────────────────────────────
  // Load the versioned MLF capability/method package, the general reading protocol and
  // the task-level strategy *before* reading. A job snapshot wins over live files so a
  // version change mid-run cannot alter a chapter that has already started (§21).
  const mlfSnapshot = options.mlfSnapshot !== null && typeof options.mlfSnapshot === 'object'
    ? options.mlfSnapshot
    : await loadActiveMlf(root, { allowExperimental: options.allowExperimental === true }).catch(error => ({
      methods: [],
      capabilities: [],
      experimental: [],
      versions: { methods: null, capabilities: null, nlcf: null },
      warnings: [`MLF 加载失败：${String(error?.message ?? error).slice(0, 160)}`],
      origin: 'failed',
    }))
  const generalSnapshot = options.generalProtocolSnapshot !== null && typeof options.generalProtocolSnapshot === 'object'
    ? options.generalProtocolSnapshot
    : await resolveGeneralProtocol(root).catch(() => undefined)
  const generalProtocol = typeof generalSnapshot?.text === 'string' ? generalSnapshot.text : ''
  // ── experimental methods: bounded reservation ────────────────────────────────
  // The strategy decides *whether* an experimental method matches this task; the
  // ledger decides *whether a slot is still available*. Reservation is atomic and
  // per chapter, so concurrent Workers cannot both take the last slot and a retry
  // does not spend a second one (§3.3). A denied experiment is removed from the
  // strategy; the formal methods keep reading the chapter.
  const experimentState = { reservations: [], denied: [], settled: [] }
  const strategyTarget = {
    job_id: options.jobId ?? '',
    book_id: book.book_id,
    chapter_id: chapter.chapter_id,
    discipline: protocolId,
  }
  let experimentalPool = (Array.isArray(mlfSnapshot.experimental) ? mlfSnapshot.experimental : [])
    .filter(method => method?.experiment?.status === 'running' && experimentInScope(method.experiment, strategyTarget))
  const buildStrategy = experimental => buildTaskStrategy({
    text: learningText,
    book,
    chapter,
    mlf: { ...mlfSnapshot, experimental },
    jobId: options.jobId,
    discipline: protocolId,
  })
  let strategy = options.strategySnapshot !== null && typeof options.strategySnapshot === 'object'
    ? options.strategySnapshot
    : buildStrategy(experimentalPool)
  if (options.strategySnapshot === null || typeof options.strategySnapshot !== 'object') {
    for (let guard = 0; guard < 4; guard += 1) {
      const selected = (strategy.methods ?? []).filter(method => method.experimental === true)
      if (selected.length === 0) break
      let deniedAny = false
      for (const method of selected) {
        const experimentId = String(method.experiment_id ?? '')
        if (experimentId === '') continue
        if (experimentState.reservations.some(entry => entry.experiment_id === experimentId)) continue
        if (experimentState.denied.some(entry => entry.experiment_id === experimentId)) continue
        const reserved = await reserveExperimentSlot(root, {
          experimentId,
          methodId: method.method_id,
          chapterId: chapter.chapter_id,
          jobId: options.jobId,
          bookId: book.book_id,
          discipline: protocolId,
        })
        if (reserved.granted === true) {
          experimentState.reservations.push({
            experiment_id: experimentId,
            method_id: method.method_id,
            used: reserved.used,
            max_chapters: reserved.max_chapters,
            reused: reserved.reused === true,
          })
        } else {
          experimentState.denied.push({ experiment_id: experimentId, reason: reserved.reason, used: reserved.used ?? null, max_chapters: reserved.max_chapters ?? null })
          experimentalPool = experimentalPool.filter(candidate => candidate.experiment?.experiment_id !== experimentId)
          deniedAny = true
        }
      }
      if (!deniedAny) break
      strategy = buildStrategy(experimentalPool)
    }
    // A reservation whose experiment fell out of the rebuilt strategy must not leak:
    // release it now, before any model call has started.
    for (const reservation of [...experimentState.reservations]) {
      if ((strategy.methods ?? []).some(method => method.experiment_id === reservation.experiment_id)) continue
      await settleExperimentReservation(root, { experimentId: reservation.experiment_id, chapterId: chapter.chapter_id, outcome: 'released', note: 'not_selected_in_final_strategy' }).catch(() => {})
      experimentState.reservations = experimentState.reservations.filter(entry => entry !== reservation)
    }
  }
  const markExperimentModelsStarted = async () => {
    for (const reservation of experimentState.reservations) {
      const marked = await markExperimentModelStarted(root, { experimentId: reservation.experiment_id, chapterId: chapter.chapter_id }).catch(() => ({ ok: false, reason: 'ledger_error' }))
      reservation.model_started = marked.ok === true || marked.reason === 'model_started'
    }
  }
  const settleExperiments = async (outcome, note = '') => {
    for (const reservation of experimentState.reservations) {
      const settled = await settleExperimentReservation(root, { experimentId: reservation.experiment_id, chapterId: chapter.chapter_id, outcome, note }).catch(() => ({ ok: false, reason: 'ledger_error' }))
      experimentState.settled.push({ experiment_id: reservation.experiment_id, outcome, state: settled.state ?? settled.reason ?? null })
    }
  }
  log.mlf_versions = mlfSnapshot.versions ?? null
  log.mlf_warnings = (Array.isArray(mlfSnapshot.warnings) ? mlfSnapshot.warnings : []).slice(0, 5)
  log.general_protocol = {
    id: generalSnapshot?.id ?? 'general',
    version: generalSnapshot?.version ?? GENERAL_PROTOCOL_VERSION,
    hash: generalSnapshot?.hash ?? null,
    source: generalSnapshot?.source ?? 'missing',
  }
  log.strategy = {
    depth: strategy.depth ?? null,
    hash: strategy.strategy_hash ?? null,
    methods: (strategy.methods ?? []).map(method => method.method_id),
    experimental: (strategy.methods ?? []).filter(method => method.experimental === true).map(method => method.method_id),
    risks: strategy.risks ?? [],
    profile_source: strategy.profile_source ?? 'heuristic',
  }
  // The prompt is built once from the frozen strategy; the audit record proves which
  // method versions/content hashes actually reached the model (§2 P1-1).
  const methodInjection = buildMethodInjection(strategy.methods ?? [], { stage: 'discipline', depth: strategy.depth })
  log.method_injection = methodInjection.audit

  // ── long-chapter decision ────────────────────────────────────────────────────
  // A chapter larger than one model input budget must not be read as `slice(0, max)`.
  // Only such chapters take the passage path; a normal chapter keeps the single-call
  // structure and pays no extra call.
  const nlcfBudget = strategy.depth === 'light' ? 3000 : strategy.depth === 'deep' ? 8000 : 6000
  // Never let the discipline input budget be smaller than the NLCF budget without
  // segmentation: that would cut the tail of the chapter from the reading call while
  // NLCF saw everything (a hidden prefix truncation). Whichever budget is smaller
  // decides the passage size (2.0.1 repair).
  const segmentationBudget = Math.max(500, Math.min(nlcfBudget, maxChars))
  const segmentation = learningText.length > segmentationBudget
    ? segmentChapter({ text: learningText, chapter_id: chapter.chapter_id, maxChars: segmentationBudget, anchors: learningView?.anchors })
    : null
  const checkpointFile = segmentation === null ? null : passageCheckpointFile(root, book.book_id, chapter.chapter_id)
  const checkpoint = segmentation === null
    ? null
    : await loadPassageCheckpoint(checkpointFile, { chapterId: chapter.chapter_id, sourceHash })

  // NLCF/TLCM must be attempted for every chapter (D9). It returns a contract-shaped
  // object on every failure path, so reading can continue in a labelled degraded mode.
  // From here on the model request may be sent: a slot can no longer be released.
  await markExperimentModelsStarted()
  let nlcfResult
  if (segmentation !== null) {
    const runs = []
    const nlcfTimeoutMs = Number.isSafeInteger(options.nlcfTimeoutMs) ? options.nlcfTimeoutMs : Math.min(timeoutMs, 180000)
    let reusedPassages = 0
    for (const passage of segmentation.passages) {
      // Resume rule (§5.5): a passage whose TLCM run already finished for the same
      // passage text is not sent to the model again. The checkpoint stores the
      // contract-shaped output + bounded stats, never hidden reasoning.
      const cached = checkpoint.nlcf?.[passage.passage_id]
      if (cached !== undefined && cached.text_hash === passage.text_hash && cached.output !== undefined && cached.stats !== undefined) {
        reusedPassages += 1
        runs.push({ output: cached.output, stats: { ...cached.stats, reused: true, duration_ms: 0 } })
        continue
      }
      const run = await runNlcf(
        { root, book, chapter, chat: context.chat, modelLabel, signal: options.signal },
        {
          text: passage.text,
          mlf: mlfSnapshot,
          strategy,
          maxChars: passage.text.length,
          timeoutMs: nlcfTimeoutMs,
          jobId: options.jobId,
          observatory: options.observatory !== false,
        },
      )
      checkpoint.nlcf = checkpoint.nlcf ?? {}
      checkpoint.nlcf[passage.passage_id] = {
        text_hash: passage.text_hash,
        output: run.output,
        stats: run.stats,
        at: new Date().toISOString(),
      }
      await savePassageCheckpoint(checkpointFile, checkpoint)
      runs.push(run)
    }
    nlcfResult = aggregateNlcfRuns(runs, segmentation)
    nlcfResult.stats.passages_reused = reusedPassages
  } else {
    nlcfResult = await runNlcf(
      { root, book, chapter, chat: context.chat, modelLabel, signal: options.signal },
      {
        text: learningText,
        mlf: mlfSnapshot,
        strategy,
        maxChars: nlcfBudget,
        timeoutMs: Number.isSafeInteger(options.nlcfTimeoutMs) ? options.nlcfTimeoutMs : Math.min(timeoutMs, 180000),
        jobId: options.jobId,
        observatory: options.observatory !== false,
      },
    )
  }
  const nlcfOutput = nlcfResult.output
  const nlcfLayers = nlcfResult.stats.layer_status ?? {}
  // Only ``failed`` is a failure. ``partial`` is a real partial delivery and
  // ``not_applicable`` is a legitimate outcome for a layer the text does not support;
  // neither may be reported as "失败层" (2.0.1 repair, §2.5/§8).
  const failedLayers = Object.entries(nlcfLayers).filter(([, status]) => status === 'failed').map(([name]) => name)
  const partialLayers = Object.entries(nlcfLayers).filter(([, status]) => status === 'partial').map(([name]) => name)
  const notApplicableLayers = Object.entries(nlcfLayers).filter(([, status]) => status === 'not_applicable').map(([name]) => name)
  log.nlcf = {
    status: nlcfOutput.status,
    contract_ok: nlcfResult.stats.contract_ok,
    layers: nlcfLayers,
    failed_layers: failedLayers,
    partial_layers: partialLayers,
    not_applicable_layers: notApplicableLayers,
    evidence_verified: nlcfResult.stats.evidence_verified,
    evidence_rejected: nlcfResult.stats.evidence_rejected,
    run_id: nlcfResult.stats.run_id,
    duration_ms: nlcfResult.stats.duration_ms,
    versions: nlcfResult.stats.versions,
    passages: segmentation === null ? null : segmentation.coverage.passage_count,
    passages_reused: nlcfResult.stats.passages_reused ?? null,
    // Audit (§2.3.9): which method versions/content hashes reached the *NLCF* prompt.
    // The discipline-stage audit lives in `log.method_injection`; without this the
    // language stage's injection could not be audited after the fact.
    methods_injected: nlcfResult.stats.methods_injected ?? null,
    layer_status_by_passage: nlcfResult.stats.layer_status_by_passage ?? null,
  }
  log.degraded = nlcfOutput.status !== 'complete'
  if (log.degraded === true) {
    if (nlcfOutput.status === 'unavailable') {
      log.degraded_reason = 'NLCF 不可用：保留原文，降级阅读，卡片标记 nlcf:unavailable'
    } else {
      const reasons = []
      const unfinished = [...failedLayers, ...partialLayers]
      if (unfinished.length > 0) reasons.push(`失败/部分完成层 ${unfinished.join('、')}`)
      if (notApplicableLayers.length > 0) reasons.push(`不适用层 ${notApplicableLayers.join('、')}`)
      log.degraded_reason = `NLCF 部分完成：${reasons.join('；') || '存在未成功层'}，其余结果保留`
    }
  }
  if (Array.isArray(nlcfResult.stats.errors) && nlcfResult.stats.errors.length > 0) log.nlcf.errors = nlcfResult.stats.errors.slice(0, 4)
  if (nlcfOutput.status === 'complete') timings.nlcf_complete = 1

  const collectUsage = usage => {
    if (Number.isFinite(usage?.input_tokens)) timings.input_tokens = (timings.input_tokens ?? 0) + usage.input_tokens
    if (Number.isFinite(usage?.output_tokens)) timings.output_tokens = (timings.output_tokens ?? 0) + usage.output_tokens
  }
  const call = (prompt, numPredict) => {
    timings.llm_request_count += 1
    timings.llm_attempts += 1
    const started = Date.now()
    // Milestone hook: the job timeline needs "the model has actually started", which
    // is not the same moment as "a lease was taken".
    if (timings.llm_request_count === 1 && typeof options.onModelRequest === 'function') {
      try {
        options.onModelRequest({ chapter_id: chapter.chapter_id })
      } catch {
        // A listener must not break the model call.
      }
    }
    return callModelWithDeadline(context, prompt, { timeoutMs, onUsage: collectUsage, label: options.label }, numPredict, timeoutMs, options.signal)
      .finally(() => { timings.llm_latency_ms += Date.now() - started })
  }
  // Request JSON with one explicit-format retry. Throws on model/transport failure;
  // the caller decides whether that fails the chapter.
  const requestJson = async (prompt, numPredict = 3000, strictNumPredict = 4000) => {
    let rawReply = await call(prompt, numPredict)
    const firstParseStart = Date.now()
    let parsedReply = parseJsonReply(rawReply)
    timings.json_parse_ms += Date.now() - firstParseStart
    if (parsedReply === undefined) {
      rawReply = await call(`${prompt}\n\n【重要】直接以 { 开头输出 JSON 对象，不要任何分析过程、解释或前后缀。`, strictNumPredict)
      const secondParseStart = Date.now()
      parsedReply = parseJsonReply(rawReply)
      timings.json_parse_ms += Date.now() - secondParseStart
    }
    return { parsed: parsedReply, reply: rawReply }
  }
  let reply = ''
  let parsed
  let coverageStatus = 'complete'
  let synthesisMaterialChars = null
  let synthesisMaterialTruncated = false
  let synthesisOmittedPassages = 0
  let passagesCompleted = null
  if (segmentation !== null) {
    // ── local passage analysis (checkpointed per passage) ──────────────────────
    for (const passage of segmentation.passages) {
      const existing = checkpoint.passages?.[passage.passage_id]
      if (existing !== undefined && existing.text_hash === passage.text_hash && (existing.status === 'done' || existing.status === 'not_applicable')) continue
      const passagePrompt = buildPassagePrompt({ book, chapter, passage, total: segmentation.passages.length, protocol, generalProtocol, nlcf: nlcfOutput, strategy, methodInjection })
      let passageParsed
      let lastError = null
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          const result = await call(attempt === 0 ? passagePrompt : `${passagePrompt}\n\n【重要】直接以 { 开头输出 JSON 对象，不要任何解释。`, 1600)
          passageParsed = parseJsonReply(result)
        } catch (error) {
          lastError = error
          break
        }
        if (passageParsed !== undefined) break
      }
      if (passageParsed === undefined) {
        checkpoint.passages[passage.passage_id] = {
          status: 'failed',
          reason: lastError === null ? '模型未返回可解析 JSON' : String(lastError?.message ?? lastError).slice(0, 120),
          text_hash: passage.text_hash,
          ordinal: passage.ordinal,
          at: new Date().toISOString(),
        }
        await savePassageCheckpoint(checkpointFile, checkpoint)
        continue
      }
      // Local evidence is still checked against the FULL chapter text: a passage
      // analysis cannot introduce a quote the chapter does not contain.
      const localEvidence = verifyEvidence(passageParsed.evidence, learningText, chapter)
      checkpoint.passages[passage.passage_id] = {
        status: passageParsed.status === 'not_applicable' ? 'not_applicable' : 'done',
        summary: String(passageParsed.summary ?? '').slice(0, 240),
        key_claims: stringList(passageParsed.key_claims).slice(0, 4),
        concepts: stringList(passageParsed.concepts).slice(0, 3),
        tensions: stringList(passageParsed.tensions).slice(0, 3),
        evidence: localEvidence.kept.slice(0, 3),
        rejected_evidence: localEvidence.rejected.length,
        text_hash: passage.text_hash,
        ordinal: passage.ordinal,
        at: new Date().toISOString(),
      }
      await savePassageCheckpoint(checkpointFile, checkpoint)
    }
    // A very long chapter gets one extra hierarchical level: groups of passage
    // summaries are compressed before the final synthesis. Each part keeps its
    // passage ids, so the final result can still be traced to source intervals.
    const partSummaries = []
    const PART_GROUP = 18
    if (segmentation.passages.length > PART_GROUP) {
      for (let at = 0; at < segmentation.passages.length; at += PART_GROUP) {
        const group = segmentation.passages.slice(at, at + PART_GROUP)
        const groupKey = `part_${String(at / PART_GROUP + 1).padStart(2, '0')}`
        const groupHash = sha256(group.map(passage => `${passage.passage_id}:${checkpoint.passages?.[passage.passage_id]?.status ?? 'missing'}`).join('|'))
        const cached = checkpoint.parts?.[groupKey]
        if (cached !== undefined && cached.group_hash === groupHash && typeof cached.summary === 'string') {
          partSummaries.push(`${cached.summary}（段落 ${group[0].ordinal}-${group[group.length - 1].ordinal}）`)
          continue
        }
        const groupMaterial = passageMaterial(group, checkpoint, { maxChars: 9000 })
        const groupPrompt = [
          '你在为一章超长文本做中间层汇总。下面是一组段落的局部分析，请压缩成一段用于章节综合的中层摘要。只输出 JSON。',
          '必须保留：论证推进、概念意义变化、转折与张力；不得写成章节最终结论，不得引入下面材料之外的引文。',
          '=== 段落材料 ===',
          groupMaterial.text,
          '=== 输出 ===',
          '{"summary":"≤300字的中层摘要","status":"ok|partial"}',
        ].join('\n')
        let groupParsed
        try {
          groupParsed = (await requestJson(groupPrompt, 1200, 1600)).parsed
        } catch {
          groupParsed = undefined
        }
        const summary = typeof groupParsed?.summary === 'string' && groupParsed.summary.trim() !== ''
          ? groupParsed.summary.trim().slice(0, 360)
          : `段落 ${group[0].ordinal}-${group[group.length - 1].ordinal} 的中间汇总失败：只有局部材料，未做进一步压缩。`
        checkpoint.parts = checkpoint.parts ?? {}
        checkpoint.parts[groupKey] = { summary, group_hash: groupHash, passage_ids: group.map(passage => passage.passage_id), at: new Date().toISOString() }
        await savePassageCheckpoint(checkpointFile, checkpoint)
        partSummaries.push(`${summary}（段落 ${group[0].ordinal}-${group[group.length - 1].ordinal}）`)
      }
    }
    const material = passageMaterial(segmentation.passages, checkpoint, { maxChars: 12000, partSummaries })
    synthesisMaterialChars = material.text.length
    synthesisMaterialTruncated = material.truncated === true
    synthesisOmittedPassages = (material.omitted_passage_ids ?? []).length
    const donePassages = segmentation.passages.filter(passage => ['done', 'not_applicable'].includes(checkpoint.passages?.[passage.passage_id]?.status)).length
    passagesCompleted = donePassages
    coverageStatus = donePassages === segmentation.passages.length ? 'complete' : 'partial'
    const synthesisNote = [
      '=== 超长章节：下面是分段阅读材料，不是全文原文 ===',
      '只依据这些带 offset 与可核引文的段落材料做章节级综合；每条实质判断必须落到给出的引文。',
      '必须检查：段落间的论证推进、概念意义变化、转折、张力、整体—局部关系和证据冲突。',
      material.truncated ? `分段材料超出本次预算：${synthesisOmittedPassages} 段只有段落目录与中层汇总，没有详细摘要。不得把那几段当作已细读，不得编造其内容，并必须在「待复核」说明这一缺口。` : null,
      coverageStatus === 'partial' ? '有段落未能完成局部分析：本次不得声称已完整阅读全章，必须在「待复核」写明缺口。' : null,
    ].filter(Boolean).join('\n')
    const synthesisPrompt = buildPrompt({
      book,
      chapter,
      text: material.text,
      protocol,
      generalProtocol,
      nlcf: nlcfOutput,
      strategy,
      linguistic,
      methodInjection,
      textLabel: '=== 分段阅读材料（每段有 offset 与可核引文；不是全文原文） ===',
      synthesisNote,
    })
    try {
      const result = await requestJson(synthesisPrompt, 3000, 4000)
      parsed = result.parsed
      reply = result.reply
    } catch (error) {
      await settleExperiments('failed', String(error?.message ?? error).slice(0, 120))
      log.experiment = experimentState
      return finish('failed', { log: modelFailureLog(log, error) })
    }
  } else {
    try {
      const result = await requestJson(buildPrompt({ book, chapter, text: learningText.slice(0, maxChars), protocol, generalProtocol, nlcf: nlcfOutput, strategy, linguistic, methodInjection }), 3000, 4000)
      parsed = result.parsed
      reply = result.reply
    } catch (error) {
      await settleExperiments('failed', String(error?.message ?? error).slice(0, 120))
      log.experiment = experimentState
      return finish('failed', { log: modelFailureLog(log, error) })
    }
  }
  if (parsed === undefined) {
    log.status = 'failed'
    log.reason = '模型连续两次没有返回可解析的 JSON（推理模型可能把预算花在推理上）'
    log.reply_preview = String(reply ?? '').slice(0, 200)
    await settleExperiments('failed', 'unparsable_reply')
    log.experiment = experimentState
    return finish('failed')
  }

  // Text-coverage label: a short chapter is one passage by definition; a segmented
  // chapter is `complete` only when every passage reached a final local status.
  log.text_coverage = segmentation === null
    ? {
        status: 'complete',
        source_chars_total: learningText.length,
        source_chars_processed: learningText.length,
        passage_count: 1,
        passage_ids: [],
        unprocessed_ranges: [],
        overlap_ranges: [],
        segmentation_strategy: 'single_pass',
        synthesis_material_chars: learningText.length,
        synthesis_material_truncated: false,
        synthesis_omitted_passages: 0,
        synthesis_coverage: 'complete',
        nlcf_layer_status_by_passage: null,
      }
    : {
        ...segmentation.coverage,
        status: coverageStatus,
        passages_completed: passagesCompleted,
        segmentation_strategy: segmentation.strategy.name,
        synthesis_material_chars: synthesisMaterialChars,
        synthesis_material_truncated: synthesisMaterialTruncated,
        synthesis_omitted_passages: synthesisOmittedPassages,
        synthesis_coverage: synthesisMaterialTruncated ? 'partial' : 'complete',
        nlcf_layer_status_by_passage: nlcfResult.stats.layer_status_by_passage ?? null,
        passage_checkpoint: checkpointFile,
      }
  if (segmentation !== null && coverageStatus !== 'complete') {
    log.degraded = true
    log.degraded_reason = `${log.degraded_reason ?? ''}；超长章节覆盖不完整（${segmentation.coverage.passage_count} 段中有段落未完成）`.replace(/^；/, '')
  }
  if (synthesisMaterialTruncated === true) {
    // Every passage was analysed, but the chapter synthesis did not receive every
    // passage's detail. The result is a degraded completion, not a full-detail one.
    log.degraded = true
    log.degraded_reason = `${log.degraded_reason ?? ''}；章节综合材料超出预算（${synthesisOmittedPassages} 段仅有目录/中层摘要）`.replace(/^；/, '')
  }
  const coverageTag = log.text_coverage?.status === 'partial' ? 'coverage:partial' : null
  const synthesisTag = synthesisMaterialTruncated === true ? 'synthesis:partial' : null

  const verifyStarted = Date.now()
  const { kept: evidence, rejected } = verifyEvidence(parsed.evidence, learningText, chapter)
  timings.evidence_validation_ms += Date.now() - verifyStarted
  timings.evidence_verified = evidence.length
  timings.evidence_rejected = rejected.length
  if (evidence.length === 0) {
    log.status = 'failed'
    log.reason = '没有一条引文能在正文中逐字核对，已放弃入库（避免伪造来源）'
    log.rejected = rejected.slice(0, 3)
    await settleExperiments('failed', 'no_verified_evidence')
    log.experiment = experimentState
    return finish('failed')
  }

  const baseEvidence = evidence.map(entry => ({ book_id: book.book_id, chapter_id: chapter.chapter_id, pdf_page: entry.pdf_page, anchor_snippet: entry.anchor_snippet }))
  const note = parsed.chapter_note ?? {}
  const thinNoteSections = NOTE_SECTIONS.filter(name => String(note[name] ?? '').trim().length < 24)
  let noteBody = NOTE_SECTIONS.map(name => `## ${name}\n${String(note[name] ?? '（本次未给出，需人工补）').trim()}`).join('\n\n')
  if (coverageTag !== null) {
    // Never let a partially-covered chapter look like a complete reading.
    noteBody += `\n\n## 文本覆盖说明\n本章为超长章节，共 ${log.text_coverage.passage_count} 段，已完成局部流程 ${log.text_coverage.passages_completed ?? 0} 段；存在未完成段落。本卡不声称已完整阅读全章，失败段落需重学。`
  }
  if (synthesisMaterialTruncated === true) {
    // All passages were analysed, but some entered the synthesis only as a directory
    // entry / middle summary. Say so instead of implying every detail was considered.
    noteBody += `\n\n## 综合材料说明\n本章共 ${log.text_coverage.passage_count} 段，全部段落已完成局部分析；但章节综合材料超出预算，${synthesisOmittedPassages} 段只以段落目录与中层汇总参与综合，没有详细摘要。本卡不声称这些段落的细节都已进入结论，需人工复核或按需重做。`
  }
  const linguisticSkipped = []
  let linguisticKept = 0
  if (linguistic === true) {
    const built = buildLinguisticUnits(parsed.linguistic_units, { text: learningText, chapter, book })
    let requireAlternative = false
    try {
      const { loadActiveStrategy } = await import('../meta/strategy.js')
      const active = await loadActiveStrategy(root)
      requireAlternative = active?.strategy?.retrieval?.linguistic?.require_alternative_analysis === true
    } catch {
      // Strategy loading must never block learning; defaults apply.
    }
    const kept = []
    for (const unit of built.units) {
      // Validate the unit exactly as the save path will: a unit that would fail
      // there must not be written here and then downgrade the whole chapter card.
      const single = validateLinguisticAnnotations({
        annotations: { schema_version: ANNOTATION_SCHEMA_VERSION, created_by: 'agent', units: [unit] },
        requireAlternativeAnalysis: requireAlternative,
      })
      if (single.ok) kept.push(unit)
      else linguisticSkipped.push({
        expression: String(unit.expression ?? '').slice(0, 60),
        errors: single.errors.map(error => error.message).slice(0, 3),
      })
    }
    linguisticKept = kept.length
    if (kept.length > 0) {
      // Every quoted unit snippet also lands in the card's own evidence list, so
      // the annotation can be traced from frontmatter without a second lookup.
      const seenEvidence = new Set(baseEvidence.map(entry => `${entry.book_id}/${entry.chapter_id}/${entry.pdf_page ?? ''}/${String(entry.anchor_snippet ?? '').slice(0, 40)}`))
      for (const unit of kept) {
        for (const ref of unit.evidence_refs ?? []) {
          const key = `${ref.book_id}/${ref.chapter_id}/${ref.pdf_page ?? ''}/${String(ref.anchor_snippet ?? '').slice(0, 40)}`
          if (seenEvidence.has(key)) continue
          seenEvidence.add(key)
          baseEvidence.push({ book_id: ref.book_id, chapter_id: ref.chapter_id, pdf_page: ref.pdf_page, anchor_snippet: ref.anchor_snippet })
        }
      }
      noteBody = upsertAnnotationSection(noteBody, {
        schema_version: ANNOTATION_SCHEMA_VERSION,
        created_by: 'agent',
        units: kept,
      }, { narrative: summarizeUnits(kept).join('\n') })
    }
    linguisticSkipped.push(...built.skipped)
    if (linguisticSkipped.length > 0) log.linguistic_skipped = linguisticSkipped.slice(0, 5)
    log.linguistic_units = linguisticKept
  }
  const nlcfTag = `nlcf:${nlcfOutput.status}`
  const baseTags = ['auto-learn', `model:${modelLabel}`, `fingerprint:${fingerprint}`, nlcfTag]
  if (coverageTag !== null) baseTags.push(coverageTag)
  if (synthesisTag !== null) baseTags.push(synthesisTag)
  if (options.forceRelearn === true) baseTags.push('relearn:forced')
  if (typeof options.relearnPlanId === 'string' && options.relearnPlanId !== '') baseTags.push(`relearn-plan:${options.relearnPlanId}`)
  // A controlled re-review must not overwrite the old card. Card ids derive from
  // type/title/book, so the new result carries a plan-specific title suffix and is
  // written as an additional card next to the existing one (§10 P2-5).
  const relearnSuffix = options.forceRelearn === true
    ? (typeof options.relearnPlanId === 'string' && options.relearnPlanId !== '' ? `（复核 ${options.relearnPlanId.slice(-6)}）` : '（复核）')
    : ''
  const cardTitle = (base) => `${base}${relearnSuffix}`
  const cards = [{
    type: 'chapter_note',
    title: cardTitle(chapter.title ?? `第 ${chapter.ordinal} 章`),
    body: noteBody,
    book_ids: [book.book_id],
    chapter_ids: [chapter.chapter_id],
    evidence: baseEvidence,
    confidence: ['high', 'medium', 'low'].includes(parsed.confidence) ? parsed.confidence : 'low',
    confidence_reason: `${String(parsed.confidence_reason ?? '自动学习草稿，尚未人工复核').slice(0, 240)}；来源模型：${modelLabel}；NLCF=${nlcfOutput.status}`,
    review_status: 'needs_review',
    tags: [...baseTags],
  }]
  const skippedCards = []
  for (const concept of Array.isArray(parsed.concepts) ? parsed.concepts.slice(0, 3) : []) {
    const title = String(concept?.title ?? '').trim()
    const complete = title !== '' && CONCEPT_SECTIONS.every(name => String(concept?.[name] ?? '').trim().length >= 40)
    if (!complete) {
      skippedCards.push({ type: 'concept', skipped: true, reason: `概念「${title || '(空)'}」四节不齐或过短，未入库` })
      continue
    }
    cards.push({
      type: 'concept',
      title: cardTitle(title),
      body: CONCEPT_SECTIONS.map(name => `## ${name}\n${String(concept[name]).trim()}`).join('\n\n'),
      book_ids: [book.book_id],
      chapter_ids: [chapter.chapter_id],
      evidence: baseEvidence,
      confidence: 'low',
      confidence_reason: `自动学习草稿：模型抽取，概念边界与适用范围需人工核对；概念身份按作者与用法判断；来源模型：${modelLabel}`,
      review_status: 'needs_review',
      tags: [...baseTags],
    })
  }

  // ── optional Argument card (existing template, no schema change) ──────────────
  // Gate: the Worker first asks the model what kind of text this actually is. An
  // argument card is written only when the model itself judged the text argumentative.
  // Without this gate the model happily produced a five-section argument for a
  // definition paragraph or a poem — exactly the "force every text into premise-
  // conclusion form" failure the protocol forbids.
  let argumentGenerated = 0
  // fail-closed (§6 P2-1): a missing or unrecognised text_form is NOT permission to
  // write an argument card. Only an explicit argumentative form opens the gate.
  const declaredForms = Array.isArray(parsed.text_form?.forms)
    ? parsed.text_form.forms.map(form => String(form ?? '').trim()).filter(form => form !== '')
    : null
  const argumentAllowed = declaredForms !== null && declaredForms.length > 0
    && (declaredForms.includes('argumentative') || declaredForms.includes('argumentative_theoretical'))
  if (parsed.argument !== null && parsed.argument !== undefined && typeof parsed.argument === 'object') {
    if (!argumentAllowed) {
      skippedCards.push({
        type: 'argument',
        skipped: true,
        reason: declaredForms === null || declaredForms.length === 0
          ? 'text_form.forms 缺失或为空：按 fail-closed 规则不生成论证卡'
          : `text_form 未判定为论证（${declaredForms.join('/')}）：不把非论证文本改写成前提—结论结构`,
      })
    } else {
      const sections = optionalCardSections(parsed.argument, ARGUMENT_SECTIONS, 32)
      const reasoningChars = ['前提', '推理步骤', '证据'].reduce((sum, name) => sum + String(parsed.argument?.[name] ?? '').trim().length, 0)
      if (sections.ok && reasoningChars < 100) {
        skippedCards.push({ type: 'argument', skipped: true, reason: `文本声明为论证，但前提/推理/证据合计仅 ${reasoningChars} 字，材料不足，未生成论证卡` })
      } else if (sections.ok) {
        cards.push({
          type: 'argument',
          title: cardTitle(`${chapter.title ?? `第 ${chapter.ordinal} 章`} · 论证重建`),
          body: sections.body,
          book_ids: [book.book_id],
          chapter_ids: [chapter.chapter_id],
          evidence: baseEvidence,
          confidence: 'low',
          confidence_reason: `自动学习草稿：论证重建由模型完成，前提与推理缺口需人工核对；来源模型：${modelLabel}`,
          review_status: 'needs_review',
          tags: [...baseTags, 'argument:auto'],
        })
        argumentGenerated = 1
      } else {
        skippedCards.push({ type: 'argument', skipped: true, reason: `论证卡小节缺失或过短：${sections.missing.join('、')}` })
      }
    }
  }
  // ── optional Close Reading cards (existing template) ─────────────────────────
  let closeReadingsGenerated = 0
  const closeReadingInputs = Array.isArray(parsed.close_readings) ? parsed.close_readings.slice(0, 2) : []
  for (const [at, raw] of closeReadingInputs.entries()) {
    const sections = optionalCardSections(raw, CLOSE_READING_SECTIONS, 24)
    if (!sections.ok) {
      skippedCards.push({ type: 'close_reading', skipped: true, reason: `细读卡小节缺失或过短：${sections.missing.join('、')}` })
      continue
    }
    const anchorCheck = verifyCloseReadingAnchor(raw, { text: learningText, chapter, book })
    if (anchorCheck.ok !== true) {
      skippedCards.push({ type: 'close_reading', skipped: true, reason: anchorCheck.reason })
      continue
    }
    const located = sections.raw['文本定位'] ?? ''
    const evidence = [anchorCheck.ref]
    for (const entry of baseEvidence) {
      const duplicate = evidence.some(kept => kept.anchor_snippet === entry.anchor_snippet && kept.pdf_page === entry.pdf_page)
      if (!duplicate) evidence.push(entry)
    }
    cards.push({
      type: 'close_reading',
      title: cardTitle(`${chapter.title ?? `第 ${chapter.ordinal} 章`} · 细读${at + 1}：${located.slice(0, 24)}`),
      body: sections.body,
      book_ids: [book.book_id],
      chapter_ids: [chapter.chapter_id],
      // The first evidence entry is the verified anchor this reading interprets.
      evidence: evidence.slice(0, 6),
      confidence: 'low',
      confidence_reason: `自动学习草稿：细读锚点已逐字核对（${anchorCheck.checked_quotes} 处引文），解释与竞争读法需人工核对；来源模型：${modelLabel}`,
      review_status: 'needs_review',
      tags: [...baseTags, 'close-reading:auto', 'anchor:verified'],
    })
    closeReadingsGenerated += 1
  }
  log.text_form = parsed.text_form ?? null
  log.argument_generated = argumentGenerated
  log.close_readings_generated = closeReadingsGenerated
  log.argument_requested = parsed.argument !== null && parsed.argument !== undefined
  log.confidence = parsed.confidence ?? null
  await settleExperiments('committed', 'chapter_result_ready')
  log.experiment = experimentState
  return finish('ready', {
    cards,
    skippedCards,
    thinNoteSections,
    evidenceCount: evidence.length,
    rejected,
    chapter_status_at_prepare: chapter.status ?? 'pending',
    // Temporary passage checkpoint; removed after the cards are committed.
    passage_checkpoint_file: checkpointFile,
  })
}

/**
 * Commit a prepared chapter: cards → index → chapter state → progress.
 *
 * `batch` lets the coordinator pass an already-written batch result (so it can
 * group several chapters into one transaction); when absent the cards are written
 * here as a single batch.
 *
 * @param {object} context `{ root, index, config }`.
 * @param {object} prepared result of `prepareChapter` (or its durable copy).
 * @param {object} [options] `{ batch }`.
 */
export async function commitPrepared(context, prepared, options = {}) {
  const { root, index, config } = context
  const log = { ...(prepared.log ?? {}) }
  const commitStarted = Date.now()
  const commitTimings = { card_file_write_ms: 0, sqlite_index_ms: 0, embedding_ms: 0, progress_commit_ms: 0 }

  if (prepared.status === 'skipped' || prepared.status === 'failed' || prepared.status === 'cancelled') {
    return { log, commit_timings: commitTimings, batch: null }
  }

  // Version guard: the body the model read must still be the body on disk. The check
  // and the card write happen inside one chapter-source critical section, so OCR
  // cannot slip a new body in between them. A mismatch is a safe retry, not a card.
  if (prepared.source_hash !== undefined && prepared.source_hash !== null && options.sourceLockHeld !== true && prepared.target?.book && prepared.target?.chapter) {
    const bookId = prepared.target.book.book_id
    const chapterId = prepared.target.chapter.chapter_id
    return withChapterSourceLock(root, bookId, chapterId, async () => {
      const check = await assertSourceUnchanged(root, bookId, chapterId, prepared.source_hash)
      if (check.ok !== true) {
        log.status = 'failed'
        log.reason = '正文在学习期间被改写（可能是 OCR 写回）：旧结果丢弃，章节可安全重试'
        log.reason_code = 'source_changed_during_learning'
        log.expected_hash = check.expected
        log.actual_hash = check.actual
        return { log, commit_timings: commitTimings, batch: null, source_changed: true }
      }
      return commitPrepared(context, prepared, { ...options, sourceLockHeld: true })
    })
  }

  const advanceChapter = async (chapterStatus) => {
    const startStatus = chapterStatus ?? 'pending'
    transitionChapter(index, prepared.target.book.book_id, prepared.target.chapter.chapter_id, startStatus === 'pending' ? 'reading' : startStatus)
    const advance = transitionChapter(index, prepared.target.book.book_id, prepared.target.chapter.chapter_id, 'analyzed')
    if (options.deferProgress !== true) {
      const progressStarted = Date.now()
      await persistProgress(root, index)
      commitTimings.progress_commit_ms += Date.now() - progressStarted
    }
    return advance?.to ?? null
  }

  if (prepared.status === 'already_learned') {
    log.chapter_state = await advanceChapter(prepared.chapter_status_at_prepare ?? prepared.target?.chapter?.status)
    return { log, commit_timings: commitTimings, batch: null, advanced: true }
  }

  const batch = options.batch ?? await saveCardsBatch(context, prepared.cards ?? [])
  commitTimings.card_file_write_ms += batch.timings?.card_file_write_ms ?? 0
  commitTimings.sqlite_index_ms += batch.timings?.sqlite_index_ms ?? 0
  commitTimings.embedding_ms += batch.timings?.embedding_ms ?? 0

  const results = batch.results ?? []
  const noteResult = results[0] ?? { ok: false, errors: ['章节笔记卡未写入'] }
  const errors = []
  const cards = (prepared.cards ?? []).map((card, position) => {
    const result = results[position] ?? { ok: false, errors: ['缺少写入结果'] }
    if (!result.ok) errors.push(...(result.errors ?? []).slice(0, 2))
    return { type: card.type, title: card.title, ok: result.ok === true, item_id: result.item_id ?? null, errors: (result.errors ?? []).slice(0, 2) }
  })
  for (const skipped of prepared.skippedCards ?? []) cards.push(skipped)
  if ((prepared.thinNoteSections ?? []).length > 0) errors.push(`章节笔记有 ${prepared.thinNoteSections.length} 个小节不足 24 字：${prepared.thinNoteSections.join('、')}`)
  if ((prepared.evidenceCount ?? 0) < 2) errors.push('只有 1 条可核引文：建议补充或人工复核')

  if (noteResult.ok) {
    log.chapter_state = await advanceChapter(prepared.chapter_status_at_prepare ?? prepared.target?.chapter?.status)
  } else {
    log.chapter_state = prepared.chapter_status_at_prepare ?? prepared.target?.chapter?.status ?? 'pending'
  }
  log.status = noteResult.ok ? 'ok' : 'saved_with_problems'
  log.cards = cards
  log.errors = errors
  log.rejected_evidence = (prepared.rejected ?? []).slice(0, 3)
  log.confidence = prepared.log?.confidence ?? null
  commitTimings.total_commit_ms = Date.now() - commitStarted
  // The chapter-level result is now durable: the short-lived passage checkpoint has
  // done its job and must not linger as a second, stale source of truth (§5.5).
  if (noteResult.ok === true && typeof prepared.passage_checkpoint_file === 'string' && prepared.passage_checkpoint_file !== '') {
    await clearPassageCheckpoint(prepared.passage_checkpoint_file).catch(() => {})
  }
  return { log, commit_timings: commitTimings, batch, advanced: noteResult.ok }
}

/**
 * Learn one chapter (prepare + commit). Kept for tools and legacy callers.
 * @param {object} context `{ root, index, config, chat, modelLabel }`.
 * @param {object} target `{ book, chapter }`.
 * @param {object} options `{ timeoutMs, maxCharsPerChapter, signal }`.
 */
export async function learnChapter(context, target, options = {}) {
  const prepared = await prepareChapter(context, target, options)
  const committed = await commitPrepared(context, prepared)
  return committed.log
}

/**
 * Run the worker over a few chapters (legacy sequential path, still used by
 * `hkb_auto_learn` when the coordinator is not requested and by tests).
 * @param {object} context `{ root, index, config, model }`.
 * @param {object} options `{ count, stopWhen, onProgress, maxCharsPerChapter, timeoutMs }`.
 */
export async function runAutoLearn(context, options = {}) {
  const { root } = context
  const count = Number.isSafeInteger(options.count) ? Math.max(1, Math.min(20, options.count)) : 1
  const jobFile = path.join(layout(root).root, 'learning-state', 'auto-learn.jsonl')
  await ensureDir(path.dirname(jobFile))
  // Scanned books import without text, and a textless chapter would be skipped on
  // every run. Unlock a bounded number of pages first, then treat those chapters as
  // normal candidates.
  let ocr = null
  if (options.ocr !== false) {
    try {
      const { unlockPending } = await import('../ocr/unlock.js')
      ocr = await unlockPending(context, {
        maxBooks: Number.isSafeInteger(options.ocrBooks) ? options.ocrBooks : 2,
        maxPagesPerBook: Number.isSafeInteger(options.ocrPagesPerBook) ? options.ocrPagesPerBook : 24,
        minChars: 200,
        onProgress: typeof options.onOcrProgress === 'function' ? options.onOcrProgress : undefined,
      })
    } catch (error) {
      ocr = { ok: false, error: String(error?.message ?? error) }
    }
  }
  // Chapters already found unlearnable are skipped on sight, otherwise every run
  // would burn its first slot on the same cover page — unless OCR has since given
  // them text, in which case they deserve another attempt.
  const previous = await readJsonlFallback(jobFile)
  const textless = new Set()
  for (const book of context.index.listBooks()) {
    for (const chapter of context.index.listChapters(book.book_id)) {
      if ((chapter.text_chars ?? 0) < 200) textless.add(chapter.chapter_id)
    }
  }
  const unlearnable = new Set(previous.filter(entry => entry.status === 'skipped' && textless.has(entry.chapter_id)).map(entry => entry.chapter_id))
  const candidates = pickPendingChapters(context.index, Math.min(60, count * 6), unlearnable)
  const results = []
  let learned = 0
  for (const target of candidates) {
    if (learned >= count) break
    if (typeof options.stopWhen === 'function' && options.stopWhen()) break
    if (typeof options.onProgress === 'function') options.onProgress({ phase: 'start', target })
    let result
    try {
      result = await learnChapter(context, target, options)
    } catch (error) {
      result = {
        status: 'failed',
        book_id: target.book.book_id,
        chapter_id: target.chapter.chapter_id,
        title: target.chapter.title,
        reason: String(error?.message ?? error).slice(0, 300),
      }
    }
    results.push(result)
    await appendJsonl(jobFile, result)
    // A page with no body text does not consume the requested quota.
    if (result.status !== 'skipped') learned += 1
    if (typeof options.onProgress === 'function') options.onProgress({ phase: 'done', result })
  }
  return { ok: results.some(result => result.status === 'ok'), processed: results.length, learned, results, ocr, cancelled: options.signal?.aborted === true }
}

/** Read a JSONL file, returning [] when it does not exist yet. */
async function readJsonlFallback(file) {
  const text = await readText(file)
  if (text === undefined || text.trim() === '') return []
  return text.split(/\r?\n/).filter(line => line.trim() !== '').map(line => {
    try {
      return JSON.parse(line)
    } catch {
      return { status: 'skipped', chapter_id: null }
    }
  })
}

export { buildLinguisticUnits, buildPrompt, verifyEvidence }
