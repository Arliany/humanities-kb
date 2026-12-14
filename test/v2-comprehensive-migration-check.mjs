/**
 * v2.0 Comprehensive + protocol-migration checks.
 *
 * Comprehensive acceptance (§26, §32.2): inventory from the real library, source map
 * pointing at book/chapter/card, domain coverage with explicit `source_missing`, method
 * candidates extracted from real annotation units, resumable state, and **no automatic
 * publication**.
 *
 * Protocol migration (§37): a protocol the user edited is never overwritten; only an
 * unchanged 1.0 copy may be upgraded in place.
 *
 *   node --experimental-sqlite test/v2-comprehensive-migration-check.mjs
 */

import fs from 'node:fs/promises'
import path from 'node:path'

import { ensureKb, normalizeConfig } from '../lib/core/config.js'
import { layout } from '../lib/core/paths.js'
import { ensureDir, readJson, readText, writeJson, sha256 } from '../lib/core/fsx.js'
import { openIndex } from '../lib/search/index.js'
import { rebuildIndex } from '../lib/ingest/rebuild.js'
import { runComprehensive } from '../lib/mlf/comprehensive.js'
import { listProposals, loadActiveMlf } from '../lib/mlf/governance.js'
import { mlfLayout } from '../lib/mlf/store.js'
import {
  PRE_2_0_PROTOCOL_HASHES,
  ensureGeneralProtocol,
  migrateDisciplineProtocols,
  resolveGeneralProtocol,
} from '../lib/protocols/general.js'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

const root = path.join(import.meta.dirname, '..', 'tmp', `v2-comp-${Date.now().toString(36)}`)
const BOOK_LING = 'bk_ling'
const BOOK_MIND = 'bk_mind'

const ANNOTATION_CARD = [
  '---',
  `id: k_annot_demo`,
  `type: concept`,
  `title: 概念隐喻实例`,
  `review_status: needs_review`,
  `confidence: low`,
  `confidence_reason: 测试用注释卡`,
  `created_at: 2026-01-01T00:00:00.000Z`,
  `book_ids: ["${BOOK_LING}"]`,
  `chapter_ids: ["bk_ling_ch1"]`,
  'evidence:',
  `  - book_id: ${BOOK_LING}`,
  '    chapter_id: bk_ling_ch1',
  '    pdf_page: 1',
  '    anchor_snippet: 思想是一栋建筑',
  '---',
  '',
  '## 语境定义',
  '测试用概念卡。',
  '',
  '## 概念边界',
  '测试用概念卡。',
  '',
  '## 理论功能',
  '测试用概念卡。',
  '',
  '## 适用范围',
  '测试用概念卡。',
  '',
  '## 语言学分析',
  '<!-- hkb-linguistics:begin -->',
  JSON.stringify({
    schema_version: 'hkb-linguistics-annotation/v1',
    created_by: 'agent',
    units: [
      {
        unit_id: 'u1',
        unit_type: 'metaphor_mapping',
        analysis_origin: 'agent_analysis',
        expression: '思想是一栋建筑',
        language: 'zh',
        context_summary: '把思想比作建筑',
        mechanism: 'metaphor',
        source_domain: '建筑',
        target_domain: '思想',
        mapping_pairs: [{ source_element: '地基', target_element: '前提', evidence_refs: [] }],
        evidence_refs: [{ book_id: BOOK_LING, chapter_id: 'bk_ling_ch1', pdf_page: 1, anchor_snippet: '思想是一栋建筑' }],
        knowledge_kind: 'AGENT_ANALYSIS',
        support_status: 'supported',
        confidence_label: 'medium',
      },
      {
        unit_id: 'u2',
        unit_type: 'metaphor_mapping',
        analysis_origin: 'agent_analysis',
        expression: '理解是照亮',
        language: 'zh',
        context_summary: '把理解比作光照',
        mechanism: 'metaphor',
        source_domain: '光',
        target_domain: '理解',
        mapping_pairs: [{ source_element: '光', target_element: '洞见', evidence_refs: [] }],
        evidence_refs: [{ book_id: BOOK_LING, chapter_id: 'bk_ling_ch1', pdf_page: 1, anchor_snippet: '理解是照亮' }],
        knowledge_kind: 'AGENT_ANALYSIS',
        support_status: 'supported',
        confidence_label: 'medium',
      },
    ],
  }),
  '<!-- hkb-linguistics:end -->',
  '',
].join('\n')

async function seed() {
  await ensureKb(root)
  for (const [bookId, title, discipline] of [[BOOK_LING, '意义生成研究导论', 'linguistics'], [BOOK_MIND, '心智与知识', 'philosophy']]) {
    await writeJson(layout(root).metadata(bookId), { book_id: bookId, title, primary_discipline: discipline, file: { source_path: 'C:/nope.pdf' } })
    await writeJson(layout(root).chapterMap(bookId), {
      book_id: bookId,
      chapters: [{ chapter_id: `${bookId}_ch1`, ordinal: 1, title: '第一章', level: 1, parent_id: null, pdf_pages: [1, 2], printed_pages: [null, null], status: 'pending' }],
    })
    await ensureDir(path.join(layout(root).sourceDir(bookId), 'text'))
    await fs.writeFile(path.join(layout(root).sourceDir(bookId), 'text', `${bookId}_ch1.txt`), '思想是一栋建筑，理解是照亮；这讨论隐喻与诠释。'.repeat(20), 'utf8')
  }
  await ensureDir(layout(root).itemsDir('concept'))
  await fs.writeFile(path.join(layout(root).itemsDir('concept'), 'k_annot_demo.md'), ANNOTATION_CARD, 'utf8')
  const config = normalizeConfig({})
  config.embedding = { ...config.embedding, model: '' }
  const index = await openIndex(root)
  await rebuildIndex({ root, index, config }, { embed: false })
  return index
}

async function main() {
  await fs.rm(root, { recursive: true, force: true })
  const index = await seed()
  try {
    // ── Comprehensive ─────────────────────────────────────────────────────────
    const before = await loadActiveMlf(root)
    const run = await runComprehensive({ root, index }, { resume: false })
    check('comprehensive completes', run.ok === true && run.status === 'completed', JSON.stringify(run.status))
    check('comprehensive never auto-publishes', run.auto_published === false && (await listProposals(root)).proposals.every(proposal => proposal.status !== 'approved'), JSON.stringify(run.auto_published))
    const sourcesFile = await readText(mlfLayout(root).sources)
    check('a source catalogue is written from the real library', typeof sourcesFile === 'string' && sourcesFile.includes(BOOK_LING) && sourcesFile.includes('k_annot_demo'), `bytes=${sourcesFile?.length ?? 0}`)
    const coverage = run.coverage
    const meaning = coverage.domains.find(domain => domain.domain_id === 'meaning-generation')
    const cognition = coverage.domains.find(domain => domain.domain_id === 'cognition-epistemology')
    check('both frozen knowledge domains are covered', meaning !== undefined && cognition !== undefined)
    const missing = cognition.topics.filter(topic => topic.status === 'source_missing')
    check('missing theory material is labelled source_missing, not claimed as studied', missing.length > 0 && missing.every(topic => topic.material_count === 0), JSON.stringify(missing.map(topic => topic.topic_id)))
    const metaphorTopic = meaning.topics.find(topic => topic.topic_id === 'metaphor')
    check('a topic with real material is marked available/thin', ['available', 'thin'].includes(metaphorTopic.status) && metaphorTopic.material_count > 0, JSON.stringify(metaphorTopic))
    const candidate = run.candidates.find(entry => entry.method_id === 'm_annot_metaphor')
    check('a candidate method is extracted from real annotation units', candidate !== undefined && candidate.evidence_count >= 2, JSON.stringify(candidate))
    const candidateRecord = await readJson(path.join(mlfLayout(root).methodsDir('candidates'), 'm_annot_metaphor.json'))
    check('the candidate carries traceable theory sources', (candidateRecord?.theory_sources ?? []).length >= 1 && candidateRecord.theory_sources.every(source => source.book_id === BOOK_LING || source.card_id === 'k_annot_demo'), JSON.stringify(candidateRecord?.theory_sources?.length))
    const proposalRecord = await readJson(path.join(mlfLayout(root).proposalsDir, `${candidate.proposal_id}.json`))
    check('the candidate proposal waits at needs_research', proposalRecord?.status === 'needs_research', proposalRecord?.status)
    const after = await loadActiveMlf(root)
    check('candidates are not loaded by a Worker', !after.methods.some(method => method.method_id === 'm_annot_metaphor') && after.methods.length === before.methods.length)
    const report = await readText(mlfLayout(root).comprehensiveReport)
    check('the report states what is missing and that nothing was published', String(report).includes('source_missing') && String(report).includes('未经审批'), `bytes=${report?.length ?? 0}`)

    // Resumability: pretend the process died mid-run and resume from the checkpoint.
    const state = await readJson(mlfLayout(root).comprehensiveState)
    await writeJson(mlfLayout(root).comprehensiveState, { ...state, status: 'running', finished_at: null, phase: 'candidates' })
    const resumed = await runComprehensive({ root, index }, { resume: true })
    check('comprehensive resumes from its checkpoint', resumed.ok === true && resumed.resumed === true && resumed.status === 'completed', JSON.stringify({ resumed: resumed.resumed, status: resumed.status }))

    // ── protocol migration ────────────────────────────────────────────────────
    const general = await resolveGeneralProtocol(root)
    check('the general reading protocol resolves from the shipped template', general.ok === true && general.hash.length === 64 && general.text.includes('整体'))
    const copied = await ensureGeneralProtocol(root)
    const copiedAgain = await ensureGeneralProtocol(root)
    check('the general protocol is copied into the library exactly once, never overwritten', copied.copied === true && copiedAgain.copied === false, JSON.stringify({ first: copied.copied, second: copiedAgain.copied }))
    const generalAfter = await resolveGeneralProtocol(root)
    check('after the copy the library version is authoritative', generalAfter.source === 'knowledge-base' && generalAfter.hash === copied.hash)

    // A user-edited discipline protocol must survive a migration.
    const custom = '# 我的哲学协议\n\n这是用户自己写的协议，不能被覆盖。\n'
    await ensureDir(path.join(root, 'config', 'protocols'))
    await fs.writeFile(path.join(root, 'config', 'protocols', 'philosophy.md'), custom, 'utf8')
    const migration = await migrateDisciplineProtocols(root, { apply: true })
    const philosophy = migration.protocols.find(entry => entry.id === 'philosophy')
    const philosophyAfter = await readText(path.join(root, 'config', 'protocols', 'philosophy.md'))
    check('a user-edited protocol is kept byte-for-byte', philosophy.status === 'user_version_kept' && sha256(philosophyAfter) === sha256(custom), philosophy.status)
    check('the 2.0 template and a diff report are written beside it', (await readText(path.join(root, 'config', 'protocols', 'philosophy.md.v2-template'))) !== undefined && (await readText(path.join(root, 'config', 'protocols', 'philosophy.md.v2-diff.md'))) !== undefined)
    const economics = migration.protocols.find(entry => entry.id === 'economics')
    check('a protocol with no library copy is not invented', economics.status === 'no_library_copy')

    // The upgrade branch uses the committed 1.0 fixtures so the check is reproducible on
    // any machine, not only where the pre-upgrade backup happens to exist.
    const oldText = await readText(path.join(import.meta.dirname, 'fixtures', 'protocols-1.0', 'literature.md'))
    if (oldText !== undefined && sha256(oldText) === PRE_2_0_PROTOCOL_HASHES.literature) {
      await fs.writeFile(path.join(root, 'config', 'protocols', 'literature.md'), oldText, 'utf8')
      const applyMigration = await migrateDisciplineProtocols(root, { apply: true })
      const literature = applyMigration.protocols.find(entry => entry.id === 'literature')
      const upgraded = await readText(path.join(root, 'config', 'protocols', 'literature.md'))
      check('an unchanged 1.0 protocol is upgraded in place', literature.status === 'upgraded' && sha256(upgraded) !== sha256(oldText), literature.status)
    } else {
      check('the 1.0 fixture matches the recorded pre-2.0 hash', false, 'fixture missing or hash mismatch')
    }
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
