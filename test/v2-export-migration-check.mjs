/**
 * v2.0 export / import round-trip for MLF governance data.
 *
 * Acceptance (§23, §32.6): the migration package carries MLF theory, capabilities,
 * methods, experiments, approvals, audit and observatory statistics; every new file is
 * present in the manifest with its byte count and SHA-256; importing the package into a
 * fresh directory restores the governance trail (an approved method stays approved and
 * loadable); credentials never travel.
 *
 *   node --experimental-sqlite test/v2-export-migration-check.mjs
 */

import fs from 'node:fs/promises'
import path from 'node:path'

import { ensureKb, normalizeConfig } from '../lib/core/config.js'
import { layout } from '../lib/core/paths.js'
import { ensureDir, readJson, writeJson, sha256File } from '../lib/core/fsx.js'
import { openIndex } from '../lib/search/index.js'
import { rebuildIndex } from '../lib/ingest/rebuild.js'
import { exportKnowledgeBase, verifyArchive } from '../lib/export/pack.js'
import { importArchive } from '../lib/ingest/import-package.js'
import { decideProposal, loadActiveMlf, submitProposal } from '../lib/mlf/governance.js'
import { mlfLayout } from '../lib/mlf/store.js'
import { recordRun, observatorySummary } from '../lib/nlcf/observatory.js'
import { normalizeMethod } from '../lib/mlf/records.js'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

const root = path.join(import.meta.dirname, '..', 'tmp', `v2-export-${Date.now().toString(36)}`)
const target = path.join(import.meta.dirname, '..', 'tmp', `v2-import-${Date.now().toString(36)}`)
const BOOK = 'bk_exp'

async function seed() {
  await ensureKb(root)
  await writeJson(layout(root).metadata(BOOK), { book_id: BOOK, title: '导出测试书', primary_discipline: 'philosophy', file: { source_path: 'C:/nope.pdf' } })
  await writeJson(layout(root).chapterMap(BOOK), {
    book_id: BOOK,
    chapters: [{ chapter_id: 'bk_exp_ch1', ordinal: 1, title: '第一章', level: 1, parent_id: null, pdf_pages: [1, 2], printed_pages: [null, null], status: 'pending' }],
  })
  await ensureDir(path.join(layout(root).sourceDir(BOOK), 'text'))
  await fs.writeFile(path.join(layout(root).sourceDir(BOOK), 'text', 'bk_exp_ch1.txt'), '意义在使用中生成。'.repeat(30), 'utf8')
  const config = normalizeConfig({})
  config.embedding = { ...config.embedding, model: '' }
  const index = await openIndex(root)
  await rebuildIndex({ root, index, config }, { embed: false })
  return { index, config }
}

async function main() {
  await fs.rm(root, { recursive: true, force: true })
  await fs.rm(target, { recursive: true, force: true })
  const { index, config } = await seed()
  try {
    // A real governance trail: one approved method + one observatory run.
    const draft = normalizeMethod({
      name: '导出测试方法',
      version: '0.1.0',
      layer: 'deep',
      problem: '测试迁移包是否携带治理轨迹',
      steps: ['观察', '比较'],
      inputs: ['原文'],
      outputs: ['记录'],
      applicable_to: { disciplines: ['philosophy'], text_types: ['theoretical'] },
      not_applicable: ['无'],
      limitations: ['仅测试'],
      theory_sources: [{ book_id: BOOK, source_kind: 'book' }],
    })
    const submitted = await submitProposal(root, { kind: 'method', content: draft, index })
    await decideProposal(root, { proposalId: submitted.proposal.proposal_id, decision: 'approved', actor: 'human', note: '导出前批准' })
    await recordRun(root, {
      run_id: 'nlc_export_1',
      at: new Date().toISOString(),
      book_id: BOOK,
      chapter_id: 'bk_exp_ch1',
      model: 'test:export',
      versions: { nlcf_version: 'nlcf/2.0.0', tlcm_version: 'tlcm/1.0.0', methods_version: 'v2.0.0-baseline' },
      status: 'complete',
      layers: { attempted: 3, success: 3, failed: 0, not_applicable: 0 },
      layer_status: { surface: 'success', deep: 'success', pragmatic: 'success' },
      contract_ok: true,
      evidence_verified: 2,
      evidence_rejected: 0,
      llm_requests: 1,
      duration_ms: 100,
    }, { status: 'complete', layers: { surface: { status: 'success', summary: 's' }, deep: { status: 'success', summary: 'd' }, pragmatic: { status: 'success', summary: 'p' } }, warnings: [], evidence_refs: [], ambiguities: [], uncertainties: [] })

    const exported = await exportKnowledgeBase({ root, index, config }, { profile: 'knowledge_only' })
    check('export succeeds with MLF data present', exported.ok === true, String(exported.archive))
    const manifest = exported.manifest
    const mlfPaths = (manifest.files ?? []).filter(file => file.path.startsWith('meta-learning/mlf/')).map(file => file.path)
    check('the manifest carries MLF files with byte counts and hashes', mlfPaths.length > 5 && (manifest.files ?? []).filter(file => file.path.startsWith('meta-learning/mlf/')).every(file => Number.isInteger(file.bytes) && /^[0-9a-f]{64}$/.test(file.sha256)), `files=${mlfPaths.length}`)
    check('the manifest says governance and observatory travelled', manifest.mlf?.included === true && manifest.mlf.has_governance === true && manifest.mlf.has_observatory === true, JSON.stringify(manifest.mlf))
    check('the active pointer is in the package', mlfPaths.some(file => file.endsWith('meta-learning/mlf/active.json')), mlfPaths.slice(0, 3).join(','))
    check('the approval record is in the package', mlfPaths.some(file => file.includes('/approvals/')), '')
    const verification = await verifyArchive(exported.archive)
    check('read-back verification matches every declared hash', verification.ok === true && verification.checked === (manifest.files ?? []).length, JSON.stringify({ ok: verification.ok, checked: verification.checked, declared: manifest.files?.length }))
    // Credentials must not travel: parse the exported config from the archive itself
    // instead of trusting the manifest note.
    const { readZip } = await import('../lib/export/zip.js')
    const archiveEntries = readZip(await fs.readFile(exported.archive)).entries
    const exportedConfig = JSON.parse(archiveEntries.find(entry => entry.name === 'config/kb.json').data.toString('utf8'))
    const secretLike = archiveEntries.filter(entry => /(^|\/)(\.env|credentials|secret|token|id_rsa)/i.test(entry.name))
    check('the exported config strips device-local grants', exportedConfig.grants === undefined, JSON.stringify(Object.keys(exportedConfig).slice(0, 8)))
    check('no credential-shaped path is present in the archive', secretLike.length === 0, secretLike.map(entry => entry.name).slice(0, 3).join(','))

    // ── import into a fresh library ────────────────────────────────────────────
    await ensureDir(target)
    const targetConfig = normalizeConfig({})
    targetConfig.embedding = { ...targetConfig.embedding, model: '' }
    const targetIndex = await openIndex(target)
    const imported = await importArchive({ root: target, index: targetIndex, config: targetConfig }, { archive: exported.archive, mode: 'new' })
    targetIndex.close?.()
    check('the package imports into a fresh directory', imported.ok === true, JSON.stringify(imported.summary ?? imported.message ?? '').slice(0, 120))
    const restoredActive = await readJson(mlfLayout(target).active)
    check('the Active pointer survives the round-trip', restoredActive !== undefined && restoredActive.methods?.entries?.length >= 11, `entries=${restoredActive?.methods?.entries?.length}`)
    const restoredApprovals = await fs.readdir(mlfLayout(target).approvalsDir).catch(() => [])
    check('approval records survive the round-trip', restoredApprovals.length >= 1, `n=${restoredApprovals.length}`)
    const reloaded = await loadActiveMlf(target)
    check('the approved method is loadable in the restored library', reloaded.methods.some(method => method.method_id === draft.method_id), `n=${reloaded.methods.length}`)
    const obs = await observatorySummary(target)
    check('observatory statistics survive the round-trip', obs.ok === true && obs.runs >= 1 && obs.by_status.complete >= 1, `runs=${obs.runs}`)
    const restoredAudit = await (await import('../lib/core/fsx.js')).readText(mlfLayout(target).auditLog)
    check('governance audit records survive the round-trip', String(restoredAudit ?? '').includes('proposal_approved'), `bytes=${restoredAudit?.length ?? 0}`)
  } finally {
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
