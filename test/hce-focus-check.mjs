/**
 * HCE Phase 1 — three-level learning focus and immutable intent snapshots (§15.5).
 *
 *   node test/hce-focus-check.mjs
 */

import { createSuite, describeError } from './fixtures/hce-runner.mjs'
import { createHceFixture } from './fixtures/hce-fixture.mjs'
import { makeFocus, makeGap, ref } from './fixtures/hce-objects.mjs'
import { normalizeHceObject } from '../lib/hce/model.js'
import { validateHceObject } from '../lib/hce/validate.js'
import {
  createLearningFocusProfile, createLearningIntentSnapshot, getLearningIntentSnapshot,
  getLearningFocusProfile, listLearningFocusProfiles, resolveLearningFocus, reviseLearningFocusProfile,
} from '../lib/hce/focus.js'
import { createHceObject } from '../lib/hce/store.js'

const { check, report } = createSuite('HCE-FOCUS')

async function main() {
  const fixture = await createHceFixture()
  try {
    const longTerm = await createLearningFocusProfile(fixture.context, makeFocus(fixture, {
      level: 'long_term', primaryFocus: '解释集体认同的形成机制',
      priorities: ['机制', '制度条件'], questions: ['制度如何调节认同？'],
    }))
    const book = await createLearningFocusProfile(fixture.context, makeFocus(fixture, {
      level: 'book', bookId: fixture.bookId, primaryFocus: '读懂本书的仪式理论',
      priorities: ['仪式'], questions: ['仪式如何维持边界？'],
    }))
    const task = await createLearningFocusProfile(fixture.context, makeFocus(fixture, {
      level: 'task', jobId: 'job_hce_focus_1', bookId: fixture.bookId, primaryFocus: '整理第三章的机制论证',
      priorities: ['文本细读'], questions: ['第三章的推理链是否完整？'],
    }))
    check('three focus levels persist', longTerm.created === true && book.created === true && task.created === true)
    check('listing returns every level', (await listLearningFocusProfiles(fixture.root)).length === 3)

    const resolved = resolveLearningFocus({
      profiles: [longTerm.object, book.object, task.object],
      jobId: 'job_hce_focus_1',
      bookId: fixture.bookId,
    })
    check('the task focus wins primary_focus', resolved.resolved_focus.primary_focus === '整理第三章的机制论证', resolved.resolved_focus.primary_focus)
    check('compatible long-term priorities are merged, not dropped', resolved.resolved_focus.attention_priorities.includes('机制') && resolved.resolved_focus.attention_priorities.includes('文本细读'), JSON.stringify(resolved.resolved_focus.attention_priorities))
    check('every resolved field carries a trace', Array.isArray(resolved.resolution_trace) && resolved.resolution_trace.length >= 3)

    const explicit = resolveLearningFocus({
      profiles: [longTerm.object, task.object],
      jobId: 'job_hce_focus_1',
      instruction: { primary_focus: '优先解释制度条件', explicit: true, source: 'user' },
    })
    check('an explicit user override is applied', explicit.resolved_focus.primary_focus === '优先解释制度条件')
    check('an explicit override is recorded as such', explicit.resolution_trace.some(entry => entry.field === 'primary_focus' && entry.explicit === true))

    // A task scope may not silently erase a long-term priority: keep it, and say why.
    const conflicting = makeFocus(fixture, {
      level: 'task', jobId: 'job_hce_conflict', primaryFocus: '只看制度条件',
      priorities: ['制度'], excluded: ['机制'],
    })
    const conflictResolution = resolveLearningFocus({ profiles: [longTerm.object, conflicting], jobId: 'job_hce_conflict' })
    check('a conflicting task keeps the long-term target and reports a conflict', conflictResolution.conflicts.length > 0 && conflictResolution.resolved_focus.attention_priorities.includes('机制'), JSON.stringify(conflictResolution.conflicts))

    // Snapshots are immutable and reused by job id.
    const snapshot = await createLearningIntentSnapshot(fixture.context, 'job_hce_focus_1', [longTerm.object.object_id, book.object.object_id, task.object.object_id], {
      raw_text: '这周先把第三章的机制论证整理清楚。',
      source: 'user_message',
    })
    check('snapshot is created', snapshot.created === true && String(snapshot.snapshot.data.snapshot_hash).length > 0)
    const originalHash = snapshot.snapshot.data.snapshot_hash
    const originalResolved = JSON.stringify(snapshot.snapshot.data.resolved_focus)

    await reviseLearningFocusProfile(fixture.context, longTerm.object.object_id, { primary_focus: '完全不同的长期目标' }, '用户改变了长期目标')
    const again = await createLearningIntentSnapshot(fixture.context, 'job_hce_focus_1', [longTerm.object.object_id, book.object.object_id, task.object.object_id])
    check('the same job reuses its original snapshot', again.reused === true && again.snapshot.data.snapshot_hash === originalHash)
    check('snapshot keeps the resolved focus from creation time', JSON.stringify(again.snapshot.data.resolved_focus) === originalResolved)

    const secondJob = await createLearningIntentSnapshot(fixture.context, 'job_hce_focus_2', [longTerm.object.object_id])
    check('a different job gets a different snapshot', secondJob.snapshot.object_id !== snapshot.snapshot.object_id)

    const loaded = await getLearningIntentSnapshot(fixture.root, snapshot.snapshot.object_id)
    check('snapshot can be read back by id', loaded !== undefined && loaded.data.job_id === 'job_hce_focus_1')

    // An unapproved research gap cannot change a formal focus profile.
    const proposed = await createHceObject(fixture.context, makeGap(fixture, { title: '未批准缺口', proposalStatus: 'proposed' }))
    let gapRefused = null
    try {
      await createLearningFocusProfile(fixture.context, makeFocus(fixture, {
        level: 'long_term', title: '被缺口改写的目标', primaryFocus: '转向未批准方向',
        gapRefs: [ref('hce_gap', proposed.object.object_id)],
      }))
    } catch (error) {
      gapRefused = error
    }
    check('an unapproved gap cannot rewrite a long-term focus', gapRefused !== null, String(gapRefused?.message ?? ''))

    const approved = await createHceObject(fixture.context, makeGap(fixture, {
      title: '已批准缺口', proposalStatus: 'approved',
      data: { description: '制度维度的材料仍然缺口，经用户批准先补该方向。' },
      userDecision: { approved: true, by: 'user', at: new Date().toISOString() }, decisionReason: '用户同意先补制度维度材料。',
    }))
    const allowed = await createLearningFocusProfile(fixture.context, makeFocus(fixture, {
      level: 'long_term', title: '已批准的调整', primaryFocus: '补制度维度',
      gapRefs: [ref('hce_gap', approved.object.object_id)],
    }))
    check('an approved gap may inform a focus change', allowed.created === true)

    const focusRead = await getLearningFocusProfile(fixture.root, longTerm.object.object_id)
    check('focus profile revision keeps a history file', focusRead.object_version !== '1.0.0', focusRead.object_version)

    // Contract-level checks for the focus data.
    const badLevel = normalizeHceObject(makeFocus(fixture, { level: 'weekly' }))
    const badLevelResult = await validateHceObject(badLevel, fixture.context)
    check('unknown focus level is rejected', badLevelResult.ok === false && badLevelResult.fatal === true)
  } finally {
    await fixture.close()
  }
}

await main()
  .catch(error => check('focus suite completed', false, describeError(error)))
  .finally(() => report())
