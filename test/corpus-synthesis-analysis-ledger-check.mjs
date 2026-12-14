/**
 * ACE per-card analysis ledger and coverage invariants (audit V17).
 *
 * Audit finding V17: workspace v0007 claimed `coverage_ratio=1` and
 * `cards_processed=6491`, while `bk_1feb07c02c1f`'s dossier recorded 206/210. Four
 * cards whose batch failed in the historical run (`batch_b3bc91655acb6f49`, reason
 * `Content Exists Risk`) were counted as `carried_over` by a later repair run that
 * only rebuilt *another* book, because `stageCommit()` equated "unchanged and not in
 * this run's batches" with "successfully analysed before".
 *
 * These checks pin the corrected rule:
 *   - only a ledger record `succeeded` + matching fingerprint may be carried over;
 *   - failed / skipped / unverified cards stay visible and keep coverage < 1;
 *   - a dossier is `completed` only when its whole input is covered;
 *   - the workspace is not `completed` while any card is unaccounted for.
 *
 *   node --experimental-sqlite test/corpus-synthesis-analysis-ledger-check.mjs
 */

import path from 'node:path'

import { createSuite, describeError } from './fixtures/hce-runner.mjs'
import { createAceFixture, createAceChat } from './fixtures/ace-fixture.mjs'
import { readWorkspaceSafe } from '../lib/hce/corpus-synthesis/workspace-store.js'
import { submitSynthesisJob, waitForSynthesisJob, submitBookRepairJob } from '../lib/hce/corpus-synthesis/runner.js'
import {
  appendAnalysisRecords,
  analysisLedgerPath,
  applyLedgerCoverage,
  latestByCard,
  readAnalysisRecords,
  resolveCardAnalysis,
  summarizeCards,
} from '../lib/hce/corpus-synthesis/analysis-ledger.js'

const { check, report } = createSuite('ACE-ANALYSIS-LEDGER')

const BROKEN_BOOK = 'bk_econ_02'      // its batch fails in the historical run
const TARGET_BOOK = 'bk_econ_01'      // the book a later repair rebuilds
const TARGET_TITLE = '绩效社会的经济逻辑'

/** Full run where one book's batches always return unusable JSON. */
async function runWithFailingBook(fixture) {
  const base = createAceChat(fixture)
  const { chat, calls } = createAceChat(fixture, {
    batch: async prompt => (prompt.includes(BROKEN_BOOK) ? 'not a json object' : base.chat(prompt)),
  })
  const started = await submitSynthesisJob({ root: fixture.root, config: fixture.config, chat }, { mode: 'full', max_workers: 1, max_retries: 0 })
  const done = await waitForSynthesisJob(fixture.root, started.job_id, { timeoutMs: 120000 })
  return { job: done.job, calls, started }
}

async function repairTarget(fixture, sourceRunId) {
  const { chat, calls } = createAceChat(fixture)
  const started = await submitBookRepairJob({ root: fixture.root, config: fixture.config, chat }, {
    book_title: TARGET_TITLE,
    source_run_id: sourceRunId,
    max_model_calls: 200,
    max_workers: 1,
  })
  const done = await waitForSynthesisJob(fixture.root, started.job_id, { timeoutMs: 180000 })
  return { started, job: done.job, calls }
}

// ---------------------------------------------------------------------------
async function testA() {
  // Test A — reproduce V17: failed cards must not be washed into 100% coverage.
  const fixture = await createAceFixture()
  try {
    const full = await runWithFailingBook(fixture)
    check('A1 historical run records a failed batch', (full.job?.coverage?.batches_failed ?? 0) > 0, JSON.stringify(full.job?.coverage?.batches_failed))
    const before = await readWorkspaceSafe(fixture.root)
    const brokenBefore = (before.current?.book_dossiers ?? []).find(dossier => dossier.book_id === BROKEN_BOOK)
    check('A2 broken book dossier is not complete before repair', brokenBefore !== undefined && (brokenBefore.coverage_ratio ?? 1) < 1, JSON.stringify({ ratio: brokenBefore?.coverage_ratio, processed: brokenBefore?.processed_card_count, total: brokenBefore?.source_card_count }))

    const repair = await repairTarget(fixture, full.started.run_id)
    check('A3 repair job reaches a terminal status', repair.job !== null, String(repair.job?.status))
    const after = await readWorkspaceSafe(fixture.root)
    const coverage = after.current?.coverage ?? {}
    check('A4 analysis coverage is below 1', (coverage.analysis_coverage_ratio ?? coverage.coverage_ratio ?? 1) < 1, JSON.stringify({ ratio: coverage.coverage_ratio, analysis: coverage.analysis_coverage_ratio }))
    check('A5 workspace is not reported as completed', after.current?.generation_status !== 'completed', String(after.current?.generation_status))
    check('A6 workspace does not claim every card covered', (coverage.cards_successful ?? coverage.cards_processed ?? 0) < (coverage.cards_total ?? 0), `${coverage.cards_successful ?? coverage.cards_processed}/${coverage.cards_total}`)
    check('A7 failed cards are counted as failed, not carried over', (coverage.cards_failed ?? 0) >= 1, JSON.stringify({ failed: coverage.cards_failed, carried: coverage.cards_carried_over }))
    const brokenAfter = (after.current?.book_dossiers ?? []).find(dossier => dossier.book_id === BROKEN_BOOK)
    check('A8 broken book dossier is degraded, not completed', brokenAfter?.generation_status !== 'completed', String(brokenAfter?.generation_status))
    const retry = coverage.retry_candidates?.items ?? []
    check('A9 retry queue lists the failed cards', retry.length >= 1 && retry.every(item => typeof item.card_id === 'string'), JSON.stringify(retry.slice(0, 3)))
    check('A10 retry queue carries a reason', retry.every(item => typeof item.reason === 'string' && item.reason !== ''), JSON.stringify(retry.slice(0, 2)))
    check('A11 every inventory card has exactly one analysis state', (coverage.cards_accounted ?? 0) === (coverage.cards_total ?? -1), JSON.stringify({ accounted: coverage.cards_accounted, total: coverage.cards_total }))
    check('A12 repair did not re-analyse the failed book', repair.calls.filter(call => call.stage === 'batch').length === 0, repair.calls.map(call => call.stage).join(','))
  } finally {
    await fixture.close()
  }
}

// ---------------------------------------------------------------------------
async function testB() {
  // Test B — a genuinely successful historical card is carried over at no cost.
  const fixture = await createAceFixture()
  try {
    const base = createAceChat(fixture)
    const started = await submitSynthesisJob({ root: fixture.root, config: fixture.config, chat: base.chat }, { mode: 'full', max_workers: 2 })
    const full = await waitForSynthesisJob(fixture.root, started.job_id, { timeoutMs: 120000 })
    check('B1 baseline run is complete', full.job?.status === 'completed', String(full.job?.status))
    const repair = await repairTarget(fixture, started.run_id)
    const after = await readWorkspaceSafe(fixture.root)
    const coverage = after.current?.coverage ?? {}
    check('B2 repair reuses successful cards', (coverage.cards_carried_over ?? 0) > 0, JSON.stringify({ carried: coverage.cards_carried_over, reprocessed: coverage.cards_reprocessed }))
    check('B3 repair does not re-run batch analysis', repair.calls.filter(call => call.stage === 'batch').length === 0, repair.calls.map(call => call.stage).join(','))
    check('B4 coverage stays complete', coverage.coverage_ratio === 1 && coverage.analysis_coverage_ratio === 1, JSON.stringify({ ratio: coverage.coverage_ratio, analysis: coverage.analysis_coverage_ratio }))
    check('B5 workspace stays completed', after.current?.generation_status === 'completed', String(after.current?.generation_status))
    check('B6 no card is reported failed', (coverage.cards_failed ?? 0) === 0 && (coverage.cards_unverified ?? 0) === 0, JSON.stringify({ failed: coverage.cards_failed, unverified: coverage.cards_unverified }))
    check('B7 target dossier is complete', (after.current?.book_dossiers ?? []).find(d => d.book_id === TARGET_BOOK)?.generation_status === 'completed', 'target dossier')
  } finally {
    await fixture.close()
  }
}

// ---------------------------------------------------------------------------
async function testC() {
  // Test C — a changed fingerprint invalidates the old success.
  const fixture = await createAceFixture()
  try {
    const base = createAceChat(fixture)
    const started = await submitSynthesisJob({ root: fixture.root, config: fixture.config, chat: base.chat }, { mode: 'full', max_workers: 2 })
    await waitForSynthesisJob(fixture.root, started.job_id, { timeoutMs: 120000 })
    const before = await readWorkspaceSafe(fixture.root)
    const changedCard = (before.current?.book_dossiers ?? [])
      .find(dossier => dossier.book_id === BROKEN_BOOK)?.source_card_refs?.[0]
    check('C1 a card to change exists', typeof changedCard === 'string' && changedCard !== '', String(changedCard))

    const { getCard } = await import('../lib/knowledge/store.js')
    const { saveCard } = await import('../lib/knowledge/store.js')
    const { openIndex } = await import('../lib/search/index.js')
    const card = await getCard({ root: fixture.root, index: null }, changedCard)
    const index = await openIndex(fixture.root)
    await saveCard({ root: fixture.root, index, config: fixture.config }, {
      type: card.meta.type,
      title: card.meta.title,
      body: `${card.body}\n## 补充\n新增一段内容以改变指纹。\n`,
      book_ids: card.meta.book_ids,
      chapter_ids: card.meta.chapter_ids,
      review_status: card.meta.review_status,
      confidence: card.meta.confidence,
    })
    index.close?.()

    const repair = await repairTarget(fixture, started.run_id)
    check('C2 repair completes', repair.job !== null, String(repair.job?.status))
    const after = await readWorkspaceSafe(fixture.root)
    const coverage = after.current?.coverage ?? {}
    check('C3 changed card is not carried over', (coverage.cards_unverified ?? 0) >= 1, JSON.stringify({ unverified: coverage.cards_unverified }))
    check('C4 coverage drops below 1', (coverage.analysis_coverage_ratio ?? coverage.coverage_ratio ?? 1) < 1, JSON.stringify({ ratio: coverage.coverage_ratio }))
    check('C5 workspace is not completed', after.current?.generation_status !== 'completed', String(after.current?.generation_status))
    const retry = coverage.retry_candidates?.items ?? []
    check('C6 changed card is queued for retry with a fingerprint reason', retry.some(item => item.card_id === changedCard && String(item.reason).includes('FINGERPRINT')), JSON.stringify(retry.slice(0, 3)))
  } finally {
    await fixture.close()
  }
}

// ---------------------------------------------------------------------------
async function testDE() {
  // Tests D/E — skipped cards and ledger conservation, on the resolution unit.
  const fixture = await createAceFixture()
  try {
    const inventory = {
      cards: [
        { card_id: 'k_ok', fingerprint: 'fp-ok', book_ids: ['bk_a'] },
        { card_id: 'k_changed', fingerprint: 'fp-new', book_ids: ['bk_a'] },
        { card_id: 'k_failed', fingerprint: 'fp-failed', book_ids: ['bk_b'] },
        { card_id: 'k_skipped', fingerprint: 'fp-skip', book_ids: ['bk_b'] },
        { card_id: 'k_pending', fingerprint: 'fp-pending', book_ids: ['bk_c'] },
        { card_id: 'k_unverified', fingerprint: 'fp-none', book_ids: ['bk_c'] },
      ],
    }
    await appendAnalysisRecords(fixture.root, [
      { card_id: 'k_ok', fingerprint: 'fp-ok', status: 'succeeded', run_id: 'ace_run_old' },
      { card_id: 'k_changed', fingerprint: 'fp-old', status: 'succeeded', run_id: 'ace_run_old' },
      { card_id: 'k_failed', fingerprint: 'fp-failed', status: 'failed', run_id: 'ace_run_old', reason: 'MODEL_FAILED' },
      { card_id: 'k_skipped', fingerprint: 'fp-skip', status: 'skipped', run_id: 'ace_run_old', reason: 'EMPTY_BODY' },
      { card_id: 'k_pending', fingerprint: 'fp-pending', status: 'pending', run_id: 'ace_run_old' },
    ])
    const resolution = await resolveCardAnalysis(fixture.root, inventory, { runId: 'ace_run_new' })
    const counts = resolution.counts
    check('D1 empty-body card counts as skipped, not successful', counts.skipped === 1, JSON.stringify(counts))
    check('D2 changed fingerprint counts as unverified', resolution.byCard.get('k_changed').effective === 'unverified', String(resolution.byCard.get('k_changed').effective))
    check('D3 no record counts as unverified', resolution.byCard.get('k_unverified').effective === 'unverified', String(resolution.byCard.get('k_unverified').effective))
    check('D4 skipped card is not in the successful set', resolution.byCard.get('k_skipped').effective !== 'carried_over', String(resolution.byCard.get('k_skipped').effective))
    check('E1 all six states are represented', counts.succeeded === 1 && counts.failed === 1 && counts.skipped === 1 && counts.pending === 1 && counts.unverified === 2, JSON.stringify(counts))
    check('E2 conservation: every card has exactly one state', counts.succeeded + counts.failed + counts.skipped + counts.pending + counts.unverified === counts.total, JSON.stringify(counts))
    check('E3 retry queue excludes the successful card', !resolution.retry.some(item => item.card_id === 'k_ok'), JSON.stringify(resolution.retry.map(i => i.card_id)))
    check('E4 retry queue includes failed/skipped/pending/unverified', resolution.retry.length === 5, String(resolution.retry.length))

    const bookA = summarizeCards(resolution, new Set(['k_ok', 'k_changed']))
    check('E5 book-level summary derives coverage from the ledger', bookA.total === 2 && bookA.succeeded === 1 && bookA.coverage_ratio === 0.5, JSON.stringify(bookA))
    check('E6 book-level summary is not complete', bookA.complete === false, String(bookA.complete))

    const completed = applyLedgerCoverage({ generation_status: 'completed' }, { total: 2, succeeded: 2, reprocessed: 0, carried_over: 2, failed: 0, skipped: 0, pending: 0, unverified: 0, coverage_ratio: 1, complete: true })
    check('E7 complete input keeps completed', completed.generation_status === 'completed' && completed.processed_card_count === 2, JSON.stringify(completed))
    const degraded = applyLedgerCoverage({ generation_status: 'completed' }, { total: 2, succeeded: 1, reprocessed: 1, carried_over: 0, failed: 1, skipped: 0, pending: 0, unverified: 0, coverage_ratio: 0.5, complete: false })
    check('D5 partial input downgrades a dossier to degraded', degraded.generation_status === 'degraded' && degraded.failed_card_count === 1, JSON.stringify(degraded))
    const failed = applyLedgerCoverage({ generation_status: 'completed' }, { total: 2, succeeded: 0, reprocessed: 0, carried_over: 0, failed: 2, skipped: 0, pending: 0, unverified: 0, coverage_ratio: 0, complete: false })
    check('D6 no successful card means the dossier failed', failed.generation_status === 'failed', String(failed.generation_status))

    const records = await readAnalysisRecords(fixture.root)
    check('E8 ledger is append-only and persisted', records.length >= 5 && latestByCard(records).size === 5, `${records.length} records`)
    check('E9 ledger file lives outside the workspace versions', analysisLedgerPath(fixture.root).includes('card-analysis-ledger.jsonl') && !analysisLedgerPath(fixture.root).includes('workspace'), analysisLedgerPath(fixture.root))
  } finally {
    await fixture.close()
  }
}

async function main() {
  try {
    await testA()
    await testB()
    await testC()
    await testDE()
  } catch (error) {
    check('analysis-ledger suite completed', false, describeError(error))
  } finally {
    report()
  }
}

await main()
