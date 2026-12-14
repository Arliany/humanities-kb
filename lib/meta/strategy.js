/**
 * Active learning strategy: the versioned, externalized rules the module obeys.
 *
 * What this is (and is not): it is a **plugin-level configuration** — which
 * sections a card must carry, how long a justification has to be, how retrieval
 * mixes full text and vectors. It is not model weights, not the system prompt, not
 * `Agent.md`. Nothing here edits those, and the loader refuses a version whose
 * approval cannot be verified.
 *
 * Load path, in strict order:
 *   1. `meta-learning/active-strategy.json` names a version and its hash;
 *   2. that version file must exist and hash-match;
 *   3. an approval record with `decision: approved` must carry the same hash;
 *   4. otherwise fall back to the newest version that *does* verify, or to the
 *      built-in baseline — and say so.
 *
 * @module humanities-kb/lib/meta/strategy
 */

import path from 'node:path'
import { createHash } from 'node:crypto'
import { readJson, readJsonl, listDir } from '../core/fsx.js'
import { layout } from '../core/paths.js'

export const STRATEGY_ID = 'humanities_learning_strategy'

/**
 * The shipped baseline. Every value here is a default a proposal may change;
 * nothing here is a claim about how the humanities must be studied.
 */
export const BASELINE_STRATEGY = Object.freeze({
  strategy_id: STRATEGY_ID,
  version: '1.0.0',
  origin: 'baseline',
  cards: {
    min_section_chars: 24,
    require_confidence_reason_for: ['medium', 'low'],
    required_sections: {
      concept: ['语境定义', '概念边界', '理论功能', '适用范围'],
      argument: ['中心命题', '前提', '推理步骤', '证据', '未解决问题'],
      close_reading: ['文本定位', '形式观察', '解释主张', '其他可能解释'],
      chapter_note: ['核心问题', '本章功能', '关键论点', '概念与用法', '与前后的关系', '待复核'],
    },
  },
  quality: {
    snippet_probe_chars: 80,
    verified_ratio_pass: 0.5,
  },
  schema: {
    min_why_chars: 20,
    min_layers: 3,
  },
  retrieval: {
    weights: { fulltext: 0.6, vector: 0.4 },
    // Linguistics recall policy. Every field is read by a real consumer:
    //   enabled / candidate_limit        → schema/compile.js + linguistics/retrieve.js
    //   require_alternative_analysis     → knowledge/store.js + knowledge/quality.js
    linguistic: {
      enabled: true,
      candidate_limit: 6,
      require_alternative_analysis: false,
    },
  },
  epistemic: {
    min_basis_chars: 16,
  },
})

/** Paths used by the strategy machinery. */
function strategyPaths(root) {
  const base = layout(root).root
  const metaRoot = path.join(base, 'meta-learning')
  return {
    root: metaRoot,
    active: path.join(metaRoot, 'active-strategy.json'),
    versionsDir: path.join(base, 'meta-learning', 'strategy-versions'),
    version: version => path.join(base, 'meta-learning', 'strategy-versions', `${version}.json`),
    proposalsDir: path.join(base, 'meta-learning', 'proposals'),
    proposal: id => path.join(base, 'meta-learning', 'proposals', `${id}.json`),
    approvalsDir: path.join(base, 'meta-learning', 'approvals'),
    approval: id => path.join(base, 'meta-learning', 'approvals', `${id}.json`),
    auditLog: path.join(base, 'meta-learning', 'audit-log.jsonl'),
    testCases: path.join(base, 'meta-learning', 'test-cases', 'regression.json'),
    rollbackDir: path.join(base, 'meta-learning', 'rollback-points'),
  }
}

/** Deep merge two plain objects (arrays replace). */
export function mergeDeep(base, patch) {
  if (patch === null || patch === undefined) return base
  if (Array.isArray(patch) || typeof patch !== 'object') return patch
  const out = { ...(base ?? {}) }
  for (const [key, value] of Object.entries(patch)) {
    out[key] = value !== null && typeof value === 'object' && !Array.isArray(value) ? mergeDeep(base?.[key], value) : value
  }
  return out
}

/**
 * Stable JSON string used for hashing a strategy body.
 *
 * Volatile bookkeeping fields are excluded: a note about where a version came from
 * must not change its identity, or every release note would break the hash that
 * the approval record is bound to.
 */
export function canonicalStrategy(strategy) {
  const { version, origin, notes, package_hash, released_from, ...rest } = strategy ?? {}
  return JSON.stringify(sortKeys(rest))
}

/** SHA-256 over the canonical body. The single source of truth for strategy identity. */
export function strategyHash(strategy) {
  return createHash('sha256').update(canonicalStrategy(strategy)).digest('hex')
}

function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys)
  if (value !== null && typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value).sort()) out[key] = sortKeys(value[key])
    return out
  }
  return value
}

/**
 * Find the approval record that binds one strategy body.
 *
 * Matching is by **hash**, not by version string: an approval recorded against a
 * candidate `1.1.0-rc1` is exactly the approval of the released `1.1.0`, because
 * the canonical body (and therefore the hash) is identical — the release suffix is
 * bookkeeping, not content. Matching by version rejected that legitimate release.
 */
async function findApproval(root, version, hash) {
  const entries = await listDir(strategyPaths(root).approvalsDir)
  let byHash
  for (const entry of entries.filter(candidate => candidate.isFile() && candidate.name.endsWith('.json'))) {
    const record = await readJson(path.join(strategyPaths(root).approvalsDir, entry.name))
    if (record === undefined) continue
    if (record.candidate_hash !== hash || record.decision !== 'approved') continue
    if (record.version === version) return record
    byHash = byHash ?? record
  }
  return byHash
}

/**
 * Resolve the effective strategy, refusing anything it cannot verify.
 * @param {string} root knowledge-base root.
 * @returns {Promise<{strategy: object, verified: boolean, source: string, warnings: string[], approval: object|null}>}
 */
export async function loadActiveStrategy(root) {
  const paths = strategyPaths(root)
  const warnings = []
  const active = await readJson(paths.active)
  if (active === undefined) {
    return { strategy: BASELINE_STRATEGY, verified: true, source: 'builtin-baseline', warnings: ['尚无 active-strategy.json：使用内置基线'], approval: null }
  }

  const version = String(active.version ?? '')
  const body = version === '' ? undefined : await readJson(paths.version(version))
  if (body !== undefined) {
    const hash = strategyHash(body)
    if (active.hash === undefined || active.hash === hash) {
      const approval = await findApproval(root, version, hash)
      if (approval !== undefined) {
        return { strategy: { ...body, version, package_hash: hash }, verified: true, source: 'approved-version', warnings, approval }
      }
      warnings.push(`版本 ${version} 缺少可验证的批准记录：拒绝加载`)
    } else {
      warnings.push(`版本 ${version} 内容与登记哈希不符（可能被手改）：拒绝加载`)
    }
  } else if (version !== '') {
    warnings.push(`版本文件缺失：${version}`)
  }

  // Fall back to the newest version that verifies end-to-end.
  const versions = (await listDir(paths.versionsDir))
    .filter(entry => entry.isFile() && /^\d+\.\d+\.\d+\.json$/.test(entry.name))
    .map(entry => entry.name.replace(/\.json$/, ''))
    .sort((a, b) => compareVersions(b, a))
  for (const candidate of versions) {
    const candidateBody = await readJson(paths.version(candidate))
    if (candidateBody === undefined) continue
    const candidateHash = strategyHash(candidateBody)
    const approval = await findApproval(root, candidate, candidateHash)
    if (approval === undefined) continue
    warnings.push(`已回退到最近一个可验证的已批准版本：${candidate}`)
    return { strategy: { ...candidateBody, version: candidate, package_hash: candidateHash }, verified: true, source: 'fallback-verified', warnings, approval }
  }
  warnings.push('没有任何可验证的已批准版本：使用内置基线')
  return { strategy: BASELINE_STRATEGY, verified: true, source: 'builtin-baseline', warnings, approval: null }
}

/** Compare two dot versions; >0 when a is newer. */
export function compareVersions(a, b) {
  const left = String(a).split('.').map(Number)
  const right = String(b).split('.').map(Number)
  for (let index = 0; index < 3; index += 1) {
    const l = left[index] ?? 0
    const r = right[index] ?? 0
    if (l > r) return 1
    if (l < r) return -1
  }
  return 0
}

/** Read the strategy version log. */
export async function listStrategyVersions(root) {
  const dir = strategyPaths(root).versionsDir
  const entries = await listDir(dir)
  const out = []
  for (const entry of entries.filter(candidate => candidate.isFile() && candidate.name.endsWith('.json'))) {
    const body = await readJson(path.join(dir, entry.name))
    if (body === undefined) continue
    out.push({ version: body.version, origin: body.origin ?? 'proposal', notes: body.notes ?? null, hash: strategyHash(body).slice(0, 12) })
  }
  return out.sort((a, b) => compareVersions(b.version, a.version))
}

/** Append one audit line. Audit is append-only by design. */
export async function appendAudit(root, entry) {
  const { appendJsonl, ensureDir } = await import('../core/fsx.js')
  await ensureDir(path.dirname(strategyPaths(root).auditLog))
  await appendJsonl(strategyPaths(root).auditLog, { at: new Date().toISOString(), ...entry })
}

/** Read the audit log. */
export async function readAudit(root) {
  return readJsonl(strategyPaths(root).auditLog)
}

/** Expose the paths for the store module. */
export { strategyPaths }
