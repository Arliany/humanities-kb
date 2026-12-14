/**
 * v2.0 Human Approval Panel + TLCM Observatory endpoint checks.
 *
 * This is the test that answers taskbook question §40.12 ("is the panel really a human
 * approval, not a static page?"):
 *  - the approval endpoint rejects a stale content hash;
 *  - it rejects a cross-site request even though the panel has no login;
 *  - it publishes only after a correct-hash, same-origin POST;
 *  - the tool surface exposes no approve/rollback action at all;
 *  - duplicate clicks do not publish twice;
 *  - the observatory endpoints read stored statistics and never ask the model.
 *
 *   node --experimental-sqlite test/v2-panel-approval-check.mjs
 */

import fs from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'

import { ensureKb, normalizeConfig } from '../lib/core/config.js'
import { layout } from '../lib/core/paths.js'
import { ensureDir, writeJson } from '../lib/core/fsx.js'
import { openIndex } from '../lib/search/index.js'
import { rebuildIndex } from '../lib/ingest/rebuild.js'
import { loadActiveMlf, listProposals, submitProposal } from '../lib/mlf/governance.js'
import { normalizeMethod } from '../lib/mlf/records.js'
import { recordRun } from '../lib/nlcf/observatory.js'
import { buildTools } from '../lib/tools/index.js'
import { startPanelServer } from '../panel/server.mjs'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

const root = path.join(import.meta.dirname, '..', 'tmp', `v2-panel-${Date.now().toString(36)}`)
const BOOK = 'bk_panel'

async function freePort() {
  const server = http.createServer()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  await new Promise(resolve => server.close(resolve))
  return port
}

async function seed() {
  await ensureKb(root)
  await writeJson(layout(root).metadata(BOOK), { book_id: BOOK, title: '审批面板测试书', primary_discipline: 'philosophy', file: { source_path: 'C:/nope.pdf' } })
  await writeJson(layout(root).chapterMap(BOOK), {
    book_id: BOOK,
    chapters: [{ chapter_id: 'bk_panel_ch1', ordinal: 1, title: '第一章', level: 1, parent_id: null, pdf_pages: [1, 2], printed_pages: [null, null], status: 'pending' }],
  })
  await ensureDir(path.join(layout(root).sourceDir(BOOK), 'text'))
  await fs.writeFile(path.join(layout(root).sourceDir(BOOK), 'text', 'bk_panel_ch1.txt'), '本章讨论意义与语境的关系。'.repeat(30), 'utf8')
  const config = normalizeConfig({})
  config.embedding = { ...config.embedding, model: '' }
  const index = await openIndex(root)
  await rebuildIndex({ root, index, config }, { embed: false })
  return index
}

async function main() {
  await fs.rm(root, { recursive: true, force: true })
  const index = await seed()
  const draft = normalizeMethod({
    name: '面板审批测试方法',
    version: '0.1.0',
    layer: 'deep',
    problem: '测试审批是否真的由人类触发',
    steps: ['观察', '比较', '回到整体'],
    inputs: ['章节原文'],
    outputs: ['记录'],
    applicable_to: { disciplines: ['philosophy'], text_types: ['theoretical'] },
    not_applicable: ['无'],
    limitations: ['仅用于测试'],
    theory_sources: [{ book_id: BOOK, source_kind: 'book', title: '审批面板测试书' }],
    tests: { report_id: 'r1', passed: 1, failed: 0, uncertain: 0 },
  })
  const submitted = await submitProposal(root, { kind: 'method', content: draft, index })
  check('a candidate proposal exists before the panel opens', submitted.ok === true, JSON.stringify(submitted.errors))

  // The tool surface must not be able to approve.
  const tools = buildTools({ ctx: { logger: { info() {}, warn() {} } }, config: normalizeConfig({}) })
  const mlfTool = tools.find(tool => tool.name === 'hkb_mlf')
  const actions = mlfTool?.parameters?.properties?.action?.enum ?? []
  check('the tool surface exposes no approve/release/rollback action', !actions.some(action => ['approve', 'release', 'rollback', 'approve_method'].includes(action)), actions.join(','))

  const port = await freePort()
  const started = await startPanelServer({ kb: root, port, skipProcessLock: true })
  const base = `http://127.0.0.1:${port}`
  const get = async pathName => (await fetch(`${base}${pathName}`)).json()
  const post = async (pathName, body, headers = {}) => {
    const response = await fetch(`${base}${pathName}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    })
    return { status: response.status, body: await response.json() }
  }
  try {
    // ── read endpoints ─────────────────────────────────────────────────────────
    const summary = await get('/api/mlf/summary')
    check('the panel shows the Active method package', summary.ok === true && summary.status.active.methods.length >= 10, JSON.stringify(summary.status?.versions?.methods))
    const proposals = await get('/api/mlf/proposals?status=pending_approval')
    check('the pending proposal list is populated from the real store', proposals.ok === true && proposals.proposals.some(proposal => proposal.proposal_id === submitted.proposal.proposal_id))
    const detail = await get(`/api/mlf/proposal?id=${encodeURIComponent(submitted.proposal.proposal_id)}`)
    check('the detail view exposes sources, hash, steps and risk', detail.ok === true && detail.proposal.content_hash === submitted.proposal.content_hash && Array.isArray(detail.proposal.source_refs) && detail.proposal.content.steps.length > 0, JSON.stringify({ sources: detail.proposal?.source_refs?.length }))

    // ── guarded decisions ──────────────────────────────────────────────────────
    const staleHash = await post('/api/mlf/decision', { proposal_id: submitted.proposal.proposal_id, decision: 'approved', content_hash: 'deadbeefdeadbeef' })
    check('a stale content hash is refused (stale tab cannot publish)', staleHash.status === 409 && staleHash.body.code === 'STALE_HASH', JSON.stringify(staleHash.body))
    check('the refused decision did not change anything', (await listProposals(root)).proposals.find(proposal => proposal.proposal_id === submitted.proposal.proposal_id)?.status === 'pending_approval')

    const crossSite = await post('/api/mlf/decision', { proposal_id: submitted.proposal.proposal_id, decision: 'approved', content_hash: submitted.proposal.content_hash }, { Origin: 'http://evil.example' })
    check('a cross-site POST is refused even without a login', crossSite.status === 400 && String(crossSite.body.message).includes('非本机来源'), JSON.stringify(crossSite.body))
    const crossSite2 = await post('/api/mlf/decision', { proposal_id: submitted.proposal.proposal_id, decision: 'approved', content_hash: submitted.proposal.content_hash }, { 'Sec-Fetch-Site': 'cross-site' })
    check('a fetch-metadata cross-site request is refused', crossSite2.status === 400, JSON.stringify(crossSite2.body))
    const nullOrigin = await post('/api/mlf/decision', { proposal_id: submitted.proposal.proposal_id, decision: 'approved', content_hash: submitted.proposal.content_hash }, { Origin: 'null' })
    check('Origin: null (sandboxed frame) is refused', nullOrigin.status === 400 && String(nullOrigin.body.message).includes('null'), JSON.stringify(nullOrigin.body))
    const missingHash = await post('/api/mlf/decision', { proposal_id: submitted.proposal.proposal_id, decision: 'approved' })
    check('approval without the hash the user saw is refused', missingHash.status === 400 && missingHash.body.code === 'HASH_REQUIRED', JSON.stringify(missingHash.body))

    // ── real human-style approval ──────────────────────────────────────────────
    const approved = await post('/api/mlf/decision', { proposal_id: submitted.proposal.proposal_id, decision: 'approved', content_hash: submitted.proposal.content_hash, note: '面板点击批准' }, { Origin: base })
    check('a correct-hash local POST publishes the method', approved.status === 200 && approved.body.ok === true && approved.body.activated !== undefined, JSON.stringify(approved.body.activated ?? approved.body))
    const loaded = await loadActiveMlf(root)
    check('the published method becomes loadable', loaded.methods.some(method => method.method_id === draft.method_id))
    const again = await post('/api/mlf/decision', { proposal_id: submitted.proposal.proposal_id, decision: 'approved', content_hash: submitted.proposal.content_hash }, { Origin: base })
    check('a double click cannot publish twice', again.status === 200 && again.body.already === true, JSON.stringify(again.body))

    // ── observatory ────────────────────────────────────────────────────────────
    await recordRun(root, {
      run_id: 'nlc_panel_1',
      at: new Date().toISOString(),
      job_id: 'job_panel',
      book_id: BOOK,
      chapter_id: 'bk_panel_ch1',
      model: 'test:panel',
      depth: 'standard',
      versions: { nlcf_version: 'nlcf/2.0.0', tlcm_version: 'tlcm/1.0.0', methods_version: 'v2.0.0-baseline' },
      status: 'partial',
      layers: { attempted: 3, success: 2, failed: 1, not_applicable: 0 },
      layer_status: { surface: 'success', deep: 'failed', pragmatic: 'success' },
      contract_ok: true,
      evidence_verified: 2,
      evidence_rejected: 1,
      llm_requests: 1,
      duration_ms: 120,
      warnings: ['deep 层缺少可用结果'],
      errors: [],
    }, {
      status: 'partial',
      layers: {
        surface: { status: 'success', summary: '表层事实', observations: [] },
        deep: { status: 'failed', summary: '', alternative_analyses: [] },
        pragmatic: { status: 'success', summary: '语用功能', function_hypotheses: ['反驳'] },
      },
      warnings: [],
      evidence_refs: [],
      ambiguities: [],
      uncertainties: [],
    })
    const obs = await get('/api/observatory/summary')
    check('the observatory aggregates the stored run', obs.ok === true && obs.summary.runs >= 1 && obs.summary.layers.deep.failed >= 1, JSON.stringify(obs.summary?.layers))
    const runs = await get('/api/observatory/runs')
    check('the observatory lists recent runs with version identity', runs.ok === true && runs.runs.some(run => run.versions?.nlcf_version === 'nlcf/2.0.0'))
    const sample = await get('/api/observatory/sample')
    check('the diagnostic sample is read-only and says it does not re-run the model', sample.ok === true && String(sample.sample.recheck.note).includes('不重新调用模型'), JSON.stringify(sample.sample?.recheck?.note))

    // ── the UI itself ──────────────────────────────────────────────────────────
    const html = await (await fetch(base + '/')).text()
    check('the page contains the human approval section', html.includes('元学习与人类审批') && html.includes('批准并发布'))
    check('the approval button sends a decision value the backend accepts', html.includes('data-mlf="decision" data-decision="approved"') && !html.includes('data-mlf="approve"'), '')
    check('the page contains the TLCM observatory section', html.includes('TLCM 语言理解观察台'))
    check('the page states that approval changes rules and never rewrites cards', html.includes('已产生的知识卡不会被改写') || html.includes('不会改写已经产生的知识卡'))
  } finally {
    await new Promise(resolve => started.server.close(resolve))
    index.close?.()
  }

  const failed = results.filter(result => !result.ok)
  console.log('')
  console.log(failed.length === 0 ? `ALL PASS (${results.length} checks)` : `FAILED ${failed.length}/${results.length}`)
  if (failed.length > 0) process.exitCode = 1
}

main().catch(error => {
  console.error('FATAL', error)
  process.exitCode = 1
})
