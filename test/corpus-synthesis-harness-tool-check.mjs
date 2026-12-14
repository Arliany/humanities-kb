/**
 * ACE Harness-tool checks: registration, closed schemas, visibility/timeout
 * lists, and real execution through the tool definitions (submit -> status ->
 * get -> feedback), plus the model-unavailable and missing-workspace failures.
 *
 *   node test/corpus-synthesis-harness-tool-check.mjs
 */

import fs from 'node:fs/promises'

import { createSuite, describeError } from './fixtures/hce-runner.mjs'
import { createAceFixture, createAceChat, waitForAceJob } from './fixtures/ace-fixture.mjs'
import { buildTools } from '../lib/tools/index.js'
import { bindRoot, unbindRoot } from '../lib/core/root.js'
import { normalizeConfig } from '../lib/core/config.js'
import { readCurrent } from '../lib/hce/corpus-synthesis/workspace-store.js'

const { check, report } = createSuite('ACE-HARNESS-TOOL')

/** Adapter: the host LLM service streams text deltas. */
function fakeLlm(chat) {
  return {
    stream(request) {
      const prompt = request?.messages?.[0]?.content?.[0]?.text ?? ''
      return {
        [Symbol.asyncIterator]: async function* () {
          const text = await chat(prompt)
          yield { type: 'text-delta', text }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      }
    },
  }
}

async function main() {
  const fixture = await createAceFixture()
  const ace = createAceChat(fixture)
  const config = normalizeConfig({})
  bindRoot({ root: fixture.root, source: 'test' })
  try {
    const plugin = { ctx: { llm: fakeLlm(ace.chat) }, config }
    const definitions = buildTools(plugin)
    const byName = new Map(definitions.map(definition => [definition.name, definition]))
    const names = [...byName.keys()]
    check('five ACE tools are registered', ['hce_synthesize_all', 'hce_rebuild_book_dossier', 'hce_synthesis_status', 'hce_synthesis_get', 'hce_synthesis_feedback'].every(name => names.includes(name)))
    check('tool names stay unique', new Set(names).size === names.length)
    check('hce_think is preserved', names.includes('hce_think'))
    const synthesize = byName.get('hce_synthesize_all')
    check('synthesize requires no locator', synthesize.parameters.required === undefined)
    check('synthesize schema is closed', synthesize.parameters.additionalProperties === false)
    check('synthesize mode enum is closed', JSON.stringify(synthesize.parameters.properties.mode.enum) === JSON.stringify(['auto', 'full', 'incremental']))
    check('synthesize caps workers and model budget', synthesize.parameters.properties.max_workers.maximum === 4 && synthesize.parameters.properties.max_model_calls.maximum === 2000)
    check('status schema is closed and enumerates actions', byName.get('hce_synthesis_status').parameters.additionalProperties === false && byName.get('hce_synthesis_status').parameters.properties.action.enum.length === 5)
    check('get schema enumerates views', byName.get('hce_synthesis_get').parameters.properties.view.enum.length === 5)
    const rebuild = byName.get('hce_rebuild_book_dossier')
    check('rebuild requires title and source run', JSON.stringify(rebuild.parameters.required) === JSON.stringify(['book_title', 'source_run_id']))
    check('rebuild schema is closed', rebuild.parameters.additionalProperties === false)
    check('rebuild caps workers and model budget', rebuild.parameters.properties.max_workers.maximum === 3 && rebuild.parameters.properties.max_model_calls.maximum === 2000 && rebuild.parameters.properties.max_model_calls.default === 240)
    check('rebuild never accepts a path as source run', rebuild.parameters.properties.source_run_id.type === 'string' && !JSON.stringify(rebuild.parameters.properties).includes('path'))
    check('feedback schema enumerates operations', byName.get('hce_synthesis_feedback').parameters.properties.operation.enum.length === 5)

    const rootIndex = await fs.readFile(new URL('../index.js', import.meta.url), 'utf8')
    const readOnlyBlock = /const READ_ONLY = new Set\(\[([\s\S]*?)\]\)/.exec(rootIndex)?.[1] ?? ''
    check('hce_synthesis_get is listed as read-only', readOnlyBlock.includes('hce_synthesis_get'))
    check('hce_synthesis_status is not listed as read-only', !readOnlyBlock.includes('hce_synthesis_status'))
    check('hce_rebuild_book_dossier is not listed as read-only', !readOnlyBlock.includes('hce_rebuild_book_dossier'))
    check('all ACE tools have explicit timeouts', ['hce_synthesize_all', 'hce_synthesis_status', 'hce_synthesis_get', 'hce_synthesis_feedback'].every(name => rootIndex.includes(`${name}:`)))
    check('tool descriptions are Chinese and explain when to use them', ['hce_synthesize_all', 'hce_rebuild_book_dossier', 'hce_synthesis_status', 'hce_synthesis_get', 'hce_synthesis_feedback'].every(name => /[\u4e00-\u9fff]/.test(byName.get(name).description) && byName.get(name).description.length > 40))

    // Execute for real: submit fast, poll, read, and record feedback.
    const submit = await byName.get('hce_synthesize_all').execute({ mode: 'full', max_workers: 2, max_retries: 0 }, {})
    check('tool submit returns accepted and a job id', submit.ok === true && submit.accepted === true && typeof submit.job_id === 'string', JSON.stringify(submit).slice(0, 200))
    const waited = await waitForAceJob(fixture.root, submit.job_id, { timeoutMs: 60000, pollMs: 30 })
    check('tool-started job completes in the background', waited.job?.status === 'completed', JSON.stringify({ status: waited.job?.status, error: waited.job?.last_error }))

    const status = await byName.get('hce_synthesis_status').execute({ action: 'get', job_id: submit.job_id }, {})
    check('tool status reports progress and counts', status.ok === true && status.job.status === 'completed' && status.job.batches_completed > 0 && status.job.progress_percent === 100)
    const list = await byName.get('hce_synthesis_status').execute({ action: 'list', limit: 5 }, {})
    check('tool status list works', list.ok === true && Array.isArray(list.jobs) && list.jobs.length >= 1)

    const overview = await byName.get('hce_synthesis_get').execute({ view: 'overview' }, {})
    check('tool get overview returns the workspace', overview.ok === true && overview.available === true && overview.counts.conceptions === 3)
    check('tool get overview includes coverage and framework', overview.coverage.cards_total > 0 && typeof overview.overall_framework.title === 'string')
    const current = await readCurrent(fixture.root)
    const targetId = current.conceptions[0].conception_id
    const concept = await byName.get('hce_synthesis_get').execute({ view: 'concept', id: targetId }, {})
    check('tool get concept returns one conception and relations', concept.ok === true && concept.conception.conception_id === targetId && Array.isArray(concept.relations))
    const search = await byName.get('hce_synthesis_get').execute({ view: 'search', query: '制度 能动性' }, {})
    check('tool get search retrieves conceptions', search.ok === true && search.count >= 1)

    const suggested = await byName.get('hce_synthesis_feedback').execute({ operation: 'suggest', feedback: '可以补一点时间性。', target_id: targetId }, {})
    check('tool feedback suggest records without a version bump', suggested.ok === true && suggested.recorded === true && suggested.version === 1)

    const missing = await byName.get('hce_synthesis_get').execute({ view: 'concept', id: 'cc_000000000000' }, {})
    check('tool get reports a structured not-found', missing.ok === false && missing.code === 'ITEM_NOT_FOUND')

    // Model-unavailable host must fail loudly at submit, not create a fake job.
    const noModelPlugin = { ctx: {}, config }
    const noModelDefs = new Map(buildTools(noModelPlugin).map(definition => [definition.name, definition]))
    const noModel = await noModelDefs.get('hce_synthesize_all').execute({ mode: 'auto' }, {})
    check('missing model route fails with a structured code', noModel.ok === false && noModel.code === 'MODEL_UNAVAILABLE', JSON.stringify(noModel).slice(0, 200))

    // A second, empty library reports WORKSPACE_MISSING instead of guessing.
    const empty = await createAceFixture()
    try {
      unbindRoot()
      bindRoot({ root: empty.root, source: 'test' })
      const missingWorkspace = await byName.get('hce_synthesis_get').execute({ view: 'overview' }, {})
      check('missing workspace is reported explicitly', missingWorkspace.ok === false && missingWorkspace.code === 'WORKSPACE_MISSING')
    } finally {
      unbindRoot()
      bindRoot({ root: fixture.root, source: 'test' })
      await empty.close()
    }

    // Repair tool executes for real against the run that just completed.
    const sourceRunId = waited.job.run_id
    const refused = await byName.get('hce_rebuild_book_dossier').execute({ book_title: '不存在的书', source_run_id: sourceRunId }, {})
    check('rebuild reports an unknown book with a structured code', refused.ok === false && refused.code === 'BOOK_NOT_FOUND', JSON.stringify(refused).slice(0, 240))
    const rebuilt = await byName.get('hce_rebuild_book_dossier').execute({ book_title: '绩效社会的经济逻辑', source_run_id: sourceRunId, max_workers: 2, max_retries: 0, max_model_calls: 60 }, {})
    check('rebuild tool accepts a valid historical run', rebuilt.ok === true && rebuilt.accepted === true && rebuilt.mode === 'repair_book_dossier', JSON.stringify(rebuilt).slice(0, 240))
    check('rebuild acceptance reports the reused batches', rebuilt.preflight?.counts?.successful_batches >= 1 && rebuilt.preflight?.counts?.unique_analyzed_cards >= 1, JSON.stringify(rebuilt.preflight?.counts ?? {}))
    const repairedDone = await waitForAceJob(fixture.root, rebuilt.job_id, { timeoutMs: 60000, pollMs: 30 })
    check('rebuild job completes', ['completed', 'completed_with_warnings'].includes(repairedDone.job?.status), String(repairedDone.job?.last_error))
    const afterRepair = await byName.get('hce_synthesis_get').execute({ view: 'book', id: 'bk_econ_01' }, {})
    check('repaired dossier is readable through the tool', afterRepair.ok === true && ['single_pass', 'hierarchical'].includes(afterRepair.book.dossier_strategy) && afterRepair.book.generation_status !== 'failed', JSON.stringify({ strategy: afterRepair.book?.dossier_strategy, status: afterRepair.book?.generation_status }))
  } finally {
    unbindRoot()
    await fixture.close()
  }
}

await main()
  .catch(error => check('harness-tool suite completed', false, describeError(error)))
  .finally(() => report())
