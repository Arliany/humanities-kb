/**
 * ETSD graph foundation: eligibility, hyperedges, symmetric edges, scope modes.
 *
 *   node test/hce-etsd-graph-check.mjs
 */

import { createSuite, describeError } from './fixtures/hce-runner.mjs'
import { createEtsdFixture } from './fixtures/etsd-fixture.mjs'
import { addChain, etsdRequest, graphFor } from './fixtures/etsd-graphs.mjs'
import { withdrawHceObject } from '../lib/hce/store.js'

const { check, report } = createSuite('HCE-ETSD-GRAPH')

async function main() {
  const fixture = await createEtsdFixture()
  try {
    const { A, B, C } = fixture.concepts
    await addChain(fixture)
    const hyper = await fixture.addRelation({
      type: 'jointly_contributes_to',
      participants: [
        { role: 'factor_1', ref: fixture.refOf(A) },
        { role: 'factor_2', ref: fixture.refOf(B) },
        { role: 'factor_3', ref: fixture.refOf(C) },
      ],
      evidence: [fixture.cardEvidence()],
    })
    const symmetric = await fixture.addRelation({ type: 'overlaps_with', from: A, to: B })
    const { graph } = await graphFor(fixture)
    check('graph builds', graph.ok === true && graph.nodes.length >= 3)
    check('binary relations become edges', graph.edges.length >= 3, String(graph.edges.length))
    check('n-ary relation stays a hyperedge', graph.hyperedges.length === 1 && graph.edges.every(edge => edge.relation_ref.ref_id !== hyper.object_id))
    check('symmetric edge keeps symmetric directionality', graph.edges.find(edge => edge.relation_ref.ref_id === symmetric.object_id)?.directionality === 'symmetric')
    check('manifest records coverage', graph.graph_manifest.relations_eligible >= 4 && graph.graph_manifest.node_count >= 3)
    check('manifest records books and mode', graph.graph_manifest.books.includes(fixture.bookId) && graph.graph_manifest.scope_mode === 'within_scope')

    // withdrawn relations are excluded with a named reason.
    const withdrawn = await fixture.addRelation({ type: 'explains', from: C, to: A })
    await withdrawHceObject(fixture.context, withdrawn.object_id, '测试撤回')
    const second = await graphFor(fixture)
    check('withdrawn relation is excluded', second.graph.edges.every(edge => edge.relation_ref.ref_id !== withdrawn.object_id) && second.graph.exclusions.some(entry => entry.relation_id === withdrawn.object_id))

    // within_chapter uses the same concepts but only the authorized chapter.
    const chapterRequest = etsdRequest(fixture, {
      scope: {
        chapter_refs: [{ ref_type: 'chapter', ref_id: fixture.chapterId }],
        allow_cross_book: false,
        discipline_filter: ['sociology'],
      },
      generation_mode: 'within_chapter',
    })
    const chapterScope = await graphFor(fixture, chapterRequest)
    check('within_chapter graph resolves', chapterScope.resolved.ok === true && chapterScope.graph.ok === true, JSON.stringify(chapterScope.resolved.errors))
    check('within_chapter records its mode', chapterScope.graph.graph_manifest.scope_mode === 'within_chapter')

    // no authorized scope → no graph, structured error.
    const empty = await graphFor(fixture, etsdRequest(fixture, { scope: { allow_cross_book: false } }))
    check('empty scope is refused before graph work', empty.resolved.ok === false)

    // paged graph read respects max_relations.
    const limited = await graphFor(fixture, etsdRequest(fixture, { limits: { ...etsdRequest(fixture).limits, max_relations: 2 } }))
    check('graph read respects max_relations', limited.graph.graph_manifest.relations_scanned <= 2 && limited.graph.graph_manifest.truncated === true, JSON.stringify(limited.graph.graph_manifest))
  } finally {
    await fixture.close()
  }
}

await main()
  .catch(error => check('graph suite completed', false, describeError(error)))
  .finally(() => report())
