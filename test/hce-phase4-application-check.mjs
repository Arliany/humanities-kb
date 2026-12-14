/**
 * Phase 4 independent lens application and comparison fairness.
 *
 *   node test/hce-phase4-application-check.mjs
 */

import { createSuite, describeError } from './fixtures/hce-runner.mjs'
import { createPhase4Fixture } from './fixtures/phase4-fixture.mjs'
import { runPhase4 } from '../lib/hce/phase4/orchestrator.js'
import { compareLensApplications } from '../lib/hce/phase4/lens-comparator.js'

const { check, report } = createSuite('HCE-PHASE4-APPLICATION')

async function main() {
  const fixture = await createPhase4Fixture()
  try {
    const model = fixture.phase4Chat()
    const result = await runPhase4({ ...fixture.context, chat: model.chat }, fixture.phase4Request())
    check('full dry-run produces two applications', result.candidates.applications.length === 2)
    const applicationPrompts = model.calls.filter(call => call.prompt.includes('Independent Lens Application'))
    check('each lens is applied in its own model call', applicationPrompts.length === 2)
    const symbolic = applicationPrompts.find(call => call.prompt.includes('符号边界视角'))
    check('a lens application cannot see another lens result', symbolic !== undefined && !symbolic.prompt.includes('制度条件视角'))
    check('applications record lens version', result.candidates.applications.every(application => typeof application.lens_version === 'string'))
    const comparison = result.candidates.comparison
    check('comparison preserves shared observations', Array.isArray(comparison.shared_observations))
    check('comparison keeps semantic conclusion difference', comparison.conclusion_differences.length >= 1 && comparison.conclusion_differences.some(diff => diff.difference_type === 'opposing_conclusion'))
    check('comparison references original applications', comparison.source_applications.length === 2)
    check('comparison does not average into consensus', !('consensus' in comparison) && comparison.method === 'structured-semantic/v2')

    const mismatched = await compareLensApplications([
      { ...result.candidates.applications[0], coverage: { scope_books_included: ['bk_a'] } },
      { ...result.candidates.applications[1], coverage: { scope_books_included: ['bk_b'] } },
    ])
    check('different material scopes are flagged as incomparable', mismatched.ok === false && mismatched.errors.some(error => error.code === 'P4_COMPARISON_UNFAIR'))
  } finally {
    await fixture.close()
  }
}

await main()
  .catch(error => check('application suite completed', false, describeError(error)))
  .finally(() => report())
