/**
 * Human Approval Panel + TLCM Observatory API.
 *
 * Two safety rules that the rest of the panel does not need but governance does:
 *
 *  1. **A human action is a real human action.** Approve/reject/rollback are the only
 *     paths into `Active`, and this module is the only caller that passes
 *     `actor: 'human'`. The tool surface has no such action, and there is no background
 *     code path that can reach these functions.
 *  2. **The page must be showing what is being approved.** The request carries the
 *     content hash the user saw; if the stored proposal no longer matches it (edited
 *     proposal, stale tab, double click after a change), the request is refused and the
 *     user has to re-read it.
 *
 * POST requests are restricted to local origins, because the panel listens on a local
 * port without authentication and a cross-site form POST would otherwise be able to
 * trigger a publish.
 *
 * @module humanities-kb/panel/mlf-routes
 */

import { HkbError } from '../lib/core/errors.js'
import {
  decideProposal,
  listApprovals,
  listEvaluations,
  listExperiments,
  listProposals,
  mlfStatus,
  readProposal,
  rollbackActive,
} from '../lib/mlf/governance.js'
import { readActivationHistory, readAudit } from '../lib/mlf/store.js'
import { recordHash } from '../lib/mlf/records.js'
import { observatorySummary, listRuns, diagnosticSample } from '../lib/nlcf/observatory.js'
import { comprehensiveStatus, runComprehensive } from '../lib/mlf/comprehensive.js'
import { semanticStatus } from '../lib/mlf/semantic-synthesis.js'
import { experimentUsageSummary } from '../lib/mlf/experiment-ledger.js'
import { buildRelearnPlan, saveRelearnPlan } from '../lib/learn/relearn.js'
import { evaluateCapability } from '../lib/mlf/self-eval.js'
import { migrateDisciplineProtocols, resolveGeneralProtocol } from '../lib/protocols/general.js'

/** Refuse a state-changing request that did not come from the local panel. */
function assertLocalRequest(request) {
  const origin = request.headers.origin
  // `Origin: null` comes from sandboxed frames / file: / data: documents and must not
  // be treated as "local". A missing Origin is only tolerated when fetch-metadata says
  // the request is same-origin (older browsers send neither).
  if (origin === 'null') throw new HkbError('BAD_ARGUMENT', '拒绝 Origin: null 的治理请求：面板只接受本机同源操作')
  if (typeof origin === 'string' && origin !== '') {
    let host = null
    try {
      host = new URL(origin).hostname
    } catch {
      host = null
    }
    if (host === null || !['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host)) {
      throw new HkbError('BAD_ARGUMENT', `拒绝来自非本机来源（${origin}）的治理请求`)
    }
  } else if (request.headers['sec-fetch-site'] !== undefined && request.headers['sec-fetch-site'] !== 'same-origin' && request.headers['sec-fetch-site'] !== 'none') {
    throw new HkbError('BAD_ARGUMENT', '拒绝来源不明的治理请求：缺少 Origin 且不是同源请求')
  }
  if (request.headers['sec-fetch-site'] === 'cross-site') {
    throw new HkbError('BAD_ARGUMENT', '拒绝跨站请求：治理动作只能由本地面板发起')
  }
}

/** Parse a JSON body with a small limit; governance payloads are never large. */
async function readJsonBody(request, readBody) {
  const buffer = await readBody(request, 2 * 1024 * 1024)
  const text = buffer.toString('utf8').trim()
  if (text === '') return {}
  try {
    return JSON.parse(text)
  } catch {
    throw new HkbError('BAD_ARGUMENT', '请求体不是合法 JSON')
  }
}

/** Proposal detail with the shipped-vs-proposed difference the user needs to decide. */
function proposalView(proposal) {
  return {
    proposal_id: proposal.proposal_id,
    kind: proposal.kind,
    title: proposal.title,
    target_id: proposal.target_id,
    from_version: proposal.from_version,
    to_version: proposal.to_version,
    status: proposal.status,
    content_hash: proposal.content_hash,
    submitted_at: proposal.submitted_at,
    submitted_by: proposal.submitted_by,
    decided_at: proposal.decided_at,
    decision_note: proposal.decision_note,
    risk: proposal.risk,
    rollback_target: proposal.rollback_target,
    diff_summary: proposal.diff_summary ?? [],
    test_report: proposal.test_report,
    content: proposal.content,
    source_refs: proposal.source_refs ?? [],
  }
}

/**
 * Handle one MLF/Observatory request.
 * @returns {Promise<boolean>} true when the request was handled.
 */
export async function handleMlfRequest({ root, request, response, url, json, readBody }) {
  const path = url.pathname
  const isMlf = path.startsWith('/api/mlf/')
  const isObservatory = path.startsWith('/api/observatory/')
  if (!isMlf && !isObservatory) return false

  try {
    if (request.method === 'GET' && path === '/api/mlf/summary') {
      const status = await mlfStatus(root)
      const general = await resolveGeneralProtocol(root)
      const experiments = await listExperiments(root)
      const evaluations = await listEvaluations(root)
      const protocols = await migrateDisciplineProtocols(root, { apply: false })
      json(response, 200, {
        ok: true,
        status,
        general_protocol: { id: general.id, version: general.version, hash: general.hash, source: general.source },
        experiments: experiments.slice(0, 10),
        self_evaluations: evaluations.slice(0, 5),
        protocol_migration: protocols,
        note: '审批与回滚只能在本页由用户点击完成；候选与实验不会自动成为正式规则。',
      })
      return true
    }
    if (request.method === 'GET' && path === '/api/mlf/semantic-status') {
      json(response, 200, await semanticStatus(root))
      return true
    }
    if (request.method === 'GET' && path === '/api/mlf/experiment-usage') {
      json(response, 200, { ok: true, experiments: await experimentUsageSummary(root) })
      return true
    }
    // Controlled re-review plan. Read-only: it computes the plan and writes only the
    // plan file; starting a model run still requires an explicit tool call with the
    // confirmation token (§10 P2-5). No cards are deleted or overwritten.
    if (request.method === 'GET' && path === '/api/mlf/relearn-plan') {
      const { openIndex } = await import('../lib/search/index.js')
      const index = await openIndex(root)
      let built
      try {
        built = await buildRelearnPlan({ root, index }, {
          book_id: url.searchParams.get('book_id') ?? undefined,
          chapter_id: url.searchParams.get('chapter_id') ?? undefined,
          card_status: url.searchParams.get('card_status') ?? undefined,
          nlcf_status: url.searchParams.get('nlcf_status') ?? undefined,
          method_version: url.searchParams.get('method_version') ?? undefined,
          coverage_status: url.searchParams.get('coverage_status') ?? undefined,
          limit: Number(url.searchParams.get('limit') ?? 100),
        })
      } finally {
        index.close?.()
      }
      if (built.ok !== true) {
        json(response, built.code === 'FILTER_REQUIRED' ? 400 : 500, built)
        return true
      }
      await saveRelearnPlan(root, built.plan)
      json(response, 200, { ok: true, plan: built.plan, note: '计划阶段不启动模型；应用需在工具中带 confirmation 显式确认。' })
      return true
    }
    if (request.method === 'GET' && path === '/api/mlf/comprehensive') {
      json(response, 200, await comprehensiveStatus(root))
      return true
    }
    if (request.method === 'GET' && path === '/api/mlf/proposals') {
      const wanted = url.searchParams.get('status')
      const listed = await listProposals(root, { status: wanted === null || wanted === '' ? null : wanted })
      json(response, 200, { ok: true, proposals: listed.proposals.map(proposalView), problems: listed.problems })
      return true
    }
    if (request.method === 'GET' && path === '/api/mlf/proposal') {
      const proposal = await readProposal(root, String(url.searchParams.get('id') ?? ''))
      if (proposal === undefined) {
        json(response, 404, { ok: false, message: '找不到该提案' })
        return true
      }
      const approvals = (await listApprovals(root)).filter(record => record.proposal_id === proposal.proposal_id)
      json(response, 200, { ok: true, proposal: proposalView(proposal), approvals })
      return true
    }
    if (request.method === 'GET' && path === '/api/mlf/activations') {
      const history = await readActivationHistory(root)
      json(response, 200, { ok: true, activations: history.slice(-100).reverse() })
      return true
    }
    if (request.method === 'GET' && path === '/api/mlf/audit') {
      json(response, 200, { ok: true, audit: (await readAudit(root, 200)).reverse() })
      return true
    }
    if (request.method === 'GET' && path === '/api/observatory/summary') {
      json(response, 200, { ok: true, summary: await observatorySummary(root, { limit: Number(url.searchParams.get('limit') ?? 2000) }) })
      return true
    }
    if (request.method === 'GET' && path === '/api/observatory/runs') {
      json(response, 200, { ok: true, runs: await listRuns(root, { limit: Number(url.searchParams.get('limit') ?? 50) }) })
      return true
    }
    if (request.method === 'GET' && path === '/api/observatory/sample') {
      const runId = url.searchParams.get('run_id')
      const runs = await listRuns(root, { limit: 200 })
      const target = runId === null ? runs[0] : runs.find(run => run.run_id === runId)
      if (target === undefined) {
        json(response, 404, { ok: false, message: '没有可诊断的运行记录' })
        return true
      }
      let text = ''
      if (typeof target.book_id === 'string' && typeof target.chapter_id === 'string') {
        const { readChapterText } = await import('../lib/ingest/import.js')
        text = (await readChapterText(root, target.book_id, target.chapter_id).catch(() => '')) ?? ''
      }
      const sample = await diagnosticSample(root, { runId: target.run_id, text })
      json(response, 200, { ok: true, sample })
      return true
    }

    // ── state-changing actions ────────────────────────────────────────────────
    if (request.method !== 'POST') {
      json(response, 405, { ok: false, message: '该接口只接受 POST' })
      return true
    }
    assertLocalRequest(request)
    const body = await readJsonBody(request, readBody)

    if (path === '/api/mlf/decision') {
      const proposal = await readProposal(root, String(body.proposal_id ?? ''))
      if (proposal === undefined) {
        json(response, 404, { ok: false, message: '找不到该提案' })
        return true
      }
      // Re-check the hash the user saw, both against the stored proposal and against
      // the actual content. A stale tab must not publish a moved target.
      if (typeof body.content_hash !== 'string' || body.content_hash.trim() === '') {
        json(response, 400, { ok: false, code: 'HASH_REQUIRED', message: '审批请求必须带页面显示的内容哈希；请刷新提案详情后重试' })
        return true
      }
      if (body.content_hash !== proposal.content_hash) {
        json(response, 409, { ok: false, code: 'STALE_HASH', message: '提案内容已变化：页面显示的不是当前内容，请刷新并重新阅读后再审批' })
        return true
      }
      if (recordHash(proposal.content ?? {}) !== proposal.content_hash) {
        json(response, 409, { ok: false, code: 'STALE_HASH', message: '提案内容与登记哈希不一致：请刷新，本次审批未生效' })
        return true
      }
      const result = await decideProposal(root, {
        proposalId: String(body.proposal_id ?? ''),
        decision: String(body.decision ?? ''),
        note: String(body.note ?? ''),
        actor: 'human',
      })
      json(response, 200, { ok: true, ...result, note: '本次操作已记录到审批与审计日志；内容变化后原批准自动失效。' })
      return true
    }
    if (path === '/api/mlf/rollback') {
      const result = await rollbackActive(root, {
        kind: String(body.kind ?? 'method'),
        toVersion: String(body.to_version ?? ''),
        note: String(body.note ?? ''),
        actor: 'human',
      })
      json(response, 200, { ok: true, ...result })
      return true
    }
    if (path === '/api/mlf/comprehensive') {
      const { openIndex } = await import('../lib/search/index.js')
      const index = await openIndex(root)
      try {
        const result = await runComprehensive({ root, index }, {
          resume: body.resume !== false,
          useModel: body.use_model === true,
          maxBatches: Number.isSafeInteger(body.max_batches) ? body.max_batches : undefined,
          maxBatchChars: Number.isSafeInteger(body.max_batch_chars) ? body.max_batch_chars : undefined,
        })
        json(response, 200, { ok: true, result })
      } finally {
        index.close?.()
      }
      return true
    }
    if (path === '/api/mlf/comprehensive/status') {
      json(response, 200, { ok: true, ...(await comprehensiveStatus(root)) })
      return true
    }
    if (path === '/api/mlf/self-evaluate') {
      const { openIndex } = await import('../lib/search/index.js')
      const index = await openIndex(root)
      try {
        const result = await evaluateCapability({ root, index }, { capabilityId: body.capability_id, propose: body.propose === true })
        json(response, 200, { ok: true, result })
      } finally {
        index.close?.()
      }
      return true
    }
    if (path === '/api/mlf/protocols/migrate') {
      const result = await migrateDisciplineProtocols(root, { apply: body.apply === true })
      json(response, 200, { ok: true, result })
      return true
    }
    json(response, 404, { ok: false, message: `未知接口：${path}` })
    return true
  } catch (error) {
    const code = error instanceof HkbError ? error.code : 'INTERNAL'
    json(response, 400, { ok: false, code, message: String(error?.message ?? error) })
    return true
  }
}
