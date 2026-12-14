/**
 * ETSD network + contradictory-structure detectors.
 *
 *   node test/hce-etsd-network-contradiction-check.mjs
 */

import { createSuite, describeError } from './fixtures/hce-runner.mjs'
import { createEtsdFixture } from './fixtures/etsd-fixture.mjs'
import { addContradiction, addNetwork, graphFor } from './fixtures/etsd-graphs.mjs'
import { detectContradictions } from '../lib/hce/etsd/topology/contradiction.js'
import { detectNetwork } from '../lib/hce/etsd/topology/network.js'

const { check, report } = createSuite('HCE-ETSD-NETWORK-CONTRADICTION')

async function main() {
  const networkFixture = await createEtsdFixture()
  try {
    await addNetwork(networkFixture)
    const { graph } = await graphFor(networkFixture)
    const networks = detectNetwork(graph)
    check('network detects a bounded component', networks.length === 1, String(networks.length))
    check('network records at least four concepts and four edges', networks[0].node_count >= 4 && networks[0].edge_count >= 4)
    check('candidate-heavy network is marked low quality', networks[0].low_quality === true)
    check('network keeps degree/type distribution', Object.keys(networks[0].degrees).length >= 4 && Object.keys(networks[0].edge_type_distribution).length >= 1)
  } finally {
    await networkFixture.close()
  }

  const contradictionFixture = await createEtsdFixture()
  try {
    await addContradiction(contradictionFixture)
    const { graph } = await graphFor(contradictionFixture)
    const contradictions = detectContradictions(graph)
    check('contradiction detects support vs challenge on the same target', contradictions.length === 1)
    check('contradiction records scope comparability', contradictions[0].scope_comparable === true)
    check('shared evidence is recorded as a gap', contradictions[0].independent_evidence === false && contradictions[0].gaps.includes('evidence_not_independent'))
    check('contradiction keeps both relation refs', contradictions[0].supporting_refs.length === 1 && contradictions[0].opposing_refs.length === 1)
  } finally {
    await contradictionFixture.close()
  }
}

await main()
  .catch(error => check('network/contradiction suite completed', false, describeError(error)))
  .finally(() => report())
