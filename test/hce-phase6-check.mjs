/**
 * Phase 6 guarded research execution / practice / review loop.
 *
 *   node test/hce-phase6-check.mjs
 */

import { createSuite, describeError } from './fixtures/hce-runner.mjs'
import { createPcdFixture } from './fixtures/pcd-fixture.mjs'
import { proposeResearchGaps, decideResearchGap } from '../lib/hce/pcd/index.js'
import {
  createResearchExecution, approveResearchPlan, startResearchExecution,
  recordPracticeStage, adjudicateExecutionObservations, buildExecutionReviewItems,
  proposePcdFeedback, closeResearchExecution, getResearchExecutionReport,
} from '../lib/hce/phase6/index.js'
import { getHceObject } from '../lib/hce/store.js'
import { getLearningIntentSnapshot } from '../lib/hce/focus.js'

const { check, report } = createSuite('HCE-PHASE6')

const plan = {
  research_question: '符号边界与制度条件如何共同塑造集体认同？',
  theory_candidates: [
    { name: '符号边界理论', role: 'primary' },
    { name: '制度条件理论', role: 'alternative' },
  ],
  alternative_explanation: '制度条件单独解释群体边界，符号只是副产品',
  materials: ['本书第 1-2 章'],
  methods: ['受控比较案例'],
  falsification_conditions: ['符号变化而边界不变时，符号机制被削弱'],
  risks: ['单案例外部效度低'],
  expected_observations: ['边界符号使用频率'],
  ethics: ['不涉及人类受试者'],
}

const frame = {
  problem: '解释集体认同在当代城市群体中如何形成', phenomena: '群体边界随符号使用与制度安排变化',
  mechanism_hypothesis: '符号与制度共同塑造群体边界', normative_concerns: '避免把群体身份本质化或污名化',
  context: '当代城市中的多群体文化情境', user_goal: '形成可检验、可被反例修正的解释',
}
const fit = {
  candidates: [{ name: '符号边界理论', role: 'primary' }, { name: '制度条件理论', role: 'alternative' }],
  selected: '符号边界理论，因其解释符号实践',
  mismatch: '原理论针对传统部落，本案例是城市群体',
}
const design = {
  concept_mapping: '符号边界→边界标记，制度条件→资源规则',
  mechanism_map: '符号使用→边界维持',
  methods: '受控比较案例与过程追踪', assumptions: '符号使用增加则边界更清晰',
  ethics: '不收集个人身份信息', verification: '若符号减少边界不变则修正',
}
const log = {
  observed: '符号使用增加，边界维持', counterexamples: '一个群体制度变化但符号未变',
  feedback: '成员认为符号具有重要意义', ethics_notes: '未发生实际伦理问题',
}

async function main() {
  const fixture = await createPcdFixture()
  try {
    const mined = await proposeResearchGaps({ ...fixture.context, chat: fixture.pcdChat().chat }, fixture.pcdRequest({ dry_run: false }))
    const gapId = mined.committed[0].object_id

    // Unapproved Gap cannot start a formal research task.
    let blocked = false
    try {
      await createResearchExecution(fixture.context, { gap_id: gapId, focus_snapshot_ref: fixture.snapshot.object_id, plan })
    } catch (error) { blocked = error.code === 'R6_GAP_NOT_APPROVED' }
    check('unapproved Gap blocks execution', blocked)

    await decideResearchGap(fixture.context, gapId, { actor: 'user', confirmed: true, action: 'approve', reason: '批准研究' })
    const created = await createResearchExecution(fixture.context, {
      gap_id: gapId, focus_snapshot_ref: fixture.snapshot.object_id, plan,
      related_refs: [{ ref_type: 'hce_concept', ref_id: fixture.concepts.A.object_id }],
    })
    check('execution starts in plan_review', created.execution.status === 'plan_review')
    check('execution pins immutable focus snapshot', created.execution.focus_snapshot_hash === fixture.snapshot.data.snapshot_hash)

    let startBlocked = false
    try { await startResearchExecution(fixture.context, created.execution.execution_id) } catch (error) { startBlocked = error.code === 'R6_PLAN_NOT_APPROVED' }
    check('execution cannot start before plan approval', startBlocked)

    let modelApprovalBlocked = false
    try { await approveResearchPlan(fixture.context, created.execution.execution_id, { actor: 'model', confirmed: true, reason: 'x' }) } catch { modelApprovalBlocked = true }
    check('model cannot approve research plan', modelApprovalBlocked)
    await approveResearchPlan(fixture.context, created.execution.execution_id, { actor: 'user', confirmed: true, reason: '计划可执行' })
    const started = await startResearchExecution(fixture.context, created.execution.execution_id)
    check('approved plan starts execution', started.execution.status === 'executing')

    const executionId = created.execution.execution_id
    await recordPracticeStage(fixture.context, executionId, 'frame', frame)
    await recordPracticeStage(fixture.context, executionId, 'fit', fit)
    await recordPracticeStage(fixture.context, executionId, 'design', design)
    const logged = await recordPracticeStage(fixture.context, executionId, 'log', log)
    check('practice log moves to awaiting_adjudication', logged.execution.status === 'awaiting_adjudication')
    check('practice case id is stored', typeof logged.execution.practice_case_id === 'string')

    // not_recorded must not be treated as absence.
    const bad = await adjudicateExecutionObservations(fixture.context, executionId, [
      { kind: 'not_recorded', description: '没有记录群体反馈', treated_as_absent: true },
    ])
    check('not_recorded cannot become negative evidence', bad.ok === false && bad.errors.some(error => error.code === 'R6_OBSERVATION_INVALID'))

    const adjudicated = await adjudicateExecutionObservations(fixture.context, executionId, [
      { kind: 'observed', description: '符号使用增加与边界维持同时出现', method: '参与观察' },
      { kind: 'negative_result', description: '制度变化未导致边界变化' },
      { kind: 'not_recorded', description: '未记录成员私下讨论' },
    ], {
      claim_text: '符号使用增加与群体边界维持存在可观察关联', claim_type: 'empirical',
      assessment_basis: '来自单次实践观察', uncertainty_reason: '不能排除制度条件',
      inference_steps: ['观察符号使用', '观察边界变化'],
    })
    check('observations adjudicated without saving claims', adjudicated.ok === true && adjudicated.claim_candidate.saved !== true)
    check('not_recorded stays distinct from negative_result', adjudicated.execution.observations.some(o => o.observation_type === 'not_recorded') && adjudicated.execution.observations.some(o => o.observation_type === 'negative_result'))

    const reviews = await buildExecutionReviewItems(fixture.context, executionId)
    check('review items use object version + content hash', reviews.items.length === 1 && /@v[\d.]+#/.test(reviews.items[0].review_identity))

    const feedback = await proposePcdFeedback(fixture.context, executionId, [
      { kind: 'counterexample', description: '制度变化未导致边界变化' },
    ])
    check('PCD feedback is candidate only, not approved Gap', feedback.candidates[0].approved === false && feedback.candidates[0].requires_phase5_decision === true)

    // Focus changes after execution start do not rewrite its snapshot.
    const snapshotBefore = await getLearningIntentSnapshot(fixture.root, created.execution.focus_snapshot_ref)
    check('execution snapshot remains immutable', snapshotBefore.data.snapshot_hash === created.execution.focus_snapshot_hash)

    let closeBlocked = false
    try { await closeResearchExecution(fixture.context, executionId, { actor: 'model', confirmed: true, reason: 'x' }) } catch { closeBlocked = true }
    check('model cannot close a research execution', closeBlocked)
    const closed = await closeResearchExecution(fixture.context, executionId, { actor: 'user', confirmed: true, reason: '边界与未决问题已记录' })
    check('user closes execution with audit', closed.execution.status === 'closed' && closed.execution.close_decision.actor === 'user')
    const reportRef = await getResearchExecutionReport(fixture.context, executionId)
    check('execution report is available', reportRef.ok === true && reportRef.execution.status === 'closed')

    // No automatic object mutation.
    const theoryBefore = await getHceObject(fixture.root, 'theory', 'hce_thy_missing')
    check('no Theory auto-created by execution', theoryBefore === undefined)
  } finally {
    await fixture.close()
  }
}

await main()
  .catch(error => check('Phase 6 suite completed', false, describeError(error)))
  .finally(() => report())
