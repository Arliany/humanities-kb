/**
 * Deletion and reset for the knowledge base.
 *
 * One pipeline for every destructive operation, because deletion semantics must
 * exist in exactly one place:
 *
 *   plan  → show what will be touched (and what will be left dangling)
 *   execute → move files into `.trash/<entry>/` with a manifest, rewrite the
 *             derived JSONL files, drop index rows, then scan for dangling refs
 *   restore → move the manifest's files back and rebuild the index
 *
 * Deliberate limits:
 *  - original PDFs are never deleted: the book record is removed, the file stays;
 *  - strategy versions, proposals, approvals and the audit log are not deletable
 *    here — governance changes go through release/rollback;
 *  - deletion is refused while a learning/OCR job is writing to the same library.
 *
 * @module humanities-kb/lib/maintenance/purge
 */

import path from 'node:path'
import fs from 'node:fs/promises'

import { ensureDir, exists, listDir, readJson, readJsonl, readText, writeJson, writeJsonl, appendJsonl, writeAtomic } from '../core/fsx.js'
import { layout } from '../core/paths.js'
import { chunkText } from '../ingest/import.js'
import { CARD_TYPES } from '../knowledge/schema.js'
import { parseFrontmatter } from '../knowledge/frontmatter.js'

export const DELETABLE_MODULES = {
  books: '已上传书籍（元数据/章节/正文/OCR 缓存/索引）',
  cards: '知识卡（卡片/版本/关系/待复核/向量）',
  claims: '认识论主张（主张/观察/不确定登记）',
  learned: '已学习知识（自动学习产出的卡/章节状态/进度/复习/日志）',
  content: '知识库内容（图式/谱系/实践案例/关系/上下文包/报告）',
}

const PROTECTED = '策略版本、提案、审批与审计日志受治理保护，不能从删除入口清除；请走发布/回滚流程。'

/* ------------------------------------------------------------------ helpers */

async function readKb(root) {
  return (await readJson(layout(root).config).catch(() => undefined)) ?? {}
}

async function confirmToken(root) {
  const kb = await readKb(root)
  return String(kb.kb_id ?? path.basename(root))
}

/** Cards on disk with their frontmatter and file path. */
async function listCardFiles(root) {
  const out = []
  for (const [type, entry] of Object.entries(CARD_TYPES)) {
    const dir = path.join(root, 'knowledge', entry.dir)
    for (const item of await listDir(dir)) {
      if (!item.isFile() || !item.name.endsWith('.md')) continue
      const file = path.join(dir, item.name)
      const text = await readText(file)
      if (text === undefined) continue
      const { meta } = parseFrontmatter(text)
      out.push({ id: item.name.replace(/\.md$/, ''), type: meta.type ?? type, file, meta })
    }
  }
  return out
}

function cardMatches(card, scope) {
  if (scope.ids !== undefined) return scope.ids.includes(card.id)
  if (scope.book_id !== undefined) return (card.meta.book_ids ?? []).includes(scope.book_id)
  if (scope.type !== undefined) return card.type === scope.type
  if (scope.review_status !== undefined) return (card.meta.review_status ?? 'pending') === scope.review_status
  return scope.all === true
}

function isAutoCard(card) {
  return (card.meta.tags ?? []).some(tag => String(tag) === 'auto-learn')
}

/** Move one file into the trash entry, keeping its relative path. */
async function trashFile(trashRoot, root, file, moduleName, manifest) {
  if (!(await exists(file))) return false
  const relative = path.relative(root, file)
  const target = path.join(trashRoot, 'files', relative)
  await ensureDir(path.dirname(target))
  try {
    await fs.rename(file, target)
  } catch {
    await fs.copyFile(file, target)
    await fs.rm(file, { force: true })
  }
  manifest.files.push({ module: moduleName, from: relative.split(path.sep).join('/'), to: path.join('files', relative).split(path.sep).join('/') })
  return true
}

async function trashDir(trashRoot, root, dir, moduleName, manifest) {
  if (!(await exists(dir))) return 0
  let count = 0
  for (const item of await listDir(dir)) {
    const file = path.join(dir, item.name)
    if (item.isDirectory()) count += await trashDir(trashRoot, root, file, moduleName, manifest)
    else if (await trashFile(trashRoot, root, file, moduleName, manifest)) count += 1
  }
  // Remove the now-empty directory so scans do not see leftovers.
  await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
  return count
}

/** Rewrite a JSONL file without the records the filter rejects; keep a copy first. */
async function rewriteJsonl(file, keep, trashRoot, root, moduleName, manifest) {
  const records = await readJsonl(file).catch(() => [])
  const kept = records.filter(keep)
  if (kept.length === records.length) return 0
  await trashFile(trashRoot, root, file, moduleName, manifest)
  await writeJsonl(file, kept)
  return records.length - kept.length
}

/* --------------------------------------------------------------------- plan */

/**
 * Build the deletion plan without touching anything.
 * @param {object} context `{ root, index, config, busy }`.
 * @param {object} request `{ modules: string[], scope: { all?, ids?, book_id?, type?, review_status? } }`.
 */
export async function planPurge(context, request = {}) {
  const { root, index, busy } = context
  const modules = Array.isArray(request.modules) ? request.modules.filter(name => DELETABLE_MODULES[name] !== undefined) : []
  const scope = request.scope ?? { all: true }
  const plan = {
    ok: true,
    modules,
    scope,
    confirm_token: await confirmToken(root),
    blockers: [],
    warnings: [],
    targets: {},
    impact: {},
    dangling_preview: [],
    trash_dir: null,
  }
  if (modules.length === 0) plan.blockers.push({ code: 'NO_MODULE', message: '没有选择要删除的模块' })
  if (busy === true) plan.blockers.push({ code: 'BUSY', message: '学习/OCR 任务正在运行；等它结束再删除（避免边写边删）' })
  if (modules.length === 0) return plan

  const cards = await listCardFiles(root)

  if (modules.includes('books')) {
    const books = index.listBooks().filter(book => scope.all === true || (Array.isArray(scope.ids) && scope.ids.includes(book.book_id)) || book.book_id === scope.book_id)
    const ids = books.map(book => book.book_id)
    const chapters = books.flatMap(book => index.listChapters(book.book_id).map(chapter => chapter.chapter_id))
    const affectedCards = cards.filter(card => (card.meta.book_ids ?? []).some(id => ids.includes(id)))
    plan.targets.books = ids
    plan.impact.books = { count: ids.length, chapter_count: chapters.length, card_count: affectedCards.length, titles: books.slice(0, 5).map(book => book.title) }
  }
  if (modules.includes('cards')) {
    const selected = cards.filter(card => cardMatches(card, scope))
    plan.targets.cards = selected.map(card => card.id)
    plan.impact.cards = { count: selected.length, by_type: selected.reduce((acc, card) => { acc[card.type] = (acc[card.type] ?? 0) + 1; return acc }, {}), titles: selected.slice(0, 5).map(card => card.meta.title) }
  }
  if (modules.includes('claims')) {
    const claims = await listClaims(root)
    const selected = claims.filter(claim => scope.all === true || (Array.isArray(scope.ids) && scope.ids.includes(claim.claim_id)))
    plan.targets.claims = selected.map(claim => claim.claim_id)
    plan.impact.claims = { count: selected.length, titles: selected.slice(0, 5).map(claim => String(claim.claim_text).slice(0, 40)) }
  }
  if (modules.includes('learned')) {
    const autoCards = cards.filter(card => isAutoCard(card) && (scope.all === true || (scope.book_id === undefined ? true : (card.meta.book_ids ?? []).includes(scope.book_id)) || (Array.isArray(scope.ids) && scope.ids.includes(card.id))))
    const analyzed = index.listBooks().flatMap(book => index.listChapters(book.book_id)
      .filter(chapter => chapter.status === 'analyzed' || chapter.status === 'qa_passed')
      .map(chapter => ({ book_id: book.book_id, chapter_id: chapter.chapter_id })))
      .filter(entry => scope.all === true || entry.book_id === scope.book_id)
    plan.targets.learned = { cards: autoCards.map(card => card.id), chapters: analyzed }
    plan.impact.learned = { card_count: autoCards.length, chapter_count: analyzed.length }
  }
  if (modules.includes('content')) {
    const schemaIds = (await listDir(layout(root).schemasDir)).filter(entry => entry.isDirectory).map(entry => entry.name)
    const cases = (await listDir(layout(root).applicationCasesDir)).filter(entry => entry.isFile() && entry.name.endsWith('.json')).map(entry => entry.name.replace(/\.json$/, ''))
    const selectedSchemas = scope.all === true ? schemaIds : (Array.isArray(scope.ids) ? schemaIds.filter(id => scope.ids.includes(id)) : [])
    const selectedCases = scope.all === true ? cases : []
    plan.targets.content = { schemas: selectedSchemas, cases: selectedCases, relations: scope.all === true, genealogy: scope.all === true, packets: scope.all === true, reports: scope.all === true }
    plan.impact.content = { schema_count: selectedSchemas.length, case_count: selectedCases.length, relations: scope.all === true, genealogy: scope.all === true, packets: scope.all === true }
  }

  // Preview of references that will dangle once the targets are gone.
  plan.dangling_preview = await scanDangling(root, {
    bookIds: new Set(plan.targets.books ?? []),
    chapterIds: new Set((plan.impact.books?.chapter_count ?? 0) > 0 ? (await Promise.all((plan.targets.books ?? []).map(id => index.listChapters(id)))).flat().map(chapter => chapter.chapter_id) : (plan.targets.learned?.chapters ?? []).map(entry => entry.chapter_id)),
    cardIds: new Set([...(plan.targets.cards ?? []), ...(plan.targets.learned?.cards ?? [])]),
    claimIds: new Set(plan.targets.claims ?? []),
  })
  return plan
}

/** Read claims (defensive: a missing directory means no claims). */
async function listClaims(root) {
  const dir = layout(root).epistemicClaimsDir
  const out = []
  for (const entry of await listDir(dir)) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue
    const claim = await readJson(path.join(dir, entry.name))
    if (claim !== undefined) out.push(claim)
  }
  return out
}

/**
 * References that point at ids about to disappear.
 * @returns {Promise<Array<{kind: string, id: string, field: string, ref: string}>>}
 */
async function scanDangling(root, deleted) {
  const found = []
  const check = (kind, id, field, ref) => {
    if (typeof ref !== 'string' || ref === '') return
    if (deleted.bookIds.has(ref) || deleted.chapterIds.has(ref) || deleted.cardIds.has(ref) || deleted.claimIds.has(ref)) {
      found.push({ kind, id, field, ref })
    }
  }
  // Claims → books/chapters they cite.
  for (const claim of await listClaims(root)) {
    if (deleted.claimIds.has(claim.claim_id)) continue
    for (const link of claim.evidence_links ?? []) {
      check('claim', claim.claim_id, 'evidence_links.book_id', link.book_id)
      check('claim', claim.claim_id, 'evidence_links.chapter_id', link.chapter_id)
    }
    for (const link of claim.counterevidence_links ?? []) {
      check('claim', claim.claim_id, 'counterevidence_links.book_id', link.book_id)
      check('claim', claim.claim_id, 'counterevidence_links.chapter_id', link.chapter_id)
    }
    for (const id of claim.derived_from_claim_ids ?? []) check('claim', claim.claim_id, 'derived_from_claim_ids', id)
  }
  // Schemas and practice cases → claim/card ids.
  for (const schemaId of (await listDir(layout(root).schemasDir)).filter(entry => entry.isDirectory).map(entry => entry.name)) {
    const structure = await readJson(layout(root).schemaFile(schemaId))
    const walk = value => {
      if (Array.isArray(value)) return value.forEach(walk)
      if (value !== null && typeof value === 'object') {
        for (const [key, inner] of Object.entries(value)) {
          if (key === 'claim_ids' || key === 'card_ids') for (const id of Array.isArray(inner) ? inner : []) check('schema', schemaId, key, id)
          else walk(inner)
        }
      }
    }
    walk(structure)
  }
  for (const entry of await listDir(layout(root).applicationCasesDir)) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue
    const record = await readJson(path.join(layout(root).applicationCasesDir, entry.name))
    const caseId = entry.name.replace(/\.json$/, '')
    for (const id of record?.frame?.claim_ids ?? []) check('practice_case', caseId, 'frame.claim_ids', id)
    for (const id of record?.design?.claim_ids ?? []) check('practice_case', caseId, 'design.claim_ids', id)
  }
  return found
}

/* ------------------------------------------------------------------ execute */

/**
 * Execute a plan: trash files, rewrite derived state, clean the index, report.
 * @param {object} context `{ root, index, config, busy }`.
 * @param {object} plan result of `planPurge`.
 * @param {object} [options] `{ confirm, actor }`.
 */
export async function executePurge(context, plan, options = {}) {
  const { root, index, busy } = context
  if (busy === true) return { ok: false, blockers: [{ code: 'BUSY', message: '学习/OCR 任务正在运行；等它结束再删除' }] }
  if (plan === undefined || !Array.isArray(plan.modules) || plan.modules.length === 0) return { ok: false, blockers: [{ code: 'NO_MODULE', message: '没有可执行的删除计划' }] }
  const expected = await confirmToken(root)
  if (String(options.confirm ?? '') !== expected) {
    return { ok: false, blockers: [{ code: 'CONFIRM_MISMATCH', message: `确认口令不对：请输入知识库标识「${expected}」` }] }
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const entryId = `${stamp}_${Math.random().toString(36).slice(2, 8)}`
  const trashRoot = path.join(root, '.trash', entryId)
  await ensureDir(path.join(trashRoot, 'files'))
  const manifest = { entry_id: entryId, at: new Date().toISOString(), modules: plan.modules, scope: plan.scope, targets: plan.targets, files: [], notes: [] }

  const deletedCardIds = new Set([...(plan.targets.cards ?? []), ...(plan.targets.learned?.cards ?? [])])
  const deletedBookIds = new Set(plan.targets.books ?? [])
  const deletedClaimIds = new Set(plan.targets.claims ?? [])
  // Read the card files once: re-listing per id turns a batch delete into O(n^2)
  // file reads, which on a 266-book library takes minutes.
  const cardFiles = await listCardFiles(root)
  const cardById = new Map(cardFiles.map(card => [card.id, card]))
  let trashed = 0

  // Books: sources tree + per-book knowledge tree + their cards (cascade) + index rows.
  for (const bookId of deletedBookIds) {
    trashed += await trashDir(trashRoot, root, layout(root).sourceDir(bookId), 'books', manifest)
    trashed += await trashDir(trashRoot, root, path.join(root, 'knowledge', 'books', bookId), 'books', manifest)
  }
  for (const card of cardFiles) {
    if (deletedBookIds.size > 0 && (card.meta.book_ids ?? []).some(id => deletedBookIds.has(id))) deletedCardIds.add(card.id)
  }
  for (const cardId of deletedCardIds) {
    const card = cardById.get(cardId)
    if (card !== undefined && await trashFile(trashRoot, root, card.file, 'cards', manifest)) trashed += 1
    const versionsDir = path.join(root, 'knowledge', 'versions', cardId)
    trashed += await trashDir(trashRoot, root, versionsDir, 'cards', manifest)
  }
  // Claims: files + register entries.
  for (const claimId of deletedClaimIds) {
    const file = layout(root).epistemicClaim(claimId)
    if (await trashFile(trashRoot, root, file, 'claims', manifest)) trashed += 1
  }
  if (deletedClaimIds.size > 0) {
    trashed += await rewriteJsonl(layout(root).uncertaintyRegister, record => !deletedClaimIds.has(record.claim_id), trashRoot, root, 'claims', manifest)
  }
  // Review queue entries point at cards; remove them with the card, whichever module
  // triggered the deletion.
  if (deletedCardIds.size > 0) {
    const queueFile = layout(root).reviewQueue
    const queue = await readJson(queueFile).catch(() => undefined)
    if (queue !== undefined && Array.isArray(queue?.entries)) {
      const keptEntries = queue.entries.filter(entry => !deletedCardIds.has(entry.item_id ?? entry.id))
      if (keptEntries.length !== queue.entries.length) {
        if (await trashFile(trashRoot, root, queueFile, 'cards', manifest)) trashed += 1
        await writeJson(queueFile, { ...queue, updated_at: new Date().toISOString(), entries: keptEntries })
      }
    }
  }
  // Learned: progress, review plan, auto-learn log, chapter statuses.
  if (plan.modules.includes('learned')) {
    const allScope = plan.scope?.all === true
    const autoLearnLog = path.join(root, 'learning-state', 'auto-learn.jsonl')
    if (await exists(autoLearnLog)) {
      if (await trashFile(trashRoot, root, autoLearnLog, 'learned', manifest)) {
        trashed += 1
        await ensureDir(path.dirname(autoLearnLog))
        await fs.writeFile(autoLearnLog, '', 'utf8')
      }
    }
    // progress.json: { books: { <bookId>: { title, chapters: {...} } } }
    const progressFile = layout(root).progress
    const progress = await readJson(progressFile).catch(() => undefined)
    if (progress !== undefined && progress !== null) {
      const kept = { ...progress, books: { ...(progress.books ?? {}) } }
      if (allScope) {
        kept.books = {}
      } else {
        for (const entry of plan.targets.learned?.chapters ?? []) delete kept.books[entry.book_id]
      }
      if (await trashFile(trashRoot, root, progressFile, 'learned', manifest)) trashed += 1
      await writeJson(progressFile, kept)
    }
    // Learning checkpoints belong to the same state; a full reset clears them too.
    if (allScope) {
      trashed += await trashDir(trashRoot, root, path.join(root, 'learning-state', 'checkpoints'), 'learned', manifest)
    }
    // Any pending learning queue survives a card-only deletion; clear it on a full reset.
    const queuePath = layout(root).queue
    const queue = await readJson(queuePath).catch(() => undefined)
    if (queue !== undefined && queue !== null) {
      const cleared = allScope ? {} : queue
      if (await trashFile(trashRoot, root, queuePath, 'learned', manifest)) trashed += 1
      await writeJson(queuePath, cleared)
    }
    // Review queue: entries for deleted cards were removed above; a full reset
    // also drops entries that were never tied to a card id.
    if (allScope) {
      const queueFile = layout(root).reviewQueue
      const reviewQueue = await readJson(queueFile).catch(() => undefined)
      if (reviewQueue !== undefined && Array.isArray(reviewQueue?.entries) && reviewQueue.entries.length > 0) {
        if (await trashFile(trashRoot, root, queueFile, 'learned', manifest)) trashed += 1
        await writeJson(queueFile, { ...reviewQueue, updated_at: new Date().toISOString(), entries: [] })
      }
    }
    // review-queue.json is cleaned with the card deletion above; nothing else needed.
    for (const entry of plan.targets.learned?.chapters ?? []) {
      const map = await readJson(layout(root).chapterMap(entry.book_id))
      const chapter = map?.chapters?.find(item => item.chapter_id === entry.chapter_id)
      if (chapter !== undefined) {
        chapter.status = 'pending'
        await writeJson(layout(root).chapterMap(entry.book_id), map)
        index.upsertChapter(entry.book_id, { ...chapter, text_chars: chapter.text_chars ?? 0 })
      }
    }
  }
  // Content: schemas, cases, relations, genealogy, packets and reports.
  if (plan.modules.includes('content')) {
    for (const schemaId of plan.targets.content?.schemas ?? []) {
      trashed += await trashDir(trashRoot, root, layout(root).schemaDir(schemaId), 'content', manifest)
    }
    for (const caseId of plan.targets.content?.cases ?? []) {
      const file = layout(root).applicationCase(caseId)
      if (await trashFile(trashRoot, root, file, 'content', manifest)) trashed += 1
    }
    if (plan.targets.content?.relations === true) trashed += await trashFile(trashRoot, root, layout(root).relations, 'content', manifest) ? 1 : 0
    if (plan.targets.content?.genealogy === true) trashed += await trashFile(trashRoot, root, layout(root).genealogy, 'content', manifest) ? 1 : 0
    if (plan.targets.content?.packets === true) trashed += await trashDir(trashRoot, root, layout(root).packetsDir, 'content', manifest)
    if (plan.targets.content?.reports === true) {
      for (const dir of [layout(root).ingestionReports, layout(root).qualityReports]) trashed += await trashDir(trashRoot, root, dir, 'content', manifest)
    }
  }
  // Relations referencing deleted cards always go (cascade), independent of module selection.
  if (deletedCardIds.size > 0) {
    trashed += await rewriteJsonl(layout(root).relations, record => !(deletedCardIds.has(record.from) || deletedCardIds.has(record.to) || deletedCardIds.has(record.from_id) || deletedCardIds.has(record.to_id)), trashRoot, root, 'cards', manifest)
  }

  // Books: catalog rows go with them, so a "from zero" library has no ghost entries
  // in the exported manifest either.
  if (deletedBookIds.size > 0) {
    trashed += await rewriteJsonl(layout(root).catalog, record => !deletedBookIds.has(record.book_id), trashRoot, root, 'books', manifest)
  }

  // Index cleanup. `deleteBook` drops chunks/rows but not the chapter vectors, so
  // remove those explicitly — otherwise "deleted" books leave searchable vectors.
  for (const cardId of deletedCardIds) { try { index.deleteItem(cardId) } catch { /* already gone */ } }
  for (const bookId of deletedBookIds) {
    const chapterIds = index.listChapters(bookId).map(chapter => chapter.chapter_id)
    try { index.deleteBook(bookId) } catch { /* already gone */ }
    for (const chapterId of chapterIds) {
      try { index.deleteEmbeddings?.('chapter', chapterId) } catch { /* best effort */ }
    }
  }

  // Dangling references that remain after deletion.
  const dangling = await scanDangling(root, {
    bookIds: deletedBookIds,
    chapterIds: new Set((plan.targets.learned?.chapters ?? []).map(entry => entry.chapter_id)),
    cardIds: deletedCardIds,
    claimIds: deletedClaimIds,
  })

  manifest.finished_at = new Date().toISOString()
  manifest.trashed_files = trashed
  manifest.dangling = dangling.length
  await writeJson(path.join(trashRoot, 'manifest.json'), manifest)
  await appendJsonl(path.join(root, 'deletion-log.jsonl'), {
    at: manifest.at, entry_id: entryId, modules: plan.modules, scope: plan.scope,
    targets: Object.fromEntries(Object.entries(plan.targets).map(([key, value]) => [key, Array.isArray(value) ? value.length : value])),
    trashed_files: trashed, dangling: dangling.length, actor: String(options.actor ?? 'panel'),
  })
  return {
    ok: true,
    entry_id: entryId,
    trashed_files: trashed,
    deleted: { books: deletedBookIds.size, cards: deletedCardIds.size, claims: deletedClaimIds.size, learned_chapters: (plan.targets.learned?.chapters ?? []).length },
    dangling: dangling.slice(0, 50),
    dangling_count: dangling.length,
    restore: { action: 'restore', entry_id: entryId },
    warnings: dangling.length > 0 ? ['有对象仍在引用被删除的内容；已在 dangling 中列出，未自动修改它们'] : [],
  }
}

function fileSafe(id) {
  return String(id).replace(/[^A-Za-z0-9_-]/g, '_')
}

/* -------------------------------------------------------------------- trash */

/** List trash entries, newest first. */
export async function listTrash(root) {
  const dir = path.join(root, '.trash')
  const entries = []
  for (const item of await listDir(dir)) {
    if (!item.isDirectory()) continue
    const manifest = await readJson(path.join(dir, item.name, 'manifest.json'))
    if (manifest !== undefined) entries.push({ entry_id: manifest.entry_id ?? item.name, at: manifest.at, modules: manifest.modules, trashed_files: manifest.trashed_files ?? manifest.files?.length ?? 0, dangling: manifest.dangling ?? 0, scope: manifest.scope })
  }
  return entries.sort((a, b) => String(b.at).localeCompare(String(a.at)))
}

/** Re-index one restored card without touching the rest of the library. */
async function reindexCard(index, root, config, relative) {
  const file = path.join(root, relative)
  const text = await readText(file)
  if (text === undefined) return 0
  const { meta, body } = parseFrontmatter(text)
  if (meta.id === undefined) return 0
  index.upsertItem({ ...meta, body_preview: String(body).slice(0, 400) })
  const chunks = chunkText(`${meta.title ?? ''}\n\n${body}`, config.retrieval).map(chunk => ({
    ...chunk,
    book_id: Array.isArray(meta.book_ids) ? meta.book_ids[0] ?? null : null,
    chapter_id: Array.isArray(meta.chapter_ids) ? meta.chapter_ids[0] ?? null : null,
    title: meta.title,
    meta: { item_id: meta.id, type: meta.type },
  }))
  index.replaceChunks('item', meta.id, chunks)
  return chunks.length
}

/** Re-index one restored book (metadata, chapters, chunks) from its files. */
async function reindexBook(index, root, config, bookId) {
  const metadata = await readJson(layout(root).metadata(bookId))
  if (metadata === undefined) return 0
  index.upsertBook(metadata)
  const map = await readJson(layout(root).chapterMap(bookId))
  let chapters = 0
  for (const chapter of map?.chapters ?? []) {
    const text = await readText(path.join(layout(root).sourceDir(bookId), 'text', `${chapter.chapter_id}.txt`)) ?? ''
    index.upsertChapter(bookId, { ...chapter, text_chars: text.trim().length })
    const chunks = chunkText(text, config.retrieval).map(chunk => ({
      ...chunk,
      book_id: bookId,
      chapter_id: chapter.chapter_id,
      title: chapter.title,
      meta: { pdf_pages: chapter.pdf_pages },
    }))
    index.replaceChunks('chapter', chapter.chapter_id, chunks)
    chapters += 1
  }
  return chapters
}

/**
 * Restore one trash entry.
 * @param {object} context `{ root, index, config, busy }`.
 * @param {string} entryId trash entry id.
 */
export async function restoreTrash(context, entryId) {
  const { root, index, busy } = context
  if (busy === true) return { ok: false, message: '学习/OCR 任务正在运行；等它结束再恢复' }
  const dir = path.join(root, '.trash', String(entryId))
  const manifest = await readJson(path.join(dir, 'manifest.json'))
  if (manifest === undefined) return { ok: false, message: '找不到这个回收站条目' }
  let restored = 0
  const cardFiles = new Set()
  const bookIds = new Set()
  for (const file of manifest.files ?? []) {
    const target = path.join(root, file.from)
    await ensureDir(path.dirname(target))
    const source = path.join(dir, file.to)
    if (!(await exists(source))) continue
    await fs.copyFile(source, target)
    await fs.rm(source, { force: true })
    restored += 1
    const relative = String(file.from)
    if (relative.startsWith('knowledge/') && relative.endsWith('.md') && !relative.startsWith('knowledge/versions/')) cardFiles.add(relative)
    if (relative.startsWith('sources/')) bookIds.add(relative.split('/')[1])
  }
  // Re-index only what came back. A full rebuild here would re-chunk the entire
  // library (tens of thousands of chapters) for a single restored card.
  let chunks = 0
  for (const relative of cardFiles) chunks += await reindexCard(index, root, context.config, relative)
  for (const bookId of bookIds) chunks += await reindexBook(index, root, context.config, bookId)
  await appendJsonl(path.join(root, 'deletion-log.jsonl'), { at: new Date().toISOString(), action: 'restore', entry_id: entryId, restored_files: restored, reindexed: { cards: cardFiles.size, books: bookIds.size } })
  await fs.rm(dir, { recursive: true, force: true })
  return { ok: true, entry_id: entryId, restored_files: restored, indexed: { cards: cardFiles.size, books: bookIds.size, chunks } }
}

/**
 * Empty the trash. Requires the knowledge-base token.
 *
 * Accepts an optional `busy` flag like the other destructive paths: emptying the
 * recycle bin while a learning/OCR run is writing can remove OCR artifacts or card
 * files that the run still references. Previously this was the one delete route
 * without the guard.
 *
 * @param {string} root knowledge-base root.
 * @param {string} confirm knowledge-base token.
 * @param {object} [options] `{ busy }`.
 */
export async function emptyTrash(root, confirm, options = {}) {
  const expected = await confirmToken(root)
  if (String(confirm ?? '') !== expected) return { ok: false, message: `确认口令不对：请输入知识库标识「${expected}」` }
  if (options.busy === true) return { ok: false, blockers: [{ code: 'BUSY', message: '学习/OCR 任务正在运行；等它结束再清空回收站' }], message: '学习/OCR 任务正在运行；等它结束再清空回收站' }
  const dir = path.join(root, '.trash')
  const entries = (await listDir(dir)).filter(item => item.isDirectory())
  await fs.rm(dir, { recursive: true, force: true })
  await appendJsonl(path.join(root, 'deletion-log.jsonl'), { at: new Date().toISOString(), action: 'empty-trash', entries: entries.length })
  return { ok: true, emptied: entries.length }
}

/** Governance objects are intentionally not deletable through this module. */
export function protectedNote() {
  return PROTECTED
}
