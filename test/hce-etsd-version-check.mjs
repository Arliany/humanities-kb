/**
 * ETSD structure/mechanism identity, duplicate and conflict behaviour.
 *
 *   node test/hce-etsd-version-check.mjs
 */

import { createSuite, describeError } from './fixtures/hce-runner.mjs'
import { createEtsdFixture } from './fixtures/etsd-fixture.mjs'
import { addChain, graphFor } from './fixtures/etsd-graphs.mjs'
import { detectChain } from '../lib/hce/etsd/topology/chain.js'
import { buildStructureCandidate } from '../lib/hce/etsd/candidate-builder.js'
import { findExistingStructure } from '../lib/hce/etsd/deduplicator.js'
import { createHceObject } from '../lib/hce/store.js'
import { structureId } from '../lib/hce/ids.js'

const { check, report } = createSuite('HCE-ETSD-VERSION')

async function main() {
  const fixture = await createEtsdFixture()
  try {
    await addChain(fixture)
    const { graph, resolved } = await graphFor(fixture)
    const pattern = detectChain(graph, { maxDepth: 4 }).find(entry => entry.directed_edges.length === 2)
    const candidate = buildStructureCandidate(graph, pattern, { resolved, runId: 'etsd_version' })
    const first = await createHceObject(fixture.context, candidate.structure)
    check('structure persists as candidate', first.created === true && first.object.lifecycle_status === 'candidate')

    const duplicate = await findExistingStructure(fixture.context, candidate.structure)
    check('same structure key/content is duplicate', duplicate.duplicate === true && duplicate.conflict === false)

    const changed = JSON.parse(JSON.stringify(candidate.structure))
    changed.title = '内容不同的同 key 结构'
    const conflict = await findExistingStructure(fixture.context, changed)
    check('same id with different content is conflict', conflict.conflict === true)

    let refused = null
    try {
      await createHceObject(fixture.context, changed)
    } catch (error) {
      refused = error
    }
    check('identity conflict cannot overwrite silently', refused !== null && refused.code === 'DUPLICATE')

    check('structure_key separates different component sets', structureId({ structure_key: 'k-1' }) !== structureId({ structure_key: 'k-2' }))
    check('legacy structure id remains deterministic', structureId({ pattern_type: 'chain', structural_question: 'q' }) === structureId({ pattern_type: 'chain', structural_question: 'q' }))
  } finally {
    await fixture.close()
  }
}

await main()
  .catch(error => check('version suite completed', false, describeError(error)))
  .finally(() => report())
