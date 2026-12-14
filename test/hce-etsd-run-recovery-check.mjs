/**
 * ETSD run lifecycle: dry-run containment, explicit commit, idempotency,
 * cancellation and interrupted-run recovery.
 *
 *   node test/hce-etsd-run-recovery-check.mjs
 */

import fs from 'node:fs/promises'

import { createSuite, describeError } from './fixtures/hce-runner.mjs'
import { createEtsdFixture } from './fixtures/etsd-fixture.mjs'
import { addChain, etsdRequest } from './fixtures/etsd-graphs.mjs'
import {
  cancelEtsdRun, commitEtsdCandidates, getEtsdRunReport, listEtsdCandidates,
  proposeEtsdStructures, resumeEtsdRun, runEtsd,
} from '../lib/hce/etsd/orchestrator.js'
import { createEtsdRun, getEtsdRun, markEtsdInterrupted, startEtsdRun, updateEtsdRun } from '../lib/hce/etsd/run-store.js'
import { ETSD_CODES, ETSD_PROTOCOL_VERSION } from '../lib/hce/etsd/constants.js'
import { listHceObjects } from '../lib/hce/store.js'
import { layout } from '../lib/core/paths.js'

const { check, report } = createSuite('HCE-ETSD-RUN')

async function main() {
  const fixture = await createEtsdFixture()
  try {
    await addChain(fixture)
    const request = etsdRequest(fixture, { dry_run: true })
    const structuresBefore = (await listHceObjects(fixture.root, 'structure')).length
    const mechanismsBefore = (await listHceObjects(fixture.root, 'mechanism')).length

    const dry = await proposeEtsdStructures(fixture.context, request)
    check('dry run completes with a run id', dry.ok === true && String(dry.run_id).startsWith('etsd_run_'), JSON.stringify(dry.errors).slice(0, 200))
    check('dry run proposes structure and mechanism candidates', dry.candidate_refs.length >= 2, String(dry.candidate_refs.length))
    check('dry run writes no structure', (await listHceObjects(fixture.root, 'structure')).length === structuresBefore)
    check('dry run writes no mechanism', (await listHceObjects(fixture.root, 'mechanism')).length === mechanismsBefore)
    check('dry run writes run files', await fs.access(layout(fixture.root).etsdRunFile(dry.run_id)).then(() => true).catch(() => false))
    check('run report reads candidates', (await listEtsdCandidates(fixture.context, dry.run_id)).candidates.length >= 2)

    const committed = await runEtsd(fixture.context, etsdRequest(fixture, { dry_run: false }))
    check('explicit run commits structures', committed.ok === true && (await listHceObjects(fixture.root, 'structure')).length > structuresBefore, JSON.stringify(committed.errors).slice(0, 200))
    check('explicit run commits mechanisms', (await listHceObjects(fixture.root, 'mechanism')).length > mechanismsBefore)
    check('committed objects are candidate/under_review, never published', (await listHceObjects(fixture.root, 'structure')).every(record => record.lifecycle_status !== 'published'))

    const structuresAfterFirst = (await listHceObjects(fixture.root, 'structure')).length
    const retry = await runEtsd(fixture.context, etsdRequest(fixture, { dry_run: false }))
    check('retry writes no duplicate structure', (await listHceObjects(fixture.root, 'structure')).length === structuresAfterFirst, String(structuresAfterFirst))
    check('retry reports duplicates or no new structures', retry.ok === true)

    const explicit = await proposeEtsdStructures(fixture.context, etsdRequest(fixture))
    const candidateId = explicit.candidate_refs[0]
    const commitApi = await commitEtsdCandidates(fixture.context, explicit.run_id, [candidateId], {})
    check('explicit commit API revalidates and reports', commitApi.ok === true || commitApi.blocked !== undefined, JSON.stringify(commitApi).slice(0, 200))

    // Cancellation before work leaves the store untouched.
    const controller = new AbortController()
    controller.abort()
    const structuresBeforeCancel = (await listHceObjects(fixture.root, 'structure')).length
    const cancelled = await runEtsd({ ...fixture.context, signal: controller.signal }, etsdRequest(fixture, { dry_run: false }))
    check('aborted run is cancelled', cancelled.status === 'cancelled')
    check('cancelled run writes no structure', (await listHceObjects(fixture.root, 'structure')).length === structuresBeforeCancel)

    // Interrupted run recovery.
    const run = await createEtsdRun(fixture.context, {
      protocol_version: ETSD_PROTOCOL_VERSION,
      request_id: 'resume',
      request: etsdRequest(fixture, { dry_run: false }),
      limits: etsdRequest(fixture).limits,
      policy: {},
      pattern_types: etsdRequest(fixture).pattern_types,
      scope_summary: null,
      focus_snapshot: null,
      model: { adapter: 'none', label: 'test' },
    })
    await startEtsdRun(fixture.context, run.run_id)
    await markEtsdInterrupted(fixture.context, run.run_id)
    const resumed = await resumeEtsdRun(fixture.context, run.run_id)
    check('interrupted run resumes', resumed.ok === true && resumed.resumed === true, JSON.stringify(resumed).slice(0, 240))
    const again = await resumeEtsdRun(fixture.context, run.run_id)
    check('finished run is not resumed again', again.resumed === false)

    // Terminal states cannot rewind.
    let illegal = null
    try {
      await updateEtsdRun(fixture.context, dry.run_id, { status: 'running' })
    } catch (error) {
      illegal = error
    }
    check('terminal run cannot restart', illegal !== null && illegal.code === ETSD_CODES.RUN_STATE_INVALID)
    const report = await getEtsdRunReport(fixture.context, dry.run_id)
    check('run report carries protocol version', report.run.protocol_version === ETSD_PROTOCOL_VERSION)

    // Damaged run report raises rather than becoming an empty run.
    await fs.writeFile(layout(fixture.root).etsdRunFile(dry.run_id), '{broken', 'utf8')
    const damaged = await getEtsdRun(fixture.root, dry.run_id).catch(error => ({ error }))
    check('damaged run report raises', Boolean(damaged.error))
  } finally {
    await fixture.close()
  }
}

await main()
  .catch(error => check('run suite completed', false, describeError(error)))
  .finally(() => report())
