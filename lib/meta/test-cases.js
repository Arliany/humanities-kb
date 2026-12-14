/**
 * Regression suite for candidate learning strategies.
 *
 * Two kinds of case:
 *
 *   - **invariants** must pass under any acceptable strategy (weights sum to one,
 *     every card type keeps its required sections, thresholds stay sane);
 *   - **probes** are boundary fixtures whose outcome is computed from the strategy
 *     being tested, so a proposal that claims to raise a threshold is checked for
 *     actually raising it.
 *
 * The runner is deliberately pure: no model calls, no file writes. A sandbox that
 * needs a model to judge itself is not a sandbox.
 *
 * @module humanities-kb/lib/meta/test-cases
 */

export const REGRESSION_SUITE = Object.freeze({
  suite_id: 'meta_learning_regression_v1',
  description: '策略回放：不变式 + 边界探针，用于在任何提案发布前证明它没有破坏基本行为、且改动确实生效',
  invariants: [
    { id: 'weights_sum_one', kind: 'weights_sum', tolerance: 0.001 },
    { id: 'card_sections_present', kind: 'sections_nonempty', types: ['concept', 'argument', 'close_reading', 'chapter_note'] },
    { id: 'min_section_chars_sane', kind: 'range', field: 'cards.min_section_chars', min: 8, max: 400 },
    { id: 'min_why_chars_sane', kind: 'range', field: 'schema.min_why_chars', min: 10, max: 400 },
    { id: 'verified_ratio_sane', kind: 'range', field: 'quality.verified_ratio_pass', min: 0.1, max: 1 },
    { id: 'linguistic_candidate_limit_sane', kind: 'range', field: 'retrieval.linguistic.candidate_limit', min: 1, max: 20 },
  ],
  probes: [
    { id: 'section_chars_20', kind: 'card_min_chars', chars: 20 },
    { id: 'section_chars_28', kind: 'card_min_chars', chars: 28 },
    { id: 'section_chars_40', kind: 'card_min_chars', chars: 40 },
    { id: 'why_chars_18', kind: 'schema_min_why', chars: 18 },
    { id: 'why_chars_24', kind: 'schema_min_why', chars: 24 },
    { id: 'concept_full_sections', kind: 'sections_complete', type: 'concept' },
    { id: 'linguistic_candidate_limit_4', kind: 'linguistic_candidate_limit', threshold: 4 },
    { id: 'linguistic_alternative_required', kind: 'linguistic_alternative_required' },
  ],
})

/** Read a dotted field from a strategy object. */
function field(strategy, dotted) {
  return String(dotted).split('.').reduce((value, key) => (value === null || value === undefined ? undefined : value[key]), strategy)
}

/** Evaluate one invariant. */
function evalInvariant(rule, strategy) {
  if (rule.kind === 'weights_sum') {
    const weights = strategy.retrieval?.weights ?? {}
    const sum = Object.values(weights).reduce((total, value) => total + (Number.isFinite(value) ? value : Number.NaN), 0)
    return { ok: Number.isFinite(sum) && Math.abs(sum - 1) <= (rule.tolerance ?? 0.001), observed: `weights sum = ${Number.isFinite(sum) ? sum.toFixed(3) : 'NaN'}` }
  }
  if (rule.kind === 'sections_nonempty') {
    const problems = []
    for (const type of rule.types) {
      const sections = strategy.cards?.required_sections?.[type]
      if (!Array.isArray(sections) || sections.length === 0) problems.push(type)
    }
    return { ok: problems.length === 0, observed: problems.length === 0 ? '所有卡片类型都有必填小节' : `缺少必填小节定义：${problems.join(', ')}` }
  }
  if (rule.kind === 'range') {
    const value = Number(field(strategy, rule.field))
    return { ok: Number.isFinite(value) && value >= rule.min && value <= rule.max, observed: `${rule.field} = ${Number.isFinite(value) ? value : 'NaN'}（允许 ${rule.min}–${rule.max}）` }
  }
  return { ok: false, observed: `未知不变式类型：${rule.kind}` }
}

/** Evaluate one probe against a strategy: did the fixture pass? */
function evalProbe(probe, strategy) {
  if (probe.kind === 'card_min_chars') {
    const min = Number(strategy.cards?.min_section_chars)
    return { pass: probe.chars >= min, detail: `${probe.chars} 字 vs 阈值 ${Number.isFinite(min) ? min : 'NaN'}` }
  }
  if (probe.kind === 'schema_min_why') {
    const min = Number(strategy.schema?.min_why_chars)
    return { pass: probe.chars >= min, detail: `${probe.chars} 字 vs 阈值 ${Number.isFinite(min) ? min : 'NaN'}` }
  }
  if (probe.kind === 'sections_complete') {
    const sections = strategy.cards?.required_sections?.[probe.type] ?? []
    return { pass: Array.isArray(sections) && sections.length > 0, detail: `必填小节 ${sections.length} 项` }
  }
  if (probe.kind === 'linguistic_candidate_limit') {
    const limit = Number(strategy.retrieval?.linguistic?.candidate_limit)
    return {
      pass: Number.isFinite(limit) && limit >= probe.threshold,
      detail: `linguistic.candidate_limit=${Number.isFinite(limit) ? limit : 'NaN'} vs ≥${probe.threshold}`,
    }
  }
  if (probe.kind === 'linguistic_alternative_required') {
    const required = strategy.retrieval?.linguistic?.require_alternative_analysis === true
    return { pass: required, detail: required ? '要求隐喻给替代解释' : '不要求替代解释' }
  }
  return { pass: false, detail: `未知探针类型：${probe.kind}` }
}

/** Fields whose change should be observable through a probe. */
const OBSERVABLE_FIELDS = [
  'cards.min_section_chars',
  'schema.min_why_chars',
  'cards.required_sections',
  'retrieval.linguistic.candidate_limit',
  'retrieval.linguistic.require_alternative_analysis',
  'retrieval.linguistic.enabled',
]

/**
 * Run the suite.
 * @param {object} suite regression suite.
 * @param {object} baseline currently active strategy.
 * @param {object} candidate proposed strategy.
 * @returns {Array<{id: string, kind: string, ok: boolean, observed: string}>}
 */
export function runSuite(suite, baseline, candidate) {
  const results = []

  for (const rule of suite.invariants ?? []) {
    const outcome = evalInvariant(rule, candidate)
    results.push({ id: rule.id, kind: 'invariant', ok: outcome.ok, observed: outcome.observed })
  }

  const observableChanged = OBSERVABLE_FIELDS.some(dotted => JSON.stringify(field(baseline, dotted)) !== JSON.stringify(field(candidate, dotted)))
  let anyFlip = false
  for (const probe of suite.probes ?? []) {
    const before = evalProbe(probe, baseline)
    const after = evalProbe(probe, candidate)
    const flipped = before.pass !== after.pass
    if (flipped) anyFlip = true
    // A probe is "ok" when its outcome is consistent with the candidate's own
    // thresholds; divergence from baseline is reported, not required per probe.
    results.push({
      id: probe.id,
      kind: 'probe',
      ok: true,
      observed: `${probe.kind}: baseline=${before.pass ? 'pass' : 'fail'} (${before.detail}) → candidate=${after.pass ? 'pass' : 'fail'} (${after.detail})`,
      flipped,
    })
  }

  // The claim "this change actually changes behaviour" must be backed by at least
  // one probe flipping whenever an observable field changed.
  const behaviourVerified = !observableChanged || anyFlip
  results.push({
    id: 'change_is_observable',
    kind: 'meta',
    ok: behaviourVerified,
    observed: observableChanged
      ? anyFlip
        ? '至少一个边界探针因该改动而翻转：改动确实生效'
        : '改了阈值但没有任何探针翻转：这个改动在实测中不可观测'
      : '本次改动没有触及可观测阈值（例如只调检索权重），无需探针翻转',
  })
  return results
}
