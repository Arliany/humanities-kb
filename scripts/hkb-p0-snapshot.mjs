// P0: snapshot + baseline for the HKB consolidation task.
// Read-only on the live KB; writes only into backups/<stamp>/.
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'

const KB = 'C:\\Users\\lenovo\\Documents\\deepseek-harness\\default-workspace\\humanities-kb-live'
const stamp = process.argv[2]
if (!stamp) { console.error('usage: node p0-snapshot.mjs <stamp>'); process.exit(2) }
const dest = path.join(KB, '..', 'backups', `hkb-consolidation-${stamp}`)
const destAbs = path.resolve(dest)

const log = (...a) => console.log(...a)
const sha = p => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')

function walk(dir) {
  const out = []
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) out.push(...walk(p))
    else out.push(p)
  }
  return out
}

const stats = {}
function count(dir, ext = '.md') {
  if (!fs.existsSync(dir)) return 0
  return walk(dir).filter(p => p.endsWith(ext)).length
}

await fsp.mkdir(destAbs, { recursive: true })

// 1. Backup the truth directories (files, not rebuildable caches).
const copies = [
  ['knowledge', path.join(KB, 'knowledge')],
  ['learning-state', path.join(KB, 'learning-state')],
  ['meta-learning', path.join(KB, 'meta-learning')],
  ['config', path.join(KB, 'config')],
  ['catalog', path.join(KB, 'catalog')],
]
for (const [name, src] of copies) {
  if (!fs.existsSync(src)) continue
  const t0 = Date.now()
  await fsp.cp(src, path.join(destAbs, name), { recursive: true })
  log(`copied ${name} in ${((Date.now() - t0) / 1000).toFixed(1)}s`)
}

// 2. Consistent index snapshot (WAL is empty, but VACUUM INTO is atomic anyway).
const idxOut = path.join(destAbs, 'indexes')
await fsp.mkdir(idxOut, { recursive: true })
const db = new DatabaseSync(path.join(KB, 'indexes', 'hkb.sqlite'), { readOnly: true })
db.exec(`VACUUM INTO '${path.join(idxOut, 'hkb.sqlite').replace(/'/g, "''")}'`)
db.close()
log('index snapshot written')

// 3. Baseline metrics.
const byType = {}
const NON_CARD_DIRS = new Set(['versions', 'schemas'])
for (const t of fs.readdirSync(path.join(KB, 'knowledge'), { withFileTypes: true })) {
  if (!t.isDirectory() || NON_CARD_DIRS.has(t.name)) continue
  const n = count(path.join(KB, 'knowledge', t.name))
  if (n > 0) byType[t.name] = n
}
stats.cards = byType
stats.cards_total = Object.values(byType).reduce((a, b) => a + b, 0)
stats.versions = count(path.join(KB, 'knowledge', 'versions'))
stats.relations_dir_files = count(path.join(KB, 'knowledge', 'relations'))
stats.schemas = count(path.join(KB, 'knowledge', 'schemas'), '.json')
stats.application_cases = count(path.join(KB, 'knowledge', 'application-cases'), '.json')

const rq = JSON.parse(fs.readFileSync(path.join(KB, 'learning-state', 'review-queue.json'), 'utf8'))
stats.review_queue = rq.entries.length
stats.review_queue_by_type = rq.entries.reduce((acc, e) => (acc[e.type] = (acc[e.type] ?? 0) + 1, acc), {})

const active = JSON.parse(fs.readFileSync(path.join(KB, 'meta-learning', 'mlf', 'active.json'), 'utf8'))
stats.mlf = {
  methods_version: active.methods.version,
  methods_hash: active.methods.hash,
  methods_count: active.methods.entries.length,
  capabilities_version: active.capabilities.version,
  capabilities_count: active.capabilities.entries.length,
  nlcf: active.nlcf.version,
  general_protocol: active.general_protocol,
}
stats.general_protocol_sha256 = sha(path.join(KB, 'config', 'protocols', 'general.md'))

// panel status (live counts)
const health = await fetch('http://127.0.0.1:7860/api/health').then(r => r.json())
const status = await fetch('http://127.0.0.1:7860/api/status').then(r => r.json())
stats.kb_id = health.kb_id
stats.root = health.kb_root
stats.panel = { app: health.app, ok: health.ok }
stats.counts = status.counts
stats.completion = status.learning?.completion
stats.embedding = {
  status: status.embedding?.status,
  vectors: status.embedding?.index?.vectors,
  chunks: status.embedding?.index?.chunks,
  coverage: status.embedding?.index?.coverage,
  model: status.embedding?.model?.actual_tag,
  fingerprint: status.embedding?.current_fingerprint,
}
stats.job_running = status.job?.running ?? null
stats.ocr_running = status.ocr?.running ?? null

// plugin repo state (for T3 baseline)
try {
  const repo = 'C:\\Users\\lenovo\\Documents\\deepseek-harness\\default-workspace\\humanities-kb'
  stats.plugin_git = execFileSync('git', ['-C', repo, 'status', '--porcelain'], { encoding: 'utf8' }).trim().split('\n').filter(Boolean).length
  stats.plugin_head = execFileSync('git', ['-C', repo, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim()
} catch (e) { stats.plugin_git = 'n/a' }

stats.generated_at = new Date().toISOString()
stats.snapshot_dir = destAbs
await fsp.writeFile(path.join(destAbs, 'baseline.json'), JSON.stringify(stats, null, 2))
log(JSON.stringify(stats, null, 2))
