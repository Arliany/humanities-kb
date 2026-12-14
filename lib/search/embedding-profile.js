/**
 * Embedding profile: the durable identity of the vectors in one knowledge base.
 *
 * A model *name* is not an identity: the same name can be re-pulled at a different
 * digest, and a changed dimension or chunking makes old vectors incomparable. Every
 * vector row therefore carries a `profile_fingerprint`, and the knowledge base keeps
 * a versioned `config/embedding-profile.json` describing what produced the current
 * index generation.
 *
 * Rules encoded here:
 *  - a query vector is only compared with rows of the same fingerprint;
 *  - changing the model/dimension/chunking yields a new fingerprint, so old vectors
 *    are reported as a different generation instead of being silently mixed;
 *  - without a compatible query model the data stays readable, but semantic search
 *    is reported unavailable (full text keeps working).
 *
 * @module humanities-kb/lib/search/embedding-profile
 */

import path from 'node:path'

import { readJson, writeJson, sha256 } from '../core/fsx.js'
import { layout } from '../core/paths.js'

/** Bumping this invalidates fingerprints (vectors must be regenerated). */
export const PROFILE_SCHEMA_VERSION = 2

export function profileFile(root) {
  return path.join(layout(root).root, 'config', 'embedding-profile.json')
}

/**
 * Fingerprint of everything that makes vectors comparable: provider, model,
 * dimension, chunking and normalisation. Digest is recorded but not part of the
 * fingerprint, because a digest change is *detected* and reported, not silently
 * assumed compatible.
 * @param {object} config normalized plugin config.
 */
export function specFingerprint(config) {
  const embedding = config.embedding ?? {}
  const retrieval = config.retrieval ?? {}
  const spec = {
    provider: 'ollama',
    model: String(embedding.model ?? ''),
    dim: Number(embedding.dim ?? 0),
    chunk_chars: Number(retrieval.chunkChars ?? 0),
    chunk_overlap: Number(retrieval.chunkOverlap ?? 0),
    chunker: 'char-window-v1',
    normalization: 'none',
    schema: PROFILE_SCHEMA_VERSION,
  }
  const ordered = Object.keys(spec).sort().map(key => `${key}=${JSON.stringify(spec[key])}`)
  return sha256(ordered.join('|'))
}

/** Read the profile, or `undefined` when the library has none yet. */
export async function readProfile(root) {
  return readJson(profileFile(root)).catch(() => undefined)
}

/** Write the profile atomically (JSON via writeJson). */
export async function writeProfile(root, profile) {
  const next = { ...profile, schema_version: PROFILE_SCHEMA_VERSION, updated_at: new Date().toISOString() }
  await writeJson(profileFile(root), next)
  return next
}

/**
 * Build a profile from the current config and a probe result.
 * @param {object} input `{ config, probe, pluginVersion }`.
 */
export function buildProfile({ config, probe, pluginVersion = 'unknown' }) {
  const retrieval = config.retrieval ?? {}
  return {
    schema_version: PROFILE_SCHEMA_VERSION,
    provider: 'ollama',
    base_url: String(config.embedding?.baseURL ?? ''),
    model: {
      configured: String(config.embedding?.model ?? ''),
      tag: probe?.actual_tag ?? null,
      digest: probe?.digest ?? null,
      capabilities: Array.isArray(probe?.capabilities) ? probe.capabilities : null,
      details: probe?.details ?? null,
      dimension: Number.isSafeInteger(probe?.dimension) ? probe.dimension : null,
    },
    probe: {
      status: probe?.status ?? 'not_configured',
      checked_at: probe?.checked_at ?? null,
      latency_ms: probe?.latency_ms ?? null,
      reason: probe?.reason ?? null,
    },
    chunking: {
      chars: Number(retrieval.chunkChars ?? 0),
      overlap: Number(retrieval.chunkOverlap ?? 0),
      chunker: 'char-window-v1',
    },
    normalization: 'none',
    index: {
      fingerprint: specFingerprint(config),
      index_schema: 2,
    },
    plugin_version: String(pluginVersion),
    updated_at: new Date().toISOString(),
  }
}

/**
 * Persist the profile when the spec changed or the record is missing.
 * A digest change is recorded but the existing index fingerprint is kept until a
 * rebuild, so the old generation stays identifiable.
 * @returns {Promise<{profile: object, changed: boolean, previous?: object}>}
 */
export async function ensureProfile(root, config, probe, options = {}) {
  const previous = await readProfile(root)
  const built = buildProfile({ config, probe, pluginVersion: options.pluginVersion })
  if (previous !== undefined) {
    built.index = previous.index ?? built.index
    built.created_at = previous.created_at ?? built.updated_at
    // A digest change is evidence the runtime model may have changed: record it.
    if (previous.model?.digest !== null && built.model.digest !== null && previous.model?.digest !== built.model.digest) {
      built.model.digest_changed_from = previous.model.digest
    }
  }
  built.created_at = built.created_at ?? built.updated_at
  const changed = previous === undefined || JSON.stringify(normalizeForCompare(previous)) !== JSON.stringify(normalizeForCompare(built))
  if (changed) await writeProfile(root, built)
  return { profile: changed ? built : previous, changed, previous }
}

/** Compare only meaningful fields (timestamps change on every write). */
function normalizeForCompare(profile) {
  const copy = { ...profile }
  delete copy.updated_at
  return copy
}

/**
 * Compute the full embedding state (model capability + index identity/coverage).
 *
 * @param {object} input `{ root, index, config, probe }`.
 * @returns {Promise<object>} status per task §4.2/§4.3.
 */
export async function detectEmbeddingState({ root, index, config, probe }) {
  const fingerprint = specFingerprint(config)
  const profile = await readProfile(root)
  const stats = typeof index?.embeddingStats === 'function' ? index.embeddingStats() : { total: 0, by_fingerprint: {}, by_model: {}, legacy: 0, chunks: 0 }
  const vectors = Number(stats.total ?? 0)
  const current = Number(stats.by_fingerprint?.[fingerprint] ?? 0)
  const legacy = Number(stats.legacy ?? 0)
  const chunks = Number(stats.chunks ?? 0)
  const coverage = chunks === 0 ? (vectors === 0 ? 0 : 1) : Math.min(1, current / chunks)

  let indexStatus
  if (vectors === 0) indexStatus = 'index_missing'
  else if (current === 0 && legacy > 0) indexStatus = 'index_partial'
  else if (coverage >= 0.999) indexStatus = 'index_ready'
  else indexStatus = 'index_partial'

  const modelReady = probe?.status === 'ready'
  const hasHistorical = vectors > 0
  const profileState = profile === undefined
    ? 'missing'
    : (profile.index?.fingerprint === fingerprint ? 'match' : 'stale')

  let status
  let retrieval
  if (hasHistorical && !modelReady) {
    status = 'runtime_missing_but_index_present'
    retrieval = 'fulltext_only'
  } else if (!modelReady) {
    status = probe?.status ?? 'not_configured'
    retrieval = 'fulltext_only'
  } else if (indexStatus === 'index_ready') {
    status = 'index_ready'
    retrieval = 'semantic'
  } else if (indexStatus === 'index_missing') {
    status = 'index_missing'
    retrieval = 'fulltext_only'
  } else {
    status = 'index_partial'
    retrieval = coverage > 0 ? 'semantic_partial' : 'fulltext_only'
  }

  return {
    status,
    retrieval,
    current_fingerprint: fingerprint,
    profile_state: profileState,
    model: probe ?? { status: 'not_configured' },
    index: {
      vectors,
      current_fingerprint_vectors: current,
      legacy_vectors: legacy,
      chunks,
      coverage: Math.round(coverage * 1000) / 1000,
      by_model: stats.by_model ?? {},
      by_fingerprint: stats.by_fingerprint ?? {},
    },
    profile: profile ?? null,
  }
}
