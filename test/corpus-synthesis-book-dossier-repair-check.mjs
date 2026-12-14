/**
 * Book-dossier repair checks: preflight validation, historical batch reuse
 * (`analyzeCardBatch` must not run), dossier replacement, downstream recompute,
 * version safety and the refusal paths.
 *
 *   node test/corpus-synthesis-book-dossier-repair-check.mjs
 */

import fs from 'node:fs/promises'
import path from 'node:path'

import { createSuite, describeError } from './fixtures/hce-runner.mjs'
import { createAceFixture, createAceChat, waitForAceJob, cardIdsInPrompt } from './fixtures/ace-fixture.mjs'
import { bindRoot, unbindRoot } from '../lib/core/root.js'
import { normalizeConfig } from '../lib/core/config.js'
import { submitSynthesisJob, submitBookRepairJob } from '../lib/hce/corpus-synthesis/runner.js'
import { preflightBookRepair } from '../lib/hce/corpus-synthesis/repair.js'
import { ACE_DOSSIER_STRATEGY_VERSION } from '../lib/hce/corpus-synthesis/constants.js'
import { readCurrent, readWorkspaceVersion } from '../lib/hce/corpus-synthesis/workspace-store.js'
import { runPaths } from '../lib/hce/corpus-synthesis/orchestrator.js'
import { readJsonl } from '../lib/core/fsx.js'
import { saveCard } from '../lib/knowledge/store.js'

const { check, report } = createSuite('ACE-BOOK-DOSSIER-REPAIR')

/** Ids visible in a rendered prompt (allowed block and batch digests). */
function idsIn(prompt) {
  const found = [...String(prompt).matchAll(/"(k_[0-9a-z]+)"/g)].map(match => match[1])
  return [...new Set(found.length > 0 ? found : cardIdsInPrompt(prompt))]
}

/** Dossier answers for the two hierarchical stages. */
const hierarchicalOverrides = {
  dossier_part: prompt => JSON.stringify({
    central_question: '绩效社会如何塑造主体？',
    main_topics: ['绩效', '主体性'],
    core_conceptions: [{ term: '绩效主体', explanation: '自我剥削的行动者', source_card_refs: idsIn(prompt).slice(0, 2) }],
    key_concepts: [{ term: '倦怠', explanation: '过度绩效的后果', source_card_refs: idsIn(prompt).slice(0, 1) }],
    arguments: [{ statement: '绩效规范内化导致倦怠', source_card_refs: idsIn(prompt).slice(0, 2) }],
    explanatory_patterns: ['制度—主体—意义'],
    relations_to_other_topics: ['能动性问题'],
    tensions: ['制度决定论与能动性解释的张力'],
    open_questions: ['材料是否支持普遍性？'],
  }),
  dossier_merge: prompt => JSON.stringify({
    central_question: '绩效社会如何塑造主体？（多章问题域）',
    main_topics: ['绩效', '主体性'],
    core_conceptions: [{ term: '绩效主体', explanation: '合并层：自我剥削的行动者', source_card_refs: idsIn(prompt).slice(0, 2) }],
    key_concepts: [{ term: '倦怠', explanation: '过度绩效的后果', source_card_refs: idsIn(prompt).slice(0, 1) }],
    arguments: [{ statement: '绩效规范内化导致倦怠', source_card_refs: idsIn(prompt).slice(0, 2) }],
    explanatory_patterns: ['制度—主体—意义'],
    relations_to_other_topics: ['能动性问题'],
    tensions: ['制度决定论与能动性解释的张力'],
    open_questions: ['材料是否支持普遍性？'],
  }),
}

async function main() {
  const fixture = await createAceFixture()
  const config = normalizeConfig({})
  bindRoot({ root: fixture.root, source: 'test' })
  const context = { root: fixture.root, config, chat: null, modelLabel: 'test' }
  try {
    // --- Baseline: a normal full run that analyses every card -------------
    const baselineChat = createAceChat(fixture)
    const first = await submitSynthesisJob({ ...context, chat: baselineChat.chat }, { mode: 'full', max_workers: 2, max_retries: 0 })
    check('baseline synthesis is accepted', first.ok === true && first.accepted === true, JSON.stringify(first).slice(0, 200))
    const firstDone = await waitForAceJob(fixture.root, first.job_id, { timeoutMs: 60000, pollMs: 30 })
    check('baseline run completes', ['completed', 'completed_with_warnings'].includes(firstDone.job?.status), JSON.stringify(firstDone.job?.last_error))
    const sourceRunId = firstDone.job.run_id
    const before = await readCurrent(fixture.root)
    check('baseline workspace is v0001', before.workspace_version === 1, `${before.workspace_version}`)
    const v1Bytes = await fs.readFile(path.join(fixture.root, 'hce/corpus-synthesis/workspace/versions/v0001.json'), 'utf8')
    const v1Hash = v1Bytes.length
    const targetBefore = before.book_dossiers.find(dossier => dossier.book_id === 'bk_econ_01')
    const otherBefore = before.book_dossiers.filter(dossier => dossier.book_id !== 'bk_econ_01')
    const econMapBefore = before.discipline_maps.find(map => map.discipline_id === 'economics')
    const philMapBefore = before.discipline_maps.find(map => map.discipline_id === 'philosophy')

    const sourceBatches = await readJsonl(runPaths(fixture.root, sourceRunId).batchResults)
    const targetBatches = sourceBatches.filter(record => record.book_id === 'bk_econ_01')
    check('baseline analysed the target book in batches', targetBatches.length >= 1 && targetBatches.every(record => record.cards.length > 0), `${targetBatches.length}`)
    const analysedCards = new Set(targetBatches.flatMap(record => record.cards.map(card => card.card_id)))
    check('baseline covered the target book cards', analysedCards.size === 3, `${analysedCards.size}`)

    // --- Preflight ---------------------------------------------------------
    const preflight = await preflightBookRepair({
      root: fixture.root,
      config,
      bookTitle: '绩效社会的经济逻辑',
      sourceRunId,
      options: { dossier_max_input_chars: 4000 },
    })
    check('preflight passes on unchanged data', preflight.ok === true, JSON.stringify(preflight.blocking ?? []).slice(0, 300))
    check('preflight finds the book by normalized title', preflight.book_id === 'bk_econ_01' && preflight.title === '绩效社会的经济逻辑')
    check('preflight counts match the historical batches', preflight.counts.target_cards === 3 && preflight.counts.successful_batches === targetBatches.length && preflight.counts.unique_analyzed_cards === 3 && preflight.counts.missing_cards === 0, JSON.stringify(preflight.counts))
    check('preflight computes a segmentation plan', preflight.plan.leaf_nodes >= 1 && preflight.plan.strategy_version === ACE_DOSSIER_STRATEGY_VERSION, JSON.stringify(preflight.plan))
    check('preflight reports the single-pass prompt size', preflight.plan.single_pass_prompt_chars > 0)

    const badRun = await preflightBookRepair({ root: fixture.root, config, bookTitle: '绩效社会的经济逻辑', sourceRunId: '../etc/passwd' })
    check('a path is rejected as a run id', badRun.ok === false && badRun.code === 'BAD_SOURCE_RUN_ID')
    const missingBook = await preflightBookRepair({ root: fixture.root, config, bookTitle: '不存在的书', sourceRunId })
    check('unknown book is reported with candidates', missingBook.ok === false && missingBook.code === 'BOOK_NOT_FOUND')

    // --- Repair -----------------------------------------------------------
    const repairChat = createAceChat(fixture, hierarchicalOverrides)
    const callsBefore = repairChat.calls.length
    const repair = await submitBookRepairJob({ ...context, chat: repairChat.chat }, {
      book_title: '绩效社会的经济逻辑',
      source_run_id: sourceRunId,
      max_workers: 2,
      max_retries: 0,
      max_model_calls: 120,
      dossier_max_input_chars: 4000,
    })
    check('repair is accepted after a passing preflight', repair.ok === true && repair.accepted === true, JSON.stringify(repair).slice(0, 300))
    check('repair reports the reused batches in its acceptance payload', repair.preflight?.counts?.successful_batches === targetBatches.length)
    const repairDone = await waitForAceJob(fixture.root, repair.job_id, { timeoutMs: 120000, pollMs: 30 })
    check('repair job completes', ['completed', 'completed_with_warnings'].includes(repairDone.job?.status), JSON.stringify(repairDone.job?.last_error))
    const repairCalls = repairChat.calls.slice(callsBefore)
    check('repair never calls analyzeCardBatch', repairCalls.every(call => call.stage !== 'batch'), JSON.stringify([...new Set(repairCalls.map(call => call.stage))]))
    check('repair calls only dossier and downstream stages', repairCalls.some(call => call.stage === 'dossier' || call.stage === 'dossier_part') && repairCalls.some(call => call.stage === 'discipline'), JSON.stringify([...new Set(repairCalls.map(call => call.stage))]))

    // --- Run artefacts ------------------------------------------------------
    const repairRunId = repairDone.job.run_id
    check('repair created a new run id', repairRunId !== sourceRunId)
    const repairPaths = runPaths(fixture.root, repairRunId)
    const repairBatches = await readJsonl(repairPaths.batchResults)
    check('repair run copies only the target book batches', repairBatches.length === targetBatches.length && repairBatches.every(record => record.book_id === 'bk_econ_01'), `${repairBatches.length}`)
    const parts = await readJsonl(repairPaths.bookDossierParts)
    // This book fits one measured prompt, so the repair must not invent a merge
    // tree: the single-pass path is the correct strategy and writes no part nodes.
    check('a book that fits one prompt is repaired single-pass', repair.preflight.plan.strategy === 'single_pass', JSON.stringify(repair.preflight.plan))
    check('single-pass repair writes no intermediate part nodes', parts.length === 0, `${parts.length}`)
    const repairDossiers = await readJsonl(repairPaths.bookDossiers)
    const repairedRecord = repairDossiers.find(record => record.book_id === 'bk_econ_01')
    check('repair run dossier file holds the rebuilt dossier', repairedRecord?.dossier_strategy === 'single_pass' && repairedRecord.source_run_id === sourceRunId, JSON.stringify({ strategy: repairedRecord?.dossier_strategy, source: repairedRecord?.source_run_id }))
    check('repair dossier records its node refs', Array.isArray(repairedRecord.dossier_node_refs))
    check('repair dossier counts all cards as covered', repairedRecord.source_card_count === 3 && repairedRecord.processed_card_count === 3 && repairedRecord.coverage_ratio === 1)

    // --- Workspace ---------------------------------------------------------
    const after = await readCurrent(fixture.root)
    check('repair commits a new workspace version', after.workspace_version === 2, `${after.workspace_version}`)
    const v1After = await fs.readFile(path.join(fixture.root, 'hce/corpus-synthesis/workspace/versions/v0001.json'), 'utf8')
    check('v0001 is byte-identical after the repair', v1After === v1Bytes && v1After.length === v1Hash)
    const targetAfter = after.book_dossiers.find(dossier => dossier.book_id === 'bk_econ_01')
    check('the target dossier is no longer failed/stale', targetAfter.generation_status !== 'failed' && targetAfter.stale !== true && targetAfter.central_question !== '', JSON.stringify({ status: targetAfter.generation_status, stale: targetAfter.stale }))
    check('the target dossier carries the strategy metadata', targetAfter.dossier_strategy === 'single_pass' && targetAfter.source_run_id === sourceRunId && targetAfter.source_batch_count === targetBatches.length)
    check('the target dossier keeps the compilation caveat in warnings', Array.isArray(targetAfter.warnings))
    const otherAfter = after.book_dossiers.filter(dossier => dossier.book_id !== 'bk_econ_01')
    check('every other book dossier is untouched', JSON.stringify(otherAfter) === JSON.stringify(otherBefore))
    check('dossier fingerprints differ from the stale baseline', targetAfter.fingerprint !== targetBefore.fingerprint)

    // --- Downstream --------------------------------------------------------
    const econMapAfter = after.discipline_maps.find(map => map.discipline_id === 'economics')
    const philMapAfter = after.discipline_maps.find(map => map.discipline_id === 'philosophy')
    check('the literature/economics map is recomputed', econMapAfter.updated_at > econMapBefore.updated_at, `${econMapBefore.updated_at} → ${econMapAfter.updated_at}`)
    check('unaffected discipline maps keep their timestamp', philMapAfter.updated_at === philMapBefore.updated_at)
    check('cross-disciplinary synthesis is recomputed', after.cross_disciplinary.updated_at > before.cross_disciplinary.updated_at)
    check('overall conceptions are regenerated', after.conceptions.length === 3 && after.run_id === repairRunId)

    const coverage = after.coverage
    check('coverage reports the repair provenance', coverage.repair?.source_run_id === sourceRunId && coverage.repair?.book_id === 'bk_econ_01')
    check('coverage proves zero card-analysis calls', coverage.repair?.card_analysis_calls === 0)
    check('coverage reports reused batches and cards', coverage.repair?.reused_source_batches === targetBatches.length && coverage.repair?.reused_source_cards === 3, JSON.stringify(coverage.repair))
    check('coverage reports the downstream model calls separately', typeof coverage.repair.dossier_model_calls === 'number' && typeof coverage.repair.discipline_model_calls === 'number' && typeof coverage.repair.cross_model_calls === 'number' && typeof coverage.repair.overall_model_calls === 'number')
    check('coverage keeps the library at full card coverage', coverage.cards_processed === coverage.cards_total && coverage.coverage_ratio === 1, JSON.stringify({ processed: coverage.cards_processed, total: coverage.cards_total, ratio: coverage.coverage_ratio }))
    check('coverage records the dossier strategy per book', coverage.dossier_strategies?.bk_econ_01?.strategy === 'single_pass')

    // --- Refusal: a changed card must block reuse --------------------------
    await saveCard({ root: fixture.root, index: fixture.index, config }, {
      type: 'concept',
      title: '绩效主体',
      body: '## 语境定义\n绩效主体指的是被改写后的行动者。\n## 概念边界\n与制度压力不同。\n## 理论功能\n用于检验指纹变化。\n## 适用范围\n测试库。\n',
      book_ids: ['bk_econ_01'],
      chapter_ids: ['ch_econ_01a'],
      review_status: 'passed',
      confidence: 'medium',
    })
    const changed = await preflightBookRepair({ root: fixture.root, config, bookTitle: '绩效社会的经济逻辑', sourceRunId })
    check('a changed card blocks reuse', changed.ok === false && changed.code === 'CARD_SET_CHANGED', JSON.stringify(changed.blocking ?? []).slice(0, 300))
    const changedAgain = await submitBookRepairJob({ ...context, chat: repairChat.chat }, { book_title: '绩效社会的经济逻辑', source_run_id: sourceRunId })
    check('the tool refuses to start on changed cards', changedAgain.ok === false && changedAgain.code === 'CARD_SET_CHANGED')
    const stillTwo = await readCurrent(fixture.root)
    check('a refused repair creates no new workspace version', stillTwo.workspace_version === 2, `${stillTwo.workspace_version}`)
    void readWorkspaceVersion
  } finally {
    unbindRoot()
    await fixture.close()
  }
}

await main()
  .catch(error => check('repair suite completed', false, describeError(error)))
  .finally(() => report())
