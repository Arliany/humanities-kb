/**
 * Phase 5 PCD / Gap governance / double-approval Focus evolution.
 *
 *   node test/hce-pcd-check.mjs
 */

import fs from 'node:fs/promises'

import { createSuite, describeError } from './fixtures/hce-runner.mjs'
import { createPcdFixture } from './fixtures/pcd-fixture.mjs'
import {
  proposeResearchGaps, listResearchGapProposals, decideResearchGap,
  proposeLearningFocusChange, approveLearningFocusChange, executeApprovedFocusChange,
  getPcdRunReport, cancelPcdRun, resumePcdRun,
} from '../lib/hce/pcd/index.js'
import { getLearningFocusProfile, listLearningFocusProfiles } from '../lib/hce/focus.js'
import { listHceObjects } from '../lib/hce/store.js'
import { layout } from '../lib/core/paths.js'

const { check, report } = createSuite('HCE-PCD')

async function approveGap(fixture, gapId) {
  return decideResearchGap(fixture.context, gapId, { actor: 'user', confirmed: true, action: 'approve', reason: '同意该研究缺口' })
}

async function main() {
  const fixture = await createPcdFixture()
  try {
    const model = fixture.pcdChat()
    const dry = await proposeResearchGaps({ ...fixture.context, chat: model.chat }, fixture.pcdRequest())
    check('PCD dry-run creates no Gap object', (await listHceObjects(fixture.root, 'research_gap')).length === 0)
    check('PCD dry-run produces one draft', dry.gaps.length === 1, JSON.stringify(dry.errors).slice(0, 300))
    check('PCD records source and coverage manifests', dry.sources.length > 0 && dry.coverage.evidence_count >= 0 && dry.coverage.source_count > 0)
    check('Gap priority is a breakdown, not a single fact score', dry.gaps[0].gap.data.priority.breakdown.length === 7 && dry.gaps[0].gap.data.priority.caveat.includes('不是研究价值'))
    check('PCD Gap starts proposed with no user decision', dry.gaps[0].gap.data.proposal_status === 'proposed' && dry.gaps[0].gap.data.user_decision === null)

    const committed = await proposeResearchGaps({ ...fixture.context, chat: fixture.pcdChat().chat }, fixture.pcdRequest({ dry_run: false }))
    check('explicit run commits one candidate Gap', committed.committed.length === 1)
    const gapId = committed.committed[0].object_id
    const gap = (await listResearchGapProposals(fixture.root))[0]
    check('Gap uses existing research_gap store', gap.object_id === gapId && gap.object_type === 'research_gap')

    // Approval cannot be simulated by a model actor.
    let modelApprovalBlocked = false
    try { await decideResearchGap(fixture.context, gapId, { actor: 'model', confirmed: true, action: 'approve', reason: '我批准' }) } catch (error) { modelApprovalBlocked = error.code === 'PCD_DECISION_INVALID' }
    check('model cannot approve a Research Gap', modelApprovalBlocked)

    const approved = await approveGap(fixture, gapId)
    check('user approval is persisted with content hash and reason', approved.object.data.proposal_status === 'approved' && approved.object.data.user_decision.approved === true && approved.object.data.user_decision.content_hash.length === 16 && approved.object.data.user_decision.reason.length > 0)
    const duplicate = await approveGap(fixture, gapId)
    check('repeated approval is idempotent', duplicate.duplicate === true && duplicate.object.object_version === approved.object.object_version)

    // Focus approval B is separate from Gap approval A.
    const focusCountBefore = (await listLearningFocusProfiles(fixture.root)).length
    const proposal = await proposeLearningFocusChange(fixture.context, {
      gap_id: gapId, focus_level: 'task', target_job_id: 'job_pcd_fixture',
      patch: { primary_focus: '研究符号与制度条件的冲突', research_questions: ['符号边界何时优先？', '制度条件能否独立解释？'] },
    })
    check('Focus proposal shows field diff', proposal.proposal.diff.length >= 1)
    let executedWithoutB = false
    try { await executeApprovedFocusChange(fixture.context, proposal.proposal) } catch (error) { executedWithoutB = error.code === 'PCD_FOCUS_NOT_APPROVED' }
    check('Focus change cannot execute without approval B', executedWithoutB)
    check('no Focus changed while B is pending', (await listLearningFocusProfiles(fixture.root)).length === focusCountBefore)

    const approvedFocus = await approveLearningFocusChange(fixture.context, proposal.proposal, { actor: 'user', confirmed: true, reason: '同意调整任务焦点' })
    const executed = await executeApprovedFocusChange(fixture.context, approvedFocus.proposal)
    check('approved Focus change executes', executed.ok === true && executed.object.data.source_gap_refs[0].ref_type === 'hce_gap')
    check('Focus object keeps approval record', executed.object.data.approval.approved === true)
    const repeatedExecution = await executeApprovedFocusChange(fixture.context, approvedFocus.proposal)
    check('repeated Focus execution is idempotent', repeatedExecution.duplicate === true)
    check('only one new Focus created', (await listLearningFocusProfiles(fixture.root)).length === focusCountBefore + 1)

    // Revision B not approved leaves the existing profile untouched.
    const existing = fixture.focus
    const beforeVersion = existing.object_version
    const reviseProposal = await proposeLearningFocusChange(fixture.context, {
      gap_id: gapId, focus_level: 'long_term', target_focus_ref: existing.object_id,
      patch: { attention_priorities: ['符号与制度冲突'] },
    })
    let reviseBlocked = false
    try { await executeApprovedFocusChange(fixture.context, reviseProposal.proposal) } catch { reviseBlocked = true }
    check('revise without B is blocked and leaves profile unchanged', reviseBlocked && (await getLearningFocusProfile(fixture.root, existing.object_id)).object_version === beforeVersion)

    // coverage_unknown cannot become a formal gap.
    const coverageOnly = fixture.pcdChat({ sourceType: 'coverage_unknown', gap: { source_type: 'coverage_unknown', gap_type: 'evidence_gap' } })
    const coverageRun = await proposeResearchGaps({ ...fixture.context, chat: coverageOnly.chat }, fixture.pcdRequest())
    check('coverage_unknown becomes a coverage request only', coverageRun.gaps.length === 0 && coverageRun.coverage_requests.length === 1)

    // evidence_gap without coverage boundary is rejected.
    const badEvidence = fixture.pcdChat({ gap: { gap_type: 'evidence_gap', source_type: 'scope_boundary', coverage_boundary: undefined } })
    const badEvidenceRun = await proposeResearchGaps({ ...fixture.context, chat: badEvidence.chat }, fixture.pcdRequest())
    check('evidence_gap without coverage boundary is blocked', badEvidenceRun.gaps[0]?.validation.ok === false)

    // Scope / Phase 4 source gate.
    const emptyScope = await proposeResearchGaps({ ...fixture.context, chat: fixture.pcdChat().chat }, { ...fixture.pcdRequest(), scope: {} })
    check('PCD refuses query-only/empty scope', emptyScope.ok === false)
    const phase4Scope = await proposeResearchGaps({ ...fixture.context, chat: fixture.pcdChat().chat }, fixture.pcdRequest({ scope: { ...fixture.pcdRequest().scope, include_types: ['phase4'] } }))
    check('PCD refuses unverified Phase 4 sources by default', phase4Scope.ok === false)

    // Run audit + cancellation.
    const runReport = await getPcdRunReport(fixture.context, committed.run_id)
    check('PCD run report includes Gap drafts and audit', runReport.ok === true && runReport.gaps.length === 1 && (await fs.access(layout(fixture.root).pcdCoverageManifest(committed.run_id)).then(() => true).catch(() => false)))
    const started = await proposeResearchGaps({ ...fixture.context, chat: fixture.pcdChat().chat }, fixture.pcdRequest())
    const cancelled = await cancelPcdRun(fixture.context, started.run_id)
    check('PCD cancel state is recorded', cancelled.ok === true)
  } finally {
    await fixture.close()
  }
}

await main()
  .catch(error => check('PCD suite completed', false, describeError(error)))
  .finally(() => report())
