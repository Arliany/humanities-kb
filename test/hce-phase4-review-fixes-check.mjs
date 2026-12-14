/**
 * Phase 4 independent source-review P4-01..P4-09 regressions.
 *
 *   node test/hce-phase4-review-fixes-check.mjs
 */

import fs from 'node:fs/promises'

import { createSuite, describeError } from './fixtures/hce-runner.mjs'
import { createPhase4Fixture } from './fixtures/phase4-fixture.mjs'
import { runPhase4, proposeTheoryProfiles, reviewPhase4Candidate } from '../lib/hce/phase4/orchestrator.js'
import { resolvePhase4Scope } from '../lib/hce/phase4/scope.js'
import { compareLensApplications } from '../lib/hce/phase4/lens-comparator.js'
import { readPhase4Candidates } from '../lib/hce/phase4/run-store.js'
import { layout } from '../lib/core/paths.js'

const { check, report } = createSuite('HCE-PHASE4-REVIEW-FIXES')

function chatWith(mutate, fallback) {
  return async (prompt, options) => {
    if (prompt.includes('Independent Lens Application')) {
      const data = JSON.parse(prompt.slice(prompt.lastIndexOf('<DATA>') + 6, prompt.lastIndexOf('</DATA>')).trim())
      if (mutate?.application !== undefined) return JSON.stringify(mutate.application(data))
    }
    if (prompt.includes('Theory Profile Prompt') && mutate?.theory !== undefined) return JSON.stringify({ candidates: [mutate.theory] })
    if (prompt.includes('Adversarial Review') && mutate?.review !== undefined) return JSON.stringify(mutate.review)
    if (fallback !== undefined) return fallback(prompt, options)
    return JSON.stringify({})
  }
}

function fullWorker(fixture) {
  return fixture.phase4Chat().chat
}

async function main() {
  const fixture = await createPhase4Fixture()
  try {
    // P4-01 / P4-02: completed applications and semantic conflict.
    const base = fixture.phase4Chat()
    const okRun = await runPhase4({ ...fixture.context, chat: base.chat }, fixture.phase4Request())
    const apps = okRun.candidates.applications
    check('P4-02 all applications completed before comparison', apps.length === 2 && apps.every(app => app.status === 'completed'), JSON.stringify(apps.map(app => app.status)))
    const comparison = await compareLensApplications(apps)
    check('P4-01 semantic comparator finds opposing conclusion', comparison.conclusion_differences.some(diff => diff.difference_type === 'opposing_conclusion' && diff.incompatible === true))
    check('P4-01 semantic comparator keeps premises/evidence comparison structure', Array.isArray(comparison.premise_differences) && Array.isArray(comparison.evidence_standard_differences))
    check('P4-01 no averaged consensus', !('consensus' in comparison) && comparison.method === 'structured-semantic/v2')
    check('P4-02 empty blind spots are valid (not missing)', apps.every(app => Array.isArray(app.known_blind_spots_triggered) && app.known_blind_spots_triggered.length === 0))

    // P4-02: one Lens without evidence blocks comparison, Bridge and Framework.
    const incompleteChat = chatWith({
      application: data => ({
        lens_ref: data.lens?.lens_ref,
        explanandum: '集体认同的形成', observations: ['材料'], salient_factors: ['符号'],
        interpretations: ['解释'], interpretation_claims: [{ target: '机制', stance: 'supports', statement: '结论', rationale: '理由' }],
        supporting_claim_refs: [], evidence_refs: [],
        excluded_or_unexplained_material: ['限制'], known_blind_spots_triggered: [],
        unresolved_questions: ['问题'], scope_and_confidence_notes: '范围',
      }),
    }, base.chat)
    const blocked = await runPhase4({ ...fixture.context, chat: incompleteChat }, fixture.phase4Request())
    check('P4-02 missing evidence marks application insufficient_evidence', blocked.candidates.applications.some(app => app.status === 'insufficient_evidence'))
    check('P4-02 incomplete application blocks comparison', blocked.candidates.comparison?.ok === false)
    check('P4-02 no Bridge/Framework after application gate failure', blocked.candidates.bridges.length === 0 && blocked.candidates.frameworks.length === 0)
    check('P4-02 run is failed, not silently completed', blocked.status === 'failed')

    // P4-03 strict review schema/status.
    const resolved = await resolvePhase4Scope(fixture.context, fixture.phase4Request())
    const theory = okRun.candidates.theories[0].object
    const emptyReview = await reviewPhase4Candidate({ ...fixture.context, chat: async () => '{}' }, 'theory', theory, resolved, {})
    check('P4-03 empty review object is failed', emptyReview.status === 'failed')
    const reviseReview = await reviewPhase4Candidate({ ...fixture.context, chat: async () => JSON.stringify({ verdict: 'revise', issues: [], counterexample_refs: [] }) }, 'theory', theory, resolved, {})
    check('P4-03 revise is needs_revision, not passed', reviseReview.status === 'needs_revision')
    const keepReview = await reviewPhase4Candidate({ ...fixture.context, chat: async () => JSON.stringify({ verdict: 'keep', issues: [], counterexample_refs: [] }) }, 'theory', theory, resolved, {})
    check('P4-03 valid keep is passed', keepReview.status === 'passed')
    const unknownReview = await reviewPhase4Candidate({ ...fixture.context, chat: async () => JSON.stringify({ verdict: 'maybe', issues: [] }) }, 'theory', theory, resolved, {})
    check('P4-03 unknown verdict is failed', unknownReview.status === 'failed')

    // P4-04 context gate: tiny context budget stops before model generation.
    const tiny = await runPhase4({ ...fixture.context, chat: base.chat }, fixture.phase4Request({ limits: { ...fixture.phase4Request().limits, max_context_chars: 20 } }))
    check('P4-04 context budget failure fails run without candidates', tiny.status === 'failed' && tiny.candidates.theories.length === 0 && tiny.candidates.frameworks.length === 0)

    // P4-05 ontological OR epistemological commitments.
    const theoryWith = (ontological, epistemological) => ({
      theory_key: `commit_${ontological.length}_${epistemological.length}`, theory_label: '承诺测试',
      central_problem: '问题', discipline_contexts: ['sociology'],
      ontological_commitments: ontological, epistemological_commitments: epistemological,
      explanatory_targets: ['对象'], methods_and_evidence_standards: ['文本'], scope_conditions: ['范围'],
      source_card_refs: [{ ref_type: 'knowledge_card', ref_id: fixture.cardId }],
    })
    for (const [label, ontological, epistemological, expectOk] of [
      ['ontological only', ['本体'], [], true],
      ['epistemological only', [], ['认识'], true],
      ['both', ['本体'], ['认识'], true],
      ['neither', [], [], false],
    ]) {
      const result = await proposeTheoryProfiles({ ...fixture.context, chat: chatWith({ theory: theoryWith(ontological, epistemological) }) }, fixture.phase4Request())
      const validation = result.candidates.theories[0]?.validation
      check(`P4-05 theory ${label}`, (validation?.ok === true) === expectOk, JSON.stringify(validation?.errors).slice(0, 200))
    }

    // P4-07 raw model output and builder errors are retained.
    const brokenTheory = { theory_key: 'broken', theory_label: '缺字段', central_problem: '问题', discipline_contexts: ['sociology'], ontological_commitments: ['本体'], epistemological_commitments: [], explanatory_targets: [], methods_and_evidence_standards: [], scope_conditions: [], source_card_refs: [{ ref_type: 'knowledge_card', ref_id: fixture.cardId }] }
    const brokenRun = await proposeTheoryProfiles({ ...fixture.context, chat: chatWith({ theory: brokenTheory }) }, fixture.phase4Request())
    const records = await readPhase4Candidates(fixture.root, brokenRun.run_id, 'theory')
    const record = records.find(entry => entry.object?.object_id === brokenRun.candidates.theories[0]?.object.object_id)
    check('P4-07 builder errors and raw output are audited', record?.raw !== undefined && (record?.builder_errors ?? []).length > 0, JSON.stringify(record?.builder_errors)?.slice(0, 200))

    // P4-09 max_applications is enforced, not silently ignored.
    const limited = await runPhase4({ ...fixture.context, chat: base.chat }, fixture.phase4Request({ limits: { ...fixture.phase4Request().limits, max_applications: 1 } }))
    check('P4-09 max_applications overflow fails explicitly', limited.status === 'failed' && limited.errors.some(error => error.code === 'P4_LIMIT_EXCEEDED'))
  } finally {
    await fixture.close()
  }
}

await main()
  .catch(error => check('P4 review suite completed', false, describeError(error)))
  .finally(() => report())
