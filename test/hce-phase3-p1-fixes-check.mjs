/**
 * Phase 3 source-review P3-01..P3-11 fixes.
 *
 *   node test/hce-phase3-p1-fixes-check.mjs
 */

import fs from 'node:fs/promises'
import path from 'node:path'

import { createSuite, describeError } from './fixtures/hce-runner.mjs'
import { createEtsdFixture } from './fixtures/etsd-fixture.mjs'
import { addChain, etsdRequest, graphFor } from './fixtures/etsd-graphs.mjs'
import { createQueueChat } from './fixtures/rca-fixture.mjs'
import { detectChain } from '../lib/hce/etsd/topology/chain.js'
import { detectFeedbackLoops } from '../lib/hce/etsd/topology/feedback-loop.js'
import { detectContradictions } from '../lib/hce/etsd/topology/contradiction.js'
import { detectMultiLevel } from '../lib/hce/etsd/topology/multi-level.js'
import { detectNetwork } from '../lib/hce/etsd/topology/network.js'
import { buildStructureCandidate } from '../lib/hce/etsd/candidate-builder.js'
import { interpretFixedPattern, adversarialReview } from '../lib/hce/etsd/interpretation.js'
import { commitEtsdCandidates, proposeEtsdStructures } from '../lib/hce/etsd/orchestrator.js'
import { readEtsdCandidates } from '../lib/hce/etsd/run-store.js'
import { validateReciprocalGroup } from '../lib/hce/validate.js'
import { frameworkId, lensId, theoryId } from '../lib/hce/ids.js'
import { writeJson } from '../lib/core/fsx.js'
import { layout } from '../lib/core/paths.js'

const { check, report } = createSuite('HCE-PHASE3-P1-FIXES')

function syntheticNode(id) {
  return { ref: { ref_type: 'hce_concept', ref_id: `hce_cpt_${id.padEnd(12, '0').slice(0, 12)}` }, ref_type: 'hce_concept', level_annotations: [], books: ['bk_p3'] }
}
function syntheticEdge(from, to, options = {}) {
  return {
    relation_ref: { ref_type: 'hce_relation', ref_id: options.ref ?? `hce_rel_${`${from}${to}`.padEnd(12, '0').slice(0, 12)}` },
    relation_type: options.type ?? 'feeds_back_to', family: options.family ?? 'mechanism', directionality: 'directed', arity: 'binary',
    from_ref: { ref_type: 'hce_concept', ref_id: from }, to_ref: { ref_type: 'hce_concept', ref_id: to },
    claim_refs: (options.claims ?? []).map(id => ({ ref_type: 'epistemic_claim', ref_id: id })),
    claim_types: ['theoretical-mechanistic'], evidence_refs: (options.evidence ?? []).map(id => ({ evidence_ref_id: id, source: { ref_type: 'knowledge_card', ref_id: 'k_p3' }, locator: {}, evidence_role: 'supports', evidence_kind: 'textual_passage' })),
    counterevidence_refs: [], scope_key: options.scope ?? '{"disciplines":["sociology"]}', lifecycle_status: 'candidate', validation_status: 'passed',
    books: ['bk_p3'], chapters: [], conditions: [], boundary_conditions: [], alternative_explanations: [], level_annotations: [],
  }
}
function syntheticGraph(nodes, edges) { return { nodes, edges, hyperedges: [], node_index: {} } }
const ids = Object.fromEntries(['A','B','C','D','E','F','G','H'].map(id => [id, syntheticNode(id).ref.ref_id]))

async function main() {
  const fixture = await createEtsdFixture()
  try {
    const { A, B, C, D } = fixture.concepts
    const ab = await fixture.addRelation({ type: 'explains', from: A, to: B })
    const cd = await fixture.addRelation({ type: 'explains', from: C, to: D })

    // P3-01 concept locator is an endpoint constraint.
    const conceptOnly = etsdRequest(fixture, {
      scope: {
        concept_refs: [{ ref_type: 'hce_concept', ref_id: A.object_id }],
        allow_cross_book: false,
      },
    })
    const conceptGraph = (await graphFor(fixture, conceptOnly)).graph
    check('P3-01 concept scope includes the queried endpoint relation', conceptGraph.edges.some(edge => edge.relation_ref.ref_id === ab.object_id))
    check('P3-01 concept scope excludes unrelated endpoints', conceptGraph.edges.every(edge => edge.relation_ref.ref_id !== cd.object_id), JSON.stringify(conceptGraph.exclusions))

    // P3-03 node budget and truncation.
    const oneNode = (await graphFor(fixture, etsdRequest(fixture, { scope: { concept_refs: [{ ref_type: 'hce_concept', ref_id: A.object_id }], allow_cross_book: false }, limits: { ...etsdRequest(fixture).limits, max_nodes: 1 } }))).graph
    check('P3-03 max_nodes is enforced', oneNode.graph_manifest.node_count <= 1, String(oneNode.graph_manifest.node_count))
    check('P3-03 node budget marks truncation', oneNode.graph_manifest.truncated === true)

    // Neighborhood expansion is explicit and traceable.
    const hop = (await graphFor(fixture, etsdRequest(fixture, {
      scope: {
        concept_refs: [{ ref_type: 'hce_concept', ref_id: A.object_id }],
        allow_cross_book: false,
        neighborhood_depth: 1,
      },
    }))).graph
    check('P3-01 explicit neighborhood expansion is recorded', hop.graph_manifest.locator_scope.neighborhood_depth === 1 && hop.graph_manifest.locator_scope.neighborhood_reached !== null)
    check('P3-01 neighborhood still excludes disconnected components', hop.edges.every(edge => edge.relation_ref.ref_id !== cd.object_id))

    // P3-01 mixed chapter lineage is not partially admitted.
    const chapter2 = `${fixture.bookId}_ch0002`
    await fs.writeFile(path.join(fixture.root, 'sources', fixture.bookId, 'text', `${chapter2}.txt`), '第二章正文。\n', 'utf8')
    const map = JSON.parse(await fs.readFile(layout(fixture.root).chapterMap(fixture.bookId), 'utf8'))
    await writeJson(layout(fixture.root).chapterMap(fixture.bookId), { ...map, chapters: [...(map.chapters ?? []), { chapter_id: chapter2, ordinal: 2, title: '第二章', pdf_pages: [3, 4] }] })
    const mixedEvidence = [
      { ...fixture.cardEvidence() },
      { source: { ref_type: 'knowledge_card', ref_id: fixture.cardId }, locator: { book_id: fixture.bookId, chapter_id: chapter2, pdf_page: 3, anchor_snippet: '第二章正文' }, evidence_role: 'supports', evidence_kind: 'textual_passage' },
    ]
    const mixed = await fixture.addRelation({ type: 'explains', from: B, to: D, evidence: mixedEvidence })
    const chapterScope = (await graphFor(fixture, etsdRequest(fixture, {
      scope: { chapter_refs: [{ ref_type: 'chapter', ref_id: fixture.chapterId }], allow_cross_book: false },
      generation_mode: 'within_chapter',
    }))).graph
    check('P3-01 mixed chapter relation is excluded', chapterScope.edges.every(edge => edge.relation_ref.ref_id !== mixed.object_id), JSON.stringify(chapterScope.exclusions.find(entry => entry.relation_id === mixed.object_id)))

    // P3-02 partial overlap is not independence.
    const feedbackGraph = syntheticGraph([syntheticNode('A'), syntheticNode('B')], [
      syntheticEdge(ids.A, ids.B, { claims: ['clm_c1', 'clm_shared'], evidence: ['evd_e1', 'evd_shared'] }),
      syntheticEdge(ids.B, ids.A, { claims: ['clm_shared', 'clm_c2'], evidence: ['evd_shared', 'evd_e2'], ref: 'hce_rel_partial2' }),
    ])
    const partialLoop = detectFeedbackLoops(feedbackGraph).find(pattern => pattern.cycle_detected === true)
    check('P3-02 partial Claim overlap is not independent', partialLoop.independent_claim_and_evidence === false)
    check('P3-02 partial evidence overlap blocks certification', partialLoop.feedback_interpretation_supported === false)

    // P3-03 evidence budget.
    const tight = (await graphFor(fixture, etsdRequest(fixture, { limits: { ...etsdRequest(fixture).limits, max_context_chars: 10 } }))).graph
    check('P3-03 evidence budget excludes and marks truncation', tight.graph_manifest.truncated === true && tight.graph_manifest.relations_eligible === 0)

    // P3-04 adversarial review statuses.
    await addChain(fixture)
    const chainGraph = (await graphFor(fixture)).graph
    const pattern = detectChain(chainGraph, { maxDepth: 4 }).find(entry => entry.directed_edges.length === 2)
    const candidate = buildStructureCandidate(chainGraph, pattern, { resolved: (await graphFor(fixture)).resolved, runId: 'p3' })
    const malformed = await adversarialReview({ ...fixture.context, chat: createQueueChat(['not json']).chat }, candidate, { timeoutMs: 1000 })
    check('P3-04 malformed review is failed', malformed.status === 'failed' && malformed.ok === false)
    const rejected = await adversarialReview({ ...fixture.context, chat: createQueueChat([{ verdict: 'reject', issues: [{ kind: 'other', message: 'x', severity: 'error' }] }]).chat }, candidate, { timeoutMs: 1000 })
    check('P3-04 rejected review cannot clear the gate', rejected.status === 'rejected' && rejected.ok === false)
    const passed = await adversarialReview({ ...fixture.context, chat: createQueueChat([{ verdict: 'keep', issues: [] }]).chat }, candidate, { timeoutMs: 1000 })
    check('P3-04 valid review is passed', passed.status === 'passed' && passed.ok === true)
    const budget = await interpretFixedPattern({ ...fixture.context, chat: createQueueChat([{ used_evidence_refs: [] }]).chat }, candidate, { timeoutMs: 1000, maxContextChars: 5 })
    check('P3-03 interpretation context budget is enforced', budget.ok === false && budget.errors.some(error => error.code === 'ETSD_LIMIT_EXCEEDED'))

    // P3-05 evidence whitelist.
    const realEvidenceId = pattern.directed_edges[0].evidence_refs[0]?.evidence_ref_id
    const legal = await interpretFixedPattern({ ...fixture.context, chat: createQueueChat([{ used_relation_refs: [], used_claim_refs: [], used_evidence_refs: [{ evidence_ref_id: realEvidenceId }] }]).chat }, candidate, { timeoutMs: 1000 })
    check('P3-05 authorized evidence id is accepted', legal.ok === true, JSON.stringify(legal.errors))
    const fake = await interpretFixedPattern({ ...fixture.context, chat: createQueueChat([{ used_relation_refs: [], used_claim_refs: [], used_evidence_refs: [{ evidence_ref_id: 'evd_fake' }] }]).chat }, candidate, { timeoutMs: 1000 })
    check('P3-05 unauthorized evidence id is rejected', fake.ok === false)

    // P3-06 contradiction is not claim-level contradiction by default.
    const contradictionGraph = syntheticGraph([syntheticNode('A'), syntheticNode('B')], [
      { ...syntheticEdge(ids.A, ids.B, { type: 'supports', family: 'argumentation' }), to_ref: { ref_type: 'hce_concept', ref_id: ids.B } },
    ])
    const contradiction = detectContradictions(syntheticGraph([syntheticNode('A'), syntheticNode('B')], [
      { ...syntheticEdge(ids.A, ids.B, { type: 'supports', family: 'argumentation', ref: 'hce_rel_sup' }), to_ref: { ref_type: 'hce_concept', ref_id: ids.B } },
      { ...syntheticEdge(ids.A, ids.B, { type: 'challenges', family: 'argumentation', ref: 'hce_rel_chal' }), to_ref: { ref_type: 'hce_concept', ref_id: ids.B } },
    ]))[0]
    check('P3-06 contradiction is downgraded to opposing arguments', contradiction.same_explanandum === false && contradiction.claim_comparison_available === false)

    // P3-07 network scope partition.
    const netNodes = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'].map(syntheticNode)
    const netEdges = [
      syntheticEdge(ids.A, ids.B, { type: 'explains', family: 'explanatory', scope: 'S1', ref: 'r1' }),
      syntheticEdge(ids.B, ids.C, { type: 'explains', family: 'explanatory', scope: 'S1', ref: 'r2' }),
      syntheticEdge(ids.C, ids.D, { type: 'explains', family: 'explanatory', scope: 'S1', ref: 'r3' }),
      syntheticEdge(ids.D, ids.A, { type: 'explains', family: 'explanatory', scope: 'S1', ref: 'r4' }),
      syntheticEdge(ids.E, ids.F, { type: 'explains', family: 'explanatory', scope: 'S2', ref: 'r5' }),
      syntheticEdge(ids.F, ids.G, { type: 'explains', family: 'explanatory', scope: 'S2', ref: 'r6' }),
      syntheticEdge(ids.G, ids.H, { type: 'explains', family: 'explanatory', scope: 'S2', ref: 'r7' }),
      syntheticEdge(ids.H, ids.E, { type: 'explains', family: 'explanatory', scope: 'S2', ref: 'r8' }),
    ]
    const networks = detectNetwork(syntheticGraph(netNodes, netEdges))
    check('P3-07 network does not merge different scopes', networks.length === 2 && networks.every(network => network.scope_keys.length === 1), String(networks.length))

    // P3-08 untraceable levels are ignored.
    const untraceable = syntheticGraph([
      { ...syntheticNode('A'), level_annotations: [{ level: 'micro', basis: 'source_explicit', evidence_refs: [] }] },
      { ...syntheticNode('B'), level_annotations: [{ level: 'macro', basis: 'source_explicit', evidence_refs: [] }] },
    ], [syntheticEdge(ids.A, ids.B, { type: 'explains', family: 'explanatory' })])
    check('P3-08 level without evidence is ignored', detectMultiLevel(untraceable).length === 0)

    // P3-11 explicit theory/lens/framework keys.
    check('P3-11 theory_key controls identity', theoryId({ theory_key: 't1', theory_label: 'x' }) !== theoryId({ theory_key: 't2', theory_label: 'x' }))
    check('P3-11 lens_key controls identity', lensId({ lens_key: 'l1', lens_name: 'x', lens_kind: 'disciplinary_method' }) !== lensId({ lens_key: 'l2', lens_name: 'x', lens_kind: 'disciplinary_method' }))
    check('P3-11 framework_key controls identity', frameworkId({ framework_key: 'f1', central_problem: 'x' }) !== frameworkId({ framework_key: 'f2', central_problem: 'x' }))
    check('P3-11 legacy identities still deterministic', theoryId({ theory_label: 'x' }) === theoryId({ theory_label: 'x' }) && lensId({ lens_name: 'x', lens_kind: 'disciplinary_method' }) === lensId({ lens_name: 'x', lens_kind: 'disciplinary_method' }))

    // P3-10 mechanism cannot commit without its structure candidate.
    const proposal = await proposeEtsdStructures(fixture.context, etsdRequest(fixture))
    const records = await readEtsdCandidates(fixture.root, proposal.run_id)
    const mechanism = records.find(record => record.kind === 'mechanism')
    if (mechanism !== undefined) {
      const dependency = await commitEtsdCandidates(fixture.context, proposal.run_id, [mechanism.candidate_id], {})
      check('P3-10 orphan mechanism is blocked', dependency.ok === false && dependency.blocked.some(entry => entry.dependency_missing !== undefined))
    } else {
      check('P3-10 orphan mechanism is blocked', false, 'fixture did not produce a mechanism')
    }
  } finally {
    await fixture.close()
  }
}

await main()
  .catch(error => check('P3 fixes suite completed', false, describeError(error)))
  .finally(() => report())
