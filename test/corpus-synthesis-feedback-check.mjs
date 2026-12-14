/**
 * ACE conversational-correction checks: suggest / apply / merge / archive /
 * restore, ambiguous-target protection, version history, and reference pruning.
 *
 *   node test/corpus-synthesis-feedback-check.mjs
 */

import { createSuite, describeError } from './fixtures/hce-runner.mjs'
import { createAceFixture, createAceChat, waitForAceJob } from './fixtures/ace-fixture.mjs'
import { submitSynthesisJob } from '../lib/hce/corpus-synthesis/runner.js'
import { readCurrent, readFeedback, readWorkspaceVersion } from '../lib/hce/corpus-synthesis/workspace-store.js'
import { applySynthesisFeedback, resolveFeedbackTarget } from '../lib/hce/corpus-synthesis/feedback.js'

const { check, report } = createSuite('ACE-FEEDBACK')

async function buildWorkspace(fixture) {
  const ace = createAceChat(fixture)
  const job = await submitSynthesisJob({ root: fixture.root, config: fixture.config, chat: ace.chat }, { mode: 'full', max_workers: 2, max_retries: 0 })
  const waited = await waitForAceJob(fixture.root, job.job_id, { timeoutMs: 60000, pollMs: 30 })
  if (waited.job?.status !== 'completed') throw new Error(`workspace build failed: ${JSON.stringify({ status: waited.job?.status, error: waited.job?.last_error })}`)
  return readCurrent(fixture.root)
}

async function main() {
  const fixture = await createAceFixture()
  try {
    const initial = await buildWorkspace(fixture)
    const target = initial.conceptions.find(conception => conception.title === '制度与能动性的双向构成')
    const second = initial.conceptions.find(conception => conception.title === '绩效规范的内化机制')
    const third = initial.conceptions.find(conception => conception.title === '市场边界的工作性假设')
    check('workspace built for feedback', initial.workspace_version === 1 && initial.conceptions.length === 3)

    /* apply: explicit target, new version, old version untouched */
    const applied = await applySynthesisFeedback({ root: fixture.root, config: fixture.config, chat: createAceChat(fixture).chat }, {
      operation: 'apply',
      feedback: '这个观念忽略了主体能动性，请补充。',
      target_id: target.conception_id,
    })
    check('apply succeeds on an explicit target', applied.ok === true && applied.version === 2, JSON.stringify({ ok: applied.ok, code: applied.code, message: applied.message }))
    check('apply returns a diff of changed fields', applied.ok === true && Array.isArray(applied.diff?.changed_fields) && applied.diff.changed_fields.includes('statement'))
    const afterApply = await readCurrent(fixture.root)
    const revised = afterApply.conceptions.find(conception => conception.conception_id === target.conception_id)
    check('apply produces a revised conception', revised.statement.includes('抵抗') && revised.status === 'revised' && revised.version === 2, JSON.stringify({ status: revised.status, version: revised.version }))
    check('apply marks the framework and discipline maps as needing refresh', afterApply.overall_framework.needs_refresh === true && (afterApply.discipline_maps ?? []).some(map => map.needs_refresh === true))
    const oldVersion = await readWorkspaceVersion(fixture.root, 1)
    check('old version keeps the original statement', oldVersion.conceptions.find(conception => conception.conception_id === target.conception_id).statement === target.statement)
    check('feedback history records the applied change', (await readFeedback(fixture.root, 10)).some(record => record.operation === 'apply' && record.version_after === 2))

    /* ambiguity: equal candidates must not be modified */
    const ambiguous = await applySynthesisFeedback({ root: fixture.root, config: fixture.config, chat: createAceChat(fixture).chat }, {
      operation: 'apply',
      feedback: '制度 绩效',
    })
    check('equally plausible targets are refused', ambiguous.ok === false && ambiguous.code === 'TARGET_AMBIGUOUS', JSON.stringify({ code: ambiguous.code, candidates: ambiguous.candidates?.length }))
    check('ambiguous feedback changes nothing', (await readCurrent(fixture.root)).workspace_version === 2)
    const resolved = resolveFeedbackTarget(await readCurrent(fixture.root), { feedback: '制度 绩效' })
    check('ambiguity lists candidates for confirmation', resolved.ok === false && resolved.candidates.length >= 2)

    /* suggest: record only */
    const suggested = await applySynthesisFeedback({ root: fixture.root, config: fixture.config, chat: createAceChat(fixture).chat }, {
      operation: 'suggest',
      feedback: '也许还可以讨论制度的时间性。',
      target_id: target.conception_id,
    })
    check('suggest records a suggestion without a new version', suggested.ok === true && suggested.recorded === true && suggested.version === 2)
    check('suggest leaves the current conception unchanged', (await readCurrent(fixture.root)).conceptions.find(conception => conception.conception_id === target.conception_id).statement === revised.statement)
    check('suggest is stored in feedback history', (await readFeedback(fixture.root, 10)).some(record => record.operation === 'suggest' && record.applied !== true))

    /* merge: archive originals, keep history, add a derived conception */
    const merged = await applySynthesisFeedback({ root: fixture.root, config: fixture.config, chat: createAceChat(fixture).chat }, {
      operation: 'merge',
      feedback: '这两个观念其实是同一回事，请合并。',
      target_ids: [target.conception_id, second.conception_id],
    })
    check('merge succeeds', merged.ok === true && merged.version === 3, JSON.stringify({ ok: merged.ok, code: merged.code, message: merged.message }))
    const afterMerge = await readCurrent(fixture.root)
    check('merge keeps originals as archived history', afterMerge.conceptions.filter(conception => [target.conception_id, second.conception_id].includes(conception.conception_id)).every(conception => conception.status === 'archived'))
    const mergedConception = afterMerge.conceptions.find(conception => (conception.merged_from ?? []).length === 2)
    check('merge creates one merged conception', mergedConception !== undefined && (mergedConception.title ?? '').length > 0)
    check('merge records derived_from relations', (afterMerge.conception_relations ?? []).some(relation => relation.type === 'derived_from' && relation.from === mergedConception.conception_id))
    check('merged conception is retrievable and active', mergedConception.status === 'working')

    /* archive: soft only */
    const archived = await applySynthesisFeedback({ root: fixture.root, config: fixture.config, chat: createAceChat(fixture).chat }, {
      operation: 'archive',
      feedback: '这个观念以后不再使用。',
      target_id: third.conception_id,
    })
    check('archive succeeds', archived.ok === true && archived.version === 4, JSON.stringify({ code: archived.code, message: archived.message }))
    const afterArchive = await readCurrent(fixture.root)
    check('archive keeps the record with archived status', afterArchive.conceptions.find(conception => conception.conception_id === third.conception_id).status === 'archived')

    /* restore: new version, no history deleted */
    const restored = await applySynthesisFeedback({ root: fixture.root, config: fixture.config, chat: createAceChat(fixture).chat }, {
      operation: 'restore',
      feedback: '恢复到之前的版本。',
      version: 1,
    })
    check('restore commits a new version', restored.ok === true && restored.version === 5 && restored.restored_from === 1, JSON.stringify({ code: restored.code, message: restored.message }))
    const afterRestore = await readCurrent(fixture.root)
    check('restored content matches the old version', afterRestore.conceptions.find(conception => conception.conception_id === target.conception_id).statement === target.statement)
    check('restore does not delete intermediate versions', (await readWorkspaceVersion(fixture.root, 4)) !== undefined && (await readWorkspaceVersion(fixture.root, 3)) !== undefined)

    /* invalid refs are pruned with a warning, never written */
    const badRefChat = async prompt => JSON.stringify({
      patch: { explanation: '补充：来源需要核对。' },
      merged: null,
      source_card_refs: ['k_does_not_exist', target.source_card_refs?.[0] ?? 'k_also_missing'],
      rationale: '引用校验测试',
    })
    const pruned = await applySynthesisFeedback({ root: fixture.root, config: fixture.config, chat: badRefChat }, {
      operation: 'apply',
      feedback: '请补充来源说明。',
      target_id: target.conception_id,
    })
    check('invalid source references are reported', pruned.ok === true && (pruned.warnings ?? []).some(warning => warning.includes('k_does_not_exist')), JSON.stringify(pruned.warnings))
    const afterPrune = await readCurrent(fixture.root)
    check('invalid source references are not written', afterPrune.conceptions.find(conception => conception.conception_id === target.conception_id).source_card_refs.every(ref => ref !== 'k_does_not_exist'))
    const readable = []
    for (const version of [1, 2, 3, 4, 5, 6]) readable.push((await readWorkspaceVersion(fixture.root, version)) !== undefined)
    check('all feedback versions remain readable', readable.every(Boolean), JSON.stringify(readable))
  } finally {
    await fixture.close()
  }
}

await main()
  .catch(error => check('feedback suite completed', false, describeError(error)))
  .finally(() => report())
