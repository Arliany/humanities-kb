/**
 * Phase-one end-to-end smoke test.
 *
 * Drives the real tool layer (not a mock) against a throwaway knowledge base and
 * a real PDF, then asserts the properties the specification actually cares
 * about: stable book ids, page anchors, evidence that can be traced back,
 * quality gating, resumable checkpoints and a verifiable migration package.
 *
 * Run:  node --experimental-sqlite test/smoke.mjs ["<pdf path>"]
 * Exit code is 0 only when every assertion holds.
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { buildTools } from '../lib/tools/index.js'
import { normalizeConfig } from '../lib/core/config.js'
import { writeMinimalPdf } from './fixtures/minimal-pdf.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const workspace = path.resolve(here, '..', '..')
const root = path.join(workspace, '_tmp', 'smoke-kb')
// No developer-machine absolute path: the default input is a generated fixture. An
// explicit path is still accepted, but if it is missing the run reports
// SKIPPED/ENVIRONMENT_MISSING instead of pretending to pass.
const providedPdf = typeof process.argv[2] === 'string' && process.argv[2].trim() !== '' ? process.argv[2] : null
const generatedPdf = path.join(here, 'fixtures', 'generated', 'smoke-input.pdf')

const failures = []
const notes = []

function check(label, condition, detail) {
  if (condition) {
    notes.push(`PASS  ${label}`)
    return true
  }
  failures.push(`FAIL  ${label}${detail === undefined ? '' : ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail).slice(0, 300)}`}`)
  return false
}

const plugin = { ctx: {}, config: normalizeConfig({ root: 'workspace', embedding: { model: 'bge-m3' } }) }
const tools = new Map(buildTools(plugin).map(definition => [definition.name, definition]))

async function call(name, args) {
  const definition = tools.get(name)
  if (definition === undefined) throw new Error(`unknown tool ${name}`)
  const startedAt = Date.now()
  const result = await definition.execute(args, {})
  return { result, ms: Date.now() - startedAt }
}

async function main() {
  let pdfPath = providedPdf
  if (pdfPath === null) {
    pdfPath = await writeMinimalPdf(generatedPdf)
  } else {
    const provided = await fs.stat(pdfPath).catch(() => undefined)
    if (provided === undefined) {
      console.log(`SKIPPED smoke.mjs — ENVIRONMENT_MISSING: source pdf not found: ${pdfPath}`)
      process.exit(0)
    }
  }
  await fs.rm(root, { recursive: true, force: true })
  console.log(`knowledge base: ${root}`)
  console.log(`source pdf:     ${pdfPath}`)

  // 1. init ---------------------------------------------------------------
  const init = await call('hkb_init', { root })
  check('hkb_init returns ok', init.result.ok === true, init.result)
  if (init.result.ok !== true) {
    failures.push(`FAIL  init failed: ${JSON.stringify(init.result).slice(0, 600)}`)
    return finish()
  }
  check('hkb_init probed capabilities', typeof init.result.capabilities === 'object', init.result.capabilities)
  console.log('  capabilities:', JSON.stringify(init.result.capabilities, null, 2).slice(0, 900))

  // 2. import -------------------------------------------------------------
  const imported = await call('hkb_book_import', { root, path: pdfPath, discipline: 'philosophy' })
  check('import succeeds', imported.result.ok === true, imported.result)
  const first = imported.result.results?.[0]
  if (first === undefined || first.ok !== true) {
    failures.push(`FAIL  import produced no book: ${JSON.stringify(imported.result).slice(0, 500)}`)
    return finish()
  }
  const bookId = first.book_id
  check('book_id is hash-derived', /^bk_[0-9a-f]{12}$/.test(bookId), bookId)
  check('book has chapters', first.chapters > 0, first)
  check('import reports structure source', typeof first.structure_source === 'string', first.structure_source)
  console.log(`  book_id=${bookId} pages=${first.pages} text_pages=${first.text_pages} chapters=${first.chapters} structure=${first.structure_source}`)

  // 3. idempotent re-import ----------------------------------------------
  const again = await call('hkb_book_import', { root, path: pdfPath })
  check('re-import is idempotent', again.result.results?.[0]?.skipped !== undefined, again.result)

  // 4. inspect ------------------------------------------------------------
  const inspected = await call('hkb_book_inspect', { root, book_id: bookId })
  check('inspect returns chapters', Array.isArray(inspected.result.chapters) && inspected.result.chapters.length > 0, inspected.result.chapters?.length)
  const chapterWithText = inspected.result.chapters.find(chapter => (chapter.text_chars ?? 0) > 200)
  check('at least one chapter has text', chapterWithText !== undefined, inspected.result.chapters?.slice(0, 3))

  // 5. learn_next ---------------------------------------------------------
  const learned = await call('hkb_learn_next', { root, book_id: bookId, max_chars: 4000 })
  check('learn_next returns a task', learned.result.ok === true && learned.result.done === false, learned.result.message)
  check('learn_next returns protocol', typeof learned.result.protocol?.text === 'string' && learned.result.protocol.text.length > 200, learned.result.protocol?.discipline)
  const chapterId = learned.result.chapter.chapter_id
  check('chapter moved to reading', learned.result.chapter.state_before !== 'qa_passed', learned.result.chapter)

  // 6. chapter_read -------------------------------------------------------
  const read = await call('hkb_chapter_read', { root, book_id: bookId, chapter_id: chapterWithText.chapter_id, max_chars: 6000 })
  check('chapter_read returns text', (read.result.text ?? '').length > 100, read.result.text?.slice(0, 120))
  check('chapter_read returns page anchors', Array.isArray(read.result.page_anchors) && read.result.page_anchors.length > 0, read.result.page_anchors?.length)

  // 7. save a chapter note with a real snippet ---------------------------
  const text = read.result.text
  const snippet = firstMeaningfulLine(text)
  const saveNote = await call('hkb_note_save', {
    root,
    type: 'chapter_note',
    title: `${first.title ?? 'book'} ${chapterWithText.title}`.slice(0, 80),
    book_ids: [bookId],
    chapter_ids: [chapterWithText.chapter_id],
    evidence: [{ book_id: bookId, chapter_id: chapterWithText.chapter_id, pdf_page: chapterWithText.pdf_pages[0], anchor_snippet: snippet }],
    confidence: 'medium',
    confidence_reason: '机器结构校验通过，但论证质量仍需人工复核',
    body: [
      '## 核心问题',
      '本章要回答的问题是：在给定的分析框架内，研究对象的构成与变化如何被解释。该问题来自对既有解释的不满，本章试图给出更严格的分析路径。',
      '',
      '## 本章功能',
      '本章在全书结构中承担理论定位功能，为后续经验分析提供概念与前提。它同时也是对前一章遗留问题的直接回应。',
      '',
      '## 关键论点',
      '作者主张：核心机制可以分解为若干可辨识的环节，这些环节共同解释了观察到的差异。该主张依赖明确的前提，并以文本自身提供的材料为据。',
      '',
      '## 概念与用法',
      '本章使用的核心概念在本章内部有明确用法；与日常含义不同，作者用它指称一种结构性关系，而非个体态度。',
      '',
      '## 与前后的关系',
      '本章承接前章提出的问题，并为后章的经验分析设定条件；若前章的界定发生变化，本章的结论需要相应调整。',
      '',
      '## 待复核',
      '待复核：本章关键术语在后续章节是否保持同一含义；以及作者对反例的回应是否充分。',
    ].join('\n'),
  })
  check('note_save validates a complete card', saveNote.result.ok === true, saveNote.result)
  const noteId = saveNote.result.item_id

  // 8. saving twice bumps the version -----------------------------------
  const saveAgain = await call('hkb_note_save', {
    root,
    id: noteId,
    type: 'chapter_note',
    title: `${first.title ?? 'book'} ${chapterWithText.title}`.slice(0, 80),
    book_ids: [bookId],
    chapter_ids: [chapterWithText.chapter_id],
    evidence: [{ book_id: bookId, chapter_id: chapterWithText.chapter_id, pdf_page: chapterWithText.pdf_pages[0], anchor_snippet: snippet }],
    confidence: 'medium',
    confidence_reason: '第二次保存，验证版本递增',
    body: '## 核心问题\n第二次保存的内容，用于验证版本递增而不是生成重复条目。这里写足够长的文字以满足最小长度校验要求。\n\n## 本章功能\n占位但合法的正文内容，长度足够。\n\n## 关键论点\n占位但合法的正文内容，长度足够。\n\n## 概念与用法\n占位但合法的正文内容，长度足够。\n\n## 与前后的关系\n占位但合法的正文内容，长度足够。\n\n## 待复核\n待复核内容。',
  })
  check('re-save increments version', saveAgain.result.version === 2, saveAgain.result.version)
  check('re-save keeps same id', saveAgain.result.item_id === noteId, saveAgain.result.item_id)

  // 9. invalid card is rejected -----------------------------------------
  const bad = await call('hkb_note_save', {
    root,
    type: 'concept',
    title: '测试概念卡缺小节',
    book_ids: [bookId],
    chapter_ids: [chapterWithText.chapter_id],
    evidence: [{ book_id: bookId, chapter_id: chapterWithText.chapter_id, pdf_page: chapterWithText.pdf_pages[0] }],
    body: '只有一段正文，没有按要求的分节。',
  })
  check('incomplete card fails validation', bad.result.ok === false && bad.result.errors.length > 0, bad.result.errors?.slice(0, 2))

  // 10. fabricated snippet fails source verification ----------------------
  const fabricated = await call('hkb_note_save', {
    root,
    type: 'concept',
    title: '伪造引文测试',
    book_ids: [bookId],
    chapter_ids: [chapterWithText.chapter_id],
    evidence: [{ book_id: bookId, chapter_id: chapterWithText.chapter_id, pdf_page: chapterWithText.pdf_pages[0], anchor_snippet: '这句话不在原文里，用来验证来源核对会不会发现它。' }],
    body: '## 语境定义\n这是一个用于验证来源核对的测试概念，定义内容足够长以满足校验。\n\n## 概念边界\n与相邻概念的区别写在这里，长度足够。\n\n## 理论功能\n在理论体系中的作用写在这里，长度足够。\n\n## 适用范围\n适用条件写在这里，长度足够。',
  })
  const trace = await call('hkb_source_trace', { root, item_id: fabricated.result.item_id })
  check('fabricated snippet is caught', trace.result.verdict !== 'all_verified', trace.result.verdict)
  const qualityFabricated = await call('hkb_quality_check', { root, item_id: fabricated.result.item_id })
  check('quality check rejects fabricated source', qualityFabricated.result.verdict !== 'pass', qualityFabricated.result.verdict)

  // 11. real source verifies --------------------------------------------
  const traceGood = await call('hkb_source_trace', { root, item_id: noteId })
  check('real snippet verifies', traceGood.result.verdict === 'all_verified', traceGood.result)

  // 12. search ------------------------------------------------------------
  const search = await call('hkb_knowledge_search', { root, query: '核心概念 结构 关系', limit: 5 })
  check('search returns hits', Array.isArray(search.result.hits) && search.result.hits.length > 0, search.result.count)
  notes.push(`INFO  search backend=${search.result.backend} vector.available=${search.result.vector.available} (${search.result.vector.reason ?? 'ok'})`)
  const cjk = await call('hkb_knowledge_search', { root, query: '待复核', limit: 5 })
  check('CJK bigram search works', (cjk.result.hits ?? []).length > 0, cjk.result.count)

  // 13. quality promote --------------------------------------------------
  const promoted = await call('hkb_quality_check', { root, book_id: bookId, chapter_id: chapterWithText.chapter_id })
  check('chapter quality check runs', typeof promoted.result.verdict === 'string', promoted.result)

  // 14. OCR + correction grant gate (OCR may be unavailable off Windows) ----
  const gated = await call('hkb_ocr_page', { root, book_id: bookId, page: 1, correct: true })
  check('correction requires an explicit grant', gated.result.ok === false && gated.result.code === 'GRANT_REQUIRED', gated.result.code)
  const granted = await call('hkb_ocr_page', { root, book_id: bookId, page: 1, correct: true, grant: true, force: true })
  notes.push(granted.result.ok === true ? `INFO  ocr page1 chars=${granted.result.char_count} suspect=${granted.result.suspect} correction=${granted.result.corrected_model ?? granted.result.correction_skipped}` : `INFO  ocr unavailable: ${granted.result.code} ${granted.result.message}`)

  // 15. status ------------------------------------------------------------
  const status = await call('hkb_status', { root })
  check('status reports index backend', typeof status.result.index_backend === 'string', status.result.index_backend)
  check('status counts items', (status.result.store?.items ?? 0) >= 3, status.result.store)
  console.log('  coverage:', JSON.stringify(status.result.progress?.completion), 'states:', JSON.stringify(status.result.progress?.chapter_states))

  // 16. review queue ------------------------------------------------------
  const queue = await call('hkb_review_queue', { root, action: 'list' })
  check('review queue lists failing item', (queue.result.entries ?? []).some(entry => entry.reason !== undefined), queue.result.count)

  // 17. export + verify ---------------------------------------------------
  const exported = await call('hkb_export', { root, profile: 'knowledge_only' })
  check('export succeeds', exported.result.ok === true, exported.result.verification?.problems)
  check('export manifest counts items', (exported.result.manifest?.knowledge_item_count ?? 0) >= 3, exported.result.manifest?.knowledge_item_count)
  check('export strips grants', (exported.result.manifest?.stripped_secrets ?? []).some(line => String(line).includes('grants')), exported.result.manifest?.stripped_secrets)
  const verify = await call('hkb_export', { root, action: 'verify', archive: exported.result.archive })
  check('export verifies by re-reading', verify.result.ok === true, verify.result.verification?.problems)
  console.log(`  archive: ${exported.result.archive} (${Math.round(exported.result.bytes / 1024)} KB)`)

  // 18. corrupted archive is rejected ------------------------------------
  const corrupt = path.join(root, 'exports', 'corrupt.zip')
  const good = await fs.readFile(exported.result.archive)
  const tampered = Buffer.from(good)
  // Flip a byte inside the first file's payload, past the 30-byte local header.
  tampered[Math.min(tampered.length - 1, 200)] = tampered[Math.min(tampered.length - 1, 200)] ^ 0xff
  await fs.writeFile(corrupt, tampered)
  const verifyCorrupt = await call('hkb_export', { root, action: 'verify', archive: corrupt })
  check('tampered archive fails verification', verifyCorrupt.result.ok === false, verifyCorrupt.result.verification?.problems?.slice(0, 2))

  await finish()
}

/** First non-trivial line of the chapter text, used as a real anchor snippet. */
function firstMeaningfulLine(text) {
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed.length >= 30) return trimmed.slice(0, 120)
  }
  return String(text ?? '').trim().slice(0, 120)
}

async function finish() {
  console.log('')
  for (const note of notes) console.log(note)
  for (const failure of failures) console.log(failure)
  console.log('')
  console.log(failures.length === 0 ? `SMOKE OK (${notes.length} checks)` : `SMOKE FAILED (${failures.length} failures / ${notes.length} checks)`)
  process.exit(failures.length === 0 ? 0 : 1)
}

main().catch(error => {
  console.error('smoke crashed:', error)
  process.exit(3)
})
