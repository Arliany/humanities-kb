/**
 * ACE commit-integrity checks.
 *
 * Two failures found by an end-to-end audit on 2026-12-06:
 *
 *   1. A run that exhausted `max_model_calls` still fell through to `stageCommit`.
 *      A full-mode run limited to two model calls committed a *new* workspace
 *      version that contained four dossiers but **zero** discipline maps, while the
 *      conceptions carried over from the previous version still cited
 *      `discipline_refs: ['economics', 'philosophy']`. Every later reader chased ids
 *      that resolved to nothing, and the previous, complete version was replaced.
 *
 *   2. `hce_synthesis_feedback operation=apply` wrote the model's `book_refs` /
 *      `discipline_refs` into the workspace without checking them against the
 *      workspace, so a reply mentioning a non-existent book produced a dangling
 *      reference in a version that is supposed to be the authoritative one.
 *
 * The invariant these checks defend: **a committed workspace version only cites
 * objects it actually contains**, and a truncated run commits nothing at all.
 *
 *   node --experimental-sqlite test/corpus-synthesis-commit-integrity-check.mjs
 */

import { createSuite, describeError } from './fixtures/hce-runner.mjs'
import { createAceFixture, createAceChat } from './fixtures/ace-fixture.mjs'
import { readWorkspaceSafe } from '../lib/hce/corpus-synthesis/workspace-store.js'
import { createRunState, stageCommit } from '../lib/hce/corpus-synthesis/orchestrator.js'
import { progressPercent } from '../lib/hce/corpus-synthesis/job-store.js'
import { applySynthesisFeedback } from '../lib/hce/corpus-synthesis/feedback.js'
import { ModelBudget } from '../lib/hce/corpus-synthesis/model.js'
import { resolveSynthesisOptions } from '../lib/hce/corpus-synthesis/constants.js'
import { submitSynthesisJob, waitForSynthesisJob, resumeSynthesisJob } from '../lib/hce/corpus-synthesis/runner.js'

const { check, report } = createSuite('ACE-COMMIT-INTEGRITY')

const conception = (id, refs) => ({
  conception_id: id,
  title: `观念 ${id}`,
  statement: `陈述 ${id}`,
  explanation: '解释',
  category: 'foundational',
  keywords: [],
  discipline_refs: refs.disciplines,
  book_refs: refs.books,
  source_card_refs: refs.cards,
  status: 'working',
  version: 1,
  created_at: '2026-12-01T00:00:00.000Z',
  updated_at: '2026-12-01T00:00:00.000Z',
})

/** Run a complete synthesis with the deterministic fake model. */
async function fullRun(fixture) {
  const { chat } = createAceChat(fixture)
  const started = await submitSynthesisJob({ root: fixture.root, config: fixture.config, chat }, { mode: 'full', max_workers: 2 })
  const finished = await waitForSynthesisJob(fixture.root, started.job_id, { timeoutMs: 120000 })
  return finished.job
}

async function budgetChecks() {
  const fixture = await createAceFixture()
  try {
    const complete = await fullRun(fixture)
    check('baseline run completes', complete?.status === 'completed', String(complete?.status))
    const before = await readWorkspaceSafe(fixture.root)
    const versionBefore = before.current?.workspace_version ?? null
    const mapsBefore = (before.current?.discipline_maps ?? []).length
    check('baseline has discipline maps', mapsBefore > 0, mapsBefore)

    const { chat } = createAceChat(fixture)
    const started = await submitSynthesisJob({ root: fixture.root, config: fixture.config, chat }, {
      mode: 'full',
      max_model_calls: 2,
      max_workers: 1,
    })
    const done = await waitForSynthesisJob(fixture.root, started.job_id, { timeoutMs: 120000 })
    const after = await readWorkspaceSafe(fixture.root)
    const versionAfter = after.current?.workspace_version ?? null

    check('budget run stops instead of hanging', done.job !== null && done.timedOut !== true, String(done.job?.status))
    check('budget run spends no more than its budget', (done.job?.progress?.model_calls ?? 0) <= 2, done.job?.progress?.model_calls)
    check('truncated run commits no new workspace version', versionAfter === versionBefore, `${versionBefore} -> ${versionAfter}`)
    check('truncated run keeps the previous discipline layer', (after.current?.discipline_maps ?? []).length === mapsBefore, (after.current?.discipline_maps ?? []).length)
    check('truncated run is resumable', done.job?.resumable === true, `${done.job?.status}/${done.job?.resumable}`)
    check('truncated run reports an honest progress percentage', progressPercent(done.job) < 100, progressPercent(done.job))
    check('truncated run explains why it stopped', String(done.job?.last_error ?? '').includes('预算'), String(done.job?.last_error ?? '').slice(0, 120))
    const resumed = await resumeSynthesisJob({ root: fixture.root, config: fixture.config, chat }, started.job_id)
    check('resume is accepted for a budget-stopped job', resumed.ok === true && resumed.accepted === true, String(resumed.message ?? ''))
  } finally {
    await fixture.close()
  }
}

async function commitChecks() {
  const fixture = await createAceFixture()
  try {
    await fullRun(fixture)
    const before = await readWorkspaceSafe(fixture.root)
    const knownCards = (before.current?.conceptions ?? []).flatMap(entry => entry.source_card_refs ?? [])
    const cardId = knownCards[0]

    // Commit a version whose overall layer still cites two disciplines while this
    // version contains only one map (as a partial rebuild would).
    const options = resolveSynthesisOptions({}, fixture.config)
    const state = await createRunState({
      root: fixture.root,
      runId: 'ace_run_20261206T000000_fixfix',
      jobId: 'ace_job_20261206T000000_fixfix',
      mode: 'incremental',
      options,
      context: { root: fixture.root, index: null, config: fixture.config },
      chat: null,
      modelLabel: null,
      budget: new ModelBudget(10),
    })
    state.inventory = {
      books: before.current.book_dossiers.map(dossier => ({ book_id: dossier.book_id, title: dossier.title, discipline: dossier.discipline })),
      cards: before.current.book_dossiers.flatMap(dossier => (dossier.source_card_refs ?? []).map(id => ({ card_id: id, book_ids: [dossier.book_id], chapter_ids: [], fingerprint: 'f' }))),
      chapters: [],
    }
    state.dossiers = new Map(before.current.book_dossiers.map(dossier => [dossier.book_id, dossier]))
    state.disciplineMaps = new Map([[(before.current.discipline_maps ?? [])[0].discipline_id, (before.current.discipline_maps ?? [])[0]]])
    state.cross = before.current.cross_disciplinary ?? null
    state.overall = {
      conceptions: [
        conception('cc_integrity0001', { disciplines: ['economics', 'philosophy', 'ghost'], books: ['bk_econ_01', 'bk_ghost'], cards: cardId ? [cardId] : [] }),
      ],
      conception_relations: [],
      overall_framework: { title: '框架', overview: '', narrative: '', tree: [] },
      open_questions: [],
      coverage_notes: [],
      warnings: [],
    }
    state.overallFingerprint = 'fp'
    state.selection = { kind: 'incremental', changed: new Set(), unchanged: new Set(), removed: [] }
    state.counters.books_processed = state.inventory.books.length
    const committed = await stageCommit(state)
    const after = await readWorkspaceSafe(fixture.root)
    const saved = (after.current?.conceptions ?? []).find(entry => entry.conception_id === 'cc_integrity0001')
    check('commit succeeds', committed.version === (before.current.workspace_version ?? 0) + 1, committed.version)
    check('commit keeps the one mapped discipline', (saved?.discipline_refs ?? []).join(',') === 'economics', JSON.stringify(saved?.discipline_refs))
    check('commit drops disciplines this version does not map', !(saved?.discipline_refs ?? []).includes('philosophy') && !(saved?.discipline_refs ?? []).includes('ghost'), JSON.stringify(saved?.discipline_refs))
    check('commit keeps books the version contains', (saved?.book_refs ?? []).includes('bk_econ_01'), JSON.stringify(saved?.book_refs))
    check('commit drops books the version does not contain', !(saved?.book_refs ?? []).includes('bk_ghost'), JSON.stringify(saved?.book_refs))
    check('commit records the integrity repair as a warning', (after.current?.warnings ?? []).some(warning => String(warning).includes('引用完整性')), JSON.stringify((after.current?.warnings ?? []).slice(-3)))
    check('commit marks the version completed_with_warnings', after.current?.generation_status === 'completed_with_warnings', after.current?.generation_status)
    const dangling = []
    const books = new Set((after.current?.book_dossiers ?? []).map(dossier => dossier.book_id))
    const maps = new Set((after.current?.discipline_maps ?? []).map(map => map.discipline_id))
    for (const entry of after.current?.conceptions ?? []) {
      for (const id of entry.book_refs ?? []) if (!books.has(id)) dangling.push(`${entry.conception_id}->book:${id}`)
      for (const id of entry.discipline_refs ?? []) if (!maps.has(id)) dangling.push(`${entry.conception_id}->discipline:${id}`)
    }
    check('committed workspace has no dangling book/discipline refs', dangling.length === 0, dangling.join(','))
  } finally {
    await fixture.close()
  }
}

async function feedbackChecks() {
  const fixture = await createAceFixture()
  try {
    await fullRun(fixture)
    const before = await readWorkspaceSafe(fixture.root)
    const current = before.current

    // A model reply that invents references must not reach the workspace.
    const bogus = createAceChat(fixture, {
      feedback: async () => JSON.stringify({
        patch: {
          statement: '修订后的表述',
          book_refs: ['bk_ghost', 'bk_econ_01'],
          discipline_refs: ['ghost_discipline', 'economics'],
        },
        merged: null,
        source_card_refs: [],
        rationale: 'test',
      }),
    })
    const target = (current.conceptions ?? []).find(entry => entry.status !== 'archived')
    const applied = await applySynthesisFeedback({ root: fixture.root, config: fixture.config, chat: bogus.chat }, {
      operation: 'apply',
      feedback: '补一个不存在的引用',
      target_id: target.conception_id,
    })
    check('apply accepts a valid patch', applied.ok === true, applied.code ?? '')
    const after = await readWorkspaceSafe(fixture.root)
    const saved = (after.current?.conceptions ?? []).find(entry => entry.conception_id === target.conception_id)
    check('feedback drops an unknown book ref', !(saved?.book_refs ?? []).includes('bk_ghost'), JSON.stringify(saved?.book_refs))
    check('feedback keeps a known book ref', (saved?.book_refs ?? []).includes('bk_econ_01'), JSON.stringify(saved?.book_refs))
    check('feedback drops an unknown discipline ref', !(saved?.discipline_refs ?? []).includes('ghost_discipline'), JSON.stringify(saved?.discipline_refs))
    check('feedback keeps a known discipline ref', (saved?.discipline_refs ?? []).includes('economics'), JSON.stringify(saved?.discipline_refs))
    check('feedback reports the dropped references', (applied.warnings ?? []).some(warning => String(warning).includes('不在当前工作区')), JSON.stringify((applied.warnings ?? []).slice(0, 3)))
  } finally {
    await fixture.close()
  }
}

async function main() {
  try {
    await budgetChecks()
    await commitChecks()
    await feedbackChecks()
  } catch (error) {
    check('commit-integrity suite completed', false, describeError(error))
  } finally {
    report()
  }
}

await main()
