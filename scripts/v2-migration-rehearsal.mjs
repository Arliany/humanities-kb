/**
 * v2.0 migration rehearsal / production upgrade script.
 *
 * One script, one order, no hidden steps (§37, §22):
 *
 *   1. snapshot what is there now      — card tree hash + protocol hashes + counts
 *   2. initialize the MLF directory    — additive; never overwrites an existing file
 *   3. preview protocol migration      — always
 *   4. apply it (opt-in)               — only unchanged 1.0 copies are upgraded in place
 *   5. run Comprehensive (opt-in)      — read-only for cards, writes only under mlf/
 *   6. verify cards are untouched      — tree hash must be identical
 *   7. write a machine-readable report
 *
 * It refuses to touch a knowledge base with an active learning job unless `--force`, so a
 * migration cannot interleave with a running Worker.
 *
 *   node scripts/v2-migration-rehearsal.mjs --kb <path>
 *   node scripts/v2-migration-rehearsal.mjs --kb <path> --apply-protocols --comprehensive --out reports/v2.0/live-upgrade.json
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'

import { openIndex } from '../lib/search/index.js'
import { ensureMlf, mlfLayout } from '../lib/mlf/store.js'
import { mlfStatus } from '../lib/mlf/governance.js'
import { runComprehensive, comprehensiveStatus } from '../lib/mlf/comprehensive.js'
import { migrateDisciplineProtocols, resolveGeneralProtocol, PRE_2_0_PROTOCOL_HASHES } from '../lib/protocols/general.js'
import { readText, sha256, walkFiles } from '../lib/core/fsx.js'
import { readActive } from '../lib/learn/job-store.js'

function parseArgs(argv) {
  const args = { kb: null, applyProtocols: false, comprehensive: false, force: false, out: null, useModel: false }
  for (let at = 0; at < argv.length; at += 1) {
    const arg = argv[at]
    if (arg === '--kb') args.kb = argv[++at]
    else if (arg === '--apply-protocols') args.applyProtocols = true
    else if (arg === '--comprehensive') args.comprehensive = true
    else if (arg === '--use-model') args.useModel = true
    else if (arg === '--force') args.force = true
    else if (arg === '--out') args.out = argv[++at]
  }
  if (args.kb === null || String(args.kb).trim() === '') throw new Error('必须给 --kb <知识库根目录>')
  return args
}

/** Hash every knowledge card file (content, not mtime): the "no card was touched" proof. */
async function cardTreeHash(root) {
  const files = await walkFiles(path.join(root, 'knowledge'), { maxFiles: 200000 })
  const rows = []
  for (const file of files.filter(candidate => candidate.endsWith('.md')).sort()) {
    const body = await readText(file)
    rows.push(`${path.relative(root, file).split(path.sep).join('/')}:${sha256(body ?? '')}`)
  }
  return { hash: createHash('sha256').update(rows.join('\n')).digest('hex'), files: rows.length }
}

/** Hash the seven user-editable protocol copies. */
async function protocolHashes(root) {
  const ids = ['economics', 'interdisciplinary', 'linguistics', 'literature', 'philosophy', 'political_science', 'social_science']
  const out = {}
  for (const id of ids) {
    const text = await readText(path.join(root, 'config', 'protocols', `${id}.md`))
    out[id] = text === undefined ? null : sha256(text)
  }
  return out
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const root = path.resolve(args.kb)
  const startedAt = new Date().toISOString()
  const report = { at: startedAt, root, lane: args.applyProtocols || args.comprehensive ? 'upgrade' : 'rehearsal', steps: {}, ok: true, warnings: [] }

  // 0. Safety: do not interleave with a running learning job.
  const active = await readActive(root)
  if (active !== undefined && active !== null && args.force !== true) {
    report.ok = false
    report.steps.safety = { ok: false, active_job: active.job_id ?? null, message: '有学习任务在跑；先用 --force 才允许迁移（不建议）' }
    console.log(JSON.stringify(report, null, 2))
    process.exitCode = 2
    return
  }
  report.steps.safety = { ok: true, active_job: active?.job_id ?? null }

  // 1. snapshot
  const beforeCards = await cardTreeHash(root)
  const beforeProtocols = await protocolHashes(root)
  report.steps.snapshot = {
    cards: beforeCards,
    protocols: beforeProtocols,
    protocols_matching_1_0: Object.entries(PRE_2_0_PROTOCOL_HASHES).filter(([id, hash]) => beforeProtocols[id] === hash).map(([id]) => id),
  }

  // 2. MLF skeleton (additive).
  const mlf = await ensureMlf(root)
  report.steps.mlf = { created: mlf.created, active: await mlfStatus(root) }

  // 3. Preview + 4. apply protocols.
  const preview = await migrateDisciplineProtocols(root, { apply: false })
  report.steps.protocol_preview = preview
  if (args.applyProtocols) {
    const applied = await migrateDisciplineProtocols(root, { apply: true })
    report.steps.protocol_apply = applied
    report.steps.protocol_after = await protocolHashes(root)
  }

  // 5. Comprehensive.
  if (args.comprehensive) {
    const index = await openIndex(root)
    try {
      // A restored copy may not carry `indexes/` (derived data). Rebuild the full-text
      // index from the Markdown/JSON truth before synthesising, otherwise Comprehensive
      // would inventory an empty library and call that a result.
      if (index.listBooks().length === 0) {
        const { rebuildIndex } = await import('../lib/ingest/rebuild.js')
        const { normalizeConfig } = await import('../lib/core/config.js')
        const config = normalizeConfig({})
        config.embedding = { ...config.embedding, model: '' }
        await rebuildIndex({ root, index, config }, { embed: false })
        report.steps.index_rebuilt = { books: index.listBooks().length }
      }
      const run = await runComprehensive({ root, index }, { resume: true, useModel: args.useModel })
      report.steps.comprehensive = {
        ok: run.ok,
        run_id: run.run_id,
        status: run.status,
        resumed: run.resumed,
        candidates: run.candidates?.length ?? 0,
        discards: run.discards?.length ?? 0,
        source_missing: run.coverage?.domains?.flatMap(domain => domain.topics.filter(topic => topic.status === 'source_missing').map(topic => `${domain.domain_id}/${topic.topic_id}`)) ?? [],
        library: run.coverage?.library ?? null,
        report_path: run.report_path,
      }
    } finally {
      index.close?.()
    }
    report.steps.comprehensive_state = await comprehensiveStatus(root)
  }

  // 6. Verify cards untouched.
  const afterCards = await cardTreeHash(root)
  report.steps.card_integrity = {
    before: beforeCards.hash,
    after: afterCards.hash,
    unchanged: beforeCards.hash === afterCards.hash,
    files: afterCards.files,
  }
  if (!report.steps.card_integrity.unchanged) {
    report.ok = false
    report.warnings.push('知识卡内容发生变化：这不是迁移应做的事，必须回滚并调查')
  }

  // 7. Environment facts.
  report.general_protocol = await resolveGeneralProtocol(root)
  report.finished_at = new Date().toISOString()

  if (typeof args.out === 'string' && args.out.trim() !== '') {
    const target = path.resolve(args.out)
    await fs.mkdir(path.dirname(target), { recursive: true })
    await fs.writeFile(target, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
    report.report_path = target
  }
  console.log(JSON.stringify(report, null, 2))
  if (report.ok !== true) process.exitCode = 1
}

main().catch(error => {
  console.error('MIGRATION FAILED', error)
  process.exitCode = 1
})
