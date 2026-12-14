/**
 * P3 apply: write the consolidation plan into the live KB.
 *
 * Read-only unless `--apply` is passed.
 *
 *   node --experimental-sqlite scripts/hkb-p3-apply.mjs <kb_root> <plan_dir> [--apply]
 *
 * Writes, in order:
 *   1. relations        knowledge/relations/relations.jsonl (via the plugin's saveRelation,
 *                       so validation, id derivation and the file lock are the plugin's own)
 *   2. merges           losing card + its version snapshots -> .trash/<entry>/ , a
 *                       `merged_into` marker inside the trashed copy, deletion-log entry,
 *                       knowledge/relations/merges.jsonl manifest
 *   3. review flags     learning-state/review-queue.json (same-book same-concept pairs that
 *                       are not safe to merge automatically)
 *
 * Every step is idempotent: relations upsert by relation_id, an existing trash entry with
 * the same manifest key is skipped, and review entries are refreshed not duplicated.
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'

import { saveRelation, pushReviewQueueMany, listReviewQueue } from '../lib/knowledge/store.js'
import { layout } from '../lib/core/paths.js'

const [kbArg, planArg, ...rest] = process.argv.slice(2)
if (!kbArg || !planArg) {
  console.error('usage: node --experimental-sqlite scripts/hkb-p3-apply.mjs <kb_root> <plan_dir> [--apply]')
  process.exit(2)
}
const kb = path.resolve(kbArg)
const planDir = path.resolve(planArg)
const apply = rest.includes('--apply')
const stamp = new Date().toISOString()
const CARD_DIRS = ['concepts', 'arguments', 'close-readings', 'chapter-notes']
const TYPES = new Set(['same_as', 'distinction', 'component_of', 'supports', 'compares_with'])

const readJsonl = async file => {
  try {
    return (await fs.readFile(file, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line))
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
}
const readJson = async (file, fallback) => {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return fallback
    throw error
  }
}
const exists = async file => {
  try { await fs.stat(file); return true } catch { return false }
}

async function findCard(dirSet) {
  const mapping = new Map()
  for (const dir of CARD_DIRS) {
    const full = path.join(kb, 'knowledge', dir)
    let names = []
    try { names = await fs.readdir(full) } catch { continue }
    for (const name of names) {
      if (!name.endsWith('.md')) continue
      mapping.set(name.slice(0, -3), { dir, file: path.join(full, name) })
    }
  }
  return mapping
}

function relationKey(relation) {
  return `${relation.from}>${relation.to}:${relation.type}`
}

async function main() {
  const relations = await readJsonl(path.join(planDir, 'relations-plan.jsonl'))
  const merges = await readJsonl(path.join(planDir, 'merges-plan.jsonl'))
  const reviews = await readJsonl(path.join(planDir, 'review-plan.jsonl'))
  const cards = await findCard()
  const problems = []

  // ---- validate -----------------------------------------------------------
  for (const relation of relations) {
    if (!TYPES.has(relation.type)) problems.push(`bad relation type: ${relation.type}`)
    if (relation.from === relation.to) problems.push(`self relation: ${relation.pair_id}`)
    for (const end of [relation.from, relation.to]) {
      if (!cards.has(end)) problems.push(`missing card ${end} (relation ${relation.pair_id})`)
    }
    if (!Array.isArray(relation.evidence) || relation.evidence.length === 0) {
      problems.push(`relation without evidence: ${relation.pair_id}`)
    }
  }
  const mergeTargets = new Map()
  for (const merge of merges) {
    if (!cards.has(merge.keep)) problems.push(`merge keep card missing: ${merge.keep}`)
    if (!cards.has(merge.lose)) problems.push(`merge lose card missing: ${merge.lose}`)
    if (merge.keep === merge.lose) problems.push(`merge onto itself: ${merge.keep}`)
    if (mergeTargets.has(merge.lose)) problems.push(`card merged twice: ${merge.lose}`)
    mergeTargets.set(merge.lose, merge.keep)
    if (merge.same_chapter !== true) problems.push(`merge across chapters: ${merge.pair_id}`)
  }
  for (const [lose, keep] of mergeTargets) {
    if (mergeTargets.has(keep)) problems.push(`merge chain ${lose} -> ${keep} -> ...`)
  }
  if (problems.length > 0) {
    console.error('REFUSING TO APPLY, plan has problems:')
    for (const problem of problems.slice(0, 40)) console.error('  -', problem)
    process.exit(1)
  }

  const existing = await readJsonl(layout(kb).relations)
  const existingKeys = new Set(existing.map(relationKey))
  const toWrite = relations.filter(relation => !existingKeys.has(relationKey(relation)))

  const report = {
    at: stamp,
    mode: apply ? 'apply' : 'dry-run',
    kb,
    plan_dir: planDir,
    relations_in_plan: relations.length,
    relations_already_present: relations.length - toWrite.length,
    relations_to_write: toWrite.length,
    relations_by_type: toWrite.reduce((acc, relation) => (acc[relation.type] = (acc[relation.type] ?? 0) + 1, acc), {}),
    merges: merges.length,
    review_flags: reviews.length,
    validation_problems: problems,
  }

  if (!apply) {
    report.sample_relations = toWrite.slice(0, 3).map(relation => ({
      from: relation.from, to: relation.to, type: relation.type, note: relation.note?.slice(0, 60),
    }))
    report.sample_merges = merges.slice(0, 3).map(merge => ({ keep: merge.keep, lose: merge.lose, title: merge.keep_title }))
    console.log(JSON.stringify(report, null, 2))
    console.log('\n(dry-run: nothing written; pass --apply to write)')
    return
  }

  // ---- 1. relations -------------------------------------------------------
  const stubIndex = { upsertRelation() {} }
  let written = 0
  for (const relation of toWrite) {
    await saveRelation({ root: kb, index: stubIndex }, {
      from: relation.from,
      to: relation.to,
      type: relation.type,
      note: relation.note,
      evidence: relation.evidence,
      confidence: relation.confidence,
    })
    written += 1
  }

  // ---- 2. merges ----------------------------------------------------------
  const trashRoot = path.join(kb, '.trash')
  await fs.mkdir(trashRoot, { recursive: true })
  const entrySuffix = crypto.randomBytes(3).toString('hex')
  const entryId = `${stamp.replace(/[:.]/g, '-')}_${entrySuffix}`
  const entryDir = path.join(trashRoot, entryId)
  const manifestFile = path.join(kb, 'knowledge', 'relations', 'merges.jsonl')
  const manifest = await readJsonl(manifestFile)
  const mergedAlready = new Set(manifest.map(row => row.lose))
  await fs.mkdir(entryDir, { recursive: true })

  const trashed = []
  for (const merge of merges) {
    if (mergedAlready.has(merge.lose)) continue
    const card = cards.get(merge.lose)
    if (!card) continue
    const relParts = path.relative(kb, card.file).split(path.sep)
    const dest = path.join(entryDir, ...relParts)
    await fs.mkdir(path.dirname(dest), { recursive: true })
    const text = await fs.readFile(card.file, 'utf8')
    const withMarker = text.replace(/^(---\r?\n)(id:.*\r?\n)?/, (all, open, idLine) =>
      `${open}${idLine ?? ''}merged_into: ${merge.keep}\nmerged_at: ${stamp}\n`)
    await fs.writeFile(dest, withMarker, 'utf8')
    await fs.rm(card.file)
    trashed.push(path.relative(kb, card.file).split(path.sep).join('/'))

    const versionsSrc = path.join(kb, 'knowledge', 'versions', merge.lose)
    if (await exists(versionsSrc)) {
      const versionsDest = path.join(entryDir, 'knowledge', 'versions', merge.lose)
      await fs.cp(versionsSrc, versionsDest, { recursive: true })
      await fs.rm(versionsSrc, { recursive: true, force: true })
    }
    manifest.push({
      at: stamp,
      entry_id: entryId,
      pair_id: merge.pair_id,
      keep: merge.keep,
      lose: merge.lose,
      keep_title: merge.keep_title,
      lose_title: merge.lose_title,
      book_id: merge.book_id,
      chapter_id: merge.chapter_a,
      confidence: merge.confidence,
      rationale: merge.rationale,
    })
  }

  if (trashed.length > 0) {
    await fs.mkdir(path.dirname(manifestFile), { recursive: true })
    await fs.writeFile(manifestFile, manifest.map(row => JSON.stringify(row)).join('\n') + '\n', 'utf8')
    const logFile = path.join(kb, 'deletion-log.jsonl')
    const logLine = JSON.stringify({
      at: stamp,
      entry_id: entryId,
      modules: ['cards'],
      scope: { ids: merges.map(merge => merge.lose) },
      targets: { cards: trashed.length },
      trashed_files: trashed.length,
      dangling: 0,
      actor: 'consolidation-p3',
      note: trashed.length === 0 ? 'no files moved' : 'same-book duplicate merge; see knowledge/relations/merges.jsonl',
    })
    await fs.appendFile(logFile, logLine + '\n', 'utf8')
  }

  // ---- 3. review flags ----------------------------------------------------
  const queue = await listReviewQueue(kb)
  const queued = new Set(queue.map(entry => entry.item_id))
  const reviewEntries = reviews
    .filter(entry => !queued.has(entry.lose) && !mergeTargets.has(entry.lose))
    .map(entry => ({
      item_id: entry.lose,
      type: 'concept',
      title: entry.lose_title,
      reason: `consolidation: 同书同指待确认合并（对应卡 ${entry.keep}「${entry.keep_title}」；${entry.why}）`,
      errors: [],
      queued_at: stamp,
    }))
  if (reviewEntries.length > 0) await pushReviewQueueMany(kb, reviewEntries, [])

  report.relations_written = written
  report.merge_entry = trashed.length > 0 ? entryId : null
  report.merged_cards = trashed.length
  report.review_queued = reviewEntries.length
  report.manifest = path.relative(kb, manifestFile).split(path.sep).join('/')

  await fs.mkdir(planDir, { recursive: true })
  await fs.writeFile(path.join(planDir, 'apply-report.json'), JSON.stringify(report, null, 2), 'utf8')
  console.log(JSON.stringify(report, null, 2))
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
