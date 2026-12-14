/**
 * Phase 2 checks: the validator distinguishes literal / metaphor / metonymy /
 * undetermined, and refuses "supported" without evidence.
 *
 *   node test/linguistics-phenomena-check.mjs
 */

import { validateLinguisticAnnotations } from '../lib/linguistics/validate.js'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

const EVIDENCE = { book_id: 'bk_p', chapter_id: 'bk_p_ch1', pdf_page: 4, anchor_snippet: '陷入思想的深渊' }

function validate(units, extra = {}) {
  return validateLinguisticAnnotations({
    annotations: { schema_version: 'hkb-linguistics-annotation/v1', created_by: 'agent', units },
    evidenceLookup: ref => (ref.book_id === 'bk_p' ? { status: 'card_evidence' } : { status: 'book_missing' }),
    ...extra,
  })
}

function unit(extra = {}) {
  return {
    unit_type: 'expression',
    analysis_origin: 'agent_analysis',
    expression: '思想的深渊',
    mechanism: 'undetermined',
    knowledge_kind: 'HYPOTHESIS',
    support_status: 'undetermined',
    confidence_label: 'low',
    evidence_refs: [EVIDENCE],
    ...extra,
  }
}

function codes(result) {
  return result.errors.map(error => error.code).join(',')
}

// 1. Literal / metonymy / undetermined do not require source or target domains.
check('literal without domains passes', validate([unit({ mechanism: 'literal' })]).ok === true)
check('metonymy without domains passes', validate([unit({ mechanism: 'metonymy', unit_type: 'metonymy_mapping' })]).ok === true)
check('undetermined without domains passes', validate([unit()]).ok === true)

// 2. Mapped metaphor needs both domains, a mapping pair and evidence.
const complete = unit({
  mechanism: 'metaphor',
  source_domain: '空间深度',
  target_domain: '思维困境',
  mapping_pairs: [{ source_element: '深度', target_element: '困境程度' }],
  support_status: 'supported',
})
check('complete metaphor with evidence is supported', validate([complete]).ok === true)
const noDomains = validate([{ ...complete, source_domain: '', target_domain: '' }])
check('metaphor without domains is refused', noDomains.ok === false && noDomains.errors.some(error => String(error.message).includes('source_domain')))
const noPairs = validate([{ ...complete, mapping_pairs: [] }])
check('metaphor without mapping pairs is refused', noPairs.ok === false && noPairs.errors.some(error => String(error.message).includes('mapping_pairs')))
const emptyPair = validate([{ ...complete, mapping_pairs: [{ source_element: '', target_element: '' }] }])
check('an empty mapping pair is refused', emptyPair.ok === false)

// 3. "Supported" without evidence is an error; hypothesized without evidence is a warning.
const supportedNoEvidence = validate([{ ...complete, evidence_refs: [] }])
check('supported without evidence is refused', supportedNoEvidence.ok === false && supportedNoEvidence.errors.some(error => error.code === 'LINGUISTICS_EVIDENCE_NOT_FOUND'))
const hypothesizedNoEvidence = validate([{ ...complete, support_status: 'hypothesized', evidence_refs: [] }])
check('hypothesized without evidence is allowed with a warning', hypothesizedNoEvidence.ok === true && hypothesizedNoEvidence.warnings.some(warning => String(warning.message).includes('hypothesized')))

// 4. Evidence must resolve to a real source.
const ghost = validate([{ ...complete, evidence_refs: [{ book_id: 'bk_missing', chapter_id: 'bk_p_ch1', pdf_page: 1 }] }])
check('evidence pointing at a missing book is refused', ghost.ok === false && ghost.errors.some(error => String(error.message).includes('不存在的来源')))

// 5. Closed enums are enforced, and missing provenance is not guessed.
check('unknown mechanism is refused', validate([unit({ mechanism: 'simile' })]).ok === false)
check('unknown knowledge_kind is refused', validate([unit({ knowledge_kind: 'FACT' })]).ok === false)
check('missing analysis_origin is refused', validate([unit({ analysis_origin: undefined })]).ok === false)
check('empty expression is refused', validate([unit({ expression: '  ' })]).ok === false)
check('unknown top-level field only warns', validate([unit()], { annotations: { schema_version: 'hkb-linguistics-annotation/v1', created_by: 'agent', units: [unit()], extra: 1 } }).ok === true)

// 6. The active strategy can require alternative analyses.
const noAlternative = validate([complete], { requireAlternativeAnalysis: true })
check('strategy-required alternative analysis is enforced', noAlternative.ok === false && noAlternative.errors.some(error => String(error.message).includes('alternative_analyses')))
const withAlternative = validate([{ ...complete, alternative_analyses: ['也可能是惯用化表达'] }], { requireAlternativeAnalysis: true })
check('providing an alternative passes the stricter strategy', withAlternative.ok === true)

// 7. A mapping-typed unit with a non-metaphor mechanism only warns.
const incoherent = validate([{ ...complete, unit_type: 'metaphor_mapping', mechanism: 'literal' }])
check('mapping type with literal mechanism warns, does not fail', incoherent.ok === true && incoherent.warnings.some(warning => String(warning.message).includes('metaphor_mapping')))

// 8. Errors carry codes and unit ids for diagnosis.
check('errors carry structured codes and unit ids', noDomains.errors.every(error => typeof error.code === 'string') && noDomains.errors.some(error => error.unit_id === noDomains.units[0].unit_id))
check('mechanism counts are reported', validate([unit({ mechanism: 'literal' }), unit({ mechanism: 'metaphor', source_domain: 'a', target_domain: 'b', mapping_pairs: [{ source_element: 'a', target_element: 'b' }] })]).counts.mechanisms.metaphor === 1)

const failed = results.filter(entry => !entry.ok)
console.log(`\nLINGUISTICS-PHENOMENA ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
if (failed.length > 0) process.exitCode = 1
