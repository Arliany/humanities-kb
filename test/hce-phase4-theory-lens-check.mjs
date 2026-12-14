/**
 * Phase 4 Theory / Lens generation and operational completeness.
 *
 *   node test/hce-phase4-theory-lens-check.mjs
 */

import { createSuite, describeError } from './fixtures/hce-runner.mjs'
import { createPhase4Fixture } from './fixtures/phase4-fixture.mjs'
import { proposeCognitiveLenses } from '../lib/hce/phase4/orchestrator.js'
import { listHceObjects } from '../lib/hce/store.js'

const { check, report } = createSuite('HCE-PHASE4-THEORY-LENS')

async function main() {
  const fixture = await createPhase4Fixture()
  try {
    const model = fixture.phase4Chat()
    const result = await proposeCognitiveLenses({ ...fixture.context, chat: model.chat }, fixture.phase4Request())
    check('theory and lens run completes', result.ok === true, JSON.stringify(result.errors).slice(0, 300))
    check('one theory candidate is produced', result.candidates.theories.length === 1)
    check('two lens candidates are produced', result.candidates.lenses.length === 2)
    check('theory validation passes', result.candidates.theories[0].validation.checks.layer1.ok === true)
    check('lenses validate operational fields', result.candidates.lenses.every(entry => entry.validation.ok === true))
    check('dry run writes no theory', (await listHceObjects(fixture.root, 'theory')).length === 0)
    check('dry run writes no lens', (await listHceObjects(fixture.root, 'lens')).length === 1) // fixture's own lens

    // A lens without analysis_procedure is refused.
    const base = fixture.phase4Chat()
    const brokenChat = async (prompt, options) => {
      if (prompt.includes('Cognitive Lens Prompt')) {
        const data = JSON.parse(prompt.slice(prompt.lastIndexOf('<DATA>') + 6, prompt.lastIndexOf('</DATA>')).trim())
        return JSON.stringify({ candidates: [{
          lens_key: 'broken_lens', lens_name: '缺程序视角', lens_kind: 'disciplinary_method',
          theory_refs: (data.theories ?? []).map(theory => theory.ref),
          ontological_assumptions: ['x'], epistemological_assumptions: ['y'], value_assumptions: [],
          typical_questions: ['问题'], attention_targets: ['材料'], analysis_procedure: [],
          interpretation_rules: ['规则'], admissible_evidence: ['文本'], forbidden_inferences: ['相似不等于影响'],
          known_blind_spots: ['盲点'], scope_and_limits: '范围', source_refs: [], unresolved_fields: [],
        }] })
      }
      return base.chat(prompt, options)
    }
    const broken = await proposeCognitiveLenses({ ...fixture.context, chat: brokenChat }, fixture.phase4Request())
    check('lens without analysis_procedure is blocked', broken.candidates.lenses[0].validation.ok === false && broken.candidates.lenses[0].validation.errors.some(error => error.code === 'P4_LENS_INCOMPLETE'))

    // Theory without required commitments is refused.
    const theoryChat = async (prompt, options) => {
      if (prompt.includes('Theory Profile Prompt')) {
        return JSON.stringify({ candidates: [{
          theory_key: 'broken_theory', theory_label: '缺前提理论', central_problem: '问题',
          discipline_contexts: ['sociology'], ontological_commitments: [], epistemological_commitments: [],
          explanatory_targets: [], methods_and_evidence_standards: [], scope_conditions: [],
          source_card_refs: [{ ref_type: 'knowledge_card', ref_id: fixture.cardId }],
        }] })
      }
      return base.chat(prompt, options)
    }
    const brokenTheory = await proposeCognitiveLenses({ ...fixture.context, chat: theoryChat }, fixture.phase4Request())
    check('incomplete theory is blocked', brokenTheory.candidates.theories[0].validation.ok === false && brokenTheory.candidates.theories[0].validation.errors.some(error => error.code === 'P4_THEORY_INCOMPLETE'))
  } finally {
    await fixture.close()
  }
}

await main()
  .catch(error => check('theory/lens suite completed', false, describeError(error)))
  .finally(() => report())
