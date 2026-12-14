/**
 * ETSD feedback detector: cycle ≠ feedback mechanism.
 *
 *   node test/hce-etsd-feedback-check.mjs
 */

import { createSuite, describeError } from './fixtures/hce-runner.mjs'
import { createEtsdFixture } from './fixtures/etsd-fixture.mjs'
import { addFeedback, graphFor } from './fixtures/etsd-graphs.mjs'
import { detectFeedbackLoops } from '../lib/hce/etsd/topology/feedback-loop.js'
import { validateReciprocalGroup } from '../lib/hce/store.js'

const { check, report } = createSuite('HCE-ETSD-FEEDBACK')

async function main() {
  const fixture = await createEtsdFixture()
  try {
    const { A, B, C } = fixture.concepts
    const { forward, backward } = await addFeedback(fixture)
    const { graph } = await graphFor(fixture)
    const loops = detectFeedbackLoops(graph, { maxDepth: 4 })
    const loop = loops.find(pattern => pattern.directed_edges.some(edge => edge.relation_ref.ref_id === forward.object_id))
    check('feedback detector finds the two-edge cycle', loop !== undefined && loop.cycle_detected === true)
    check('cycle keeps a separate feedback interpretation flag', loop.feedback_interpretation_supported === true && loop.independent_claim_and_evidence === true)
    check('two-node reciprocal kind is recorded', loop.cycle_kind === 'two_node_reciprocal')

    const group = await validateReciprocalGroup(fixture.root, 'etsd_feedback_1')
    check('stored reciprocal group validates endpoints', group.ok === true && group.opposite === true)
    check('stored reciprocal group records independent claim/evidence', group.independent_claim === true && group.independent_evidence === true)

    // Same-direction relations never form a loop.
    await fixture.addRelation({ type: 'feeds_back_to', from: B, to: C })
    await fixture.addRelation({ type: 'feeds_back_to', from: C, to: fixture.concepts.D })
    const second = await graphFor(fixture)
    const secondLoops = detectFeedbackLoops(second.graph)
    check('same-direction edges do not create a new cycle', secondLoops.filter(pattern => pattern.directed_edges.some(edge => edge.relation_ref.ref_id === forward.object_id)).length === 1)
  } finally {
    await fixture.close()
  }

  const shared = await createEtsdFixture()
  try {
    await addFeedback(shared, { sharedEvidence: true, group: 'etsd_feedback_shared' })
    const { graph } = await graphFor(shared)
    const loops = detectFeedbackLoops(graph)
    const loop = loops.find(pattern => pattern.cycle_detected === true)
    check('shared evidence prevents feedback certification', loop.cycle_detected === true && loop.feedback_interpretation_supported === false && loop.independent_claim_and_evidence === false)
  } finally {
    await shared.close()
  }

  const semantic = await createEtsdFixture()
  try {
    const { A, B } = semantic.concepts
    await semantic.addRelation({ type: 'explains', from: A, to: B })
    await semantic.addRelation({ type: 'explains', from: B, to: A })
    const { graph } = await graphFor(semantic)
    const loops = detectFeedbackLoops(graph)
    const loop = loops.find(pattern => pattern.cycle_detected === true)
    check('a semantic non-feedback cycle is cycle_candidate only', loop !== undefined && loop.feedback_interpretation_supported === false)
  } finally {
    await semantic.close()
  }
}

await main()
  .catch(error => check('feedback suite completed', false, describeError(error)))
  .finally(() => report())
