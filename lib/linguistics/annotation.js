/**
 * Versioned linguistics annotations embedded in a knowledge card's Markdown body.
 *
 * The first integration version deliberately does **not** extend frontmatter: the
 * card frontmatter parser supports only a flat subset, and a nested linguistics
 * object would be silently lost on round-trip. The annotation therefore lives in
 * the body under one heading, fenced by HTML markers so a human can see where the
 * machine-readable part starts and ends.
 *
 * Parsing is read-only and total: a broken JSON block never throws and never
 * rewrites the card. It returns structured problems so the caller can mark the
 * card `needs_review` while the original text stays intact.
 *
 * @module humanities-kb/lib/linguistics/annotation
 */

import { createHash } from 'node:crypto'

/** Annotation contract version. Bump on any enum/semantic change. */
export const ANNOTATION_SCHEMA_VERSION = 'hkb-linguistics-annotation/v1'

export const MARKER_BEGIN = '<!-- hkb-linguistics:begin -->'
export const MARKER_END = '<!-- hkb-linguistics:end -->'

/** Section heading used for the human-readable part of the annotation. */
export const ANNOTATION_SECTION = '语言学分析'

export const UNIT_TYPES = Object.freeze([
  'expression',
  'lexeme',
  'sense',
  'construction',
  'frame',
  'frame_element',
  'metaphor_mapping',
  'metonymy_mapping',
  'pragmatic_inference',
  'discourse_pattern',
  'theory_concept',
])

export const MECHANISMS = Object.freeze(['literal', 'metaphor', 'metonymy', 'irony', 'other', 'undetermined'])

export const KNOWLEDGE_KINDS = Object.freeze([
  'OBSERVATION',
  'AUTHOR_CLAIM',
  'THEORETICAL_MODEL',
  'EMPIRICAL_FINDING',
  'AGENT_INFERENCE',
  'HYPOTHESIS',
  'DISPUTED',
  'UNKNOWN',
])

export const SUPPORT_STATUSES = Object.freeze(['supported', 'contested', 'hypothesized', 'undetermined'])

export const CONFIDENCE_LABELS = Object.freeze(['high', 'medium', 'low'])

export const ANALYSIS_ORIGINS = Object.freeze([
  'author_explicit',
  'corpus_observation',
  'agent_analysis',
  'agent_hypothesis',
])

/** Fields that are arrays in the contract; missing ones normalize to []. */
const ARRAY_FIELDS = [
  'mapping_pairs',
  'inferences',
  'non_projected_features',
  'context_conditions',
  'alternative_analyses',
  'limitations',
  'theory_refs',
  'evidence_refs',
]

/** Normalize text for stable ids and comparisons (NFKC + whitespace collapse). */
export function normalizeExpression(value) {
  return String(value ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim()
}

/**
 * Deterministic unit id. Stable for the same source location, unit type and
 * normalized expression, so re-learning a chapter updates the same unit instead
 * of creating a duplicate.
 *
 * @param {object} input `{ book_id, chapter_id, unit_type, expression, anchor_snippet }`.
 */
export function deriveUnitId(input = {}) {
  const material = [
    String(input.book_id ?? ''),
    String(input.chapter_id ?? ''),
    String(input.unit_type ?? ''),
    normalizeExpression(input.expression),
    normalizeExpression(input.anchor_snippet).slice(0, 160),
  ].join('|')
  return `la_${createHash('sha256').update(material).digest('hex').slice(0, 16)}`
}

/** True when a value is a non-empty string. */
function text(value) {
  return typeof value === 'string' && value.trim() !== ''
}

/** Coerce an evidence reference into the stored shape without inventing values. */
export function normalizeEvidenceRef(entry) {
  if (entry === null || typeof entry !== 'object') return entry
  return {
    book_id: entry.book_id === undefined ? null : String(entry.book_id),
    chapter_id: entry.chapter_id === undefined ? null : String(entry.chapter_id),
    pdf_page: entry.pdf_page === undefined || entry.pdf_page === null ? null : Number(entry.pdf_page),
    printed_page: entry.printed_page === undefined || entry.printed_page === null ? null : String(entry.printed_page),
    anchor_snippet: entry.anchor_snippet === undefined || entry.anchor_snippet === null ? null : String(entry.anchor_snippet).slice(0, 400),
  }
}

/** Normalize one mapping pair, keeping unknown fields. */
function normalizeMappingPair(pair) {
  if (pair === null || typeof pair !== 'object') return pair
  const out = { ...pair }
  out.source_element = pair.source_element === undefined ? null : String(pair.source_element)
  out.target_element = pair.target_element === undefined ? null : String(pair.target_element)
  if (Array.isArray(pair.evidence_refs)) out.evidence_refs = pair.evidence_refs.map(normalizeEvidenceRef)
  return out
}

/**
 * Normalize one unit **without deleting unknown fields**.
 *
 * Defaults are only applied where "not stated" has an honest reading
 * (`mechanism: undetermined`, `support_status: undetermined`,
 * `confidence_label: low`). `unit_type`, `knowledge_kind` and `analysis_origin`
 * are never guessed: the validator reports them as missing.
 *
 * @param {object} raw raw unit from JSON.
 * @param {object} [context] `{ book_id, chapter_id }` for id derivation.
 */
export function normalizeLinguisticUnit(raw, context = {}) {
  const source = raw !== null && typeof raw === 'object' ? { ...raw } : {}
  const unit = { ...source }
  unit.unit_type = text(source.unit_type) ? String(source.unit_type).trim() : source.unit_type ?? null
  unit.mechanism = text(source.mechanism) ? String(source.mechanism).trim() : 'undetermined'
  unit.knowledge_kind = text(source.knowledge_kind) ? String(source.knowledge_kind).trim() : source.knowledge_kind ?? null
  unit.support_status = text(source.support_status) ? String(source.support_status).trim() : 'undetermined'
  unit.confidence_label = text(source.confidence_label) ? String(source.confidence_label).trim() : 'low'
  unit.analysis_origin = text(source.analysis_origin) ? String(source.analysis_origin).trim() : source.analysis_origin ?? null
  unit.expression = source.expression === undefined || source.expression === null ? '' : String(source.expression)
  if (source.language !== undefined) unit.language = String(source.language)
  if (source.context_summary !== undefined) unit.context_summary = String(source.context_summary)
  if (source.basic_sense !== undefined) unit.basic_sense = String(source.basic_sense)
  if (source.contextual_sense !== undefined) unit.contextual_sense = String(source.contextual_sense)
  if (source.source_domain !== undefined) unit.source_domain = String(source.source_domain)
  if (source.target_domain !== undefined) unit.target_domain = String(source.target_domain)
  for (const field of ARRAY_FIELDS) {
    const value = source[field]
    if (value === undefined) unit[field] = []
    else if (Array.isArray(value)) unit[field] = value
    // A non-array is left untouched for the validator to report; coercing it would
    // hide a genuine authoring error.
  }
  if (Array.isArray(unit.mapping_pairs)) unit.mapping_pairs = unit.mapping_pairs.map(normalizeMappingPair)
  if (Array.isArray(unit.evidence_refs)) unit.evidence_refs = unit.evidence_refs.map(normalizeEvidenceRef)
  if (!text(unit.unit_id)) {
    unit.unit_id = deriveUnitId({
      book_id: context.book_id ?? unit.evidence_refs?.[0]?.book_id,
      chapter_id: context.chapter_id ?? unit.evidence_refs?.[0]?.chapter_id,
      unit_type: unit.unit_type,
      expression: unit.expression,
      anchor_snippet: unit.evidence_refs?.[0]?.anchor_snippet,
    })
  } else {
    unit.unit_id = String(unit.unit_id).trim()
  }
  return unit
}

/** Strip a JSON code fence around the annotation payload, when present. */
function unfence(block) {
  return String(block ?? '')
    .replace(/^\s*```(?:json)?\s*/i, '')
    .replace(/\s*```\s*$/, '')
    .trim()
}

/**
 * Parse the annotation block out of one card body.
 *
 * @param {string} markdown card body (frontmatter already removed).
 * @returns {{present: boolean, annotations: object|null, units: object[], problems: object[], warnings: object[], raw: string|null}}
 */
export function parseLinguisticAnnotations(markdown) {
  const source = String(markdown ?? '')
  const begin = source.indexOf(MARKER_BEGIN)
  if (begin < 0) {
    return { present: false, annotations: null, units: [], problems: [], warnings: [], raw: null }
  }
  const problems = []
  const warnings = []
  if (source.indexOf(MARKER_BEGIN, begin + MARKER_BEGIN.length) >= 0) {
    warnings.push({
      code: 'LINGUISTICS_ANNOTATION_MULTIPLE_BLOCKS',
      message: '卡片含多个语言学注释块；只解析第一个，其余原文保留',
    })
  }
  const end = source.indexOf(MARKER_END, begin + MARKER_BEGIN.length)
  if (end < 0) {
    problems.push({
      code: 'LINGUISTICS_ANNOTATION_INVALID',
      message: '语言学注释块缺少结束标记 <!-- hkb-linguistics:end -->',
    })
    return { present: true, annotations: null, units: [], problems, warnings, raw: null }
  }
  const raw = source.slice(begin + MARKER_BEGIN.length, end)
  let parsed
  try {
    parsed = JSON.parse(unfence(raw))
  } catch (error) {
    problems.push({
      code: 'LINGUISTICS_ANNOTATION_INVALID',
      message: `语言学注释不是合法 JSON：${String(error?.message ?? error).slice(0, 160)}`,
    })
    return { present: true, annotations: null, units: [], problems, warnings, raw: raw.trim() }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    problems.push({ code: 'LINGUISTICS_ANNOTATION_INVALID', message: '语言学注释顶层必须是 JSON 对象' })
    return { present: true, annotations: null, units: [], problems, warnings, raw: raw.trim() }
  }
  if (parsed.schema_version === undefined) {
    warnings.push({ code: 'LINGUISTICS_SCHEMA_VERSION_MISSING', message: '语言学注释缺少 schema_version，按当前版本解析但保留原文' })
  } else if (parsed.schema_version !== ANNOTATION_SCHEMA_VERSION) {
    warnings.push({
      code: 'LINGUISTICS_SCHEMA_VERSION_UNSUPPORTED',
      message: `未知注释版本 ${String(parsed.schema_version)}；保留原文并按尽力解析，不覆盖`,
    })
  }
  if (!Array.isArray(parsed.units)) {
    problems.push({ code: 'LINGUISTICS_ANNOTATION_INVALID', message: '语言学注释缺少 units 数组' })
    return { present: true, annotations: null, units: [], problems, warnings, raw: raw.trim() }
  }
  const units = parsed.units.map(unit => normalizeLinguisticUnit(unit))
  const seen = new Set()
  for (const unit of units) {
    if (seen.has(unit.unit_id)) {
      problems.push({
        code: 'LINGUISTICS_ANNOTATION_INVALID',
        message: `重复的 unit_id：${unit.unit_id}（同一卡内单元 ID 必须唯一）`,
      })
    }
    seen.add(unit.unit_id)
  }
  const annotations = { ...parsed, units }
  return { present: true, annotations, units, problems, warnings, raw: raw.trim() }
}

/** Serialize the marker-fenced block (without the section heading). */
export function serializeAnnotationBlock(annotations) {
  const payload = {
    // Unknown top-level fields are preserved: the annotation is an extension point,
    // and silently dropping a field would make a round-trip lossy.
    ...(annotations !== null && typeof annotations === 'object' ? annotations : {}),
    schema_version: annotations?.schema_version ?? ANNOTATION_SCHEMA_VERSION,
    created_by: annotations?.created_by ?? 'agent',
    units: Array.isArray(annotations?.units) ? annotations.units : [],
  }
  return [
    MARKER_BEGIN,
    '```json',
    JSON.stringify(payload, null, 2),
    '```',
    MARKER_END,
  ].join('\n')
}

/** One human-readable line per unit for the narrative half of the section. */
export function summarizeUnits(units) {
  const list = Array.isArray(units) ? units : []
  return list.map(unit => {
    const mechanism = unit.mechanism ?? 'undetermined'
    const expression = String(unit.expression ?? '').trim() || '(未给出表达)'
    const sense = String(unit.contextual_sense ?? '').trim()
    const status = unit.support_status ?? 'undetermined'
    return `- [${unit.unit_type ?? 'expression'} / ${mechanism} / ${status}] 「${expression}」${sense === '' ? '' : `：${sense}`}`
  })
}

/**
 * Append (or replace) the `## 语言学分析` section on a card body.
 *
 * Replacement is intentional: re-learning the same chapter must not accumulate
 * two annotation blocks. If a block already exists it is swapped in place; the
 * rest of the body is untouched.
 *
 * @param {string} body existing card body.
 * @param {object} annotations annotations object.
 * @param {object} [options] `{ narrative }`.
 */
export function upsertAnnotationSection(body, annotations, options = {}) {
  const block = serializeAnnotationBlock(annotations)
  const narrative = options.narrative ?? summarizeUnits(annotations?.units).join('\n')
  const section = `## ${ANNOTATION_SECTION}\n\n${narrative === '' ? '' : `${narrative}\n\n`}${block}`
  const text = String(body ?? '')
  const begin = text.indexOf(MARKER_BEGIN)
  if (begin >= 0) {
    const end = text.indexOf(MARKER_END, begin)
    if (end >= 0) {
      // Replace from the nearest preceding heading, when it is the annotation one.
      const heading = text.lastIndexOf(`## ${ANNOTATION_SECTION}`, begin)
      const start = heading >= 0 && heading > text.lastIndexOf('## ', begin - 1) ? heading : begin
      return `${text.slice(0, start).replace(/\s+$/, '')}\n\n${section}\n`
    }
  }
  return `${text.replace(/\s+$/, '')}\n\n${section}\n`
}

/** Compact summary used by tools and quality reviews. */
export function summarizeAnnotations(annotations) {
  const units = Array.isArray(annotations?.units) ? annotations.units : []
  const mechanisms = {}
  for (const unit of units) mechanisms[unit.mechanism ?? 'undetermined'] = (mechanisms[unit.mechanism ?? 'undetermined'] ?? 0) + 1
  return {
    schema_version: annotations?.schema_version ?? null,
    unit_count: units.length,
    mechanisms,
  }
}
