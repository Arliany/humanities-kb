/**
 * ETSD idempotency: repeated runs and repeated explicit commits.
 *
 *   node test/hce-etsd-idempotency-check.mjs
 */

import { createSuite, describeError } from './fixtures/hce-runner.mjs'
import { createEtsdFixture } from './fixtures/etsd-fixture.mjs'
import { addChain, etsdRequest } from './fixtures/etsd-graphs.mjs'
import { commitEtsdCandidates, proposeEtsdStructures, runEtsd } from '../lib/hce/etsd/orchestrator.js'
import { listHceObjects } from '../lib/hce/store.js'

const { check, report } = createSuite('HCE-ETSD-IDEMPOTENCY')

async function main() {
  const fixture = await createEtsdFixture()
  try {
    await addChain(fixture)
    const first = await runEtsd(fixture.context, etsdRequest(fixture, { dry_run: false }))
    const structures = (await listHceObjects(fixture.root, 'structure')).length
    const mechanisms = (await listHceObjects(fixture.root, 'mechanism')).length
    check('first run commits objects', structures >= 1 && mechanisms >= 1, `${structures}/${mechanisms}`)

    const second = await runEtsd(fixture.context, etsdRequest(fixture, { dry_run: false }))
    check('second run adds no objects', (await listHceObjects(fixture.root, 'structure')).length === structures && (await listHceObjects(fixture.root, 'mechanism')).length === mechanisms)
    check('second run completes without fatal conflict', second.ok === true, JSON.stringify(second.errors).slice(0, 200))

    const proposal = await proposeEtsdStructures(fixture.context, etsdRequest(fixture))
    const candidateId = proposal.candidate_refs[0]
    const commit = await commitEtsdCandidates(fixture.context, proposal.run_id, [candidateId], {})
    const again = await commitEtsdCandidates(fixture.context, proposal.run_id, [candidateId], {})
    check('repeated commit creates no extra object', (await listHceObjects(fixture.root, 'structure')).length === structures)
    check('repeated commit reports duplicate/blocked instead of new object', (commit.ok === false || again.ok === false || (again.structures ?? []).length === 0))

    check('run ids differ per run', first.run_id !== second.run_id)
  } finally {
    await fixture.close()
  }
}

await main()
  .catch(error => check('idempotency suite completed', false, describeError(error)))
  .finally(() => report())
