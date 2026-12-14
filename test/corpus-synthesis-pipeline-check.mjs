/**
 * ACE pipeline checks: an end-to-end run over a small fixture produces every
 * layer (batches -> dossiers -> discipline maps -> cross -> overall -> workspace),
 * every conception reference is resolvable, and a partially failing run still
 * produces an explicitly partial workspace.
 *
 *   node test/corpus-synthesis-pipeline-check.mjs
 */

import fs from 'node:fs/promises'

import { createSuite, describeError } from './fixtures/hce-runner.mjs'
import { createAceFixture, createAceChat, waitForAceJob } from './fixtures/ace-fixture.mjs'
import { submitSynthesisJob } from '../lib/hce/corpus-synthesis/runner.js'
import { readWorkspaceSafe } from '../lib/hce/corpus-synthesis/workspace-store.js'
import { buildInventory } from '../lib/hce/corpus-synthesis/inventory.js'
import { readJsonl } from '../lib/core/fsx.js'
import { layout } from '../lib/core/paths.js'

const { check, report } = createSuite('ACE-PIPELINE')

async function runFixture(overrides = {}) {
  const fixture = await createAceFixture()
  const ace = createAceChat(fixture, overrides)
  const preservedCard = fixture.cards.find(card => card.title === '绩效主体')
  const cardFile = `${fixture.root}/knowledge/concepts/${preservedCard.card_id}.md`
  const beforeCard = await fs.readFile(cardFile, 'utf8')
  const submitted = await submitSynthesisJob({ root: fixture.root, config: fixture.config, chat: ace.chat }, { mode: 'full', max_workers: 2, max_retries: 0 })
  if (submitted.ok !== true) throw new Error(`submit failed: ${JSON.stringify(submitted)}`)
  const waited = await waitForAceJob(fixture.root, submitted.job_id, { timeoutMs: 60000, pollMs: 50 })
  return { fixture, ace, submitted, job: waited.job, timedOut: waited.timedOut, cardFile, beforeCard }
}

async function main() {
  const first = await runFixture()
  try {
    const { fixture, ace, submitted, job } = first
    check('submit returns a job id immediately with queued status', submitted.accepted === true && submitted.status === 'queued' && submitted.job_id.startsWith('ace_job_'))
    check('job reaches a terminal completed state', job?.status === 'completed', JSON.stringify({ status: job?.status, error: job?.last_error }))
    check('every pipeline stage was reached', job?.stage === 'workspace_commit', String(job?.stage))
    check('batch results were persisted', (job?.progress?.batches_completed ?? 0) > 0 && job?.progress?.batches_completed === job?.progress?.batches_total, JSON.stringify(job?.progress))
    check('coverage counts are non-zero and bounded', job?.coverage?.cards_total > 0 && job?.coverage?.cards_processed === job?.coverage?.cards_total, JSON.stringify(job?.coverage))

    const safe = await readWorkspaceSafe(fixture.root)
    check('workspace exists and parses', safe.available === true, safe.reason ?? '')
    const current = safe.current
    check('workspace version is 1 after the first run', current.workspace_version === 1, String(current.workspace_version))
    check('generation_status is completed', current.generation_status === 'completed', current.generation_status)
    check('book dossiers exist for every book plus the unassigned group', (current.book_dossiers ?? []).length === 4, JSON.stringify((current.book_dossiers ?? []).map(dossier => dossier.book_id)))
    check('discipline maps cover known disciplines and the unknown group', ['economics', 'philosophy'].every(discipline => (current.discipline_maps ?? []).some(map => map.discipline_id === discipline)) && (current.discipline_maps ?? []).some(map => map.discipline_id === 'unknown'), JSON.stringify((current.discipline_maps ?? []).map(map => map.discipline_id)))
    check('cross-disciplinary result is persisted', current.cross_disciplinary !== null && current.cross_disciplinary !== undefined)
    check('overall conceptions are generated', (current.conceptions ?? []).length === 3, String((current.conceptions ?? []).length))
    check('conception relations are typed', (current.conception_relations ?? []).length === 2 && (current.conception_relations ?? []).every(relation => ['relates_to', 'supports', 'extends', 'contrasts_with', 'part_of', 'derived_from'].includes(relation.type)))
    check('framework has a tree', (current.overall_framework?.tree ?? []).length === 2)

    const inventory = await buildInventory(fixture.context)
    const knownCards = new Set(inventory.cards.map(card => card.card_id))
    const badRefs = []
    for (const conception of current.conceptions ?? []) {
      for (const ref of conception.source_card_refs ?? []) if (!knownCards.has(ref)) badRefs.push(`${conception.conception_id}->${ref}`)
    }
    check('every conception source ref resolves to a real card', badRefs.length === 0, badRefs.join(','))
    check('conceptions carry stable ids and working status', (current.conceptions ?? []).every(conception => /^cc_[a-f0-9]{12}$/.test(conception.conception_id) && conception.status === 'working'))
    const relationIds = new Set((current.conceptions ?? []).map(conception => conception.conception_id))
    check('relations only point at surviving conceptions', (current.conception_relations ?? []).every(relation => relationIds.has(relation.from) && relationIds.has(relation.to)))

    const runId = submitted.run_id
    for (const file of ['inventory.json', 'source-manifest.json', 'batch-results.jsonl', 'book-dossiers.jsonl', 'discipline-maps.jsonl', 'cross-disciplinary-results.jsonl', 'overall-conceptions.jsonl', 'checkpoints.jsonl', 'summary.md']) {
      const exists = await fs.stat(`${layout(fixture.root).aceRunDir(runId)}/${file}`).then(() => true).catch(() => false)
      check(`run artefact exists: ${file}`, exists)
    }
    const batches = await readJsonl(layout(fixture.root).aceBatchResults(runId))
    check('batch results are unique by batch key', new Set(batches.map(batch => batch.batch_key)).size === batches.length)
    const summary = await fs.readFile(layout(fixture.root).aceSummary(runId), 'utf8')
    check('summary states AI synthesis is not author text', summary.includes('工作性成果') && summary.includes('覆盖'))
    check('model was called for every layer', ['batch', 'dossier', 'discipline', 'cross', 'overall'].every(stage => ace.calls.some(call => call.stage === stage)), JSON.stringify([...new Set(ace.calls.map(call => call.stage))]))

    const afterCard = await fs.readFile(first.cardFile, 'utf8')
    check('the synthesis run does not modify an original knowledge card', afterCard === first.beforeCard)
    const { listHceObjects } = await import('../lib/hce/store.js')
    const formalCounts = await Promise.all(['theory', 'lens', 'framework'].map(type => listHceObjects(fixture.root, type).then(objects => objects.length).catch(() => 0)))
    check('the synthesis run publishes no formal HCE objects', formalCounts.every(count => count === 0), JSON.stringify(formalCounts))
  } finally {
    await first.fixture.close()
  }

  // A target inside one book fails every attempt; the run must still produce an
  // honest partial workspace instead of pretending full coverage.
  const second = await runFixture({
    batch: (prompt) => {
      if (prompt.includes('bk_econ_02')) return 'unusable reply'
      return JSON.stringify({
        main_topics: ['主题'],
        core_concepts: [{ term: '概念', explanation: '解释', source_card_refs: [] }],
        propositions: [],
        explanatory_relations: [],
        connectable_topics: [],
        unresolved: [],
        source_card_refs: [],
      })
    },
  })
  try {
    const { job } = second
    check('partial run is completed_with_warnings, not silently completed', job?.status === 'completed_with_warnings', JSON.stringify({ status: job?.status, error: job?.last_error }))
    const safe = await readWorkspaceSafe(second.fixture.root)
    check('partial run still commits a workspace', safe.available === true)
    check('partial run reports failed batches', (safe.current?.coverage?.batches_failed ?? 0) > 0, JSON.stringify(safe.current?.coverage))
    check('partial run records warnings', (safe.current?.warnings ?? []).some(warning => warning.includes('失败')))
    check('partial run does not claim full coverage', (safe.current?.coverage?.cards_processed ?? 0) < (safe.current?.coverage?.cards_total ?? 1))
  } finally {
    await second.fixture.close()
  }
}

await main()
  .catch(error => check('pipeline suite completed', false, describeError(error)))
  .finally(() => report())
