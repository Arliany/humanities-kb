/**
 * ETSD bounded-performance checks: detector scale and run budget.
 *
 *   node test/hce-etsd-performance-check.mjs
 */

import { createSuite, describeError } from './fixtures/hce-runner.mjs'
import { createEtsdFixture } from './fixtures/etsd-fixture.mjs'
import { addChain, etsdRequest } from './fixtures/etsd-graphs.mjs'
import { detectPatterns } from '../lib/hce/etsd/topology/index.js'
import { runEtsd } from '../lib/hce/etsd/orchestrator.js'

const { check, report } = createSuite('HCE-ETSD-PERFORMANCE')

function syntheticGraph(nodeCount, edgeCount) {
  const nodes = []
  for (let index = 0; index < nodeCount; index += 1) {
    nodes.push({ ref: { ref_type: 'hce_concept', ref_id: `hce_cpt_${String(index).padStart(12, '0')}` }, ref_type: 'hce_concept', level_annotations: [], books: ['bk_perf'] })
  }
  const edges = []
  for (let index = 0; index < edgeCount; index += 1) {
    const from = index % nodeCount
    const to = (index * 7 + 3) % nodeCount
    edges.push({
      relation_ref: { ref_type: 'hce_relation', ref_id: `hce_rel_${String(index).padStart(12, '0')}` },
      relation_type: 'explains', family: 'explanatory', directionality: 'directed', arity: 'binary',
      from_ref: nodes[from].ref, to_ref: nodes[to].ref,
      participant_roles: [{ role: 'source', ref: nodes[from].ref }, { role: 'target', ref: nodes[to].ref }],
      claim_refs: [{ ref_type: 'epistemic_claim', ref_id: `clm_${String(index).padStart(12, '0')}` }], claim_types: ['theoretical-mechanistic'], claim_statuses: ['hypothesis_or_unverified'],
      evidence_refs: [], counterevidence_refs: [], scope_key: '{"disciplines":["sociology"]}', lifecycle_status: 'candidate', validation_status: 'passed',
      derivation_kind: 'agent_inference', books: ['bk_perf'], chapters: [], conditions: [], boundary_conditions: [],
      mechanism_explanation: null, alternative_explanations: [], reciprocal_group_id: null, level_annotations: [],
    })
  }
  return { nodes, edges, hyperedges: [], node_index: {} }
}

async function main() {
  const fixture = await createEtsdFixture()
  try {
    await addChain(fixture)
    const started = Date.now()
    const result = await runEtsd(fixture.context, etsdRequest(fixture))
    check('small ETSD run completes', result.ok === true, JSON.stringify(result.errors).slice(0, 200))
    check('small ETSD run stays within budget', Date.now() - started < 10000, `${Date.now() - started}ms`)

    const sizes = [10, 50]
    for (const size of sizes) {
      const graph = syntheticGraph(size, size * 2)
      const begin = Date.now()
      const detected = detectPatterns(graph, { patternTypes: ['chain', 'branching', 'convergence', 'network'], maxPatterns: 100, maxDepth: 4 })
      const elapsed = Date.now() - begin
      check(`${size}-node detector pass is bounded`, elapsed < 5000, `${elapsed}ms`)
      check(`${size}-node detector pass respects candidate cap`, detected.patterns.length <= 100, String(detected.patterns.length))
    }
  } finally {
    await fixture.close()
  }
}

await main()
  .catch(error => check('performance suite completed', false, describeError(error)))
  .finally(() => report())
