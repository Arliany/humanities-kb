/**
 * MLF persistence: paths, bootstrap, atomic read/write and the append-only audit log.
 *
 * Layout (taskbook §13, names kept close to the frozen proposal):
 *
 *   meta-learning/mlf/
 *   ├── manifest.json
 *   ├── active.json                       # pointers + bundle hashes (the only mutable switch)
 *   ├── active-history.jsonl              # every activation/rollback, append only
 *   ├── cognitive-knowledge/
 *   │   ├── sources.jsonl
 *   │   ├── coverage.json
 *   │   ├── meaning-generation/domains.jsonl
 *   │   └── cognition-epistemology/domains.jsonl
 *   ├── capabilities/{active,candidates,versions}/
 *   ├── methods/{active,candidates,experimental,tested,deprecated,versions}/
 *   ├── experiments/{runs,fixtures}/
 *   ├── self-evaluations/
 *   ├── proposals/
 *   ├── approvals/
 *   ├── comprehensive/                    # resumable full/incremental synthesis
 *   ├── observatory/                      # TLCM run statistics (task level only)
 *   └── audit-log.jsonl
 *
 * Everything is plain JSON/JSONL under the knowledge base, so the existing
 * migration package (`meta-learning` section) carries it without a second export
 * path, and a corrupt MLF file can never affect the Markdown knowledge cards.
 *
 * @module humanities-kb/lib/mlf/store
 */

import path from 'node:path'
import { ensureDir, exists, listDir, readJson, readJsonl, writeJson, appendJsonl, writeAtomic } from '../core/fsx.js'
import { safePath } from '../core/paths.js'
import { CODES, fail } from '../core/errors.js'
import { baselinePackage } from './builtin.js'

/** Schema version of the MLF directory manifest. */
export const MLF_SCHEMA_VERSION = 'mlf/1.0'

/** Directory segments that {@link ensureMlf} guarantees exist. */
const DIRS = [
  'cognitive-knowledge',
  'cognitive-knowledge/meaning-generation',
  'cognitive-knowledge/cognition-epistemology',
  'capabilities',
  'capabilities/active',
  'capabilities/candidates',
  'capabilities/versions',
  'methods',
  'methods/active',
  'methods/candidates',
  'methods/experimental',
  'methods/tested',
  'methods/deprecated',
  'methods/versions',
  'experiments',
  'experiments/runs',
  'experiments/fixtures',
  'self-evaluations',
  'proposals',
  'approvals',
  'comprehensive',
  'comprehensive/checkpoints',
  'observatory',
]

/**
 * Resolve an MLF path.
 * @param {string} root knowledge-base root.
 * @param {...string} segments path segments below `meta-learning/mlf`.
 * @returns {string} absolute path, validated against the root.
 */
export function mlfPath(root, ...segments) {
  const clean = segments.map(segment => String(segment).replace(/\\/g, '/'))
  for (const segment of clean) {
    // `safePath` only stops escaping the knowledge-base root. An id like
    // `../../config/kb` would still land inside the root but outside `meta-learning/mlf`
    // and could overwrite a config file, so every segment is checked here as well.
    if (segment === '' || segment === '.' || segment === '..' || segment.includes('/')) {
      fail(CODES.BAD_ARGUMENT, `MLF 路径段不合法：${JSON.stringify(segment).slice(0, 120)}（不允许空、. 、.. 或路径分隔符；id 必须是单个文件名片段）`)
    }
  }
  return safePath(root, path.posix.join('meta-learning', 'mlf', ...clean))
}

/** Named MLF locations for one knowledge base. */
export function mlfLayout(root) {
  return {
    root: mlfPath(root),
    manifest: mlfPath(root, 'manifest.json'),
    active: mlfPath(root, 'active.json'),
    activeHistory: mlfPath(root, 'active-history.jsonl'),
    auditLog: mlfPath(root, 'audit-log.jsonl'),
    sources: mlfPath(root, 'cognitive-knowledge', 'sources.jsonl'),
    coverage: mlfPath(root, 'cognitive-knowledge', 'coverage.json'),
    domainFile: domain => mlfPath(root, 'cognitive-knowledge', domain, 'domains.jsonl'),
    proposalsDir: mlfPath(root, 'proposals'),
    proposal: id => mlfPath(root, 'proposals', `${id}.json`),
    approvalsDir: mlfPath(root, 'approvals'),
    approval: id => mlfPath(root, 'approvals', `${id}.json`),
    capabilitiesDir: status => mlfPath(root, 'capabilities', status),
    capability: (status, id) => mlfPath(root, 'capabilities', status, `${id}.json`),
    capabilityVersion: (id, version) => mlfPath(root, 'capabilities', 'versions', id, `v${version}.json`),
    methodsDir: status => mlfPath(root, 'methods', status),
    method: (status, id) => mlfPath(root, 'methods', status, `${id}.json`),
    methodVersion: (id, version) => mlfPath(root, 'methods', 'versions', id, `v${version}.json`),
    experiment: id => mlfPath(root, 'experiments', 'runs', `${id}.json`),
    experimentsDir: mlfPath(root, 'experiments', 'runs'),
    fixturesDir: mlfPath(root, 'experiments', 'fixtures'),
    evaluation: id => mlfPath(root, 'self-evaluations', `${id}.json`),
    evaluationsDir: mlfPath(root, 'self-evaluations'),
    comprehensiveState: mlfPath(root, 'comprehensive', 'state.json'),
    comprehensiveReport: mlfPath(root, 'comprehensive', 'report.md'),
    comprehensiveCheckpoint: name => mlfPath(root, 'comprehensive', 'checkpoints', `${name}.json`),
    observatoryDir: mlfPath(root, 'observatory'),
    observatoryRuns: mlfPath(root, 'observatory', 'nlcf-runs.jsonl'),
    observatorySummary: mlfPath(root, 'observatory', 'summary.json'),
  }
}

/**
 * Create the MLF directory skeleton when it is missing.
 *
 * Idempotent: it never overwrites an existing manifest, active pointer, proposal or
 * approval. Importing an old (1.0) library therefore creates the empty structure and
 * keeps every legacy `meta-learning/*.json` file untouched.
 *
 * @param {string} root knowledge-base root.
 * @returns {Promise<{created: boolean, root: string, dirs: string[]}>}
 */
export async function ensureMlf(root) {
  const paths = mlfLayout(root)
  const already = await exists(paths.manifest)
  for (const dir of DIRS) await ensureDir(mlfPath(root, ...dir.split('/')))
  if (!already) {
    const baseline = baselinePackage()
    await writeJson(paths.manifest, {
      schema_version: MLF_SCHEMA_VERSION,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      note: 'MLF 数据独立于旧 meta-learning 策略文件；旧策略继续由 lib/meta/store.js 管理。',
    })
    await writeJson(paths.active, {
      schema_version: MLF_SCHEMA_VERSION,
      seq: 0,
      methods: {
        version: baseline.versions.methods.version,
        hash: baseline.versions.methods.hash,
        origin: 'shipped_baseline',
        entries: baseline.methods.map(method => ({ method_id: method.method_id, version: method.version, content_hash: method.content_hash })),
        activated_at: null,
        activated_by: 'shipped_baseline',
      },
      capabilities: {
        version: baseline.versions.capabilities.version,
        hash: baseline.versions.capabilities.hash,
        origin: 'shipped_baseline',
        entries: baseline.capabilities.map(capability => ({ capability_id: capability.capability_id, version: capability.version, content_hash: capability.content_hash })),
        activated_at: null,
        activated_by: 'shipped_baseline',
      },
      nlcf: { version: null, hash: null },
      general_protocol: { version: null, hash: null },
      updated_at: new Date().toISOString(),
    })
    await appendJsonl(paths.activeHistory, {
      at: new Date().toISOString(),
      action: 'baseline_initialized',
      actor: 'shipped_baseline',
      methods_version: baseline.versions.methods.version,
      methods_hash: baseline.versions.methods.hash,
      capabilities_version: baseline.versions.capabilities.version,
      capabilities_hash: baseline.versions.capabilities.hash,
    })
  }
  return { created: !already, root: paths.root, dirs: DIRS }
}

/** Read every `*.json` record in a directory, tolerating a missing directory. */
export async function readRecords(dir) {
  const entries = await listDir(dir)
  const records = []
  const problems = []
  for (const entry of entries.filter(candidate => candidate.isFile() && candidate.name.endsWith('.json')).sort((left, right) => left.name.localeCompare(right.name))) {
    const file = path.join(dir, entry.name)
    try {
      const record = await readJson(file)
      if (record === undefined) continue
      records.push({ file, name: entry.name, record })
    } catch (error) {
      problems.push({ file, error: String(error?.message ?? error).slice(0, 200) })
    }
  }
  return { records, problems }
}

/** Read one MLF JSON file, returning `undefined` when absent. */
export async function readMlfJson(root, ...segments) {
  return readJson(mlfPath(root, ...segments))
}

/** Write one MLF JSON file atomically, creating parent directories. */
export async function writeMlfJson(root, segments, value) {
  const file = mlfPath(root, ...segments)
  await ensureDir(path.dirname(file))
  await writeJson(file, value)
  return file
}

/** Append one audit record. Auditing is append-only by design. */
export async function appendAudit(root, action, details = {}, actor = 'agent') {
  const record = {
    at: new Date().toISOString(),
    action,
    actor,
    ...details,
  }
  await appendJsonl(mlfLayout(root).auditLog, record)
  return record
}

/** Read the audit log, newest last. */
export async function readAudit(root, limit = 200) {
  const records = await readJsonl(mlfLayout(root).auditLog)
  return records.slice(-Math.max(1, Math.min(2000, limit)))
}

/** Read the append-only activation history. */
export async function readActivationHistory(root) {
  return readJsonl(mlfLayout(root).activeHistory)
}

/** Per-root write chains: MLF governance is read-modify-write and must not interleave. */
const WRITE_CHAINS = new Map()

/**
 * Serialize MLF writes for one knowledge base inside this process.
 *
 * The Active pointer is a read-modify-write: two approvals (or an approval and a
 * rollback) interleaving would let the later writer overwrite the earlier one's entry,
 * leaving an approved method that no Worker ever loads. A promise chain per root is
 * enough for the single-host deployment this plugin targets; cross-process writers are
 * still a documented limitation.
 */
export function withMlfWriteLock(root, fn) {
  const key = path.resolve(root)
  const previous = WRITE_CHAINS.get(key) ?? Promise.resolve()
  const run = previous.then(() => fn())
  WRITE_CHAINS.set(key, run.then(() => undefined, () => undefined))
  return run
}

/** Write the active pointer file after a human-approved change. */
export async function writeActivePointer(root, pointer, options = {}) {
  const current = await readJson(mlfLayout(root).active)
  if (Number.isSafeInteger(options.expectedSeq) && (current?.seq ?? 0) !== options.expectedSeq) {
    fail(CODES.VALIDATION_FAILED, 'Active 指针已被另一个治理动作修改（seq 不匹配）：请刷新后重试，本次未写入', {
      expected_seq: options.expectedSeq,
      actual_seq: current?.seq ?? null,
    })
  }
  return writeMlfJson(root, ['active.json'], { ...pointer, updated_at: new Date().toISOString() })
}

/** Read the active pointer, or `undefined` when MLF has not been initialised. */
export async function readActivePointer(root) {
  return readJson(mlfLayout(root).active)
}

/** Append one activation/rollback event (kept forever, even after rollback). */
export async function appendActivationHistory(root, event) {
  await appendJsonl(mlfLayout(root).activeHistory, { at: new Date().toISOString(), ...event })
}

/** Write a small JSON file used for derived summaries. */
export async function writeDerivedJson(root, segments, value) {
  const file = mlfPath(root, ...segments)
  await ensureDir(path.dirname(file))
  await writeAtomic(file, `${JSON.stringify(value, null, 2)}\n`)
  return file
}

/** List `methods/<status>` ids without reading full records. */
export async function listMethodIds(root, status) {
  const entries = await listDir(mlfPath(root, 'methods', status))
  return entries.filter(entry => entry.isFile() && entry.name.endsWith('.json')).map(entry => entry.name.slice(0, -'.json'.length))
}
