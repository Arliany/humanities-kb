/**
 * ACE recovery and incremental checks.
 *
 * Recovery: a failed batch is retried on resume, while batches that already
 * succeeded are never paid for twice and never duplicated on disk.
 *
 * Incremental: only new/changed cards are re-analysed; unchanged books reuse
 * their dossier; a deleted source marks stale instead of deleting conceptions;
 * a no-change incremental pass calls the model zero times but still versions.
 *
 *   node test/corpus-synthesis-recovery-check.mjs
 */

import fs from 'node:fs/promises'

import { createSuite, describeError } from './fixtures/hce-runner.mjs'
import { createAceFixture, createAceChat, cardIdsInPrompt, waitForAceJob } from './fixtures/ace-fixture.mjs'
import { submitSynthesisJob, resumeSynthesisJob } from '../lib/hce/corpus-synthesis/runner.js'
import { readWorkspaceSafe } from '../lib/hce/corpus-synthesis/workspace-store.js'
import { readJsonl } from '../lib/core/fsx.js'
import { layout } from '../lib/core/paths.js'
import { saveCard } from '../lib/knowledge/store.js'

const { check, report } = createSuite('ACE-RECOVERY')

/** Record which batches were sent to the model. */
function recordingChat(fixture, options = {}) {
  const base = createAceChat(fixture)
  const batchCalls = []
  const stages = []
  const chat = async prompt => {
    const stage = /^ACE_STAGE:([a-z_]+)/.exec(prompt)?.[1] ?? 'unknown'
    stages.push(stage)
    if (stage === 'batch') {
      const ids = cardIdsInPrompt(prompt).sort()
      batchCalls.push(ids)
      if (typeof options.failWhen === 'function' && options.failWhen({ prompt, cardIds: ids })) return 'garbage reply'
    }
    return base.chat(prompt)
  }
  return { chat, batchCalls, stages }
}

const batchSets = records => records.map(record => (record.cards ?? []).map(card => card.card_id).sort().join(','))

async function main() {
  /* ------------------------------------------------- failure -> resume */
  const fixture = await createAceFixture()
  try {
    const failingCard = fixture.cards.find(card => card.title === '市场边界').card_id
    const first = recordingChat(fixture, { failWhen: ({ cardIds }) => cardIds.includes(failingCard) })
    const submitted = await submitSynthesisJob({ root: fixture.root, config: fixture.config, chat: first.chat }, { mode: 'full', max_workers: 1, max_retries: 0 })
    const firstDone = await waitForAceJob(fixture.root, submitted.job_id, { timeoutMs: 60000, pollMs: 30 })
    check('a failing batch does not fail the whole run', firstDone.job?.status === 'completed_with_warnings', JSON.stringify({ status: firstDone.job?.status, error: firstDone.job?.last_error }))
    const firstBatches = await readJsonl(layout(fixture.root).aceBatchResults(submitted.run_id))
    const successfulSets = new Set(batchSets(firstBatches))
    check('successful batches were persisted despite a failure', successfulSets.size > 0, String(successfulSets.size))
    check('failed batch is recorded in errors.jsonl', (await readJsonl(layout(fixture.root).aceErrors(submitted.run_id))).length > 0)

    const second = recordingChat(fixture)
    const resumed = await resumeSynthesisJob({ root: fixture.root, config: fixture.config, chat: second.chat }, submitted.job_id)
    check('failed job can be resumed', resumed.ok === true)
    const secondDone = await waitForAceJob(fixture.root, submitted.job_id, { timeoutMs: 60000, pollMs: 30 })
    check('resume completes the job', secondDone.job?.status === 'completed', JSON.stringify({ status: secondDone.job?.status, error: secondDone.job?.last_error }))
    const retriedSets = second.batchCalls
    check('resume only retries the failed batch', retriedSets.length === 1 && retriedSets[0].includes(failingCard), JSON.stringify(retriedSets))
    check('resume never re-calls a batch that already succeeded', retriedSets.every(set => !successfulSets.has(set.join(','))))
    const afterResume = await readJsonl(layout(fixture.root).aceBatchResults(submitted.run_id))
    check('resume does not duplicate finished batch results', afterResume.length === firstBatches.length + 1, `${firstBatches.length} -> ${afterResume.length}`)
    check('resume produces a committed workspace', (await readWorkspaceSafe(fixture.root)).available === true)
  } finally {
    await fixture.close()
  }

  /* ------------------------------------------------ incremental updates */
  const fixture2 = await createAceFixture()
  try {
    const chat1 = recordingChat(fixture2)
    const full = await submitSynthesisJob({ root: fixture2.root, config: fixture2.config, chat: chat1.chat }, { mode: 'full', max_workers: 2, max_retries: 0 })
    await waitForAceJob(fixture2.root, full.job_id, { timeoutMs: 60000, pollMs: 30 })
    const v1 = (await readWorkspaceSafe(fixture2.root)).current
    check('full run establishes workspace version 1', v1?.workspace_version === 1, String(v1?.workspace_version))
    const v1ConceptionIds = (v1?.conceptions ?? []).map(conception => conception.conception_id).sort()
    const unchangedCard = fixture2.cards.find(card => card.title === '主体能动性').card_id

    // A new card affects only its own book/chapter batch and the downstream layers.
    const added = await saveCard(fixture2.context, {
      type: 'concept',
      title: '新的公共理性概念',
      body: '## 语境定义\n公共理性指行动者在公共领域中以可共享理由进行论证的能力。\n## 概念边界\n不同于私人偏好或策略性妥协。\n## 理论功能\n解释制度合法性如何被主体共同建构。\n## 适用范围\n公共制度与审议情境。\n',
      book_ids: ['bk_phil_01'],
      chapter_ids: ['ch_phil_01a'],
      review_status: 'passed',
      confidence: 'medium',
    })
    const chat2 = recordingChat(fixture2)
    const incremental = await submitSynthesisJob({ root: fixture2.root, config: fixture2.config, chat: chat2.chat }, { mode: 'auto' })
    check('auto mode chooses incremental when a workspace exists', incremental.mode === 'incremental', incremental.mode)
    const incDone = await waitForAceJob(fixture2.root, incremental.job_id, { timeoutMs: 60000, pollMs: 30 })
    check('incremental run completes', incDone.job?.status === 'completed', JSON.stringify({ status: incDone.job?.status, error: incDone.job?.last_error }))
    check('incremental run analyses only the new card', chat2.batchCalls.length === 1 && chat2.batchCalls[0].length === 1 && chat2.batchCalls[0][0] === added.item_id, JSON.stringify(chat2.batchCalls))
    check('incremental run never reuses an unchanged card batch', chat2.batchCalls.every(set => !set.includes(unchangedCard)))
    const v2 = (await readWorkspaceSafe(fixture2.root)).current
    check('incremental run increments the workspace version', v2?.workspace_version === 2, String(v2?.workspace_version))
    check('incremental run preserves unchanged conception ids', (v2?.conceptions ?? []).map(conception => conception.conception_id).sort().join(',') === v1ConceptionIds.join(','))
    check('incremental coverage reports carried-over cards', (v2?.coverage?.cards_carried_over ?? 0) > 0, JSON.stringify(v2?.coverage))

    // A changed card is re-analysed, unchanged books are not.
    const changedCard = fixture2.cards.find(card => card.title === '制度激励').card_id
    await saveCard(fixture2.context, {
      id: changedCard,
      type: 'concept',
      title: '制度激励',
      body: '## 语境定义\n制度激励在修订后指制度通过可预期的奖惩塑造行动者选择。\n## 概念边界\n不同于单纯的强制。\n## 理论功能\n解释制度如何进入行动者的理由结构。\n## 适用范围\n组织与公共政策情境。\n',
      book_ids: ['bk_econ_01'],
      chapter_ids: ['ch_econ_01b'],
      review_status: 'passed',
      confidence: 'medium',
    })
    const chat3 = recordingChat(fixture2)
    const incremental2 = await submitSynthesisJob({ root: fixture2.root, config: fixture2.config, chat: chat3.chat }, { mode: 'incremental' })
    await waitForAceJob(fixture2.root, incremental2.job_id, { timeoutMs: 60000, pollMs: 30 })
    check('a modified card triggers only its own batch', chat3.batchCalls.length === 1 && chat3.batchCalls[0].includes(changedCard) && chat3.batchCalls[0].length === 1, JSON.stringify(chat3.batchCalls))
    check('incremental run after modification increments the version', (await readWorkspaceSafe(fixture2.root)).current?.workspace_version === 3)

    // Deleting a source file marks stale; it must not delete conceptions.
    const deletedCard = fixture2.cards.find(card => card.title === '道德动机').card_id
    await fs.rm(`${fixture2.root}/knowledge/concepts/${deletedCard}.md`, { force: true })
    const chat4 = recordingChat(fixture2)
    const incremental3 = await submitSynthesisJob({ root: fixture2.root, config: fixture2.config, chat: chat4.chat }, { mode: 'incremental' })
    const removedRun = await waitForAceJob(fixture2.root, incremental3.job_id, { timeoutMs: 60000, pollMs: 30 })
    const v4 = (await readWorkspaceSafe(fixture2.root)).current
    check('a removed source is recorded as stale, not fatal', Array.isArray(v4?.stale_source_refs) && v4.stale_source_refs.includes(deletedCard), JSON.stringify(v4?.stale_source_refs))
    check('removed source does not delete existing conceptions', (v4?.conceptions ?? []).length > 0)
    check('removed-source run reports the stale source in warnings', (v4?.warnings ?? []).some(warning => warning.includes('不存在') || warning.includes('不可解析')))
    check('removed-source run status is honest', ['completed', 'completed_with_warnings'].includes(removedRun.job?.status), String(removedRun.job?.status))

    // Nothing changed: no model call, but the version still advances.
    const versionBefore = (await readWorkspaceSafe(fixture2.root)).current?.workspace_version
    const chat5 = recordingChat(fixture2)
    const noop = await submitSynthesisJob({ root: fixture2.root, config: fixture2.config, chat: chat5.chat }, { mode: 'incremental' })
    const noopDone = await waitForAceJob(fixture2.root, noop.job_id, { timeoutMs: 30000, pollMs: 30 })
    check('no-change incremental makes zero batch calls', chat5.batchCalls.length === 0, JSON.stringify(chat5.batchCalls))
    check('no-change incremental still completes', noopDone.job?.status === 'completed', JSON.stringify({ status: noopDone.job?.status, error: noopDone.job?.last_error }))
    check('no-change incremental increments the version', (await readWorkspaceSafe(fixture2.root)).current?.workspace_version === versionBefore + 1, `${versionBefore} -> ${(await readWorkspaceSafe(fixture2.root)).current?.workspace_version}`)
    check('no-change incremental says so', (await readWorkspaceSafe(fixture2.root)).current?.warnings?.some(warning => warning.includes('没有新增或变化')))
  } finally {
    await fixture2.close()
  }
}

await main()
  .catch(error => check('recovery suite completed', false, describeError(error)))
  .finally(() => report())
