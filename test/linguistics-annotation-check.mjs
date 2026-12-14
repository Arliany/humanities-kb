/**
 * Phase 2 checks: the versioned annotation parser is total (never throws), keeps
 * unknown fields, derives stable ids, and reports version/JSON problems.
 *
 *   node test/linguistics-annotation-check.mjs
 */

import {
  ANNOTATION_SCHEMA_VERSION,
  MARKER_BEGIN,
  MARKER_END,
  deriveUnitId,
  parseLinguisticAnnotations,
  serializeAnnotationBlock,
  upsertAnnotationSection,
} from '../lib/linguistics/annotation.js'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

const EVIDENCE = { book_id: 'bk_a', chapter_id: 'bk_a_ch1', pdf_page: 3, printed_page: null, anchor_snippet: '陷入思想的深渊' }

function block(units, schemaVersion = ANNOTATION_SCHEMA_VERSION) {
  return `${MARKER_BEGIN}\n\`\`\`json\n${JSON.stringify({ schema_version: schemaVersion, created_by: 'agent', units }, null, 2)}\n\`\`\`\n${MARKER_END}`
}

function unit(extra = {}) {
  return {
    unit_type: 'expression',
    analysis_origin: 'agent_analysis',
    expression: '思想的深渊',
    mechanism: 'metaphor',
    source_domain: '空间深度',
    target_domain: '思维困境',
    mapping_pairs: [{ source_element: '深度', target_element: '困境程度' }],
    knowledge_kind: 'HYPOTHESIS',
    support_status: 'hypothesized',
    confidence_label: 'low',
    evidence_refs: [EVIDENCE],
    ...extra,
  }
}

function main() {
  // ---- 1. No marker: zero-cost empty result ---------------------------
  const none = parseLinguisticAnnotations('## 核心问题\n本章讨论语言符号。')
  check('a body without a block is not present', none.present === false && none.units.length === 0 && none.problems.length === 0)

  // ---- 2. Valid block parses with stable ids -------------------------
  const one = parseLinguisticAnnotations(`## 语言学分析\n\n${block([unit()])}`)
  check('valid block parses', one.present === true && one.annotations?.schema_version === ANNOTATION_SCHEMA_VERSION && one.units.length === 1)
  check('missing unit id is derived', /^la_[a-f0-9]{16}$/.test(one.units[0].unit_id), one.units[0].unit_id)
  const expectedId = deriveUnitId({
    book_id: EVIDENCE.book_id,
    chapter_id: EVIDENCE.chapter_id,
    unit_type: 'expression',
    expression: '思想的深渊',
    anchor_snippet: EVIDENCE.anchor_snippet,
  })
  check('unit id is deterministic', one.units[0].unit_id === expectedId, `${one.units[0].unit_id} vs ${expectedId}`)
  check('same input gives the same id', parseLinguisticAnnotations(block([unit()])).units[0].unit_id === one.units[0].unit_id)

  // ---- 3. Unknown fields survive -------------------------------------
  const custom = parseLinguisticAnnotations(block([unit({ custom_field: 'keep-me', taxonomy: { level: 2 } })]))
  check('unknown unit fields are preserved', custom.units[0].custom_field === 'keep-me' && custom.units[0].taxonomy?.level === 2)
  check('unknown fields are not silently dropped by serialization', serializeAnnotationBlock(custom.annotations).includes('keep-me'))
  const topLevel = parseLinguisticAnnotations(`<!-- hkb-linguistics:begin -->\n{"schema_version":"${ANNOTATION_SCHEMA_VERSION}","created_by":"agent","generated_at":"2026-01-01","units":[${JSON.stringify(unit())}]}\n<!-- hkb-linguistics:end -->`)
  check('unknown top-level fields survive serialization', serializeAnnotationBlock(topLevel.annotations).includes('generated_at'))

  // ---- 4. Defaults are honest ----------------------------------------
  const defaults = parseLinguisticAnnotations(block([{
    unit_type: 'sense',
    analysis_origin: 'agent_hypothesis',
    expression: '深渊',
    knowledge_kind: 'HYPOTHESIS',
    evidence_refs: [EVIDENCE],
  }]))
  check('missing mechanism defaults to undetermined', defaults.units[0].mechanism === 'undetermined')
  check('missing support status defaults to undetermined', defaults.units[0].support_status === 'undetermined')
  check('missing confidence defaults to low', defaults.units[0].confidence_label === 'low')
  check('missing arrays become empty arrays', Array.isArray(defaults.units[0].alternative_analyses) && defaults.units[0].alternative_analyses.length === 0)

  // ---- 5. Broken JSON never throws and preserves the raw block -------
  const broken = parseLinguisticAnnotations(`${MARKER_BEGIN}\n{"schema_version":"${ANNOTATION_SCHEMA_VERSION}","units":[}\n${MARKER_END}`)
  check('broken JSON reports a problem instead of throwing', broken.present === true && broken.problems.some(problem => problem.code === 'LINGUISTICS_ANNOTATION_INVALID'))
  check('broken JSON keeps the raw text', typeof broken.raw === 'string' && broken.raw.includes('"units":['))
  const unterminated = parseLinguisticAnnotations(`${MARKER_BEGIN}\n{"units":[]}`)
  check('unterminated block reports a problem', unterminated.problems.some(problem => String(problem.message).includes('结束标记')))

  // ---- 6. Unknown version warns but still parses ---------------------
  const future = parseLinguisticAnnotations(block([unit()], 'hkb-linguistics-annotation/v9'))
  check('unknown version is a warning, not a parse failure', future.units.length === 1 && future.warnings.some(warning => warning.code === 'LINGUISTICS_SCHEMA_VERSION_UNSUPPORTED'))
  const missingVersion = parseLinguisticAnnotations(`${MARKER_BEGIN}\n{"units":[]}\n${MARKER_END}`)
  check('missing version is reported', missingVersion.warnings.some(warning => warning.code === 'LINGUISTICS_SCHEMA_VERSION_MISSING'))

  // ---- 7. Multiple blocks / duplicate ids are diagnosed ---------------
  const twice = parseLinguisticAnnotations(`${block([unit()])}\n\n${block([unit()])}`)
  check('a second block is diagnosed and ignored', twice.warnings.some(warning => warning.code === 'LINGUISTICS_ANNOTATION_MULTIPLE_BLOCKS') && twice.units.length === 1)
  const duplicated = parseLinguisticAnnotations(block([unit({ unit_id: 'la_fixed' }), unit({ unit_id: 'la_fixed' })]))
  check('duplicate explicit unit ids are reported', duplicated.problems.some(problem => String(problem.message).includes('重复的 unit_id')))

  // ---- 8. Section upsert replaces instead of appending twice ---------
  const first = upsertAnnotationSection('## 核心问题\n正文。', { schema_version: ANNOTATION_SCHEMA_VERSION, units: [unit()] })
  const replaced = upsertAnnotationSection(first, { schema_version: ANNOTATION_SCHEMA_VERSION, units: [unit({ expression: '走出迷雾' })] })
  check('re-learning replaces the section instead of duplicating it', (replaced.match(/hkb-linguistics:begin/g) ?? []).length === 1)
  check('the replacement wins', parseLinguisticAnnotations(replaced).units[0].expression === '走出迷雾')
  check('the rest of the body is kept', replaced.includes('## 核心问题'))
}

main()
const failed = results.filter(entry => !entry.ok)
console.log(`\nLINGUISTICS-ANNOTATION ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
if (failed.length > 0) process.exitCode = 1
