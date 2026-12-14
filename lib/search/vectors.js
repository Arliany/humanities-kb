/**
 * Vector tier maintenance.
 *
 * Embeddings are optional derived data: when Ollama is absent the module simply
 * keeps working on full text, and a failure to embed a chunk is recorded rather
 * than raised. Embedding is done per chunk so semantic recall can point at a
 * passage instead of a whole chapter.
 *
 * Phase 1 adds a batch path with a text-hash cache: identical chunk text under the
 * same model, dimension and profile fingerprint reuses the stored vector instead of
 * paying for the same embedding again. The cache key deliberately includes the
 * profile fingerprint, so switching model/dimension/chunking never reuses a vector
 * from the old profile.
 *
 * @module humanities-kb/lib/search/vectors
 */

import { sha256 } from '../core/fsx.js'
import { embedBatch, probeOllama } from '../infra/ollama.js'

function emptyResult(reason, skipped = 0) {
  return { embedded: 0, reused: 0, failed: 0, skipped, pending: 0, reason }
}

/**
 * Embed the chunks of several owners in one pass.
 *
 * @param {object} index open index.
 * @param {object} settings `{baseURL, model, dim, timeoutMs}`.
 * @param {Array<{owner_kind: string, owner_id: string, chunks: Array}>} owners
 * @param {object} [options] `{ fingerprint, maxChunksPerOwner, concurrency, skipExisting, skipProbe }`.
 * @returns {Promise<{embedded: number, reused: number, failed: number, skipped: number, pending: number, reason?: string}>}
 */
export async function embedOwnersBatch(index, settings, owners, options = {}) {
  if (settings === undefined || settings === null || typeof settings.model !== 'string' || settings.model === '') {
    const total = owners.reduce((sum, owner) => sum + (owner.chunks?.length ?? 0), 0)
    return emptyResult('embedding model not configured', total)
  }
  const maxChunks = Number.isSafeInteger(options.maxChunksPerOwner) ? options.maxChunksPerOwner : 2000
  const fingerprint = typeof options.fingerprint === 'string' && options.fingerprint !== '' ? options.fingerprint : null
  const items = []
  let overflow = 0
  for (const owner of owners) {
    const chunks = Array.isArray(owner.chunks) ? owner.chunks : []
    for (const chunk of chunks.slice(0, maxChunks)) {
      const text = String(chunk.text ?? '')
      items.push({
        owner_kind: owner.owner_kind,
        owner_id: owner.owner_id,
        ordinal: chunk.ordinal ?? 0,
        text,
        text_hash: sha256(text),
      })
    }
    if (chunks.length > maxChunks) overflow += chunks.length - maxChunks
  }
  if (items.length === 0) return { embedded: 0, reused: 0, failed: 0, skipped: overflow, pending: 0 }

  if (options.skipProbe !== true) {
    const probe = await probeOllama(settings)
    if (!probe.available) return emptyResult(probe.reason ?? 'Ollama unavailable', items.length + overflow)
  }

  let skipped = overflow
  let reused = 0
  const pending = []
  for (const item of items) {
    if (options.skipExisting !== false && index.hasEmbedding(item.owner_kind, item.owner_id, item.ordinal, settings.model, fingerprint)) {
      skipped += 1
      continue
    }
    const cached = typeof index.findEmbeddingByTextHash === 'function'
      ? index.findEmbeddingByTextHash({ model: settings.model, profile_fingerprint: fingerprint, text_hash: item.text_hash })
      : undefined
    if (cached !== undefined && cached.length > 0) {
      index.upsertEmbedding({
        owner_kind: item.owner_kind,
        owner_id: item.owner_id,
        ordinal: item.ordinal,
        model: settings.model,
        dim: cached.length,
        vector: cached,
        profile_fingerprint: fingerprint,
        text_hash: item.text_hash,
      })
      reused += 1
      continue
    }
    pending.push(item)
  }

  // One embedding request per distinct text, even when two cards quote the same chunk.
  const byHash = new Map()
  for (const item of pending) {
    if (!byHash.has(item.text_hash)) byHash.set(item.text_hash, [])
    byHash.get(item.text_hash).push(item)
  }
  const hashes = [...byHash.keys()]
  let embedded = 0
  let failed = 0
  let reason
  if (hashes.length > 0) {
    const { vectors, failed: failedRequests } = await embedBatch(
      settings,
      hashes.map(hash => byHash.get(hash)[0].text),
      { concurrency: Number.isSafeInteger(options.concurrency) ? options.concurrency : 2 },
    )
    hashes.forEach((hash, position) => {
      const vector = vectors[position]
      const targets = byHash.get(hash)
      if (vector === undefined) {
        failed += targets.length
        return
      }
      for (let position = 0; position < targets.length; position += 1) {
        const item = targets[position]
        index.upsertEmbedding({
          owner_kind: item.owner_kind,
          owner_id: item.owner_id,
          ordinal: item.ordinal,
          model: settings.model,
          dim: vector.length,
          vector,
          profile_fingerprint: fingerprint,
          text_hash: hash,
        })
        // One provider request, one stored vector of "new" work; later owners with
        // the same text are cache hits and are reported as such.
        if (position === 0) embedded += 1
        else reused += 1
      }
    })
    if (embedded === 0 && failedRequests > 0) reason = 'every embedding request failed'
  }

  return { embedded, reused, failed, skipped, pending: pending.length, reason }
}

/**
 * Embed every chunk of one owner (a chapter, or a knowledge card).
 * Kept as the single-owner entry point used by `saveCard` and the OCR/import paths.
 * @returns {Promise<{embedded: number, failed: number, skipped: number, reason?: string}>}
 */
export async function embedOwner(index, settings, ownerKind, ownerId, chunks, options = {}) {
  const result = await embedOwnersBatch(
    index,
    settings,
    [{ owner_kind: ownerKind, owner_id: ownerId, chunks }],
    { ...options, skipExisting: false, maxChunksPerOwner: Number.isSafeInteger(options.maxChunks) ? options.maxChunks : 2000 },
  )
  return { embedded: result.embedded, failed: result.failed, skipped: result.skipped, reason: result.reason }
}

/**
 * Embed every chunk that has no vector yet for one owner.
 * Used when re-running indexing for existing data.
 */
export async function backfillOwner(index, settings, ownerKind, ownerId, chunks, options = {}) {
  const missing = chunks.filter(chunk => !index.hasEmbedding(ownerKind, ownerId, chunk.ordinal ?? 0, settings.model, options.fingerprint))
  if (missing.length === 0) return { embedded: 0, failed: 0, skipped: 0 }
  return embedOwner(index, settings, ownerKind, ownerId, missing, options)
}
