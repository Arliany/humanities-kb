/**
 * Structural and semantic validation of linguistics annotations.
 *
 * The rules here are the task contract, not linguistic taste: enums are closed,
 * a metaphor must name both domains and at least one mapping pair, evidence must
 * be traceable, and "supported" is not allowed without evidence. Nothing is
 * auto-upgraded: an incomplete unit stays `hypothesized` / `undetermined`.
 *
 * The validator returns structured problems and never throws, so one bad card
 * cannot take down a whole search or a learning batch.
 *
 * @module humanities-kb/lib/linguistics/validate
 */

import {
  ANALYSIS_ORIGINS,
  CONFIDENCE_LABELS,
  KNOWLEDGE_KINDS,
  MECHANISMS,
  SUPPORT_STATUSES,
  UNIT_TYPES,
  normalizeLinguisticUnit,
} from './annotation.js'

/** Allowed top-level keys of the annotation object (unknown keys are preserved). */
const TOP_LEVEL_KEYS = new Set(['schema_version', 'created_by', 'units', 'generated_at', 'notes'])

/** True when a value is a non-empty string. */
function text(value) {
  return typeof value === 'string' && value.trim() !== ''
}

/** Evaluate one evidence reference against the caller's lookup. */
function checkEvidenceRef(ref, evidenceLookup, unitId, errors, warnings) {
  if (ref === null || typeof ref !== 'object') {
    errors.push({ code: 'LINGUISTICS_ANNOTATION_INVALID', unit_id: unitId, message: 'evidence_refs 的每一项必须是对象' })
    return
  }
  if (!text(ref.book_id)) {
    errors.push({ code: 'LINGUISTICS_EVIDENCE_NOT_FOUND', unit_id: unitId, message: '证据缺少 book_id' })
    return
  }
  if (!text(ref.chapter_id)) {
    errors.push({ code: 'LINGUISTICS_EVIDENCE_NOT_FOUND', unit_id: unitId, message: '证据缺少 chapter_id' })
    return
  }
  const hasPage = ref.pdf_page !== null && ref.pdf_page !== undefined && ref.pdf_page !== ''
  const hasSnippet = text(ref.anchor_snippet)
  if (!hasPage && !hasSnippet) {
    errors.push({
      code: 'LINGUISTICS_EVIDENCE_NOT_FOUND',
      unit_id: unitId,
      message: `证据 ${ref.book_id}/${ref.chapter_id} 既没有 pdf_page 也没有 anchor_snippet，无法回查`,
    })
    return
  }
  if (typeof evidenceLookup !== 'function') return
  let outcome
  try {
    outcome = evidenceLookup(ref)
  } catch (error) {
    warnings.push({ code: 'LINGUISTICS_EVIDENCE_NOT_FOUND', unit_id: unitId, message: `证据核对时出错：${String(error?.message ?? error).slice(0, 120)}` })
    return
  }
  const status = typeof outcome === 'string' ? outcome : outcome?.status
  const detail = typeof outcome === 'object' && outcome !== null ? outcome.detail : undefined
  if (status === 'book_missing' || status === 'chapter_missing') {
    errors.push({
      code: 'LINGUISTICS_EVIDENCE_NOT_FOUND',
      unit_id: unitId,
      message: `证据指向不存在的来源：${ref.book_id}/${ref.chapter_id}${detail === undefined ? '' : `（${detail}）`}`,
    })
  } else if (status === 'not_available' || status === 'unverified') {
    warnings.push({
      code: 'LINGUISTICS_EVIDENCE_UNVERIFIED',
      unit_id: unitId,
      message: `证据 ${ref.book_id}/${ref.chapter_id} 本次无法回查${detail === undefined ? '' : `：${detail}`}；不得因此写成已支持`,
    })
  }
}

/** One required-enum check. */
function checkEnum(value, allowed, field, unitId, errors) {
  if (!text(value)) {
    errors.push({ code: 'LINGUISTICS_ANNOTATION_INVALID', unit_id: unitId, message: `缺少必填枚举字段：${field}` })
    return
  }
  if (!allowed.includes(value)) {
    errors.push({
      code: 'LINGUISTICS_ANNOTATION_INVALID',
      unit_id: unitId,
      message: `${field} 不在允许集合内：${value}（允许：${allowed.join(', ')}）`,
    })
  }
}

/**
 * Validate parsed annotations.
 *
 * @param {object} input
 * @param {object} [input.parsed] result of `parseLinguisticAnnotations`.
 * @param {object} [input.annotations] annotations object (when already parsed).
 * @param {Function} [input.evidenceLookup] `(ref) => {status,detail}`; statuses:
 *   `card_evidence` | `knowledge_base` | `book_missing` | `chapter_missing` |
 *   `not_available`.
 * @param {boolean} [input.requireAlternativeAnalysis] from the active strategy.
 * @returns {{ok: boolean, present: boolean, errors: object[], warnings: object[], units: object[], counts: object}}
 */
export function validateLinguisticAnnotations(input = {}) {
  const parsed = input.parsed ?? (
    input.annotations === undefined || input.annotations === null
      ? { present: false, annotations: null, units: [], problems: [], warnings: [] }
      : {
          present: true,
          annotations: input.annotations,
          units: Array.isArray(input.annotations.units)
            ? input.annotations.units.map(unit => normalizeLinguisticUnit(unit))
            : [],
          problems: [],
          warnings: [],
        }
  )
  const errors = []
  const warnings = []
  if (parsed.present !== true) {
    return { ok: true, present: false, errors, warnings, units: [], counts: { units: 0, mechanisms: {} } }
  }
  for (const problem of parsed.problems ?? []) errors.push(problem)
  for (const warning of parsed.warnings ?? []) warnings.push(warning)
  const annotations = parsed.annotations ?? {}
  const units = Array.isArray(parsed.units)
    ? parsed.units
    : Array.isArray(annotations.units) ? annotations.units.map(unit => normalizeLinguisticUnit(unit)) : []
  if (units.length === 0) {
    errors.push({ code: 'LINGUISTICS_ANNOTATION_INVALID', message: '语言学注释没有任何 units：空区块应删除，而不是留在卡里' })
  }
  for (const key of Object.keys(annotations)) {
    if (!TOP_LEVEL_KEYS.has(key)) {
      warnings.push({ code: 'LINGUISTICS_ANNOTATION_UNKNOWN_FIELD', message: `注释含未知顶层字段 ${key}：已保留，不参与校验` })
    }
  }
  const requireAlternative = input.requireAlternativeAnalysis === true
  const mechanisms = {}

  for (const unit of units) {
    const unitId = unit.unit_id ?? '(no-id)'
    const mechanism = unit.mechanism ?? 'undetermined'
    mechanisms[mechanism] = (mechanisms[mechanism] ?? 0) + 1
    checkEnum(unit.unit_type, UNIT_TYPES, 'unit_type', unitId, errors)
    checkEnum(mechanism, MECHANISMS, 'mechanism', unitId, errors)
    checkEnum(unit.knowledge_kind, KNOWLEDGE_KINDS, 'knowledge_kind', unitId, errors)
    checkEnum(unit.support_status, SUPPORT_STATUSES, 'support_status', unitId, errors)
    checkEnum(unit.confidence_label, CONFIDENCE_LABELS, 'confidence_label', unitId, errors)
    checkEnum(unit.analysis_origin, ANALYSIS_ORIGINS, 'analysis_origin', unitId, errors)
    if (!text(unit.expression)) {
      errors.push({ code: 'LINGUISTICS_ANNOTATION_INVALID', unit_id: unitId, message: '单元缺少 expression：必须保存原始语言表达' })
    }
    if (!Array.isArray(unit.evidence_refs)) {
      errors.push({ code: 'LINGUISTICS_ANNOTATION_INVALID', unit_id: unitId, message: 'evidence_refs 必须是数组' })
    } else if (unit.evidence_refs.length === 0) {
      if (unit.support_status === 'supported') {
        errors.push({
          code: 'LINGUISTICS_EVIDENCE_NOT_FOUND',
          unit_id: unitId,
          message: 'support_status=supported 但没有任何 evidence_refs：不得把无证据分析标为已支持',
        })
      } else if (mechanism === 'metaphor') {
        warnings.push({
          code: 'LINGUISTICS_EVIDENCE_NOT_FOUND',
          unit_id: unitId,
          message: '隐喻单元没有证据：只允许保持 hypothesized / undetermined',
        })
      }
    } else {
      for (const ref of unit.evidence_refs) checkEvidenceRef(ref, input.evidenceLookup, unitId, errors, warnings)
    }

    if (mechanism === 'metaphor') {
      if (!text(unit.source_domain)) {
        errors.push({ code: 'LINGUISTICS_ANNOTATION_INVALID', unit_id: unitId, message: '隐喻必须给 source_domain（源域）' })
      }
      if (!text(unit.target_domain)) {
        errors.push({ code: 'LINGUISTICS_ANNOTATION_INVALID', unit_id: unitId, message: '隐喻必须给 target_domain（目标域）' })
      }
      if (!Array.isArray(unit.mapping_pairs) || unit.mapping_pairs.length === 0) {
        errors.push({
          code: 'LINGUISTICS_ANNOTATION_INVALID',
          unit_id: unitId,
          message: '隐喻必须给至少一组 mapping_pairs（源域元素 → 目标域元素），不能只写「二者相似」',
        })
      } else {
        unit.mapping_pairs.forEach((pair, index) => {
          if (pair === null || typeof pair !== 'object') {
            errors.push({ code: 'LINGUISTICS_ANNOTATION_INVALID', unit_id: unitId, message: `mapping_pairs[${index}] 不是对象` })
            return
          }
          if (!text(pair.source_element) || !text(pair.target_element)) {
            errors.push({
              code: 'LINGUISTICS_ANNOTATION_INVALID',
              unit_id: unitId,
              message: `mapping_pairs[${index}] 必须同时给出 source_element 与 target_element`,
            })
          }
        })
      }
      const evidenceCount = Array.isArray(unit.evidence_refs) ? unit.evidence_refs.length : 0
      if (evidenceCount === 0 && unit.support_status !== 'hypothesized' && unit.support_status !== 'undetermined') {
        warnings.push({
          code: 'LINGUISTICS_EVIDENCE_NOT_FOUND',
          unit_id: unitId,
          message: '隐喻缺乏证据但支持状态不是 hypothesized/undetermined：发布前需降级或补证据',
        })
      }
      if (requireAlternative && (!Array.isArray(unit.alternative_analyses) || unit.alternative_analyses.length === 0)) {
        errors.push({
          code: 'LINGUISTICS_ANNOTATION_INVALID',
          unit_id: unitId,
          message: '当前生效策略要求隐喻给至少一项 alternative_analyses（替代解释）',
        })
      }
    }

    // A mapping-typed unit cannot claim to be literal; this is a coherence warning,
    // not a hard failure (the two fields may legitimately be set by different steps).
    if (unit.unit_type === 'metaphor_mapping' && mechanism !== 'metaphor' && mechanism !== 'undetermined') {
      warnings.push({
        code: 'LINGUISTICS_ANNOTATION_INCONSISTENT',
        unit_id: unitId,
        message: `unit_type=metaphor_mapping 但 mechanism=${mechanism}：请核对是否把转喻/惯用表达误标为隐喻`,
      })
    }
  }

  return {
    ok: errors.length === 0,
    present: true,
    errors,
    warnings,
    units,
    counts: { units: units.length, mechanisms },
  }
}

/** Format validation problems into single-line card errors. */
export function annotationErrorLines(result) {
  return (result?.errors ?? []).map(problem => `语言学注释：${problem.message}${problem.unit_id ? `（${problem.unit_id}）` : ''}`)
}

/** Format validation warnings into single-line card warnings. */
export function annotationWarningLines(result) {
  return (result?.warnings ?? []).map(warning => `语言学注释：${warning.message}${warning.unit_id ? `（${warning.unit_id}）` : ''}`)
}
