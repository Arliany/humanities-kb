/**
 * ACE reuse-freshness checks.
 *
 * A layer fingerprint covers only its *inputs* (book / batch / card keys), never
 * the answer. So a discipline map distilled from still-empty dossiers carries the
 * same fingerprint as the map a rebuild would produce, and the old code reused it
 * silently: on 2026-12-01 six of seven maps still described empty dossiers after
 * the dossiers had been rebuilt, which in turn left the overall framework built on
 * a single discipline. Reuse must therefore also require the stored layer to be
 * newer than everything it summarises.
 *
 *   node test/corpus-synthesis-reuse-freshness-check.mjs
 */

import { createSuite } from './fixtures/hce-runner.mjs'
import { createAceFixture } from './fixtures/ace-fixture.mjs'
import { stageDisciplines } from '../lib/hce/corpus-synthesis/orchestrator.js'
import { disciplineFingerprint } from '../lib/hce/corpus-synthesis/ids.js'
import { ModelBudget } from '../lib/hce/corpus-synthesis/model.js'

const { check, report } = createSuite('ACE-REUSE-FRESHNESS')

const OLD = '2026-12-01T10:15:50.186Z'
const NEW = '2026-12-01T12:40:00.000Z'

const dossier = (bookId, updatedAt) => ({
  stage: 'dossier',
  book_id: bookId,
  title: `book ${bookId}`,
  discipline: 'economics',
  central_question: '问题',
  main_topics: ['主题'],
  core_conceptions: [{ term: '概念', explanation: '说明', source_card_refs: [] }],
  key_concepts: [],
  arguments: [],
  explanatory_patterns: [],
  relations_to_other_topics: [],
  open_questions: [],
  source_card_refs: [],
  coverage_ratio: 1,
  fingerprint: `dossier_fp_${bookId}`,
  generation_status: 'completed',
  updated_at: updatedAt,
})

const previousMap = (dossiers, updatedAt) => ({
  stage: 'discipline',
  discipline_id: 'economics',
  discipline_label: '经济学',
  book_refs: dossiers.map(entry => entry.book_id),
  recurring_topics: ['旧主题'],
  recurring_conceptions: [],
  core_questions: [],
  explanatory_patterns: [],
  differences_and_tensions: [],
  open_questions: [],
  warnings: [],
  generation_status: 'completed',
  updated_at: updatedAt,
  fingerprint: disciplineFingerprint('economics', dossiers.map(entry => entry.fingerprint)),
})

async function runStage(fixture, dossiers, previous) {
  let calls = 0
  const chat = async () => {
    calls += 1
    return JSON.stringify({ recurring_topics: ['新主题'], recurring_conceptions: [], core_questions: [], explanatory_patterns: [], differences_and_tensions: [], open_questions: [], warnings: [] })
  }
  const state = {
    root: fixture.root,
    runId: 'ace_run_reuse_check',
    chat,
    budget: new ModelBudget(10),
    options: { max_retries: 0, model_timeout_ms: 5000 },
    dossiers: new Map(dossiers.map(entry => [entry.book_id, entry])),
    previous: { current: { discipline_maps: [previous] } },
    counters: { discipline_maps_completed: 0, discipline_maps_reused: 0 },
    warnings: [],
  }
  const controls = { cancelled: () => false, paused: () => false, signal: undefined, onProgress: async () => {} }
  await stageDisciplines(state, controls)
  return { calls, map: [...(state.disciplineMaps?.values() ?? [])][0], reused: state.counters.discipline_maps_reused }
}

async function main() {
  const fixture = await createAceFixture()
  try {
    const dossiers = [dossier('bk_a', NEW), dossier('bk_b', NEW)]

    // 1. A map older than its dossiers must be rebuilt, not carried over.
    const stale = await runStage(fixture, dossiers, previousMap(dossiers, OLD))
    check('a map older than its dossiers is rebuilt', stale.calls === 1, `model calls=${stale.calls}`)
    check('the rebuilt map reports the new content', JSON.stringify(stale.map?.recurring_topics) === JSON.stringify(['新主题']), JSON.stringify(stale.map?.recurring_topics))
    check('a stale map is not counted as reused', stale.reused === 0, String(stale.reused))

    // 2. A map newer than its dossiers is still reused (no needless model calls).
    const fresh = await runStage(fixture, dossiers, previousMap(dossiers, '2026-12-01T13:00:00.000Z'))
    check('a map newer than its dossiers is reused', fresh.calls === 0, `model calls=${fresh.calls}`)
    check('a fresh map is counted as reused', fresh.reused === 1, String(fresh.reused))

    report()
  } finally {
    await fixture.cleanup?.()
  }
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
