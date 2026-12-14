/**
 * v2.0 MLF governance checks (Phase 1 acceptance).
 *
 * The frozen contract this test protects:
 *  - an agent may propose, experiment, test and evaluate — never publish;
 *  - `Active` is reachable only through a human decision bound to a content hash;
 *  - a changed candidate invalidates the old approval, and a tampered Active file is
 *    refused by the loader instead of being silently trusted;
 *  - a task-level strategy calculation writes nothing back to the formal library;
 *  - an experiment is scoped, cancellable, and cannot leak into other tasks;
 *  - rollback moves the Active pointer and keeps history.
 *
 *   node --experimental-sqlite test/v2-mlf-governance-check.mjs
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'

import { openIndex } from '../lib/search/index.js'
import { rebuildIndex } from '../lib/ingest/rebuild.js'
import { ensureKb, normalizeConfig } from '../lib/core/config.js'
import { layout } from '../lib/core/paths.js'
import { ensureDir, readJson, readText, writeJson, sha256 } from '../lib/core/fsx.js'
import {
  advanceCandidate,
  cancelExperiment,
  decideProposal,
  listApprovals,
  listProposals,
  loadActiveMlf,
  mlfStatus,
  recordExperiment,
  readProposal,
  rollbackActive,
  submitProposal,
} from '../lib/mlf/governance.js'
import { readAudit, mlfLayout, mlfPath, ensureMlf } from '../lib/mlf/store.js'
import { buildTaskStrategy } from '../lib/mlf/orchestrator.js'
import { recordHash, normalizeMethod } from '../lib/mlf/records.js'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

const root = path.join(import.meta.dirname, '..', 'tmp', `v2-mlf-${Date.now().toString(36)}`)
const BOOK = 'bk_m'

async function seed() {
  await ensureKb(root)
  await writeJson(layout(root).metadata(BOOK), { book_id: BOOK, title: '治理测试书', primary_discipline: 'philosophy', file: { source_path: 'C:/nope.pdf' } })
  await writeJson(layout(root).chapterMap(BOOK), {
    book_id: BOOK,
    chapters: [{ chapter_id: 'bk_m_ch1', ordinal: 1, title: '第一章 意义', level: 1, parent_id: null, pdf_pages: [1, 2], printed_pages: [null, null], status: 'pending' }],
  })
  await ensureDir(path.join(layout(root).sourceDir(BOOK), 'text'))
  await fs.writeFile(path.join(layout(root).sourceDir(BOOK), 'text', 'bk_m_ch1.txt'), '意义不是指称的简单对应，而是在使用中生成。'.repeat(20), 'utf8')
  const config = normalizeConfig({})
  config.embedding = { ...config.embedding, model: '' }
  const index = await openIndex(root)
  await rebuildIndex({ root, index, config }, { embed: false })
  return index
}

function methodDraft(overrides = {}) {
  return normalizeMethod({
    name: '语境意义回溯法',
    version: '0.1.0',
    layer: 'deep',
    problem: '当术语意义随语境变化时，固定定义会误导读法',
    steps: ['定位术语每次出现的语境', '比较语境差异并记录意义变化', '回到整体判断哪种读法更有证据'],
    inputs: ['章节原文'],
    outputs: ['意义变化记录', '竞争读法'],
    applicable_to: { disciplines: ['philosophy'], text_types: ['theoretical'] },
    not_applicable: ['术语只出现一次且无争议时'],
    limitations: ['依赖足够的上下文，短片段无法判断'],
    theory_sources: [{ book_id: BOOK, source_kind: 'book', title: '治理测试书' }],
    tests: { report_id: 'rep_1', passed: 3, failed: 1, uncertain: 1 },
    ...overrides,
  })
}

/** Hash of the formal governance surface, used to prove a read did not write. */
async function formalSurfaceHash() {
  const files = []
  const walk = async dir => {
    for (const entry of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) await walk(full)
      else if (entry.isFile()) files.push(full)
    }
  }
  await walk(mlfLayout(root).root)
  const rows = []
  for (const file of files.sort()) rows.push(`${path.relative(root, file).split(path.sep).join('/')}:${sha256(await readText(file).then(text => text ?? ''))}`)
  return createHash('sha256').update(rows.join('\n')).digest('hex')
}

async function main() {
  await fs.rm(root, { recursive: true, force: true })
  const index = await seed()

  // ── bootstrap ────────────────────────────────────────────────────────────────
  const bootstrap = await ensureMlf(root)
  check('ensureMlf creates the skeleton on a 1.0 library', bootstrap.created === true || (await readJson(mlfLayout(root).manifest)) !== undefined)
  const baseline = await loadActiveMlf(root)
  check('baseline method package loads before any approval', baseline.methods.length === 10 && baseline.versions.methods.origin === 'shipped_baseline', JSON.stringify({ n: baseline.methods.length, origin: baseline.versions.methods.origin }))
  check('baseline never claims to be human-approved', baseline.warnings.length === 0 && baseline.methods.every(method => method.origin === 'shipped_baseline'))

  // ── invalid proposal is refused ─────────────────────────────────────────────
  const invalid = await submitProposal(root, { kind: 'method', content: { name: '空方法', problem: 'x' }, index })
  check('a method without steps/sources is refused', invalid.ok === false && invalid.errors.length >= 2, invalid.errors.join('；'))
  const missingSource = await submitProposal(root, { kind: 'method', content: methodDraft({ theory_sources: [{ book_id: 'bk_ghost', source_kind: 'book' }] }), index })
  check('a citation to a book that is not in the library is refused', missingSource.ok === false && missingSource.errors.join(' ').includes('找不到'), missingSource.ok ? 'accepted (BAD)' : missingSource.errors.join('；'))
  const declaredMissing = await submitProposal(root, {
    kind: 'method',
    content: methodDraft({ theory_sources: [{ book_id: null, source_missing: true, title: '尚未导入的文献' }] }),
    index,
  })
  check('a declared source_missing is accepted as a candidate (labelled gap, not fake citation)', declaredMissing.ok === true, declaredMissing.ok ? '' : declaredMissing.errors.join('；'))

  // ── valid candidate: pending, not loadable ──────────────────────────────────
  // Path traversal / id injection must be refused at the boundary: ids become file names.
  let badIdError = null
  try {
    await submitProposal(root, { kind: 'method', content: methodDraft({ method_id: '../../../../config/kb' }), index })
  } catch (error) { badIdError = error }
  check('an id that escapes meta-learning/mlf is refused', badIdError?.code === 'BAD_ARGUMENT', badIdError?.code ?? 'no error (BAD)')
  let badVersionError = null
  try {
    await submitProposal(root, { kind: 'method', content: methodDraft({ version: '../../x' }), index })
  } catch (error) { badVersionError = error }
  check('a version that is not a file-name segment is refused', badVersionError?.code === 'BAD_ARGUMENT', badVersionError?.code ?? 'no error (BAD)')
  let badProposalRead = null
  try { await readProposal(root, '../../../config/kb') } catch (error) { badProposalRead = error }
  check('proposal ids are validated on read as well', badProposalRead?.code === 'BAD_ARGUMENT', badProposalRead?.code ?? 'no error (BAD)')

  const draft = methodDraft()
  const submitted = await submitProposal(root, { kind: 'method', content: draft, index, risk: '需要人工确认适用范围' })
  check('valid candidate is stored as pending_approval', submitted.ok === true && submitted.proposal.status === 'pending_approval', JSON.stringify(submitted.proposal?.status))
  const statusWithCandidate = await mlfStatus(root)
  check('panel counts see the real candidate and pending approval', statusWithCandidate.counts.candidates >= 1 && statusWithCandidate.counts.pending_approval >= 1, JSON.stringify(statusWithCandidate.counts))
  const beforeApproval = await loadActiveMlf(root)
  check('an unapproved candidate cannot be loaded by a Worker', !beforeApproval.methods.some(method => method.method_id === draft.method_id), beforeApproval.methods.map(method => method.method_id).join(','))

  // ── agent cannot approve ────────────────────────────────────────────────────
  let agentApprovalError = null
  try {
    await decideProposal(root, { proposalId: submitted.proposal.proposal_id, decision: 'approved', actor: 'agent' })
  } catch (error) {
    agentApprovalError = error
  }
  check('an agent cannot approve its own proposal', agentApprovalError?.code === 'GRANT_REQUIRED', agentApprovalError?.code ?? 'no error (BAD)')

  // ── tampered proposal content invalidates the approval ─────────────────────
  const tamperTarget = path.join(mlfLayout(root).proposalsDir, `${submitted.proposal.proposal_id}.json`)
  const stored = await readJson(tamperTarget)
  await writeJson(tamperTarget, { ...stored, content: { ...stored.content, name: '被改写的方法名' } })
  let tamperError = null
  try {
    await decideProposal(root, { proposalId: submitted.proposal.proposal_id, decision: 'approved', actor: 'human' })
  } catch (error) {
    tamperError = error
  }
  check('content changed after submission invalidates the approval', tamperError?.code === 'VALIDATION_FAILED' && String(tamperError.message).includes('变化'), tamperError?.code ?? 'no error (BAD)')
  await writeJson(tamperTarget, stored)

  // ── human approval activates the method ────────────────────────────────────
  const approved = await decideProposal(root, { proposalId: submitted.proposal.proposal_id, decision: 'approved', actor: 'human', note: '测试审批' })
  check('a human decision activates the method', approved.ok === true && approved.activated !== null, JSON.stringify(approved.activated))
  const afterApproval = await loadActiveMlf(root)
  check('the approved method is loaded and marked approved', afterApproval.methods.some(method => method.method_id === draft.method_id), afterApproval.methods.filter(method => method.method_id === draft.method_id).map(method => method.origin).join(','))
  check('the Active pointer records a new bundle version and hash', approved.activated?.bundle_version?.startsWith('v2.0.') && typeof approved.activated?.bundle_hash === 'string', JSON.stringify(approved.activated?.bundle_version))
  const approvals = await listApprovals(root)
  check('the approval is bound to the candidate hash and decided by a human', approvals.some(record => record.decision === 'approved' && record.decided_by === 'human' && record.candidate_hash === submitted.proposal.content_hash), JSON.stringify(approvals.map(record => record.decided_by)))
  const statusAfter = await mlfStatus(root)
  check('MLF counts reflect real records (candidate/tested are not always zero)', statusAfter.counts.methods_active >= 11 && statusAfter.counts.approvals >= 1, JSON.stringify(statusAfter.counts))
  const auditAfter = await readAudit(root, 100)
  check('proposal submission and approval are both audited', auditAfter.some(entry => entry.action === 'proposal_submitted') && auditAfter.some(entry => entry.action === 'proposal_approved'), auditAfter.map(entry => entry.action).slice(-4).join(','))

  // ── tampered Active file is refused by the loader ──────────────────────────
  const activeFile = path.join(mlfLayout(root).methodsDir('active'), `${draft.method_id}.json`)
  const activeRecord = await readJson(activeFile)
  await writeJson(activeFile, { ...activeRecord, notes: '文件被外部改动' })
  const tampered = await loadActiveMlf(root)
  check('a tampered Active file is excluded with a warning, not trusted', !tampered.methods.some(method => method.method_id === draft.method_id) && tampered.warnings.some(warning => warning.includes('哈希')), tampered.warnings.slice(0, 2).join(' | '))
  await writeJson(activeFile, activeRecord)
  const restored = await loadActiveMlf(root)
  check('restoring the byte-identical record restores the method', restored.methods.some(method => method.method_id === draft.method_id))

  // ── task-level strategy writes nothing back ────────────────────────────────
  const beforeStrategy = await formalSurfaceHash()
  const strategy = buildTaskStrategy({ text: '本章讨论意义如何在使用中生成。'.repeat(200), book: { book_id: BOOK, primary_discipline: 'philosophy' }, chapter: { chapter_id: 'bk_m_ch1' }, mlf: restored, jobId: 'job_x' })
  const afterStrategy = await formalSurfaceHash()
  check('task-level strategy is a pure calculation (no write-back)', beforeStrategy === afterStrategy)
  check('strategy records depth, methods and a hash', ['light', 'standard', 'deep'].includes(strategy.depth) && strategy.methods.length > 0 && typeof strategy.strategy_hash === 'string', JSON.stringify({ depth: strategy.depth, methods: strategy.methods.length }))

  // ── capability proposal ────────────────────────────────────────────────────
  const capabilitySubmit = await submitProposal(root, {
    kind: 'capability',
    content: {
      name: '跨文本意义比较能力（候选）',
      version: '0.1.0',
      description: '比较同一概念在不同文本中的用法差异',
      operations: ['抽取语境用法', '比较差异', '给出待判定结论'],
      scope: '同一作者的多部作品之间',
      limitations: ['依赖足够的可比文本'],
      theory_sources: [{ book_id: BOOK, source_kind: 'book' }],
    },
    index,
  })
  check('an agent may propose a new capability category', capabilitySubmit.ok === true, capabilitySubmit.ok ? '' : capabilitySubmit.errors.join('；'))
  const capsBefore = await loadActiveMlf(root)
  check('a proposed capability is NOT auto-added to the formal library', capsBefore.capabilities.length === 6 && !capsBefore.capabilities.some(capability => capability.capability_id === capabilitySubmit.candidate?.capability_id), `n=${capsBefore.capabilities.length}`)
  await decideProposal(root, { proposalId: capabilitySubmit.proposal.proposal_id, decision: 'approved', actor: 'human' })
  const capsAfter = await loadActiveMlf(root)
  check('human approval adds the capability', capsAfter.capabilities.length === 7, `n=${capsAfter.capabilities.length}`)

  // ── experiment: scoped, cancelable ─────────────────────────────────────────
  const experimentMethod = methodDraft({ method_id: 'm_exp_test', name: '实验性意义追踪', version: '0.0.1-exp' })
  await writeJson(path.join(mlfPath(root, 'methods', 'experimental'), 'm_exp_test.json'), { ...experimentMethod, status: 'experimental' })
  const experiment = await recordExperiment(root, {
    method_id: 'm_exp_test',
    method_version: '0.0.1-exp',
    scope: { book_ids: [BOOK], max_chapters: 1 },
  })
  await writeJson(path.join(mlfPath(root, 'methods', 'experimental'), 'm_exp_test.json'), { ...experimentMethod, status: 'experimental', experiment: experiment.experiment })
  const withExperimental = await loadActiveMlf(root, { allowExperimental: true })
  check('an experimental method is visible only when experiments are allowed', withExperimental.experimental.some(method => method.method_id === 'm_exp_test'), `n=${withExperimental.experimental.length}`)
  const outOfScope = buildTaskStrategy({ text: 'x'.repeat(500), book: { book_id: 'bk_other', primary_discipline: 'literature' }, chapter: { chapter_id: 'c1' }, mlf: withExperimental, jobId: 'job_y' })
  const inScope = buildTaskStrategy({ text: 'x'.repeat(500), book: { book_id: BOOK, primary_discipline: 'philosophy' }, chapter: { chapter_id: 'ch' }, mlf: withExperimental, jobId: 'job_z' })
  check('an experimental method only enters strategies inside its scope',
    !outOfScope.methods.some(method => method.method_id === 'm_exp_test') && inScope.methods.some(method => method.method_id === 'm_exp_test' && method.experimental === true),
    JSON.stringify({ out: outOfScope.methods.map(method => method.method_id), in: inScope.methods.filter(method => method.method_id === 'm_exp_test').map(method => method.experimental) }))
  await cancelExperiment(root, experiment.experiment.experiment_id, '测试取消')
  const afterCancel = await loadActiveMlf(root, { allowExperimental: true })
  check('cancelling an experiment removes it from the Worker path', !afterCancel.experimental.some(method => method.method_id === 'm_exp_test'))

  // ── deferred / rejected also audited ───────────────────────────────────────
  const second = await submitProposal(root, { kind: 'method', content: methodDraft({ name: '第二候选', version: '0.2.0' }), index })
  await decideProposal(root, { proposalId: second.proposal.proposal_id, decision: 'deferred', actor: 'human', note: '等测试集' })
  const deferredList = await listProposals(root)
  check('deferring a proposal records the decision', deferredList.proposals.some(proposal => proposal.proposal_id === second.proposal.proposal_id && proposal.status === 'deferred'))
  const third = await submitProposal(root, { kind: 'method', content: methodDraft({ name: '第三候选', version: '0.3.0' }), index })
  await decideProposal(root, { proposalId: third.proposal.proposal_id, decision: 'rejected', actor: 'human', note: '证据不足' })
  const auditFinal = await readAudit(root, 200)
  check('deferral and rejection both leave audit records', auditFinal.some(entry => entry.action === 'proposal_deferred') && auditFinal.some(entry => entry.action === 'proposal_rejected'), auditFinal.map(entry => entry.action).slice(-3).join(','))

  // ── rollback moves the pointer and keeps history ──────────────────────────
  // Approve one more method first, so the method bundle has a newer version to leave.
  const fourth = await submitProposal(root, { kind: 'method', content: methodDraft({ name: '第四候选', version: '0.4.0' }), index })
  const fourthApproved = await decideProposal(root, { proposalId: fourth.proposal.proposal_id, decision: 'approved', actor: 'human' })
  const statusBeforeRollback = await mlfStatus(root)
  const bundleBefore = statusBeforeRollback.versions.methods.version
  const targetBundle = approved.activated.bundle_version
  check('a newer approved bundle is active before rollback', bundleBefore !== targetBundle, JSON.stringify({ before: bundleBefore, target: targetBundle }))
  const rolled = await rollbackActive(root, { kind: 'method', toVersion: targetBundle, note: '回滚测试', actor: 'human' })
  check('rollback switches the Active pointer', rolled.ok === true && rolled.to === targetBundle && rolled.from === bundleBefore, JSON.stringify({ from: rolled.from, to: rolled.to }))
  const afterRollback = await loadActiveMlf(root)
  check('rollback keeps the older approved method and stays loadable', afterRollback.methods.some(method => method.method_id === draft.method_id))
  check('rollback removes the newer method from the bundle without deleting its history', !afterRollback.methods.some(method => method.method_id === fourth.candidate.method_id) && (await readJson(path.join(mlfPath(root, 'methods', 'versions', fourth.candidate.method_id), `v${fourth.candidate.version}.json`))) !== undefined, JSON.stringify(fourthApproved.activated?.bundle_version))
  let agentRollbackError = null
  try {
    await rollbackActive(root, { kind: 'method', toVersion: targetBundle, actor: 'agent' })
  } catch (error) {
    agentRollbackError = error
  }
  check('an agent cannot roll back the formal library', agentRollbackError?.code === 'GRANT_REQUIRED', agentRollbackError?.code ?? 'no error (BAD)')
  check('rollback is audited', (await readAudit(root, 200)).some(entry => entry.action === 'governance_rollback'))

  // ── duplicate identical submission does not double-publish ────────────────
  const duplicate = await submitProposal(root, { kind: 'method', content: draft, index })
  check('an already-approved identical proposal is refused as a duplicate', duplicate.ok === false && duplicate.errors.join(' ').includes('已被批准'), duplicate.ok ? 'accepted (BAD)' : duplicate.errors.join('；'))

  const failed = results.filter(result => !result.ok)
  console.log('')
  console.log(failed.length === 0 ? `ALL PASS (${results.length} checks)` : `FAILED ${failed.length}/${results.length}`)
  if (failed.length > 0) process.exitCode = 1
}

main().catch(error => {
  console.error('FATAL', error)
  process.exitCode = 1
})
