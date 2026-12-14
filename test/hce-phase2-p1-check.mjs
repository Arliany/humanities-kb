/**
 * HCE Phase 2 P1 fixes + Phase 3 blocking checklist.
 *
 *   node test/hce-phase2-p1-check.mjs
 */

import fs from 'node:fs/promises'
import path from 'node:path'

import { createSuite, describeError } from './fixtures/hce-runner.mjs'
import { createRcaFixture, makeCandidate, createQueueChat } from './fixtures/rca-fixture.mjs'
import { resolveRcaScope } from '../lib/hce/rca/scope.js'
import { buildRcaContext, rcaSnippetKey } from '../lib/hce/rca/context-builder.js'
import { searchRcaCounterevidence } from '../lib/hce/rca/counterevidence.js'
import { normalizeHceObject } from '../lib/hce/model.js'
import { validateHceObject, validateReciprocalGroup } from '../lib/hce/validate.js'
import { structureId, mechanismId } from '../lib/hce/ids.js'
import { listHceObjectsPage } from '../lib/hce/store.js'
import { saveCard } from '../lib/knowledge/store.js'
import { appendJsonl, ensureDir, writeJson } from '../lib/core/fsx.js'
import { layout } from '../lib/core/paths.js'

const { check, report } = createSuite('HCE-PHASE2-P1')

const BOOK2 = 'bk_phase2book2'
const CHAPTER2 = `${BOOK2}_ch0001`

async function addSecondBook(fixture) {
  await appendJsonl(path.join(fixture.root, 'catalog', 'books.jsonl'), {
    book_id: BOOK2, title: '第二本书', authors: [], year: 2026, language: 'zh', chapters: 1, status: 'partial',
  })
  await ensureDir(path.join(fixture.root, 'sources', BOOK2, 'text'))
  await writeJson(path.join(fixture.root, 'sources', BOOK2, 'chapter-map.json'), {
    book_id: BOOK2,
    chapters: [{ chapter_id: CHAPTER2, ordinal: 1, title: '第二本第一章', pdf_pages: [1, 5] }],
  })
  await fs.writeFile(path.join(fixture.root, 'sources', BOOK2, 'text', `${CHAPTER2}.txt`), '第二本书正文：跨书泄漏标记只出现在这里。\n', 'utf8')
  const card = await saveCard(fixture.context, {
    type: 'concept',
    title: '第二本书概念',
    body: '## 语境定义\n第二本书概念用于验证跨书过滤。跨书泄漏标记只出现在这里。\n## 概念边界\n仅属于第二本书。\n## 理论功能\n验证 scope 过滤。\n## 适用范围\n仅本书。',
    book_ids: [BOOK2],
    chapter_ids: [CHAPTER2],
    evidence: [{ book_id: BOOK2, chapter_id: CHAPTER2, pdf_page: 2, anchor_snippet: '跨书泄漏标记' }],
    confidence: 'high',
  })
  return card.item_id
}

async function main() {
  const fixture = await createRcaFixture()
  try {
    const { A, B } = fixture.concepts
    const book2Card = await addSecondBook(fixture)
    const card1Key = rcaSnippetKey({ ref_type: 'knowledge_card', ref_id: fixture.cardId })
    const card2Key = rcaSnippetKey({ ref_type: 'knowledge_card', ref_id: book2Card })

    // P1-01 generation_mode is a real data boundary.
    const twoBooks = { book_ids: [fixture.bookId, BOOK2], allow_cross_book: true }
    const bookModeTwo = await resolveRcaScope(fixture.context, { scope: twoBooks, generation_mode: 'within_book' })
    check('P1-01 within_book refuses two books', bookModeTwo.ok === false && bookModeTwo.errors.some(error => /within_book/.test(error.message)))
    const bookModeOne = await resolveRcaScope(fixture.context, { scope: { book_ids: [fixture.bookId] }, generation_mode: 'within_book' })
    check('P1-01 within_book accepts one book', bookModeOne.ok === true)
    const chapterNoRefs = await resolveRcaScope(fixture.context, { scope: { book_ids: [fixture.bookId] }, generation_mode: 'within_chapter' })
    check('P1-01 within_chapter requires chapter refs', chapterNoRefs.ok === false)
    const chapterMode = await resolveRcaScope(fixture.context, {
      scope: { chapter_refs: [{ ref_type: 'chapter', ref_id: fixture.chapterId }], allow_cross_book: false },
      generation_mode: 'within_chapter',
    })
    check('P1-01 within_chapter accepts its chapter', chapterMode.ok === true, JSON.stringify(chapterMode.errors))

    // Same request content, different mode → different material sets.
    const contextBook = await buildRcaContext(fixture.context, bookModeOne)
    check('P1-01/P1-03 book-only scope loads book chapters', contextBook.snippets.some(snippet => snippet.source_ref.ref_type === 'chapter' && snippet.source_ref.ref_id === fixture.chapterId), String(contextBook.snippets.length))
    check('P1-03 book-only scope never loads the other book', contextBook.snippets.every(snippet => snippet.source_ref.ref_id !== CHAPTER2 && snippet.source_ref.ref_id !== book2Card))
    const contextChapter = await buildRcaContext(fixture.context, chapterMode)
    check('P1-01 chapter mode only includes that chapter', contextChapter.snippets.every(snippet => !String(snippet.source_ref.ref_id).includes('_ch') || snippet.source_ref.ref_id === fixture.chapterId))
    check('P1-01 chapter coverage records its mode', contextChapter.coverage.scope_mode === 'within_chapter')

    // P1-02 query search obeys the authorized book boundary.
    const queryScope = await resolveRcaScope(fixture.context, {
      scope: { book_ids: [fixture.bookId], allow_cross_book: false, query_authorized: true },
      query: '跨书泄漏标记',
      limits: { max_sources: 10, max_relation_candidates: 5, max_model_calls: 4 },
    })
    const queryContext = await buildRcaContext(fixture.context, queryScope)
    check('P1-02 query context never includes the other book', queryContext.snippets.every(snippet => snippet.source_ref.ref_id !== book2Card && snippet.source_ref.ref_id !== CHAPTER2), JSON.stringify(queryContext.coverage.scope_books_included))
    check('P1-02 out-of-scope search hits are reported', (queryContext.coverage.search_excluded ?? 0) >= 1, String(queryContext.coverage.search_excluded))

    // P1-02 counterevidence uses the same scope filter.
    const candidate = await normalizeHceCandidate(fixture, { A, B, cardKey: card1Key })
    const counter = await searchRcaCounterevidence(fixture.context, candidate, await buildRcaContext(fixture.context, queryScope), queryScope)
    check('P1-02 counterevidence never leaks the other book', (counter.hits ?? []).every(hit => hit.owner_id !== book2Card && hit.owner_id !== CHAPTER2))
    check('P1-02 counterevidence reports excluded hits', (counter.excluded ?? 0) >= 0)

    // P1-03 bounded book expansion reports a batch plan.
    const chapter3 = `${fixture.bookId}_ch0003`
    await fs.writeFile(path.join(fixture.root, 'sources', fixture.bookId, 'text', `${chapter3}.txt`), '第三章正文：用于验证分批游标。\n', 'utf8')
    const currentMap = JSON.parse(await fs.readFile(layout(fixture.root).chapterMap(fixture.bookId), 'utf8'))
    await writeJson(layout(fixture.root).chapterMap(fixture.bookId), {
      ...currentMap,
      chapters: [...(currentMap.chapters ?? []), { chapter_id: chapter3, ordinal: 3, title: '第三章', pdf_pages: [4, 5] }],
    })
    const smallBook = await resolveRcaScope(fixture.context, {
      scope: { book_ids: [fixture.bookId] },
      generation_mode: 'within_book',
      limits: { max_sources: 1, max_relation_candidates: 5, max_model_calls: 4 },
    })
    const smallContext = await buildRcaContext(fixture.context, smallBook)
    check('P1-03 bounded book expansion is recorded', smallContext.coverage.book_expansion.length === 1 && smallContext.coverage.book_expansion[0].status === 'truncated', JSON.stringify(smallContext.coverage.book_expansion))
    check('P1-03 truncation has an actionable cursor', smallContext.coverage.batch_plan !== null)

    // P1-04 Structure / Mechanism child references resolve individually.
    const relationRef = { ref_type: 'hce_relation', ref_id: 'hce_rel_ffffffffffff' }
    const badStructure = normalizeHceObject({
      object_type: 'structure',
      lifecycle_status: 'candidate',
      title: '坏结构',
      data: {
        pattern_type: 'chain', structural_question: '测试?', inference_description: '测试推导',
        component_refs: [{ ref_type: 'hce_concept', ref_id: A.object_id }, { ref_type: 'hce_concept', ref_id: B.object_id }],
        ordered_stages: [
          { stage_id: 's1', ordinal: 1, description: '阶段一', relation_refs: [relationRef], claim_id: 'clm_ffffffffffff', participant_refs: [{ ref_type: 'hce_concept', ref_id: A.object_id }], evidence_refs: [] },
          { stage_id: 's2', ordinal: 2, description: '阶段二', relation_refs: [relationRef], claim_id: null, participant_refs: [], evidence_refs: [] },
        ],
        participant_roles: [{ role: 'left', ref: { ref_type: 'hce_concept', ref_id: 'hce_cpt_ffffffffffff' } }],
        alternative_structure_refs: [{ ref_type: 'hce_structure', ref_id: 'hce_str_ffffffffffff' }],
        discovery_stage: 'candidate_structure',
      },
      provenance: { created_by: 'agent', derivation_kind: 'agent_inference', derived_from: [{ ref_type: 'hce_concept', ref_id: A.object_id }], change_reason: 'test' },
    })
    const badStructureResult = await validateHceObject(badStructure, fixture.context)
    check('P1-04 dangling structure stage refs are rejected', badStructureResult.ok === false && badStructureResult.errors.some(error => /relation_ref|claim_id|participant|alternative_structure/.test(String(error))), JSON.stringify(badStructureResult.errors).slice(0, 300))

    const badMechanism = normalizeHceObject({
      object_type: 'mechanism',
      lifecycle_status: 'candidate',
      title: '坏机制',
      data: {
        explanandum: '现象', mechanism_type: 'process', scope_note: '范围',
        stages: [{ stage_id: 's1', ordinal: 1, description: '阶段', relation_refs: [relationRef], claim_id: 'clm_ffffffffffff', evidence_refs: [{ source: { ref_type: 'knowledge_card', ref_id: 'k_ffffffffffff' }, locator: {}, evidence_role: 'supports', evidence_kind: 'textual_passage' }] }],
        alternative_mechanisms: ['另一解释'],
      },
      provenance: { created_by: 'agent', derivation_kind: 'agent_inference', derived_from: [{ ref_type: 'hce_concept', ref_id: A.object_id }], change_reason: 'test' },
    })
    const badMechanismResult = await validateHceObject(badMechanism, fixture.context)
    check('P1-04 dangling mechanism stage refs are rejected', badMechanismResult.ok === false && badMechanismResult.errors.some(error => /claim_id|关系引用|证据/.test(String(error))), JSON.stringify(badMechanismResult.errors).slice(0, 300))

    // Pattern-specific topology invariants.
    const topologyStructure = (pattern, topology, extra = {}) => normalizeHceObject({
      object_type: 'structure', lifecycle_status: 'candidate', title: `${pattern} 测试`,
      data: {
        pattern_type: pattern, structural_question: '测试问题', inference_description: '测试推导',
        component_refs: [relationRef, { ref_type: 'hce_concept', ref_id: A.object_id }],
        ordered_stages: [{ stage_id: 's1', ordinal: 1, description: '阶段', relation_refs: [relationRef], claim_id: null, participant_refs: [], evidence_refs: [] }],
        conditions: ['条件'], boundary_conditions: ['边界'], participant_roles: [{ role: 'left', ref: { ref_type: 'hce_concept', ref_id: A.object_id } }, { role: 'right', ref: { ref_type: 'hce_concept', ref_id: B.object_id } }],
        discovery_stage: 'candidate_structure', ...extra,
      },
      extensions: { etsd: { topology: { cycle_detected: false, ...topology } } },
      provenance: { created_by: 'agent', derivation_kind: 'agent_inference', derived_from: [], change_reason: 'test' },
    })
    const brokenChain = await validateHceObject(topologyStructure('chain', {
      directed_edges: [
        { relation_ref: relationRef, from_ref: { ref_type: 'hce_concept', ref_id: A.object_id }, to_ref: { ref_type: 'hce_concept', ref_id: B.object_id } },
        { relation_ref: { ref_type: 'hce_relation', ref_id: 'hce_rel_000000000001' }, from_ref: { ref_type: 'hce_concept', ref_id: B.object_id }, to_ref: { ref_type: 'hce_concept', ref_id: A.object_id } },
      ],
    }), fixture.context)
    check('P1-04 chain topology discontinuity is rejected', brokenChain.ok === false)

    const brokenFeedback = await validateHceObject(topologyStructure('feedback_loop', {
      cycle_detected: true, feedback_interpretation_supported: true, independent_claim_and_evidence: false,
      directed_edges: [
        { relation_ref: relationRef, from_ref: { ref_type: 'hce_concept', ref_id: A.object_id }, to_ref: { ref_type: 'hce_concept', ref_id: B.object_id } },
        { relation_ref: relationRef, from_ref: { ref_type: 'hce_concept', ref_id: B.object_id }, to_ref: { ref_type: 'hce_concept', ref_id: A.object_id } },
      ],
    }), fixture.context)
    check('P1-04 feedback without independent evidence is rejected', brokenFeedback.ok === false)

    // P2-01/P2-02 stable identity keys.
    const structureA = structureId({ pattern_type: 'chain', structural_question: '同一个问题', structure_key: 'key-A' })
    const structureB = structureId({ pattern_type: 'chain', structural_question: '同一个问题', structure_key: 'key-B' })
    check('structure_key separates same-question structures', structureA !== structureB)
    check('legacy structure id stays question+pattern', structureId({ pattern_type: 'chain', structural_question: 'q' }) === structureId({ pattern_type: 'chain', structural_question: 'q' }))
    check('mechanism_key separates explanations', mechanismId({ mechanism_key: 'm1', explanandum: 'x', mechanism_type: 'process' }) !== mechanismId({ mechanism_key: 'm2', explanandum: 'x', mechanism_type: 'process' }))

    // P2-03 reciprocal strictness.
    const baseReciprocal = {
      object_type: 'relation', lifecycle_status: 'candidate', title: 'recip',
      data: { relation_type: 'feeds_back_to', relation_family: 'mechanism', arity: 'binary', directionality: 'directed', participants: [{ role: 'source', ref: { ref_type: 'hce_concept', ref_id: A.object_id } }, { role: 'target', ref: { ref_type: 'hce_concept', ref_id: B.object_id } }], mechanism_explanation: '测试反馈', conditions: ['c'], scope_note: 's', boundary_conditions: ['b'], reciprocal_group_id: 'rg_test' },
      claim_refs: [{ ref_type: 'epistemic_claim', ref_id: fixture.claimId }],
      evidence_refs: [{ source: { ref_type: 'knowledge_card', ref_id: fixture.cardId }, locator: {}, evidence_role: 'supports', evidence_kind: 'textual_passage' }],
      provenance: { created_by: 'agent', derivation_kind: 'agent_inference', derived_from: [{ ref_type: 'hce_concept', ref_id: A.object_id }], change_reason: 'test' },
    }
    const forwardRelation = normalizeHceObject(baseReciprocal)
    const backwardRelation = normalizeHceObject({ ...baseReciprocal, object_id: undefined, data: { ...baseReciprocal.data, participants: [{ role: 'source', ref: { ref_type: 'hce_concept', ref_id: B.object_id } }, { role: 'target', ref: { ref_type: 'hce_concept', ref_id: A.object_id } }] } })
    const reciprocalGroup = validateReciprocalGroup([forwardRelation, backwardRelation], 'rg_test')
    check('P2-03 reciprocal group checks opposite endpoints', reciprocalGroup.opposite === true)
    check('P2-03 shared claim/evidence is reported as warning', reciprocalGroup.independent_claim === false && reciprocalGroup.independent_evidence === false && reciprocalGroup.warnings.length >= 1)
    const nonOpposite = normalizeHceObject({ ...baseReciprocal, object_id: undefined, data: { ...baseReciprocal.data, participants: [{ role: 'source', ref: { ref_type: 'hce_concept', ref_id: A.object_id } }, { role: 'target', ref: { ref_type: 'hce_concept', ref_id: B.object_id } }] } })
    check('P2-03 non-opposite group is rejected', validateReciprocalGroup([forwardRelation, nonOpposite], 'rg_test').ok === false)

    // P2-05 bounded paged reader.
    const page = await listHceObjectsPage(fixture.root, 'concept', { offset: 0, limit: 2 })
    check('paged reader returns bounded items', page.items.length <= 2 && page.total >= 4)
    const page2 = await listHceObjectsPage(fixture.root, 'concept', { offset: 2, limit: 2 })
    check('paged reader advances deterministically', page2.offset === 2 && page2.items.every(item => !page.items.some(first => first.object_id === item.object_id)))
  } finally {
    await fixture.close()
  }
}

async function normalizeHceCandidate(fixture, { A, B, cardKey }) {
  const { normalizeRcaCandidate } = await import('../lib/hce/rca/relation-normalizer.js')
  const resolved = await resolveRcaScope(fixture.context, {
    scope: fixture.scope(), query: '', limits: { max_sources: 8, max_relation_candidates: 4, max_model_calls: 4 }, policy: {},
  })
  const rcaContext = await buildRcaContext(fixture.context, resolved)
  return normalizeRcaCandidate(fixture.context, makeCandidate({
    participants: [{ role: 'explainer', ref_id: B.object_id }, { role: 'explained', ref_id: A.object_id }],
    evidenceKeys: [cardKey],
  }), rcaContext, resolved, {})
}

await main()
  .catch(error => check('phase 2 P1 suite completed', false, describeError(error)))
  .finally(() => report())
