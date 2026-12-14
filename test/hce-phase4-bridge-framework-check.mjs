/**
 * Phase 4 Bridge validity and Framework integration.
 *
 *   node test/hce-phase4-bridge-framework-check.mjs
 */

import { createSuite, describeError } from './fixtures/hce-runner.mjs'
import { createPhase4Fixture } from './fixtures/phase4-fixture.mjs'
import { runPhase4 } from '../lib/hce/phase4/orchestrator.js'
import { listHceObjects } from '../lib/hce/store.js'

const { check, report } = createSuite('HCE-PHASE4-BRIDGE-FRAMEWORK')

function frameworkOverride(base, mutate) {
  return async (prompt, options) => {
    if (prompt.includes('Integrative Framework Assembly')) {
      const parsed = JSON.parse(await base.chat(prompt, options))
      mutate(parsed.candidates[0])
      return JSON.stringify(parsed)
    }
    return base.chat(prompt, options)
  }
}

function bridgeOverride(base, mutate) {
  return async (prompt, options) => {
    if (prompt.includes('Interdisciplinary Bridge Discovery')) {
      const parsed = JSON.parse(await base.chat(prompt, options))
      mutate(parsed.candidates[0])
      return JSON.stringify(parsed)
    }
    return base.chat(prompt, options)
  }
}

async function main() {
  const fixture = await createPhase4Fixture()
  try {
    const base = fixture.phase4Chat()
    const result = await runPhase4({ ...fixture.context, chat: base.chat }, fixture.phase4Request())
    check('bridge candidate is produced', result.candidates.bridges.length === 1)
    check('bridge keeps rule/assumptions/non-equivalence/evidence', result.candidates.bridges[0].bridge_rule.length > 10
      && result.candidates.bridges[0].additional_assumptions.length > 0
      && result.candidates.bridges[0].non_equivalences.length > 0
      && result.candidates.bridges[0].evidence_refs.length > 0)
    check('framework candidate is produced', result.candidates.frameworks.length === 1)
    const frameworkValidation = result.candidates.frameworks[0].validation
    check('framework validates bridge/framework layers', frameworkValidation.ok === true, JSON.stringify(frameworkValidation.errors).slice(0, 300))
    check('framework preserves disagreements and limits', frameworkValidation.checks.layer9.ok === true)

    const missingBridge = bridgeOverride(fixture.phase4Chat(), bridge => { bridge.non_equivalences = [] })
    const bridgeFail = await runPhase4({ ...fixture.context, chat: missingBridge }, fixture.phase4Request())
    check('bridge without non-equivalence is rejected', bridgeFail.errors.some(error => error.code === 'P4_BRIDGE_INVALID'))

    const missingDisagreement = frameworkOverride(fixture.phase4Chat(), framework => { framework.unresolved_disagreements = []; framework.explanatory_limits = [] })
    const frameworkFail = await runPhase4({ ...fixture.context, chat: missingDisagreement }, fixture.phase4Request())
    check('framework without disagreements/limits is blocked', frameworkFail.candidates.frameworks[0].validation.ok === false)

    // Two competing frameworks with different keys can coexist.
    const first = await runPhase4({ ...fixture.context, chat: fixture.phase4Chat().chat }, fixture.phase4Request({ dry_run: false }))
    const secondChat = frameworkOverride(fixture.phase4Chat(), framework => { framework.framework_key = 'framework_identity_b'; framework.title = '竞争框架 B' })
    const second = await runPhase4({ ...fixture.context, chat: secondChat }, fixture.phase4Request({ dry_run: false }))
    check('competing frameworks have different ids', first.candidates.frameworks[0].object.object_id !== second.candidates.frameworks[0].object.object_id)
    check('both competing frameworks persist', (await listHceObjects(fixture.root, 'framework')).length >= 2)
    check('framework never auto-published', (await listHceObjects(fixture.root, 'framework')).every(framework => framework.lifecycle_status !== 'published'))
  } finally {
    await fixture.close()
  }
}

await main()
  .catch(error => check('bridge/framework suite completed', false, describeError(error)))
  .finally(() => report())
