/**
 * Import-side source versioning and page map.
 *
 * OCR was the only writer that stamped `source_version` and `page_text_map`; a plain
 * import/reparse wrote chapter bodies with no version and no anchors. That left two
 * holes the follow-up spec cares about:
 *
 *   1. importing while a worker reads a chapter could not be detected as a source
 *      change (no version to compare);
 *   2. confirmed noise pages could not be filtered out of a text-layer book's
 *      learning input, because there was no page boundary to cut at.
 *
 * This test proves both are closed for the import path, using the repository's own
 * synthetic PDF (no external files, no network).
 *
 *   node test/import-version-check.mjs
 */

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { ensureKb, normalizeConfig } from '../lib/core/config.js'
import { layout } from '../lib/core/paths.js'
import { readJson, sha256 } from '../lib/core/fsx.js'
import { openIndex } from '../lib/search/index.js'
import { importBooks } from '../lib/ingest/import.js'
import { buildLearningView } from '../lib/pages/view.js'
import { pageIdOf, writePageStates } from '../lib/pages/state.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const pdf = path.join(here, '..', 'tmp', 'synthetic-layout.pdf')
const root = path.join(os.tmpdir(), `hkb-import-version-${Date.now().toString(36)}`)

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

async function main() {
  await ensureKb(root)
  const config = normalizeConfig({})
  config.embedding = { ...config.embedding, model: '' }
  const index = await openIndex(root)
  try {
    const imported = await importBooks({ root, index, config, options: { path: pdf, discipline: 'philosophy' } })
    const first = imported.results?.[0] ?? {}
    check('合成 PDF 导入成功', imported.ok !== false && typeof first.book_id === 'string', `${first.book_id ?? ''} ${first.message ?? first.reason ?? ''}`.trim())
    const bookId = first.book_id
    const map = await readJson(layout(root).chapterMap(bookId))
    const chapters = Array.isArray(map?.chapters) ? map.chapters : []
    check('章节映射存在', chapters.length > 0, String(chapters.length))

    const bodyOf = async chapterId => fs.readFile(path.join(layout(root).sourceDir(bookId), 'text', `${chapterId}.txt`), 'utf8')
    const versionOk = []
    const mapOk = []
    for (const chapter of chapters) {
      const body = await bodyOf(chapter.chapter_id)
      versionOk.push(chapter.source_version === sha256(body))
      const segments = Array.isArray(chapter.page_text_map) ? chapter.page_text_map : []
      const rebuilt = segments.map(segment => body.slice(segment.start, segment.end)).join('\n\n')
      mapOk.push(segments.length > 0 && rebuilt === body)
    }
    check('每章都写入 source_version（= 正文 SHA-256）', versionOk.every(Boolean), JSON.stringify(versionOk))
    check('每章都写入可还原正文的 page_text_map', mapOk.every(Boolean), JSON.stringify(mapOk))

    // Derived view works for a text book: mark a page as confirmed noise and check
    // that the learning text no longer contains it, while the original file is intact.
    const target = chapters.find(chapter => Array.isArray(chapter.page_text_map) && chapter.page_text_map.length >= 2)
    check('存在多页章节可做过滤验证', target !== undefined)
    if (target !== undefined) {
      const noisePage = target.page_text_map[1].pdf_page
      await writePageStates(root, bookId, [{ pdfPage: noisePage, content_classification: 'noise_confirmed', classification_reason: '测试：确认噪音' }], { actor: 'user', source: 'user' })
      const body = await bodyOf(target.chapter_id)
      const view = await buildLearningView({ root }, { bookId, chapterId: target.chapter_id, chapter: target, body })
      const noiseText = body.slice(target.page_text_map[1].start, target.page_text_map[1].end)
      check('文本版章节的派生视图可用', view.safe === true, view.reason ?? '')
      check('确认噪音页的正文被排除出学习视图', noiseText.trim() !== '' && view.text.includes(noiseText.slice(0, 20)) === false)
      check('原始章节正文未被修改', (await bodyOf(target.chapter_id)) === body)
      check('anchor 仍指向物理页', view.anchors.some(anchor => anchor.pdf_page === noisePage) === false && view.anchors.length >= 1)
      const restored = await import('../lib/pages/state.js').then(module => module.restorePage(root, bookId, pageIdOf(bookId, noisePage), { actor: 'user' }))
      check('恢复后分类回到非噪音', restored.content_classification !== 'noise_confirmed', restored.content_classification)
    }

    // Reparse: same file, version stays current and the map still matches.
    const reparsed = await importBooks({ root, index, config, options: { path: pdf, discipline: 'philosophy', reparse: true } })
    check('重解析成功', reparsed.ok !== false)
    const mapAfter = await readJson(layout(root).chapterMap(bookId))
    const after = mapAfter.chapters.find(chapter => chapter.chapter_id === chapters[0].chapter_id) ?? mapAfter.chapters[0]
    const bodyAfter = await bodyOf(after.chapter_id)
    check('重解析后 source_version 与正文一致', after.source_version === sha256(bodyAfter), after.source_version)
    check('重解析后页映射仍能还原正文', (after.page_text_map ?? []).map(segment => bodyAfter.slice(segment.start, segment.end)).join('\n\n') === bodyAfter)
  } finally {
    index.close?.()
    await fs.rm(root, { recursive: true, force: true }).catch(() => {})
  }
}

await main()
  .catch(error => check('import-version suite completed', false, String(error?.stack ?? error).slice(0, 800)))
  .finally(() => {
    const failed = results.filter(entry => !entry.ok)
    console.log(`\nIMPORT-VERSION ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
    if (failed.length > 0) process.exitCode = 1
  })
