/**
 * ETSD chain / branching / convergence detectors.
 *
 *   node test/hce-etsd-pattern-check.mjs
 */

import { createSuite, describeError } from './fixtures/hce-runner.mjs'
import { createEtsdFixture } from './fixtures/etsd-fixture.mjs'
import { addBranch, addChain, addConverge, graphFor } from './fixtures/etsd-graphs.mjs'
import { detectBranching } from '../lib/hce/etsd/topology/branching.js'
import { detectChain } from '../lib/hce/etsd/topology/chain.js'
import { detectConvergence } from '../lib/hce/etsd/topology/convergence.js'

const { check, report } = createSuite('HCE-ETSD-PATTERN')

async function main() {
  const chainFixture = await createEtsdFixture()
  try {
    await addChain(chainFixture)
    const { graph } = await graphFor(chainFixture)
    const chains = detectChain(graph, { maxDepth: 4, maxPatterns: 50 })
    const chain = chains.find(pattern => pattern.directed_edges.length === 2)
    check('chain detects a two-relation path', chain !== undefined, String(chains.length))
    check('chain preserves edge order', chain.ordered_relation_refs.length === 2)
    check('chain keeps topology separate from causal claim', chain.semantic_chain_kind === 'explanatory')
  } finally {
    await chainFixture.close()
  }

  const branchFixture = await createEtsdFixture()
  try {
    await addBranch(branchFixture)
    const { graph } = await graphFor(branchFixture)
    const branching = detectBranching(graph)
    check('branching detects one source with two targets', branching.length === 1 && branching[0].branch_count === 2)
    check('branching keeps the common source', branching[0].source_ref.ref_id === branchFixture.concepts.B.object_id)
  } finally {
    await branchFixture.close()
  }

  const convergeFixture = await createEtsdFixture()
  try {
    await addConverge(convergeFixture)
    const { graph } = await graphFor(convergeFixture)
    const convergence = detectConvergence(graph)
    check('convergence detects two sources to one target', convergence.length === 1 && convergence[0].source_count === 2)
    check('convergence does not call it multi-cause', convergence[0].pattern_type === 'convergence')
  } finally {
    await convergeFixture.close()
  }
}

await main()
  .catch(error => check('pattern suite completed', false, describeError(error)))
  .finally(() => report())
