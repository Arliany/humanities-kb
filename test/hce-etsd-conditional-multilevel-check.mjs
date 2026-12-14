/**
 * ETSD conditional + explicit multi-level detectors.
 *
 *   node test/hce-etsd-conditional-multilevel-check.mjs
 */

import { createSuite, describeError } from './fixtures/hce-runner.mjs'
import { createEtsdFixture } from './fixtures/etsd-fixture.mjs'
import { addChain, addConditional, addMultiLevel, graphFor } from './fixtures/etsd-graphs.mjs'
import { detectConditionalStructures } from '../lib/hce/etsd/topology/conditional.js'
import { detectMultiLevel } from '../lib/hce/etsd/topology/multi-level.js'

const { check, report } = createSuite('HCE-ETSD-CONDITIONAL-MULTILEVEL')

async function main() {
  const conditionalFixture = await createEtsdFixture()
  try {
    await addConditional(conditionalFixture)
    const { graph } = await graphFor(conditionalFixture)
    const conditional = detectConditionalStructures(graph)
    check('conditional structure detects a conditions edge', conditional.length === 1 && conditional[0].supported === true)
    check('conditional structure carries conditions and boundaries', conditional[0].conditions.length >= 1 && conditional[0].boundary_conditions.length >= 1)
    const synthetic = {
      edges: [{
        ...graph.edges.find(edge => edge.relation_type === 'conditions'),
        conditions: [],
        boundary_conditions: [],
      }],
    }
    const gap = detectConditionalStructures(synthetic)
    check('missing boundary is recorded as a gap, not supported', gap[0].supported === false && gap[0].gaps.includes('boundary_conditions_missing'))
  } finally {
    await conditionalFixture.close()
  }

  const levelFixture = await createEtsdFixture()
  try {
    await addMultiLevel(levelFixture)
    const { graph } = await graphFor(levelFixture)
    const levels = detectMultiLevel(graph)
    check('multi-level detector requires explicit annotations', levels.length === 1)
    check('multi-level records two explicit levels', new Set(levels[0].levels.map(level => level.level)).size === 2)
    check('multi-level keeps evidence for the cross-level edge', levels[0].cross_level_evidence === true)
  } finally {
    await levelFixture.close()
  }

  const plain = await createEtsdFixture()
  try {
    await addChain(plain)
    const { graph } = await graphFor(plain)
    check('no annotations means no multi-level guess', detectMultiLevel(graph).length === 0)
  } finally {
    await plain.close()
  }
}

await main()
  .catch(error => check('conditional/multilevel suite completed', false, describeError(error)))
  .finally(() => report())
