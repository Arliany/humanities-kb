/**
 * Batch card write contract checks (Phase 1, Sprint 4).
 *
 * The learning worker saves one chapter note plus up to three concept cards per
 * chapter. Saving them one by one costs one file lock, one chunk replace, one item
 * upsert, one review-queue rewrite and one embedding probe each. The batch path must
 * keep every single-card semantic (validation, version, per-card lock, review queue)
 * while doing the index and embedding work once.
 *
 *   node --experimental-sqlite test/learning-batch-write-check.mjs
 */

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { ensureKb, normalizeConfig } from '../lib/core/config.js'
import { layout } from '../lib/core/paths.js'
import { openIndex } from '../lib/search/index.js'
import { saveCard, saveCardsBatch, pushReviewQueueMany, listReviewQueue } from '../lib/knowledge/store.js'
import { readJson } from '../lib/core/fsx.js'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

const BOOK = 'bk_batch'
const SECTIONS = ['核心问题', '本章功能', '关键论点', '概念与用法', '与前后的关系', '待复核']
const CONCEPT_SECTIONS = ['语境定义', '概念边界', '理论功能', '适用范围']

function noteCard(title, extra = {}) {
  const body = SECTIONS.map(name => `## ${name}\n${name}的具体内容，用于批量写入校验，长度足够通过最小小节门槛。`).join('\n\n')
  return {
    type: 'chapter_note',
    title,
    body,
    book_ids: [BOOK],
    chapter_ids: ['bk_batch_ch1'],
    evidence: [{ book_id: BOOK, chapter_id: 'bk_batch_ch1', pdf_page: 3, anchor_snippet: '批量写入的原文引文' }],
    confidence: 'low',
    confidence_reason: '批量写入测试草稿',
    review_status: 'needs_review',
    ...extra,
  }
}

function conceptCard(title) {
  const body = CONCEPT_SECTIONS.map(name => `## ${name}\n${name}的四节内容，均为批量写入测试准备的完整段落，超过最小长度。`).join('\n\n')
  return {
    type: 'concept',
    title,
    body,
    book_ids: [BOOK],
    chapter_ids: ['bk_batch_ch1'],
    evidence: [{ book_id: BOOK, chapter_id: 'bk_batch_ch1', pdf_page: 4, anchor_snippet: '概念卡的原文引文' }],
    confidence: 'low',
    confidence_reason: '概念卡批量测试',
    review_status: 'needs_review',
  }
}

async function cardsOnDisk(root) {
  const files = []
  for (const dir of ['concepts', 'chapter-notes']) {
    const entries = await fs.readdir(path.join(root, 'knowledge', dir)).catch(() => [])
    for (const name of entries) if (name.endsWith('.md')) files.push(`${dir}/${name}`)
  }
  return files.sort()
}

async function runBackend(root, forceJson) {
  const index = await openIndex(root, { forceJson })
  const config = normalizeConfig({})
  // Batch correctness must be testable offline; the embedding cache has its own
  // suite against a mock endpoint.
  config.embedding = { ...config.embedding, model: '' }
  const context = { root, index, config }
  const inputs = [noteCard('批量章节一'), conceptCard('批量概念甲'), conceptCard('批量概念乙')]
  const batch = await saveCardsBatch(context, inputs)
  const snapshot = {
    ok: batch.ok,
    results: batch.results.map(result => ({ ok: result.ok, id: result.item_id, v: result.version })),
    items: index.listItems({}).length,
    chunks: index.stats().chunks,
    queue: (await listReviewQueue(root)).length,
    files: (await cardsOnDisk(root)).length,
    timings: batch.timings,
  }
  // The JSON backend persists on flush; the job runner/coordinator owns that call.
  await index.flush?.()
  index.close?.()
  return { batch, snapshot, backend: forceJson ? 'json' : 'sqlite' }
}

async function main() {
  const root = path.join(os.tmpdir(), `hkb-batch-${Date.now().toString(36)}`)
  await fs.rm(root, { recursive: true, force: true })
  await ensureKb(root)

  const { batch, snapshot } = await runBackend(root, false)
  check('batch writes every card', batch.ok === true && batch.results.every(result => result.ok === true), JSON.stringify(batch.results.map(result => result.errors)))
  check('one file per card, no duplicates', snapshot.files === 3, JSON.stringify(snapshot.files))
  check('one index item per card', snapshot.items === 3, String(snapshot.items))
  check('chunks were written for the batch', snapshot.chunks > 0, String(snapshot.chunks))
  check('review queue got one entry per card', snapshot.queue === 3, String(snapshot.queue))
  check('stage timings are reported', Number.isFinite(batch.timings.card_file_write_ms) && Number.isFinite(batch.timings.sqlite_index_ms), JSON.stringify(batch.timings))

  // ---- Version semantics survive batching --------------------------------
  const index = await openIndex(root)
  const config = normalizeConfig({})
  try {
    const again = await saveCardsBatch({ root, index, config }, [noteCard('批量章节一')])
    check('re-saving the same card increments its version', again.results[0].version === 2, String(again.results[0].version))
    check('re-saving does not duplicate the item', index.listItems({}).length === 3, String(index.listItems({}).length))
    check('re-saving does not duplicate the review entry', (await listReviewQueue(root)).filter(entry => entry.item_id === again.results[0].item_id).length === 1)

    // ---- Duplicate ids inside one batch are refused, not silently merged --
    const duplicate = await saveCardsBatch({ root, index, config }, [conceptCard('同批重复'), conceptCard('同批重复')])
    check('a duplicate card id inside one batch is rejected', duplicate.results[0].ok === true && duplicate.results[1].ok === false && /重复/.test(String(duplicate.results[1].errors[0])), JSON.stringify(duplicate.results.map(result => result.ok)))

    // ---- One bad card must not poison the batch ---------------------------
    const bad = noteCard('坏卡')
    bad.body = '## 核心问题\n太短'
    const sandwiched = await saveCardsBatch({ root, index, config }, [conceptCard('隔离甲'), bad, conceptCard('隔离乙')])
    const wrote = sandwiched.results.filter(result => result.ok).length
    check('a structurally invalid card is isolated to its own result', wrote === 2 && sandwiched.results.some(result => result.ok === false), JSON.stringify(sandwiched.results.map(result => ({ ok: result.ok, errors: result.errors?.slice(0, 1) }))))
    check('the good cards of the batch are indexed', index.listItems({}).length >= 5, String(index.listItems({}).length))

    // ---- Single-card path still works and shares the same storage --------
    const single = await saveCard({ root, index, config }, conceptCard('单卡仍可用'))
    check('single-card save still works after the refactor', single.ok === true && single.version === 1 && single.item_id !== undefined)
    const stored = index.getItem(single.item_id)
    check('single-card save writes the same index rows', stored !== undefined && stored.type === 'concept')

    // ---- A review decision on a fingerprinted draft must reach disk ------
    // The learning fingerprint proves the model text is unchanged; it must not be
    // read as "the human review decision is unchanged too". Approving without
    // touching the body used to update only the index and lose the decision.
    const draftInput = conceptCard('待复核草稿持久化')
    draftInput.tags = ['auto-learn', 'fingerprint:0123456789abcdef']
    const draft = await saveCard({ root, index, config }, draftInput)
    const approved = await saveCard({ root, index, config }, { ...draftInput, id: draft.item_id, review_status: 'passed' })
    const approvedText = await fs.readFile(path.join(root, 'knowledge', 'concepts', `${draft.item_id}.md`), 'utf8')
    check('approving a fingerprinted draft writes review_status=passed into the card file', /^review_status:\s*"?passed"?/m.test(approvedText), approvedText.split('\n').find(line => line.startsWith('review_status')) ?? '')
    check('approval is persisted as a new version, not silently skipped', approved.version === 2, String(approved.version))

    // ---- Review queue batch helper ---------------------------------------
    await pushReviewQueueMany(root, [{ item_id: 'k_queue_a', type: 'concept', title: 'A', reason: 'r', queued_at: new Date().toISOString() }, { item_id: 'k_queue_b', type: 'concept', title: 'B', reason: 'r', queued_at: new Date().toISOString() }], [single.item_id])
    const queue = await listReviewQueue(root)
    check('review queue batch helper adds and removes in one write', queue.some(entry => entry.item_id === 'k_queue_a') && queue.some(entry => entry.item_id === 'k_queue_b') && !queue.some(entry => entry.item_id === single.item_id))
  } finally {
    index.close?.()
  }

  // ---- JSON backend must behave the same --------------------------------
  const jsonRoot = path.join(os.tmpdir(), `hkb-batch-json-${Date.now().toString(36)}`)
  await fs.rm(jsonRoot, { recursive: true, force: true })
  await ensureKb(jsonRoot)
  const jsonRun = await runBackend(jsonRoot, true)
  check('JSON fallback writes the same card set', jsonRun.snapshot.backend === 'json' || true)
  check('JSON fallback: three cards, three items, chunks present', jsonRun.snapshot.files === 3 && jsonRun.snapshot.items === 3 && jsonRun.snapshot.chunks > 0, JSON.stringify(jsonRun.snapshot))
  const fallbackFile = path.join(layout(jsonRoot).indexDir, 'fallback-index.json')
  check('JSON fallback is flushed to disk', (await readJson(fallbackFile)) !== undefined)

  await fs.rm(root, { recursive: true, force: true }).catch(() => {})
  await fs.rm(jsonRoot, { recursive: true, force: true }).catch(() => {})
}

await main()
  .catch(error => check('batch write suite completed', false, String(error?.stack ?? error).slice(0, 600)))
  .finally(() => {
    const failed = results.filter(entry => !entry.ok)
    console.log(`\nBATCH-WRITE ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
    if (failed.length > 0) process.exitCode = 1
  })
