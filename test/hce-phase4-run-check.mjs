/**
 * Phase 4 run/commit/idempotency/cancel/resume/dependency safety.
 *
 *   node test/hce-phase4-run-check.mjs
 */

import fs from 'node:fs/promises'

import { createSuite, describeError } from './fixtures/hce-runner.mjs'
import { createPhase4Fixture } from './fixtures/phase4-fixture.mjs'
import { runPhase4, resumePhase4Run } from '../lib/hce/phase4/orchestrator.js'
import { createPhase4Run, getPhase4Run, markPhase4Interrupted, startPhase4Run } from '../lib/hce/phase4/run-store.js'
import { listHceObjects, withdrawHceObject } from '../lib/hce/store.js'
import { layout } from '../lib/core/paths.js'

const { check, report } = createSuite('HCE-PHASE4-RUN')

async function main() {
  const fixture = await createPhase4Fixture()
  try {
    const dry = await runPhase4({ ...fixture.context, chat: fixture.phase4Chat().chat }, fixture.phase4Request())
    check('dry run completes', dry.ok === true, JSON.stringify(dry.errors).slice(0, 200))
    check('dry run writes no theory/lens/framework', (await listHceObjects(fixture.root, 'theory')).length === 0 && (await listHceObjects(fixture.root, 'framework')).length === 0)
    check('dry run writes run files', await fs.access(layout(fixture.root).phase4RunFile(dry.run_id)).then(() => true).catch(() => false))

    const committed = await runPhase4({ ...fixture.context, chat: fixture.phase4Chat().chat }, fixture.phase4Request({ dry_run: false }))
    check('commit creates theory, lenses and framework', committed.counts.committed_theories === 1 && committed.counts.committed_lenses === 2 && committed.counts.committed_frameworks === 1, JSON.stringify(committed.counts))
    check('committed objects never published', (await listHceObjects(fixture.root, 'framework')).every(framework => framework.lifecycle_status !== 'published'))

    const theoryCount = (await listHceObjects(fixture.root, 'theory')).length
    const frameworkCount = (await listHceObjects(fixture.root, 'framework')).length
    const retry = await runPhase4({ ...fixture.context, chat: fixture.phase4Chat().chat }, fixture.phase4Request({ dry_run: false }))
    check('retry creates no duplicate theory', (await listHceObjects(fixture.root, 'theory')).length === theoryCount)
    check('retry creates no duplicate framework', (await listHceObjects(fixture.root, 'framework')).length === frameworkCount)

    // Withdraw a dependency, then a framework referencing it cannot commit.
    const lenses = (await listHceObjects(fixture.root, 'lens')).filter(entry => entry.data?.lens_key?.startsWith('lens_'))
    if (lenses.length > 0) {
      for (const generatedLens of lenses) await withdrawHceObject(fixture.context, generatedLens.object_id, '测试撤回依赖')
      const beforeFramework = (await listHceObjects(fixture.root, 'framework')).length
      const baseChat = fixture.phase4Chat()
      const variantChat = async (prompt, options) => {
        if (prompt.includes('Integrative Framework Assembly')) {
          const parsed = JSON.parse(await baseChat.chat(prompt, options))
          parsed.candidates[0].framework_key = 'framework_after_withdraw'
          return JSON.stringify(parsed)
        }
        return baseChat.chat(prompt, options)
      }
      const third = await runPhase4({ ...fixture.context, chat: variantChat }, fixture.phase4Request({ dry_run: false }))
      const frameworkBlocked = third.status === 'failed' || (third.commit?.blocked ?? []).some(entry => entry.kind === 'framework') || third.candidates.frameworks.length === 0
      check('withdrawn lens blocks dependent framework', frameworkBlocked && (await listHceObjects(fixture.root, 'framework')).length === beforeFramework, JSON.stringify(third.errors).slice(0, 300))
    } else {
      check('withdrawn lens blocks dependent framework', false, 'no generated lens found')
    }

    // Cancellation before work.
    const controller = new AbortController()
    controller.abort()
    const before = (await listHceObjects(fixture.root, 'framework')).length
    const cancelled = await runPhase4({ ...fixture.context, chat: fixture.phase4Chat().chat, signal: controller.signal }, fixture.phase4Request({ dry_run: false }))
    check('cancelled run writes no framework', cancelled.status === 'cancelled' && (await listHceObjects(fixture.root, 'framework')).length === before)

    // Interrupted run resumes.
    const interrupted = await createPhase4Run(fixture.context, {
      protocol_version: 'phase4/1.0.0',
      request_id: 'resume',
      request: fixture.phase4Request({ dry_run: true, stages: ['theory'] }),
      scope_snapshot: null,
      focus_snapshot: null,
      limits: fixture.phase4Request().limits,
      policy: {},
      stages: null,
      model: { adapter: 'chat', label: 'test' },
    })
    await startPhase4Run(fixture.context, interrupted.run_id)
    await markPhase4Interrupted(fixture.context, interrupted.run_id)
    const resumed = await resumePhase4Run({ ...fixture.context, chat: fixture.phase4Chat().chat }, interrupted.run_id)
    check('interrupted run resumes', resumed.ok === true && resumed.resumed === true, JSON.stringify(resumed.errors).slice(0, 200))
    check('finished run is not resumed again', (await resumePhase4Run(fixture.context, interrupted.run_id)).resumed === false)
  } finally {
    await fixture.close()
  }
}

await main()
  .catch(error => check('run suite completed', false, describeError(error)))
  .finally(() => report())
