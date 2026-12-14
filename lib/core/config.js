/**
 * Knowledge-base configuration, capability grants, and reading protocols.
 *
 * The config file is the only place the module records durable user intent:
 * where the library lives, which OCR/embedding/model routes to use, and which
 * expensive operations the user already approved. Grants are scoped, so a
 * change of root, model, or output directory invalidates them.
 *
 * @module humanities-kb/lib/core/config
 */

import path from 'node:path'
import fs from 'node:fs/promises'
import { CODES, fail } from './errors.js'
import { readJson, writeJson, exists, ensureDir } from './fsx.js'
import { shortHash } from './ids.js'
import { layout } from './paths.js'

/** Deployment defaults; every field is overridable from the bundle row config. */
export const DEFAULT_CONFIG = Object.freeze({
  root: 'workspace',
  toolScope: 'preset',
  // Host panel port. Declared here so normalizeConfig() cannot drop it silently.
  panelPort: 7860,
  embedding: Object.freeze({
    baseURL: 'http://127.0.0.1:11434',
    model: 'bge-m3',
    dim: 1024,
    timeoutMs: 20000,
  }),
  ocr: Object.freeze({
    enabled: true,
    dpi: 200,
    // Chapter-level OCR renders higher; declared here so the value reaches unlock.js.
    unlockDpi: 300,
    langs: Object.freeze(['zh-Hans-CN', 'en-US']),
    suspectMinChars: 50,
    suspectBadCharRatio: 0.08,
  }),
  correction: Object.freeze({
    enabled: true,
    provider: 'deepseek-account',
    model: 'deepseek-flash',
    maxPagesPerRun: 20,
    dailyBudgetTokens: 120000,
    maxCharsPerPage: 6000,
  }),
  retrieval: Object.freeze({
    chunkChars: 1200,
    chunkOverlap: 120,
    vectorTopK: 40,
    // `auto` uses the SQLite vector extension when it is loaded and the corpus is
    // above `vectorAnnMinRows`; `bruteforce` forces the exact JS scan, `ann` forces
    // the extension (and falls back if it cannot answer).
    vectorBackend: 'auto',
    vectorAnnMinRows: 5000,
    // Hybrid ranking: one implementation for every entry point. `weighted`
    // normalises each side before adding (the old code added raw scores), `rrf`
    // uses Reciprocal Rank Fusion.
    fusion: 'weighted',
    weights: Object.freeze({ fulltext: 0.6, vector: 0.4 }),
    rrfK: 60,
    candidates: 60,
    rerankTopN: 20,
    // Below this cosine similarity a vector hit is noise for a humanities corpus;
    // dropping it lets "no material on this question" surface as a gap instead of
    // an unrelated chapter. Benchmark: relevant top hits ≥0.51, unrelated ≤0.38.
    minVectorSimilarity: 0.45,
    // A full-text hit needs at least this many distinct query terms to count as
    // evidence; a single incidental bigram ("自由" in an unrelated chapter) is noise.
    minFtsMatches: 2,
  }),
  // Optional second-stage reranker. Different role from the embedding model; when
  // absent or failing, retrieval falls back to hybrid ranking with an honest status.
  rerank: Object.freeze({
    enabled: false,
    baseURL: '',
    model: '',
    timeoutMs: 5000,
    topN: 20,
  }),
  // Learning engine concurrency (Phase 1). Worker count only bounds concurrent
  // model inference; all knowledge-base writes still go through one local writer.
  //
  // `provider` / `model` are the optional deployment-level learning route. Empty
  // means "inherit": the panel's visible choice first, then `correction.*`, then the
  // built-in `deepseek-account / deepseek-flash`. They must be declared here because
  // `normalizeConfig` is a whitelist — a field it does not know is silently dropped,
  // which is exactly how "the config changed but nothing happened" used to happen.
  learning: Object.freeze({
    maxWorkers: 4,
    provider: '',
    model: '',
  }),
})

/** Default knowledge-base file, created by `hkb_init`. */
const DEFAULT_KB = {
  kb_id: null,
  schema_version: 1,
  package_version: 1,
  library_roots: [],
  created_at: null,
  updated_at: null,
  notes: [],
}

/** Merge a bundle-row config over defaults, validating what matters. */
export function normalizeConfig(raw) {
  const input = raw !== null && typeof raw === 'object' ? raw : {}
  const warnings = []
  const embedding = input.embedding !== null && typeof input.embedding === 'object' ? input.embedding : {}
  const ocr = input.ocr !== null && typeof input.ocr === 'object' ? input.ocr : {}
  const correction = input.correction !== null && typeof input.correction === 'object' ? input.correction : {}
  const retrieval = input.retrieval !== null && typeof input.retrieval === 'object' ? input.retrieval : {}
  const rerank = input.rerank !== null && typeof input.rerank === 'object' ? input.rerank : {}
  const learning = input.learning !== null && typeof input.learning === 'object' ? input.learning : {}
  const langs = Array.isArray(ocr.langs)
    ? ocr.langs.filter(lang => typeof lang === 'string' && lang.trim() !== '').map(lang => lang.trim())
    : DEFAULT_CONFIG.ocr.langs
  const panelPort = port(input.panelPort, DEFAULT_CONFIG.panelPort, warnings, 'panelPort')
  const unlockDpi = dpi(ocr.unlockDpi, DEFAULT_CONFIG.ocr.unlockDpi, warnings, 'ocr.unlockDpi')
  const maxWorkers = workerCount(learning.maxWorkers, DEFAULT_CONFIG.learning.maxWorkers, warnings, 'learning.maxWorkers')
  return {
    root: typeof input.root === 'string' && input.root.trim() !== '' ? input.root.trim() : DEFAULT_CONFIG.root,
    toolScope: input.toolScope === 'global' ? 'global' : 'preset',
    panelPort,
    warnings,
    embedding: {
      baseURL: text(embedding.baseURL, DEFAULT_CONFIG.embedding.baseURL),
      model: text(embedding.model, DEFAULT_CONFIG.embedding.model),
      dim: positiveInt(embedding.dim, DEFAULT_CONFIG.embedding.dim),
      timeoutMs: positiveInt(embedding.timeoutMs, DEFAULT_CONFIG.embedding.timeoutMs),
    },
    ocr: {
      enabled: ocr.enabled !== false,
      dpi: positiveInt(ocr.dpi, DEFAULT_CONFIG.ocr.dpi),
      unlockDpi,
      langs: langs.length > 0 ? langs : DEFAULT_CONFIG.ocr.langs,
      suspectMinChars: positiveInt(ocr.suspectMinChars, DEFAULT_CONFIG.ocr.suspectMinChars),
      suspectBadCharRatio: ratio(ocr.suspectBadCharRatio, DEFAULT_CONFIG.ocr.suspectBadCharRatio),
    },
    correction: {
      enabled: correction.enabled !== false,
      provider: text(correction.provider, DEFAULT_CONFIG.correction.provider),
      model: text(correction.model, DEFAULT_CONFIG.correction.model),
      maxPagesPerRun: positiveInt(correction.maxPagesPerRun, DEFAULT_CONFIG.correction.maxPagesPerRun),
      dailyBudgetTokens: positiveInt(correction.dailyBudgetTokens, DEFAULT_CONFIG.correction.dailyBudgetTokens),
      maxCharsPerPage: positiveInt(correction.maxCharsPerPage, DEFAULT_CONFIG.correction.maxCharsPerPage),
    },
    retrieval: {
      chunkChars: positiveInt(retrieval.chunkChars, DEFAULT_CONFIG.retrieval.chunkChars),
      chunkOverlap: positiveInt(retrieval.chunkOverlap, DEFAULT_CONFIG.retrieval.chunkOverlap),
      vectorTopK: positiveInt(retrieval.vectorTopK, DEFAULT_CONFIG.retrieval.vectorTopK),
      vectorBackend: retrieval.vectorBackend === 'bruteforce' || retrieval.vectorBackend === 'ann' ? retrieval.vectorBackend : 'auto',
      vectorAnnMinRows: positiveInt(retrieval.vectorAnnMinRows, DEFAULT_CONFIG.retrieval.vectorAnnMinRows),
      fusion: retrieval.fusion === 'rrf' ? 'rrf' : 'weighted',
      weights: {
        fulltext: weight(retrieval.weights?.fulltext, DEFAULT_CONFIG.retrieval.weights.fulltext),
        vector: weight(retrieval.weights?.vector, DEFAULT_CONFIG.retrieval.weights.vector),
      },
      // Explicit user weights outrank the approved strategy; defaults do not.
      weights_explicit: retrieval.weights !== undefined && retrieval.weights !== null && typeof retrieval.weights === 'object',
      rrfK: positiveInt(retrieval.rrfK, DEFAULT_CONFIG.retrieval.rrfK),
      candidates: positiveInt(retrieval.candidates, DEFAULT_CONFIG.retrieval.candidates),
      rerankTopN: positiveInt(retrieval.rerankTopN, DEFAULT_CONFIG.retrieval.rerankTopN),
      minVectorSimilarity: unit(retrieval.minVectorSimilarity, DEFAULT_CONFIG.retrieval.minVectorSimilarity),
      minFtsMatches: positiveInt(retrieval.minFtsMatches, DEFAULT_CONFIG.retrieval.minFtsMatches),
    },
    rerank: {
      enabled: rerank.enabled === true,
      baseURL: text(rerank.baseURL, DEFAULT_CONFIG.rerank.baseURL),
      model: text(rerank.model, DEFAULT_CONFIG.rerank.model),
      timeoutMs: positiveInt(rerank.timeoutMs, DEFAULT_CONFIG.rerank.timeoutMs),
      topN: positiveInt(rerank.topN, DEFAULT_CONFIG.rerank.topN),
    },
    learning: {
      maxWorkers,
      // Empty = inherit (panel choice → correction.* → default). A non-empty value is
      // an explicit deployment decision and is honoured by lib/learn/model-route.js.
      provider: text(learning.provider, DEFAULT_CONFIG.learning.provider),
      model: text(learning.model, DEFAULT_CONFIG.learning.model),
    },
  }
}

function text(value, fallback) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback
}

function positiveInt(value, fallback) {
  return Number.isSafeInteger(value) && value > 0 ? value : fallback
}

function ratio(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value < 1 ? value : fallback
}

function weight(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1 ? value : fallback
}

function unit(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1 ? value : fallback
}

/** Panel port: valid integers are kept; invalid values fall back with a warning. */
function port(value, fallback, warnings, field) {
  if (value === undefined) return fallback
  if (Number.isSafeInteger(value) && value >= 1024 && value <= 65535) return value
  warnings.push({ field, value, fallback, reason: '端口必须是 1024–65535 的整数' })
  return fallback
}

/** OCR render dpi: valid integers are kept; invalid values fall back with a warning. */
function dpi(value, fallback, warnings, field) {
  if (value === undefined) return fallback
  if (Number.isSafeInteger(value) && value >= 72 && value <= 600) return value
  warnings.push({ field, value, fallback, reason: 'DPI 必须是 72–600 的整数' })
  return fallback
}

/**
 * Learning worker count: 1–6 integers only (spec §4.1). 0, negatives, fractions and
 * "unlimited" are refused with a visible warning instead of silently clamped.
 */
function workerCount(value, fallback, warnings, field) {
  if (value === undefined) return fallback
  if (Number.isSafeInteger(value) && value >= 1 && value <= 6) return value
  warnings.push({ field, value, fallback, reason: '学习并发必须是 1–6 的整数（不允许多于 6 或小于 1）' })
  return fallback
}

/** Read `config/kb.json`, or `undefined` when the root is not initialized. */
export async function loadKb(root) {
  const paths = layout(root)
  if (!(await exists(paths.config))) return undefined
  const data = await readJson(paths.config)
  return { ...DEFAULT_KB, ...(data ?? {}) }
}

/** Create the root's config on first init; return the effective file. */
export async function ensureKb(root) {
  const current = await loadKb(root)
  if (current !== undefined) return current
  await ensureDir(root)
  const created = {
    ...DEFAULT_KB,
    kb_id: `kb_${shortHash(`${root}:${Date.now()}`)}`,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  }
  await writeJson(layout(root).config, created)
  return created
}

/** Persist a partial update to `config/kb.json`. */
export async function updateKb(root, patch) {
  const current = (await loadKb(root)) ?? (await ensureKb(root))
  const next = { ...current, ...patch, updated_at: new Date().toISOString() }
  await writeJson(layout(root).config, next)
  return next
}

/**
 * Assert the root exists and is writable.
 * @returns {Promise<string>} the resolved root.
 */
export async function assertWritableRoot(root) {
  await ensureDir(root)
  const probe = path.join(root, `.write-probe-${process.pid}`)
  try {
    await fs.writeFile(probe, 'ok', 'utf8')
    await fs.rm(probe, { force: true })
  } catch (error) {
    fail(CODES.ROOT_UNWRITABLE, `knowledge-base root is not writable: ${root}`, { root, reason: String(error?.message ?? error) })
  }
  return root
}

/* ------------------------------------------------------------------ grants */

/** Build the default grant store. */
function grantStore(kb) {
  const grants = kb?.grants !== null && typeof kb?.grants === 'object' ? kb.grants : {}
  return { ...grants }
}

/** Stable scope fingerprint: changing any listed element invalidates the grant. */
export function grantScopeFingerprint(scope) {
  const ordered = Object.keys(scope ?? {}).sort().map(key => `${key}=${JSON.stringify(scope[key])}`)
  return shortHash(ordered.join('|'), 16)
}

/**
 * Read one grant.
 * @returns {{granted: boolean, reason?: string, entry?: object}}
 */
export async function getGrant(root, type, scope) {
  const kb = await loadKb(root)
  if (kb === undefined) return { granted: false, reason: 'knowledge base not initialized' }
  const entry = grantStore(kb)[type]
  if (entry === undefined) return { granted: false, reason: `no grant recorded for "${type}"` }
  if (entry.fingerprint !== grantScopeFingerprint(scope)) {
    return { granted: false, reason: `grant "${type}" was recorded for a different scope; re-confirmation required`, entry }
  }
  return { granted: true, entry }
}

/** Record (or refresh) a grant for one operation type and scope. */
export async function setGrant(root, type, scope, note) {
  const kb = (await loadKb(root)) ?? (await ensureKb(root))
  const grants = grantStore(kb)
  const entry = {
    type,
    scope: scope ?? {},
    fingerprint: grantScopeFingerprint(scope),
    granted_at: new Date().toISOString(),
    note: note ?? null,
  }
  grants[type] = entry
  await updateKb(root, { grants })
  return entry
}

/** Remove a grant. */
export async function revokeGrant(root, type) {
  const kb = await loadKb(root)
  if (kb === undefined) return false
  const grants = grantStore(kb)
  if (grants[type] === undefined) return false
  delete grants[type]
  await updateKb(root, { grants })
  return true
}

/** List recorded grants with their scopes. */
export async function listGrants(root) {
  const kb = await loadKb(root)
  if (kb === undefined) return []
  return Object.values(grantStore(kb))
}
