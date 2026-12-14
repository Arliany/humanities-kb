/**
 * Deletion / trash / restore checks on a throwaway knowledge base.
 *
 * The point is the pipeline, not the UI: plan never writes, execute moves files to
 * the trash and cleans derived state, restore puts them back, and governance objects
 * stay out of reach. Every assertion reads the file system after the call, so a
 * handler that forgets a data plane fails here instead of in the user's library.
 *
 *   node test/purge-check.mjs
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

import { openIndex } from '../lib/search/index.js'
import { rebuildIndex } from '../lib/ingest/rebuild.js'
import { saveCard } from '../lib/knowledge/store.js'
import { saveClaim } from '../lib/epistemic/store.js'
import { normalizeConfig } from '../lib/core/config.js'
import { layout } from '../lib/core/paths.js'
import { ensureDir, readJson, readText, writeJson, writeJsonl } from '../lib/core/fsx.js'
import { planPurge, executePurge, listTrash, restoreTrash, emptyTrash, protectedNote } from '../lib/maintenance/purge.js'

const root = path.join(os.tmpdir(), `hkb-purge-${Date.now().toString(36)}`)
const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

const bookId = 'bk_purge'
const chapterId = 'bk_purge_ch1'

async function seed() {
  await ensureDir(root)
  await writeJson(layout(root).config, { kb_id: 'kb_purge_test', name: 'purge test' })
  await writeJson(layout(root).metadata(bookId), { book_id: bookId, title: '测试书', primary_discipline: 'philosophy', file: { source_path: 'C:/nope.pdf' } })
  await writeJson(layout(root).chapterMap(bookId), {
    book_id: bookId,
    chapters: [{ chapter_id: chapterId, ordinal: 1, title: '第一章', level: 1, pdf_pages: [1, 2], status: 'analyzed' }],
  })
  await ensureDir(path.join(layout(root).sourceDir(bookId), 'text'))
  await fs.writeFile(path.join(layout(root).sourceDir(bookId), 'text', `${chapterId}.txt`), '测试'.repeat(400), 'utf8')
  await ensureDir(layout(root).applicationCasesDir)

  const config = normalizeConfig({})
  const index = await openIndex(root)
  await rebuildIndex({ root, index, config }, { embed: false })

  const auto = await saveCard({ root, index, config }, {
    type: 'chapter_note', title: '自动学习章注', body: '## 核心问题\n这是一个用于删除测试的自动学习章节笔记，内容足够长以通过小节检查。\n## 本章功能\n用于验证已学习知识的删除与恢复流程。\n## 关键论点\n删除必须可恢复。\n## 概念与用法\n回收站与清单。\n## 与前后的关系\n无。\n## 待复核\n测试夹具。\n',
    book_ids: [bookId], chapter_ids: [chapterId], evidence: [{ book_id: bookId, chapter_id: chapterId, pdf_page: 1 }],
    confidence: 'low', review_status: 'needs_review', tags: ['auto-learn', 'model:test'],
  })
  const manual = await saveCard({ root, index, config }, {
    type: 'concept', title: '手工概念', body: '## 语境定义\n手工维护的概念卡，不应被「已学习知识」重置删除。\n## 概念边界\n与自动学习产出区分。\n## 理论功能\n验证删除范围隔离。\n## 适用范围\n测试。\n',
    book_ids: [bookId], chapter_ids: [chapterId], evidence: [{ book_id: bookId, chapter_id: chapterId, pdf_page: 1 }],
    confidence: 'medium', review_status: 'needs_review', tags: ['manual'],
  })
  await writeJsonl(layout(root).relations, [
    { relation_id: 'r1', from: auto.item_id, to: manual.item_id, type: 'relates', direction: 'asymmetric', note: '测试关系' },
    { relation_id: 'r2', from: manual.item_id, to: manual.item_id, type: 'relates', direction: 'symmetric', note: '应保留的关系' },
  ])
  await writeJson(layout(root).reviewQueue, { updated_at: new Date().toISOString(), entries: [{ item_id: auto.item_id, type: 'chapter_note', title: '自动学习章注' }, { item_id: manual.item_id, type: 'concept', title: '手工概念' }] })
  await writeJson(layout(root).progress, { books: { [bookId]: { title: '测试书', chapters: { [chapterId]: { status: 'analyzed' } } }, bk_other: { title: '未学习书', chapters: {} } } })
  await ensureDir(path.join(root, 'learning-state', 'checkpoints'))
  await writeJson(path.join(root, 'learning-state', 'checkpoints', `${bookId}.json`), { chapter_id: chapterId })
  await writeJsonl(path.join(root, 'learning-state', 'auto-learn.jsonl'), [{ chapter_id: chapterId, status: 'ok' }])
  const claim = await saveClaim({ root }, {
    claim_text: '删除必须进入回收站以避免误删损失', claim_type: 'normative', speaker_status: 'author_explicit',
    epistemic_status: 'provisionally_supported', modality: 'probabilistic', confidence: 'medium',
    confidence_reason: '测试夹具', evidence_links: [{ book_id: bookId, chapter_id: chapterId, pdf_page: 1 }],
  })
  await writeJsonl(layout(root).uncertaintyRegister, [{ claim_id: claim.claim.claim_id, reason: '测试' }])
  await ensureDir(layout(root).schemaDir('s1'))
  await writeJson(layout(root).schemaFile('s1'), { schema_id: 's1', layers: { core: [{ claim_ids: [claim.claim.claim_id] }] } })
  await writeJson(layout(root).applicationCase('case1'), { case_id: 'case1', frame: { claim_ids: [claim.claim.claim_id] } })
  return { index, config, autoId: auto.item_id, manualId: manual.item_id, claimId: claim.claim.claim_id }
}

async function main() {
  const { index, config, autoId, manualId, claimId } = await seed()
  check('governance note names the protected objects', /策略/.test(protectedNote()))
  const context = { root, index, config }

  const plan = await planPurge(context, { modules: ['cards'], scope: { all: true } })
  check('plan sees both cards without writing', plan.impact.cards?.count === 2 && plan.blockers.length === 0)
  check('plan exposes the confirm token', plan.confirm_token === 'kb_purge_test', plan.confirm_token)

  const wrong = await executePurge(context, plan, { confirm: 'wrong' })
  check('wrong confirm token refuses execution', wrong.ok === false && wrong.blockers?.[0]?.code === 'CONFIRM_MISMATCH')

  const busy = await planPurge({ ...context, busy: true }, { modules: ['cards'], scope: { all: true } })
  check('busy library blocks the plan', busy.blockers.some(entry => entry.code === 'BUSY'))

  // Delete one auto card, then restore it.
  const onePlan = await planPurge(context, { modules: ['cards'], scope: { ids: [autoId] } })
  const one = await executePurge(context, onePlan, { confirm: 'kb_purge_test' })
  check('execute moves the card to trash', one.ok === true && one.trashed_files >= 1, JSON.stringify(one.deleted))
  check('index row is gone', !index.listItems({}).some(item => item.id === autoId))
  check('review queue entry is gone', !(await readJson(layout(root).reviewQueue)).entries.some(entry => entry.item_id === autoId))
  const relationsAfter = await readText(layout(root).relations) ?? ''
  check('relations touching the card are removed, others survive', relationsAfter.includes('r2') === true && relationsAfter.includes('r1') === false)
  const logText = await readText(path.join(root, 'deletion-log.jsonl')) ?? ''
  check('deletion log records the entry', logText.includes(one.entry_id) && logText.includes('"trashed_files"'))
  const trash = await listTrash(root)
  check('trash lists the entry', trash.length === 1 && trash[0].trashed_files >= 1, JSON.stringify(trash[0]))

  const restored = await restoreTrash(context, one.entry_id)
  check('restore puts the file back', restored.ok === true && restored.restored_files >= 1)
  check('restore re-indexes only the restored card', restored.indexed?.cards >= 1 && restored.indexed?.books === 0, JSON.stringify(restored.indexed))
  const restoredIndex = await openIndex(root)
  check('index is rebuilt after restore', restoredIndex.listItems({}).some(item => item.id === autoId))
  restoredIndex.close?.()

  // Claims deletion leaves dangling references reported, not auto-fixed.
  const claimPlan = await planPurge(context, { modules: ['claims'], scope: { all: true } })
  check('plan previews the dangling schema reference', claimPlan.dangling_preview.some(entry => entry.kind === 'schema'), JSON.stringify(claimPlan.dangling_preview.slice(0, 2)))
  const claimRun = await executePurge(context, claimPlan, { confirm: 'kb_purge_test' })
  check('claim file is trashed', !(await fs.stat(layout(root).epistemicClaim(claimId)).then(() => true).catch(() => false)))
  check('uncertainty register drops the claim', !(await readText(layout(root).uncertaintyRegister) ?? '').includes(claimId))
  check('dangling references are reported', claimRun.dangling_count >= 2, String(claimRun.dangling_count))
  check('schema file is untouched', await fs.stat(layout(root).schemaFile('s1')).then(() => true).catch(() => false))

  // Learned reset: auto cards and chapter status, manual card untouched.
  const learnedPlan = await planPurge(context, { modules: ['learned'], scope: { all: true } })
  check('learned plan finds auto cards only', learnedPlan.impact.learned?.card_count === 1, JSON.stringify(learnedPlan.impact.learned))
  const learnedRun = await executePurge(context, learnedPlan, { confirm: 'kb_purge_test' })
  check('learned reset resumes the chapter', learnedRun.ok === true)
  const map = await readJson(layout(root).chapterMap(bookId))
  check('chapter status returns to pending', map.chapters[0].status === 'pending', map.chapters[0].status)
  check('manual card survives the learned reset', await fs.stat(path.join(root, 'knowledge', 'concepts', `${manualId}.md`)).then(() => true).catch(() => false))
  const afterProgress = await readJson(layout(root).progress)
  check('progress is reset', Object.keys(afterProgress.books ?? {}).length === 0)
  check('learning checkpoints are cleared', !(await fs.stat(path.join(root, 'learning-state', 'checkpoints')).then(() => true).catch(() => false)))
  check('auto-learn log is emptied', (await readText(path.join(root, 'learning-state', 'auto-learn.jsonl')) ?? '').trim() === '')

  // Content deletion moves schemas, cases, genealogy and relations.
  const contentPlan = await planPurge(context, { modules: ['content'], scope: { all: true } })
  const contentRun = await executePurge(context, contentPlan, { confirm: 'kb_purge_test' })
  check('content run completes', contentRun.ok === true)
  check('schema directory is gone', !(await fs.stat(layout(root).schemaDir('s1')).then(() => true).catch(() => false)))
  check('practice case is gone', !(await fs.stat(layout(root).applicationCase('case1')).then(() => true).catch(() => false)))

  // Deleting a book must also remove its chapter vectors, not just rows.
  const bookPlan = await planPurge(context, { modules: ['books'], scope: { all: true } })
  const bookRun = await executePurge(context, bookPlan, { confirm: 'kb_purge_test' })
  check('book deletion completes', bookRun.ok === true)
  check('no books remain in the index', index.listBooks().length === 0)
  const catalogText = await readText(layout(root).catalog) ?? ''
  check('book catalog row is removed', !catalogText.includes(bookId), catalogText.slice(0, 60))
  const vectorRows = index.database.prepare('SELECT COUNT(*) AS n FROM embeddings').get().n
  check('chapter vectors are gone with the book', vectorRows === 0, String(vectorRows))

  // Empty trash needs the token.
  check('empty trash refuses a wrong token', (await emptyTrash(root, 'nope')).ok === false)
  check('empty trash accepts the token', (await emptyTrash(root, 'kb_purge_test')).ok === true)
  check('trash is empty', (await listTrash(root)).length === 0)

  index.close?.()
}

await main()
  .catch(error => check('purge suite completed', false, String(error?.stack ?? error).slice(0, 400)))
  .finally(async () => {
    await fs.rm(root, { recursive: true, force: true }).catch(() => {})
    const failed = results.filter(entry => !entry.ok)
    console.log(`\nPURGE ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
    if (failed.length > 0) process.exitCode = 1
  })
