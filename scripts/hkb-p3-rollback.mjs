/**
 * P3 rollback: restore cards merged into the trash by hkb-p3-apply.mjs.
 *
 *   node --experimental-sqlite scripts/hkb-p3-rollback.mjs <kb_root> [entry_id] [--apply]
 *
 * Reads knowledge/relations/merges.jsonl, finds the matching .trash/<entry_id>/, and
 * moves every card + its version snapshots back into knowledge/. Relations written by
 * P3 are NOT touched (they point at the kept card); relation cleanup is a separate,
 * explicit decision, because a restored card changes what "same_as" was asserted about.
 */

import fs from 'node:fs/promises'
import path from 'node:path'

const [kbArg, ...rest] = process.argv.slice(2)
if (!kbArg) {
  console.error('usage: node --experimental-sqlite scripts/hkb-p3-rollback.mjs <kb_root> [entry_id] [--apply]')
  process.exit(2)
}
const kb = path.resolve(kbArg)
const apply = rest.includes('--apply')
const entryArg = rest.find(arg => !arg.startsWith('--'))

const readJsonl = async file => {
  try {
    return (await fs.readFile(file, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line))
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
}

async function main() {
  const manifestFile = path.join(kb, 'knowledge', 'relations', 'merges.jsonl')
  const rows = await readJsonl(manifestFile)
  const entryId = entryArg ?? rows.at(-1)?.entry_id
  if (!entryId) {
    console.log('no merges recorded; nothing to roll back')
    return
  }
  const entryDir = path.join(kb, '.trash', entryId)
  const mine = rows.filter(row => row.entry_id === entryId)
  const files = []
  for (const root of ['knowledge']) {
    const walk = async dir => {
      let entries = []
      try { entries = await fs.readdir(dir, { withFileTypes: true }) } catch { return }
      for (const entry of entries) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) await walk(full)
        else files.push(full)
      }
    }
    await walk(path.join(entryDir, root))
  }
  const plan = files.map(file => ({
    from: file,
    to: path.join(kb, ...path.relative(entryDir, file).split(path.sep)),
  }))
  const report = {
    entry_id: entryId,
    merges: mine.length,
    cards: mine.map(row => ({ lose: row.lose, keep: row.keep, title: row.lose_title })),
    files: plan.length,
    mode: apply ? 'apply' : 'dry-run',
    plan,
  }
  if (!apply) {
    console.log(JSON.stringify(report, null, 2))
    console.log('\n(dry-run: pass --apply to move the files back)')
    return
  }
  for (const item of plan) {
    await fs.mkdir(path.dirname(item.to), { recursive: true })
    await fs.rename(item.from, item.to)
  }
  const keep = rows.filter(row => row.entry_id !== entryId)
  await fs.writeFile(manifestFile, keep.map(row => JSON.stringify(row)).join('\n') + (keep.length ? '\n' : ''), 'utf8')
  const logFile = path.join(kb, 'deletion-log.jsonl')
  await fs.appendFile(logFile, JSON.stringify({
    at: new Date().toISOString(),
    entry_id: entryId,
    modules: ['cards'],
    scope: { ids: mine.map(row => row.lose) },
    action: 'restore',
    restored_files: plan.length,
    actor: 'consolidation-p3-rollback',
  }) + '\n', 'utf8')
  console.log(JSON.stringify({ ...report, restored: plan.length }, null, 2))
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
