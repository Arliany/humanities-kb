/**
 * HCE Phase 2 — RCA scope, budget, focus snapshot and dry-run containment.
 *
 *   node test/hce-rca-scope-check.mjs
 */

import fs from 'node:fs/promises'
import path from 'node:path'

import { createSuite, describeError } from './fixtures/hce-runner.mjs'
import { createRcaFixture, createQueueChat, makeCandidate, promptData } from './fixtures/rca-fixture.mjs'
import { rcaSnippetKey, proposeHceRelations, RCA_CODES, resolveRcaScope } from '../lib/hce/rca/index.js'
import { listHceObjects } from '../lib/hce/store.js'
import { listClaims } from '../lib/epistemic/store.js'
import { layout } from '../lib/core/paths.js'
import { appendJsonl, writeJson } from '../lib/core/fsx.js'

const { check, report } = createSuite('HCE-RCA-SCOPE')

async function main() {
  const fixture = await createRcaFixture()
  try {
    const { A, B } = fixture.concepts
    const cardKey = rcaSnippetKey({ ref_type: 'knowledge_card', ref_id: fixture.cardId })

    const empty = await resolveRcaScope(fixture.context, { scope: {}, query: '', limits: {} })
    check('empty scope is refused before any model call', empty.ok === false && empty.errors.some(error => error.code === RCA_CODES.SCOPE_EMPTY))

    const oversized = await resolveRcaScope(fixture.context, {
      scope: { concept_refs: [A.object_id] },
      limits: { max_sources: 9999 },
    })
    check('limits above the hard cap are refused', oversized.ok === false && oversized.errors.some(error => error.code === RCA_CODES.SCOPE_TOO_LARGE))

    const badRef = await resolveRcaScope(fixture.context, {
      scope: { concept_refs: ['hce_cpt_ffffffffffff'] },
    })
    check('unresolved scope ref is reported', badRef.ok === false && badRef.errors.some(error => error.code === RCA_CODES.REFERENCE_UNRESOLVED))

    const badType = await resolveRcaScope(fixture.context, {
      scope: { card_refs: [A.object_id] },
    })
    check('scope ref type mismatch is refused', badType.ok === false)

    const badSnapshot = await resolveRcaScope(fixture.context, {
      scope: { concept_refs: [A.object_id] },
      focus_snapshot_ref: 'hce_snap_ffffffffffff',
    })
    check('missing focus snapshot is refused', badSnapshot.ok === false && badSnapshot.errors.some(error => error.code === RCA_CODES.REFERENCE_UNRESOLVED))

    const good = await resolveRcaScope(fixture.context, {
      scope: fixture.scope(),
      focus_snapshot_ref: fixture.snapshot.object_id,
      lens_refs: [{ ref_type: 'hce_lens', ref_id: fixture.lens.object_id }],
      limits: { max_sources: 8, max_relation_candidates: 5, max_model_calls: 6 },
      policy: {},
      query: '',
    })
    check('valid scope resolves', good.ok === true, JSON.stringify(good.errors))
    check('focus snapshot is read, not recomputed', good.focus_snapshot.data.snapshot_hash === fixture.snapshot.data.snapshot_hash)
    check('lens refs resolve', good.scope.lens_refs.length === 1)

    const queryOnly = await resolveRcaScope(fixture.context, { scope: {}, query: '集体认同如何形成' })
    check('query without authorization is not a scope', queryOnly.ok === false)
    const queryAllowed = await resolveRcaScope(fixture.context, { scope: { query_authorized: true }, query: '集体认同如何形成' })
    check('authorized query is a legal scope', queryAllowed.ok === true)

    // Cross-book is opt-in. Add a second catalog book so both resolve.
    const otherBook = 'bk_otherbook01'
    await appendJsonl(path.join(fixture.root, 'catalog', 'books.jsonl'), {
      book_id: otherBook, title: '第二本书', authors: [], year: 2026, language: 'zh', chapters: 1, status: 'partial',
    })
    const crossBook = await resolveRcaScope(fixture.context, { scope: { book_ids: [fixture.bookId, otherBook] } })
    check('cross-book scope is refused by default', crossBook.ok === false && crossBook.errors.some(error => /跨书/.test(error.message)))
    const crossBookAllowed = await resolveRcaScope(fixture.context, { scope: { book_ids: [fixture.bookId, otherBook], allow_cross_book: true } })
    check('explicit cross-book scope is allowed', crossBookAllowed.ok === true)

    // Dry run: run report written, no Relation and no Claim.
    const relationsBefore = await listHceObjects(fixture.root, 'relation')
    const claimsBefore = await listClaims(fixture.root)
    const chat = createQueueChat([{ candidates: [makeCandidate({
      participants: [{ role: 'explainer', ref_id: B.object_id }, { role: 'explained', ref_id: A.object_id }],
      evidenceKeys: [cardKey],
    })] }])
    const result = await proposeHceRelations({ ...fixture.context, chat: chat.chat }, {
      request_id: 'req_scope_dry',
      scope: fixture.scope(),
      focus_snapshot_ref: fixture.snapshot.object_id,
      query: '',
      limits: { max_sources: 8, max_relation_candidates: 4, max_model_calls: 4 },
      policy: { adjudicate_with_model: false },
      dry_run: true,
    })
    check('dry run completes with a run id', result.ok === true && String(result.run_id).startsWith('rca_run_'), JSON.stringify(result.errors ?? []).slice(0, 200))
    check('dry run writes a run report', await fs.readFile(layout(fixture.root).rcaRunFile(result.run_id), 'utf8').then(() => true).catch(() => false))
    check('dry run writes no HCE relation', (await listHceObjects(fixture.root, 'relation')).length === relationsBefore.length)
    check('dry run writes no Claim', (await listClaims(fixture.root)).length === claimsBefore.length)
    check('run report contains the candidate', result.candidate_refs.length === 1)
    check('prompt marks source material as data', chat.calls[0].prompt.includes('待分析材料') && chat.calls[0].prompt.includes('<DATA>'))
    check('prompt carries only existing snippet keys', promptData(chat.calls[0].prompt)?.snippets?.some(snippet => snippet.snippet_key === cardKey))
    check('focus snapshot only shapes attention context', promptData(chat.calls[0].prompt)?.focus?.primary_focus === fixture.focus.data.primary_focus)

    // Missing model seam is a structured failure, not a crash.
    const noModel = await proposeHceRelations(fixture.context, { scope: fixture.scope(), limits: { max_sources: 8 } })
    check('missing model is reported structurally', noModel.ok === false && noModel.errors.some(error => error.code === RCA_CODES.MODEL_UNAVAILABLE || error.code === RCA_CODES.LAYER_FAILED), JSON.stringify(noModel.errors).slice(0, 200))

    // Run state cannot be rewound.
    const runAfter = JSON.parse(await fs.readFile(layout(fixture.root).rcaRunFile(result.run_id), 'utf8'))
    check('finished run records a terminal status', ['completed', 'completed_with_warnings'].includes(runAfter.status), runAfter.status)
  } finally {
    await fixture.close()
  }
}

await main()
  .catch(error => check('scope suite completed', false, describeError(error)))
  .finally(() => report())
