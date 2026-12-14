/**
 * Knowledge-card schema, required sections, and validation.
 *
 * Phase one ships four card types: concept, argument, close_reading and
 * chapter_note. Each type declares the sections a card must actually fill, so
 * "I analysed the chapter" is not accepted as an empty template. Validation
 * returns problems instead of throwing, because a half-finished card is normal
 * work in progress — it just has to stay out of `qa_passed`.
 *
 * @module humanities-kb/lib/knowledge/schema
 */

import { bodySections } from './frontmatter.js'
import {
  CLAIM_TYPES as CLAIM_TYPE_MAP,
  EPISTEMIC_STATUSES as EPISTEMIC_STATUS_MAP,
  MODALITIES as MODALITY_MAP,
  OBSERVATION_TYPES as OBSERVATION_TYPE_MAP,
} from '../epistemic/profiles.js'

/** Supported card types and the file directory each one lives in. */
export const CARD_TYPES = Object.freeze({
  concept: { label: '概念卡', dir: 'concepts' },
  argument: { label: '论证卡', dir: 'arguments' },
  close_reading: { label: '文本细读卡', dir: 'close-readings' },
  chapter_note: { label: '章节笔记', dir: 'chapter-notes' },
  book_overview: { label: '全书综合', dir: 'book-overviews' },
})

/**
 * Claim types and epistemic statuses are owned by the epistemic module: a card and
 * a claim must not disagree about the vocabulary. Phase one shipped a reduced
 * four-value status list; the specification requires the full eight.
 *
 * The epistemic module stores these as maps (`key → description`), so the card
 * layer derives plain arrays from the same source instead of keeping a copy.
 */
export const CLAIM_TYPES = Object.freeze(Object.keys(CLAIM_TYPE_MAP))
export const EPISTEMIC_STATUSES = Object.freeze(Object.keys(EPISTEMIC_STATUS_MAP))
export const MODALITIES = Object.freeze(Object.keys(MODALITY_MAP))
export const OBSERVATION_TYPES = Object.freeze(Object.keys(OBSERVATION_TYPE_MAP))

/** Genealogical status of a card's content, aligned with the E1–E5 evidence grades. */
export const GENEALOGICAL_STATUSES = Object.freeze([
  'none',
  'documented_direct',
  'interpreted_history',
  'hypothesis_unverified',
  'similarity_only',
])

/** Review states. */
export const REVIEW_STATUSES = Object.freeze(['pending', 'needs_review', 'passed'])

/** Sections each card type must fill, with the reason they matter. */
export const REQUIRED_SECTIONS = Object.freeze({
  concept: [
    ['语境定义', '概念的意义必须由作者、文本与论证位置决定，不能只给词典义'],
    ['概念边界', '说明它不是什么、与哪些相邻概念不同'],
    ['理论功能', '它在作者体系中解释、连接或批判了什么'],
    ['适用范围', '在哪些条件下成立，作者是否承认限制'],
  ],
  argument: [
    ['中心命题', '本章/本节要确立的主张'],
    ['前提', '论证依赖的显式与隐含前提'],
    ['推理步骤', '从前提走到结论的方式'],
    ['证据', '作者提供的文本、史料、数据或案例'],
    ['未解决问题', '作者没有回应或仍然开放的部分'],
  ],
  close_reading: [
    ['文本定位', '引文在书中的位置与上下文'],
    ['形式观察', '体裁、叙述、结构、语言层面的可定位事实'],
    ['解释主张', '由文本细节支撑的解释'],
    ['其他可能解释', '至少一个竞争读法及其依据'],
  ],
  chapter_note: [
    ['核心问题', '本章要回答的问题'],
    ['本章功能', '本章在全书结构中的作用'],
    ['关键论点', '主要结论与论证过程'],
    ['概念与用法', '本章核心概念及其具体用法'],    ['与前后的关系', '与前后章节的逻辑关系'],
    ['待复核', '尚不确定、需要回查原文之处'],
  ],
  book_overview: [
    ['全书问题', '这本书要回答什么，为什么值得回答'],
    ['结构', '全书如何分部分推进，每部分承担什么'],
    ['核心论证链', '从前提走到结论的链条，与其中的断点'],
    ['概念体系', '作者自造或改造的概念及其相互关系'],
    ['与外部文献的关系', '所属传统、对话对象、批评对象'],
    ['未解决问题', '作者留下的张力、反驳与反例'],
  ],
})

/** Fields every card must carry in frontmatter. */
const REQUIRED_META = ['id', 'type', 'title', 'review_status', 'confidence', 'created_at']

/** Text that indicates a placeholder rather than content. */
const PLACEHOLDER = /^(待填|待补充|TODO|TBD|xxx+|\.{3,}|…+)$/i

/** True when a value carries no content (`undefined`, `null`, empty or blank string). */
function isBlank(value) {
  return value === undefined || value === null || (typeof value === 'string' && value.trim() === '')
}

/**
 * Validate one card.
 *
 * The required sections and the minimum section length come from the **active
 * learning strategy** when one is supplied, so an approved strategy change really
 * changes what the module accepts. Without a strategy the shipped defaults apply.
 *
 * @param {object} card `{meta, body}`.
 * @param {object} [rules] `{ requiredSections, minSectionChars }` from the active strategy.
 * @returns {{ok: boolean, errors: string[], warnings: string[], filledSections: string[]}}
 */
export function validateCard(card, rules) {
  const errors = []
  const warnings = []
  const meta = card.meta ?? {}
  const body = String(card.body ?? '')
  const minSectionChars = Number.isFinite(rules?.minSectionChars) ? rules.minSectionChars : 24

  for (const field of REQUIRED_META) {
    if (meta[field] === undefined || meta[field] === null || meta[field] === '') errors.push(`缺少必填字段：${field}`)
  }
  if (meta.type !== undefined && CARD_TYPES[meta.type] === undefined) {
    errors.push(`未知卡片类型：${meta.type}（允许：${Object.keys(CARD_TYPES).join(', ')}）`)
  }
  if (meta.claim_type !== undefined && meta.claim_type !== null && meta.claim_type !== 'none' && !CLAIM_TYPES.includes(meta.claim_type)) {
    errors.push(`未知 claim_type：${meta.claim_type}`)
  }
  if (meta.epistemic_status !== undefined && meta.epistemic_status !== null && !EPISTEMIC_STATUSES.includes(meta.epistemic_status)) {
    errors.push(`未知认识论状态：${meta.epistemic_status}（允许：${EPISTEMIC_STATUSES.join(', ')}）`)
  }
  if (meta.review_status !== undefined && !REVIEW_STATUSES.includes(meta.review_status)) {
    errors.push(`未知 review_status：${meta.review_status}`)
  }
  if (meta.confidence !== undefined && !['high', 'medium', 'low'].includes(meta.confidence)) {
    errors.push(`confidence 只能是 high/medium/low，收到：${meta.confidence}`)
  }
  if ((meta.confidence === 'low' || meta.confidence === 'medium') && (meta.confidence_reason === undefined || String(meta.confidence_reason).trim() === '')) {
    errors.push('低/中置信度必须写 confidence_reason（为什么不确定）')
  }
  if (meta.phenomenon_status !== undefined && meta.phenomenon_status !== null && !OBSERVATION_TYPES.includes(meta.phenomenon_status)) {
    errors.push(`未知 phenomenon_status：${meta.phenomenon_status}（允许：${OBSERVATION_TYPES.join(', ')}）`)
  }
  if (meta.genealogical_status !== undefined && meta.genealogical_status !== null && !GENEALOGICAL_STATUSES.includes(meta.genealogical_status)) {
    errors.push(`未知 genealogical_status：${meta.genealogical_status}（允许：${GENEALOGICAL_STATUSES.join(', ')}）`)
  }
  if (meta.modality !== undefined && meta.modality !== null && !MODALITIES.includes(meta.modality)) {
    errors.push(`未知 modality：${meta.modality}（允许：${MODALITIES.join(', ')}）`)
  }
  // "Cannot tell yet" is a legitimate verdict, but it must say what is missing —
  // otherwise it becomes a way to avoid thinking. (`null` counts as blank here:
  // normalizeCard always emits the key, so `undefined` alone would miss it.)
  if ((meta.epistemic_status === 'undetermined_or_unclassifiable' || meta.epistemic_status === 'not_assessable_from_current_material')
    && isBlank(meta.uncertainty_reason)) {
    errors.push(`epistemic_status=${meta.epistemic_status} 必须写 uncertainty_reason：说明缺什么材料或方法、或哪两件事区分不清`)
  }
  // Strong modality on a card has the same bar as on a claim.
  if (meta.modality === 'necessary' && isBlank(meta.modality_basis)) {
    errors.push('modality=necessary 必须写 modality_basis：说明为什么是必然，而不只是反复出现')
  }

  const evidence = Array.isArray(meta.evidence) ? meta.evidence : []
  if (evidence.length === 0) {
    errors.push('缺少来源定位：evidence 至少需要一条（book_id + chapter_id + pdf_page 或 anchor_snippet）')
  } else {
    evidence.forEach((entry, index) => {
      const where = `evidence[${index}]`
      if (entry === null || typeof entry !== 'object') {
        errors.push(`${where} 不是对象`)
        return
      }
      if (typeof entry.book_id !== 'string' || entry.book_id.trim() === '') errors.push(`${where} 缺少 book_id`)
      if (typeof entry.chapter_id !== 'string' || entry.chapter_id.trim() === '') errors.push(`${where} 缺少 chapter_id`)
      const hasPage = entry.pdf_page !== undefined && entry.pdf_page !== null && entry.pdf_page !== ''
      const hasSnippet = typeof entry.anchor_snippet === 'string' && entry.anchor_snippet.trim() !== ''
      if (!hasPage && !hasSnippet) errors.push(`${where} 既没有 pdf_page 也没有 anchor_snippet，无法追溯`)
    })
  }

  const sections = bodySections(body)
  const filledSections = []
  // A whole-book synthesis must name the book it synthesises, or it is unfalsifiable.
  if (meta.type === 'book_overview' && (!Array.isArray(meta.book_ids) || meta.book_ids.length === 0)) {
    errors.push('book_overview 必须给 book_ids：全书综合要能指回具体哪本书')
  }
  // Two shapes reach this point: the built-in REQUIRED_SECTIONS table uses
  // `[name, reason]` pairs, while an approved strategy stores plain section names.
  // Destructuring a bare string yields characters, which produced errors like
  // 「缺少章节「语」：境」 — so normalise both shapes first.
  const requiredRaw = rules?.requiredSections?.[meta.type] ?? REQUIRED_SECTIONS[meta.type] ?? []
  const required = requiredRaw.map(entry => {
    if (Array.isArray(entry)) return [String(entry[0] ?? ''), entry[1] ?? null]
    if (entry !== null && typeof entry === 'object') return [String(entry.name ?? entry.title ?? ''), entry.reason ?? null]
    return [String(entry), null]
  })
  const builtinReasons = new Map((REQUIRED_SECTIONS[meta.type] ?? []).map(([name, reason]) => [name, reason]))
  for (const [name, declaredReason] of required) {
    const reason = declaredReason ?? builtinReasons.get(name) ?? '该卡片类型的必填小节'
    const value = sections.get(name)
    if (value === undefined || value.trim() === '' || PLACEHOLDER.test(value.trim())) {
      errors.push(`缺少章节「${name}」：${reason}`)
      continue
    }
    if (value.trim().length < minSectionChars) {
      warnings.push(`章节「${name}」只有 ${value.trim().length} 字（当前策略要求 ≥${minSectionChars}），可能不足以保证论证质量`)
    }
    filledSections.push(name)
  }

  if (sections.size === 0) errors.push('正文没有任何 "## " 章节，不能作为知识卡入库')

  return { ok: errors.length === 0, errors, warnings, filledSections }
}

/** Coerce a user-supplied evidence entry into the stored shape. */
export function normalizeEvidence(entries) {
  if (!Array.isArray(entries)) return []
  return entries
    .filter(entry => entry !== null && typeof entry === 'object')
    .map(entry => ({
      book_id: String(entry.book_id ?? '').trim(),
      chapter_id: String(entry.chapter_id ?? '').trim(),
      pdf_page: entry.pdf_page === undefined || entry.pdf_page === null ? null : Number(entry.pdf_page),
      printed_page: entry.printed_page === undefined || entry.printed_page === null ? null : String(entry.printed_page),
      // §5.3 keeps "which version/edition" next to the page: the same page number
      // means different text across editions.
      edition: entry.edition === undefined || entry.edition === null ? null : String(entry.edition).slice(0, 120),
      anchor_snippet: entry.anchor_snippet === undefined ? null : String(entry.anchor_snippet).slice(0, 400),
      note: entry.note === undefined ? null : String(entry.note).slice(0, 200),
    }))
}

/** Normalize a card submission into `{meta, body}`. */
export function normalizeCard(input) {
  const meta = {
    id: input.id ?? null,
    type: input.type ?? null,
    title: input.title ?? null,
    aliases: Array.isArray(input.aliases) ? input.aliases.map(String) : [],
    discipline: input.discipline ?? { primary: null, secondary: [] },
    book_ids: Array.isArray(input.book_ids) ? input.book_ids.map(String) : [],
    chapter_ids: Array.isArray(input.chapter_ids) ? input.chapter_ids.map(String) : [],
    claim_type: input.claim_type ?? null,
    // Epistemic status is a property of an assertion. A concept card that asserts
    // nothing is left null rather than being pushed into "cannot be determined",
    // which would make every ordinary card fail its own guard.
    epistemic_status: input.epistemic_status ?? null,
    modality: input.modality ?? 'unknown',
    confidence: input.confidence ?? 'low',
    confidence_reason: input.confidence_reason ?? null,
    review_status: input.review_status ?? 'pending',
    scope_and_limits: input.scope_and_limits ?? null,
    uncertainty_reason: input.uncertainty_reason ?? null,
    tags: Array.isArray(input.tags) ? input.tags.map(String) : [],
    evidence: normalizeEvidence(input.evidence),
  }
  // Fields the specification requires on every entry but that most cards leave
  // empty. They are only written when actually supplied, so frontmatter stays
  // readable instead of carrying fifteen `null`s.
  const extra = {
    definition: input.definition ?? null,
    context: input.context ?? null,
    structure: input.structure ?? null,
    distinctions: input.distinctions ?? null,
    function: input.function ?? null,
    system_role: input.system_role ?? null,
    genealogical_status: input.genealogical_status ?? null,
    schema_memberships: Array.isArray(input.schema_memberships) ? input.schema_memberships.map(String) : [],
    application_conditions: input.application_conditions ?? null,
    debates: Array.isArray(input.debates) ? input.debates : [],
    phenomenon_status: input.phenomenon_status ?? null,
    evidence_basis: input.evidence_basis ?? null,
    counterevidence: Array.isArray(input.counterevidence) ? input.counterevidence : [],
    alternative_explanations: Array.isArray(input.alternative_explanations) ? input.alternative_explanations : [],
    epistemic_profile_id: input.epistemic_profile_id ?? null,
    assessment_history: Array.isArray(input.assessment_history) ? input.assessment_history : [],
    scope: input.scope ?? null,
    modality_basis: input.modality_basis ?? null,
  }
  for (const [key, value] of Object.entries(extra)) {
    if (value === null || value === undefined) continue
    if (typeof value === 'string' && value.trim() === '') continue
    if (Array.isArray(value) && value.length === 0) continue
    meta[key] = value
  }
  return { meta, body: String(input.body ?? '') }
}
