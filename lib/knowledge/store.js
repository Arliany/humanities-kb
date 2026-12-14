/**
 * Knowledge-card persistence with version history.
 *
 * A card is one Markdown file plus one immutable snapshot per save under
 * `knowledge/versions/<item_id>/v<N>.md`. Saving the same card twice updates the
 * file and increments the version; nothing is overwritten irrecoverably, which
 * is what lets `hkb_knowledge_get` show how an interpretation changed.
 *
 * @module humanities-kb/lib/knowledge/store
 */

import path from 'node:path'
import { CODES, fail } from '../core/errors.js'
import { readJson, readText, writeAtomic, exists, readJsonl, writeJsonl } from '../core/fsx.js'
import { layout, safePath } from '../core/paths.js'
import { itemId as deriveItemId, relationId as deriveRelationId } from '../core/ids.js'
import { withFileLock } from '../core/lock.js'
import { composeCard, parseFrontmatter } from './frontmatter.js'
import { CARD_TYPES, normalizeCard, validateCard } from './schema.js'
import { parseLinguisticAnnotations } from '../linguistics/annotation.js'
import { annotationErrorLines, annotationWarningLines, validateLinguisticAnnotations } from '../linguistics/validate.js'
import { chunkText } from '../ingest/import.js'
import { specFingerprint } from '../search/embedding-profile.js'

/** Filesystem directory for one card type. */
function dirForType(type) {
  const entry = CARD_TYPES[type]
  if (entry === undefined) fail(CODES.BAD_ARGUMENT, `unknown card type: ${type}`)
  return entry.dir
}

/** An explicit item id must be a plain id: it is used as a path segment. */
const ITEM_ID_PATTERN = /^k_[A-Za-z0-9_-]{1,64}$/

/**
 * Recover a string tag that an older frontmatter parser turned into
 * `{"fingerprint":"…"}`. Keeps the idempotency check working on libraries written
 * before the list-item fix.
 */
function tagText(tag) {
  const raw = String(tag)
  if (raw.startsWith('{')) {
    try {
      const parsed = JSON.parse(raw)
      const values = Object.values(parsed)
      if (values.length === 1 && typeof values[0] === 'string') return values[0]
    } catch {
      // Not JSON; use as-is.
    }
  }
  return raw
}

/** First fingerprint tag of a tag list, normalized. */
function fingerprintTag(tags) {
  if (!Array.isArray(tags)) return undefined
  return tags.map(tagText).find(tag => tag.startsWith('fingerprint:'))
}

/**
 * Evidence lookup for linguistic annotations.
 *
 * A ref first has to match the card's own evidence (the normal auto-learn path),
 * then the knowledge base's book/chapter rows. Only when neither exists is the
 * ref "not found"; a lookup that cannot run at all degrades to unverified instead
 * of rejecting the card.
 */
export function createCardEvidenceLookup({ index, evidence }) {
  const entries = Array.isArray(evidence) ? evidence : []
  return ref => {
    const matchesCard = entries.some(entry => {
      if (entry.book_id !== ref.book_id || entry.chapter_id !== ref.chapter_id) return false
      const samePage = entry.pdf_page !== null && entry.pdf_page !== undefined
        && ref.pdf_page !== null && ref.pdf_page !== undefined
        && Number(entry.pdf_page) === Number(ref.pdf_page)
      const left = typeof entry.anchor_snippet === 'string' ? entry.anchor_snippet : ''
      const right = typeof ref.anchor_snippet === 'string' ? ref.anchor_snippet : ''
      const sameSnippet = left !== '' && right !== '' && (left.includes(right.slice(0, 40)) || right.includes(left.slice(0, 40)))
      return samePage || sameSnippet
    })
    if (matchesCard) return { status: 'card_evidence' }
    if (index === undefined || index === null || typeof index.getBook !== 'function') {
      return { status: 'not_available', detail: '当前调用没有索引，无法回查知识库' }
    }
    const book = index.getBook(ref.book_id)
    if (book === undefined || book === null) return { status: 'book_missing', detail: '知识库中没有这本书' }
    const chapters = typeof index.listChapters === 'function' ? index.listChapters(ref.book_id) : []
    if (!chapters.some(chapter => chapter.chapter_id === ref.chapter_id)) {
      return { status: 'chapter_missing', detail: '这本书里没有该章节' }
    }
    return { status: 'knowledge_base' }
  }
}

/**
 * Validate an embedded linguistics annotation block and fold the outcome into
 * the card's normal validation record.
 *
 * No marker means zero extra work (one indexOf). A broken block must not rewrite
 * the body: it adds errors, forces `needs_review`, and returns structured details.
 */
function inspectLinguisticAnnotation({ body, meta, index, strategy }) {
  const parsed = parseLinguisticAnnotations(body)
  if (parsed.present !== true) return { parsed, result: null }
  const result = validateLinguisticAnnotations({
    parsed,
    evidenceLookup: createCardEvidenceLookup({ index, evidence: meta?.evidence }),
    requireAlternativeAnalysis: strategy?.retrieval?.linguistic?.require_alternative_analysis === true,
  })
  return { parsed, result }
}

/**
 * Validate, version and write one card's files, without touching the index.
 *
 * Phase 1 extracted this from `saveCard` so single-card and batch saves share one
 * validation/persistence path: two implementations would drift, and a batch must
 * never be allowed to accept a card the single path would reject.
 *
 * @param {object} context `{ root, index, config }`.
 * @param {object} input raw card submission.
 * @returns {Promise<object>} file-level result (no index rows yet).
 */
export async function commitCardFiles(context, input) {
  const { root } = context
  const { meta, body } = normalizeCard(input)
  const primaryBook = Array.isArray(meta.book_ids) && meta.book_ids.length > 0 ? meta.book_ids[0] : undefined
  // An explicit id becomes a path segment, so it must be an item id and nothing
  // else. Without this an `id` of `../../outside` writes outside the knowledge base.
  if (meta.id !== null && meta.id !== undefined && String(meta.id) !== '' && !ITEM_ID_PATTERN.test(String(meta.id))) {
    fail(CODES.BAD_ARGUMENT, `显式 id 格式非法：${meta.id}`, {
      rule: '显式 id 必须是 k_ 加 1–64 位字母/数字/下划线/连字符（通常由系统生成，如 k_0123456789ab）',
    })
  }
  const id = meta.id ?? deriveItemId(String(meta.type), String(meta.title ?? ''), primaryBook)
  meta.id = id

  // Confirmed by safePath: a card file can never resolve outside knowledge/<type>/.
  const file = safePath(root, ['knowledge', dirForType(meta.type), `${id}.md`].join('/'))
  const versionFile = () => safePath(root, ['knowledge', 'versions', id, `v${String(meta.version).padStart(4, '0')}.md`].join('/'))

  // Read version → write card → write snapshot must be atomic per card, or two
  // concurrent saves both write v0001 and one revision is lost.
  const locked = await withFileLock(file, async () => {
    const previous = await readCardFile(file)
    // Recovery re-commit: the same learning fingerprint means the same content, so a
    // retry must not create v0002 of an identical card. Only the learning pipeline
    // tags cards with a fingerprint; manual saves keep incrementing normally.
    const incomingFingerprint = fingerprintTag(input.tags)
    const previousFingerprint = fingerprintTag(previous?.meta?.tags)
    // A fingerprint proves the *model text* is unchanged; it says nothing about the
    // human review decision. Approving an auto-learned draft flips only
    // review_status, so skipping the write on fingerprint equality alone left the
    // card file saying needs_review while the index said passed — the approval was
    // lost on the next index rebuild. Treat a review/confidence change as a write.
    const reviewChanged = previous !== undefined && (
      (previous.meta?.review_status ?? null) !== (meta.review_status ?? null)
      || (previous.meta?.confidence ?? null) !== (meta.confidence ?? null)
    )
    const unchanged = previous !== undefined && incomingFingerprint !== undefined && incomingFingerprint === previousFingerprint && !reviewChanged
    const version = unchanged ? (previous?.meta?.version ?? 1) : (previous?.meta?.version ?? 0) + 1
    const now = new Date().toISOString()
    meta.version = version
    meta.created_at = previous?.meta?.created_at ?? now
    meta.updated_at = unchanged ? (previous?.meta?.updated_at ?? now) : now
    meta.schema_version = 1

    // Required sections and thresholds come from the approved active strategy.
    const { loadActiveStrategy } = await import('../meta/strategy.js')
    const active = await loadActiveStrategy(root)
    const rules = {
      requiredSections: active.strategy.cards?.required_sections,
      minSectionChars: active.strategy.cards?.min_section_chars,
    }
    const startedValidation = Date.now()
    const validation = validateCard({ meta, body }, rules)
    const validationMs = Date.now() - startedValidation
    meta.strategy_version = active.strategy.version

    // Optional linguistics annotation: no marker means no extra work. A present but
    // invalid block never rewrites the body; it fails validation so the card is
    // downgraded to needs_review and the reason stays diagnosable.
    const linguisticInspection = inspectLinguisticAnnotation({ body, meta, index: context.index, strategy: active.strategy })
    const linguistic = linguisticInspection.result
    if (linguistic !== null) {
      validation.errors.push(...annotationErrorLines(linguistic))
      validation.warnings.push(...annotationWarningLines(linguistic))
      if (!linguistic.ok) validation.ok = false
    }
    const linguisticSummary = linguistic === null
      ? null
      : {
          present: true,
          ok: linguistic.ok,
          unit_count: linguistic.counts.units,
          mechanisms: linguistic.counts.mechanisms,
          errors: linguistic.errors,
          warnings: linguistic.warnings,
        }

    // A card may only claim `passed` when it validates. Asking for `passed` on an
    // invalid card downgrades to needs_review instead of silently keeping it. An
    // invalid linguistics block also forces needs_review even when the caller did
    // not ask for `passed` — a broken machine-readable block is review-worthy.
    if (linguistic !== null && !linguistic.ok) {
      meta.review_status = 'needs_review'
    }
    let reviewStatus = meta.review_status
    const warnings = [...validation.warnings]
    if (reviewStatus === 'passed' && !validation.ok) {
      reviewStatus = 'needs_review'
      warnings.push('请求的 review_status=passed 被降级为 needs_review：卡片未通过结构校验。')
    }
    meta.review_status = reviewStatus

    const composed = composeCard(meta, body)
    if (!unchanged) {
      await writeAtomic(file, composed)
      await writeAtomic(versionFile(), composed)
    }
    return { version, validation, warnings, now, composed, validationMs, unchanged, linguistic: linguisticSummary }
  })
  const { version, validation, warnings, now, composed, validationMs, unchanged, linguistic } = locked

  // A whole-book synthesis also lands at knowledge/books/<book_id>/overview.md,
  // where a reader (or another tool) looks for it without knowing the card id.
  if (meta.type === 'book_overview' && Array.isArray(meta.book_ids) && typeof meta.book_ids[0] === 'string') {
    const overviewFile = safePath(root, ['knowledge', 'books', meta.book_ids[0], 'overview.md'].join('/'))
    await writeAtomic(overviewFile, composed)
  }

  return {
    ok: validation.ok,
    item_id: id,
    type: meta.type,
    title: meta.title,
    version,
    meta,
    body,
    primaryBook,
    file,
    composed,
    validation,
    warnings,
    linguistic,
    now,
    unchanged,
    validation_ms: validationMs,
  }
}

/** Chunks indexed for one card (title + body), tagged with the owning card. */
function buildCardChunks(committed, config) {
  return chunkText(`${committed.meta.title}\n\n${committed.body}`, config.retrieval).map(chunk => ({
    ...chunk,
    book_id: committed.primaryBook ?? null,
    chapter_id: committed.meta.chapter_ids?.[0] ?? null,
    title: committed.meta.title,
    meta: { item_id: committed.item_id, type: committed.meta.type },
  }))
}

/**
 * Save (create or update) one knowledge card.
 * @param {object} context `{ root, index, config }`.
 * @param {object} input raw card submission.
 * @param {object} [options] `{ force }` (kept for API compatibility).
 * @returns {Promise<object>} save result.
 */
export async function saveCard(context, input, options = {}) {
  const { root, index, config } = context
  const committed = await commitCardFiles(context, input)
  const { item_id: id, meta, version, validation, warnings, now } = committed
  const chunks = buildCardChunks(committed, config)
  index.replaceChunks('item', id, chunks)
  index.upsertItem({ ...meta, body_preview: committed.body.slice(0, 400) })
  // Vector tier for the card itself; skipped silently when Ollama is absent.
  const { embedOwner } = await import('../search/vectors.js')
  const vectorResult = await embedOwner(index, config.embedding, 'item', id, chunks, { maxChunks: 200, fingerprint: specFingerprint(config) })

  if (meta.review_status === 'needs_review' || !validation.ok) {
    await pushReviewQueue(root, {
      item_id: id,
      type: meta.type,
      title: meta.title,
      reason: validation.errors[0] ?? 'marked needs_review',
      errors: validation.errors,
      queued_at: now,
    })
  } else {
    await removeFromReviewQueue(root, id)
  }

  return {
    ok: validation.ok,
    item_id: id,
    version,
    path: path.relative(root, committed.file).split(path.sep).join('/'),
    review_status: meta.review_status,
    errors: validation.errors,
    warnings,
    sections: validation.filledSections,
    linguistics: committed.linguistic ?? null,
    vectors_embedded: vectorResult.embedded,
    vectors_skipped_reason: vectorResult.reason ?? null,
  }
}

/**
 * Save several cards with one index transaction and one embedding pass.
 *
 * Semantics are the single-card semantics, in order:
 *  1. per-card validation, versioning and file writes (the per-card lock is kept:
 *     version numbers must stay independent per card);
 *  2. one SQLite transaction for every card's chunks + item row (JSON backend runs
 *     the same calls in memory and flushes once);
 *  3. one review-queue read/write for the whole batch;
 *  4. one embedding batch with the text-hash cache.
 *
 * A card that fails validation or throws is isolated: the rest of the batch is
 * still written, and its error is reported in that card's result.
 *
 * @param {object} context `{ root, index, config }`.
 * @param {Array<object>} inputs raw card submissions.
 * @param {object} [options] `{ embedding: boolean }`.
 */
export async function saveCardsBatch(context, inputs, options = {}) {
  const { root, index, config } = context
  const list = Array.isArray(inputs) ? inputs : []
  const startedAt = Date.now()
  const results = []
  const committed = []
  const seen = new Map()

  // Pre-check ids inside the batch: two inputs deriving the same id would silently
  // overwrite each other in the index and produce one card where two were intended.
  for (const input of list) {
    let derived
    try {
      const normalized = normalizeCard(input)
      const primaryBook = Array.isArray(normalized.meta.book_ids) && normalized.meta.book_ids.length > 0 ? normalized.meta.book_ids[0] : undefined
      derived = normalized.meta.id ?? deriveItemId(String(normalized.meta.type), String(normalized.meta.title ?? ''), primaryBook)
    } catch (error) {
      results.push({ input, ok: false, errors: [String(error?.message ?? error)], item_id: null })
      continue
    }
    if (seen.has(derived)) {
      results.push({ input, ok: false, errors: [`批次内重复卡 id：${derived}（后出现的这张未写入）`], item_id: derived })
      continue
    }
    seen.set(derived, true)
    try {
      const saved = await commitCardFiles(context, input)
      committed.push(saved)
      results.push({
        input,
        ok: saved.validation.ok,
        item_id: saved.item_id,
        version: saved.version,
        path: path.relative(root, saved.file).split(path.sep).join('/'),
        review_status: saved.meta.review_status,
        errors: saved.validation.errors,
        warnings: saved.warnings,
        sections: saved.validation.filledSections,
        linguistics: saved.linguistic ?? null,
        vectors_embedded: 0,
        vectors_skipped_reason: null,
        validation_ms: saved.validation_ms,
      })
    } catch (error) {
      results.push({ input, ok: false, item_id: null, errors: [String(error?.message ?? error).slice(0, 300)] })
    }
  }
  const fileWriteMs = Date.now() - startedAt

  // One transaction for every index row of the batch.
  let indexOk = true
  let indexError = null
  let indexStarted = Date.now()
  if (committed.length > 0) {
    const chunkSets = committed.map(entry => ({ owner_kind: 'item', owner_id: entry.item_id, chunks: buildCardChunks(entry, config) }))
    try {
      index.transaction(() => {
        if (typeof index.replaceChunksMany === 'function') index.replaceChunksMany(chunkSets)
        else for (const entry of chunkSets) index.replaceChunks(entry.owner_kind, entry.owner_id, entry.chunks)
        const items = committed.map(entry => ({ ...entry.meta, body_preview: entry.body.slice(0, 400) }))
        if (typeof index.upsertItemsMany === 'function') index.upsertItemsMany(items)
        else for (const item of items) index.upsertItem(item)
      })
    } catch (error) {
      indexOk = false
      indexError = String(error?.message ?? error).slice(0, 300)
    }
  }
  const indexMs = Date.now() - indexStarted

  // Review queue: one read + one write instead of one per card.
  const queued = []
  const cleared = []
  for (const entry of committed) {
    if (entry.meta.review_status === 'needs_review' || !entry.validation.ok) {
      queued.push({
        item_id: entry.item_id,
        type: entry.meta.type,
        title: entry.meta.title,
        reason: entry.validation.errors[0] ?? 'marked needs_review',
        errors: entry.validation.errors,
        queued_at: entry.now,
      })
    } else {
      cleared.push(entry.item_id)
    }
  }
  if (typeof pushReviewQueueMany === 'function') await pushReviewQueueMany(root, queued, cleared)

  // One embedding pass; failures degrade to full-text and are reported, never thrown.
  // A caller that wants commit latency decoupled from the embedding provider can ask
  // to defer it (`deferEmbedding: true`) and receive the owner/chunk list instead.
  let embedding = { embedded: 0, reused: 0, failed: 0, pending: 0, reason: null }
  let embeddingMs = 0
  const embeddingOwners = committed.map(entry => ({ owner_kind: 'item', owner_id: entry.item_id, chunks: buildCardChunks(entry, config) }))
  if (options.embedding !== false && options.deferEmbedding !== true && committed.length > 0) {
    const embeddingStarted = Date.now()
    try {
      const { embedOwnersBatch } = await import('../search/vectors.js')
      embedding = await embedOwnersBatch(index, config.embedding, embeddingOwners, {
        fingerprint: specFingerprint(config),
        skipExisting: false,
        concurrency: options.concurrency,
        maxChunksPerOwner: 200,
      })
    } catch (error) {
      embedding = { embedded: 0, reused: 0, failed: 0, pending: committed.length, reason: String(error?.message ?? error).slice(0, 200) }
    }
    embeddingMs = Date.now() - embeddingStarted
  }

  return {
    ok: results.every(result => result.ok === true) && indexOk,
    results: results.map(result => ({ ...result, index_ok: result.item_id === null ? false : indexOk })),
    index_ok: indexOk,
    index_error: indexError,
    embedded: embedding.embedded,
    reused: embedding.reused,
    embedding_failed: embedding.failed,
    embedding_pending: embedding.pending,
    embedding_reason: embedding.reason ?? null,
    embedding_owners: options.deferEmbedding === true ? embeddingOwners : undefined,
    timings: { card_file_write_ms: fileWriteMs, sqlite_index_ms: indexMs, embedding_ms: embeddingMs },
  }
}

/** Read a card file from disk. */
export async function readCardFile(file) {  const text = await readText(file)
  if (text === undefined) return undefined
  const parsed = parseFrontmatter(text)
  return { meta: parsed.meta, body: parsed.body, errors: parsed.errors }
}

/**
 * Read one card by id, optionally a specific version.
 * @param {object} context `{ root, index }`.
 * @param {string} id item id.
 * @param {object} [options] `{ version }`.
 */
export async function getCard(context, id, options = {}) {
  const { root, index } = context
  const stored = index?.getItem(id)
  const type = stored?.type
  if (type === undefined) {
    // Fall back to a filesystem search so a file written by hand is still found.
    const found = await findByScan(root, id)
    if (found === undefined) fail(CODES.ITEM_NOT_FOUND, `no knowledge card with id ${id}`)
    return found
  }
  if (Number.isSafeInteger(options.version)) {
    const file = path.join(root, 'knowledge', 'versions', id, `v${String(options.version).padStart(4, '0')}.md`)
    const card = await readCardFile(file)
    if (card === undefined) fail(CODES.ITEM_NOT_FOUND, `no version ${options.version} for ${id}`)
    return { ...card, item_id: id, requested_version: options.version }
  }
  const file = path.join(root, 'knowledge', dirForType(type), `${id}.md`)
  const card = await readCardFile(file)
  if (card === undefined) fail(CODES.ITEM_NOT_FOUND, `card file missing for ${id}`)
  return { ...card, item_id: id }
}

/** Search the knowledge directories for a card id. */
async function findByScan(root, id) {
  for (const dir of Object.values(CARD_TYPES)) {
    const file = path.join(root, 'knowledge', dir.dir, `${id}.md`)
    if (await exists(file)) {
      const card = await readCardFile(file)
      if (card !== undefined) return { ...card, item_id: id }
    }
  }
  return undefined
}

/** List stored versions of one card. */
export async function listVersions(root, id) {
  const dir = path.join(root, 'knowledge', 'versions', id)
  const { listDir } = await import('../core/fsx.js')
  const entries = await listDir(dir)
  return entries
    .filter(entry => entry.isFile() && /^v\d+\.md$/.test(entry.name))
    .map(entry => Number(entry.name.slice(1, -3)))
    .sort((a, b) => a - b)
}

/**
 * Store one relation edge.
 * @param {object} context `{ root, index }`.
 * @param {object} input `{ from, to, type, note, evidence, confidence }`.
 */
export async function saveRelation(context, input) {
  const { root, index } = context
  const paths = layout(root)
  const from = String(input.from ?? '').trim()
  const to = String(input.to ?? '').trim()
  const type = String(input.type ?? '').trim()
  if (from === '' || to === '') fail(CODES.BAD_ARGUMENT, 'relation needs both `from` and `to` item ids')
  if (from === to) fail(CODES.BAD_ARGUMENT, 'a relation needs two different items')
  // `same_as` records an adjudicated identity between two cards that keep their own
  // books (cross-book same-referent, consolidation P2/P3). It is symmetric and does
  // not merge the cards; `merged_into` in a merge manifest records actual merges.
  const allowed = ['distinction', 'component_of', 'supports', 'compares_with', 'same_as']
  if (!allowed.includes(type)) {
    fail(CODES.BAD_ARGUMENT, `phase one allows relation types ${allowed.join(', ')}; got "${type}"`, { note: 'genealogical relations need evidence grades and arrive in phase three' })
  }
  if (!Array.isArray(input.evidence) || input.evidence.length === 0) {
    fail(CODES.VALIDATION_FAILED, 'a relation needs at least one evidence entry (why are these two related?)')
  }
  const relation = {
    relation_id: deriveRelationId(from, to, type),
    from,
    to,
    type,
    direction: type === 'component_of' ? 'directed' : 'symmetric',
    note: input.note === undefined ? null : String(input.note).slice(0, 1000),
    evidence: input.evidence,
    confidence: ['high', 'medium', 'low'].includes(input.confidence) ? input.confidence : 'low',
    created_at: new Date().toISOString(),
  }
  await withFileLock(paths.relations, async () => {
    const records = await readJsonl(paths.relations)
    const next = records.filter(record => record.relation_id !== relation.relation_id)
    next.push(relation)
    await writeJsonl(paths.relations, next)
  })
  index.upsertRelation(relation)
  return relation
}

/* ------------------------------------------------------- review queue ------ */

async function readQueue(root) {
  const data = await readJson(layout(root).reviewQueue)
  return Array.isArray(data?.entries) ? data.entries : []
}

async function writeQueue(root, entries) {
  const { writeJson } = await import('../core/fsx.js')
  await writeJson(layout(root).reviewQueue, { updated_at: new Date().toISOString(), entries })
}

/** Add (or refresh) one review-queue entry. */
export async function pushReviewQueue(root, entry) {
  const file = layout(root).reviewQueue
  return withFileLock(file, async () => {
    const entries = await readQueue(root)
    const next = entries.filter(existing => existing.item_id !== entry.item_id)
    next.push(entry)
    await writeQueue(root, next)
    return next.length
  })
}

/**
 * Batch review-queue update: one lock, one read, one write for the whole batch.
 * @param {string} root knowledge-base root.
 * @param {Array<object>} entries entries to add/refresh.
 * @param {Array<string>} removals item ids to remove (cards that no longer need review).
 */
export async function pushReviewQueueMany(root, entries = [], removals = []) {
  const file = layout(root).reviewQueue
  const added = Array.isArray(entries) ? entries : []
  const removed = new Set(Array.isArray(removals) ? removals : [])
  if (added.length === 0 && removed.size === 0) return 0
  return withFileLock(file, async () => {
    const current = await readQueue(root)
    const touched = new Set(added.map(entry => entry.item_id))
    const next = current.filter(existing => !removed.has(existing.item_id) && !touched.has(existing.item_id))
    next.push(...added)
    await writeQueue(root, next)
    return next.length
  })
}

/** Remove one item from the review queue. */
export async function removeFromReviewQueue(root, itemId) {
  const file = layout(root).reviewQueue
  return withFileLock(file, async () => {
    const entries = await readQueue(root)
    const next = entries.filter(existing => existing.item_id !== itemId)
    if (next.length !== entries.length) await writeQueue(root, next)
    return next.length
  })
}

/** Read the review queue. */
export async function listReviewQueue(root) {
  return readQueue(root)
}

/**
 * Delete one card: file, version snapshots, index rows and review-queue entry.
 *
 * Deletion is part of correction — a wrong draft must be removable without hand
 * editing the file system. The version snapshots are removed with it, so this is
 * irreversible; callers should surface that to the user before calling.
 * @param {object} context `{ root, index }`.
 * @param {string} itemId card id.
 * @returns {Promise<{ok: boolean, item_id: string, removed: string[]}>}
 */
export async function deleteCard(context, itemId) {
  const { root, index } = context
  const id = String(itemId ?? '').trim()
  if (!ITEM_ID_PATTERN.test(id)) fail(CODES.BAD_ARGUMENT, `item_id 格式非法：${itemId}`)
  const removed = []
  // Find the file by type directory, since the type is not part of the id.
  for (const entry of Object.values(CARD_TYPES)) {
    const file = safePath(root, ['knowledge', entry.dir, `${id}.md`].join('/'))
    if (await exists(file)) {
      await withFileLock(file, () => import('node:fs/promises').then(fs => fs.rm(file, { force: true })))
      removed.push(path.relative(root, file).split(path.sep).join('/'))
      break
    }
  }
  const versionsDir = safePath(root, ['knowledge', 'versions', id].join('/'))
  if (await exists(versionsDir)) {
    const fs = await import('node:fs/promises')
    await fs.rm(versionsDir, { recursive: true, force: true })
    removed.push(path.relative(root, versionsDir).split(path.sep).join('/'))
  }
  if (typeof index.deleteItem === 'function') index.deleteItem(id)
  await removeFromReviewQueue(root, id)
  return { ok: removed.length > 0, item_id: id, removed }
}
