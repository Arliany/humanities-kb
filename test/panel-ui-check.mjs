/**
 * Panel contract checks for the four display fixes.
 *
 * Each check names the defect it guards:
 *  1. 「未学章节」must not swallow 「无效章节」(cover / copyright / blank / rule-skipped).
 *  2. The card editor must open as a modal, not as a panel buried in the page flow.
 *  3. 知识库内容与纠错 / 认识论主张 / 书籍与进度 paginate at 12 rows per page.
 *  4. A book's 完成度 must follow chapter states instead of staying at 0%.
 *
 *   node test/panel-ui-check.mjs
 */

import http from 'node:http'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

import { openIndex } from '../lib/search/index.js'
import { pickPendingChapters } from '../lib/learn/worker.js'
import { startPanelServer } from '../panel/server.mjs'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

async function freePort() {
  const server = http.createServer()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  await new Promise(resolve => server.close(resolve))
  return port
}

const BOOK = 'bk_ui'
const CHAPTERS = [
  // Cover page: no body text, never learnable, must never be counted as 未学.
  { chapter_id: 'bk_ui_ch1', ordinal: 1, title: '封面', status: 'pending', text_chars: 40, pdf_pages: [1, 1] },
  // Analysed: credit 0.75 toward completion.
  { chapter_id: 'bk_ui_ch2', ordinal: 2, title: '第一章 知识边界', status: 'analyzed', text_chars: 5200, pdf_pages: [2, 10] },
  // Still untouched but learnable: this is a real 未学 chapter.
  { chapter_id: 'bk_ui_ch3', ordinal: 3, title: '第二章 分类', status: 'pending', text_chars: 4300, pdf_pages: [11, 20] },
  // Unparsable: reported as 无效, never as 未学.
  { chapter_id: 'bk_ui_ch4', ordinal: 4, title: '第三章 断裂', status: 'unparsable', text_chars: 0, pdf_pages: [21, 22] },
]

async function seed(root) {
  const index = await openIndex(root)
  try {
    index.upsertBook({ book_id: BOOK, title: 'UI 校验书', primary_discipline: 'philosophy' })
    for (const chapter of CHAPTERS) index.upsertChapter(BOOK, chapter)
  } finally {
    index.close?.()
  }
}

async function main() {
  const root = path.join(os.tmpdir(), `hkb-panel-ui-${Date.now().toString(36)}`)
  await fs.rm(root, { recursive: true, force: true })
  await seed(root)
  const port = await freePort()
  const started = await startPanelServer({ kb: root, port, skipProcessLock: true })
  const base = `http://127.0.0.1:${started.server.address().port}`
  try {
    // ---- 1. Invalid chapters are separated from unlearned ones -------------
    const status = await fetch(`${base}/api/status`).then(response => response.json())
    const counts = status.counts ?? {}
    check('cover + unparsable chapters count as invalid', counts.invalid === 2, JSON.stringify(counts))
    check('only the learnable untouched chapter counts as pending', counts.pending === 1, JSON.stringify(counts))
    check('learned chapters are counted apart from pending', counts.learned === 1, JSON.stringify(counts))
    check('total chapters stay the sum of every state', counts.chapters === 4, JSON.stringify(counts))

    const book = (status.books ?? [])[0] ?? {}
    check('book exposes invalid / learnable / pending / learned', book.invalid === 2 && book.learnable === 2 && book.pending === 1 && book.learned === 1, JSON.stringify(book))

    // ---- 4. Completion follows chapter states ------------------------------
    check('completion is not stuck at 0 (0.75 credit over 2 learnable chapters)', book.completion === 38, String(book.completion))
    const index = await openIndex(root)
    try {
      index.setChapterStatus(BOOK, 'bk_ui_ch3', 'analyzed')
    } finally {
      index.close?.()
    }
    const after = await fetch(`${base}/api/status`).then(response => response.json())
    const afterBook = (after.books ?? [])[0] ?? {}
    check('completion moves when a chapter is learned', afterBook.completion === 75, String(afterBook.completion))
    check('pending drops as chapters are learned', after.counts.pending === 0 && after.counts.learned === 2, JSON.stringify(after.counts))

    // ---- Learning queue agrees with the 未学 count -------------------------
    const index2 = await openIndex(root)
    try {
      index2.setChapterStatus(BOOK, 'bk_ui_ch3', 'pending')
      const picked = pickPendingChapters(index2, 5)
      const ids = picked.map(entry => entry.chapter.chapter_id)
      check('the learning queue never picks an invalid chapter', ids.join(',') === 'bk_ui_ch3', ids.join(','))
    } finally {
      index2.close?.()
    }

    // ---- 2 + 3. The page itself ------------------------------------------
    const html = await fetch(`${base}/`).then(response => response.text())
    // The page is one HTML template with a ~60 KB inline script. One raw newline
    // inside a quoted literal is a SyntaxError that no markup assertion catches:
    // the browser then executes nothing and every section keeps its "—" skeleton.
    // Compile it the way the browser will, so that class of defect fails here.
    const inlineScript = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(match => match[1]).sort((a, b) => b.length - a.length)[0] ?? ''
    let scriptError = null
    try { new Function(inlineScript) } catch (error) { scriptError = error }
    check('panel inline script compiles (a SyntaxError would blank every section)', inlineScript.length > 10000 && scriptError === null, scriptError === null ? `${inlineScript.length} chars` : String(scriptError?.message ?? scriptError))
    check('stats separate 未学章节 from 无效章节', html.includes('未学章节') && html.includes('无效章节') && !html.includes('待学章节'))
    check('card editor is a dialog, not an inline panel', html.includes('id="editor"') && html.includes('role="dialog"') && html.includes('aria-modal'), 'editor markup')
    check('editor dialog can be dismissed', html.includes('id="edClose"'), 'close button')
    check('knowledge-card table has a pager', html.includes('data-pager="cards"'), 'cards pager')
    check('claims table has a pager', html.includes('data-pager="claims"'), 'claims pager')
    check('books table has a pager', html.includes('data-pager="books"'), 'books pager')
    check('pagination shows 12 rows per page', /PAGE_SIZE\s*=\s*12/.test(html), 'page size')
  } finally {
    await new Promise(resolve => started.server.close(resolve))
    await fs.rm(root, { recursive: true, force: true }).catch(() => {})
  }
}

await main()
  .catch(error => check('panel ui suite completed', false, String(error?.stack ?? error).slice(0, 500)))
  .finally(() => {
    const failed = results.filter(entry => !entry.ok)
    console.log(`\nPANEL-UI ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
    if (failed.length > 0) process.exitCode = 1
  })
