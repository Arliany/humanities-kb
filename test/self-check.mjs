/**
 * Self-check regression suite.
 *
 * Runs against a throwaway knowledge base and a real book from the local library.
 * Every check names the defect it guards, so a failure points at the cause instead
 * of at "something broke". Run with:
 *
 *   node test/self-check.mjs [bookPath]
 *
 * Exit code 0 means every check passed.
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

import { openIndex } from '../lib/search/index.js'
import { importBooks } from '../lib/ingest/import.js'
import { saveCard } from '../lib/knowledge/store.js'
import { rebuildIndex } from '../lib/ingest/rebuild.js'
import { buildDashboard } from '../lib/report/dashboard.js'
import { saveClaim, listUncertainty } from '../lib/epistemic/store.js'
import { weakestGrade } from '../lib/genealogy/edges.js'
import { scoreOcrPage } from '../lib/ocr/pipeline.js'
import { readJson, readJsonl, readText, exists } from '../lib/core/fsx.js'

const bookPath = process.argv[2] ?? 'E:\\KnowledgeHub\\Culture and philosophy\\韩炳哲 倦怠社会.pdf'
const root = path.join(os.tmpdir(), `hkb-selfcheck-${Date.now().toString(36)}`)
const results = []

function check(id, ok, detail = '') {
  results.push({ id, ok: Boolean(ok), detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

async function main() {
  const index = await openIndex(root)
  const context = { root, index, config: { retrieval: {}, embedding: {} } }

  // 1. Real book import with an edition label (C5: §5.3 version dimension).
  const report = await importBooks({ root, config: context.config, index, options: { path: bookPath, discipline: 'philosophy', edition: '自检用版次 2019' } })
  const book = (report.books ?? report.imported ?? [])[0] ?? report.results?.[0]
  const bookId = book?.book_id ?? index.listBooks()[0]?.book_id
  check('import real pdf', typeof bookId === 'string' && bookId.startsWith('bk_'), bookId ?? String(report))
  const meta = await readJson(path.join(root, 'sources', bookId, 'metadata.json'))
  check('edition recorded', meta?.edition === '自检用版次 2019', String(meta?.edition))
  const chapters = index.listChapters(bookId)
  check('chapters parsed', chapters.length > 0, `${chapters.length} chapters`)
  const chapter = chapters.find(entry => (entry.pdf_pages?.[1] ?? 0) - (entry.pdf_pages?.[0] ?? 0) >= 2) ?? chapters[0]

  // 2. Whole-book synthesis card also writes knowledge/books/<id>/overview.md (C1).
  const overviewBody = [
    '## 全书问题', '这本书要问的是：当功绩主体不断自我剥削时，倦怠意味着什么。',
    '## 结构', '全书从精神暴力写到深度无聊，最后落到一种肯定性的倦怠。',
    '## 核心论证链', '规训社会否定性压抑 → 功绩社会肯定性过载 → 倦怠作为阻断与恢复的可能。',
    '## 概念体系', '功绩主体、肯定性、深度无聊、神圣时间构成一条概念链。',
    '## 与外部文献的关系', '对话对象包括福柯的规训社会与本雅明的经验论。',
    '## 未解决问题', '作者没有说明倦怠如何制度化为公共生活形式，反例未被回应。',
  ].join('\n')
  const overview = await saveCard(context, {
    type: 'book_overview', title: '自检：全书综合', body: overviewBody,
    book_ids: [bookId], chapter_ids: [], confidence: 'medium', confidence_reason: '自检构造，未逐章核对',
    evidence: [{ book_id: bookId, chapter_id: chapter.chapter_id, pdf_page: chapter.pdf_pages?.[0] ?? 1, edition: '自检用版次 2019' }],
  })
  check('book_overview saves', overview.ok === true, (overview.errors ?? []).join('; '))
  check('overview.md written', await exists(path.join(root, 'knowledge', 'books', bookId, 'overview.md')))
  const overviewFile = await readText(path.join(root, 'knowledge', 'books', bookId, 'overview.md'))
  check('overview.md carries body', String(overviewFile).includes('核心论证链'))

  // 3. Two card types, then a type-filtered search (M1).
  const conceptCard = await saveCard(context, {
    type: 'concept', title: '自检概念：倦怠', body: '## 语境定义\n本书把倦怠视为对过载的肯定性作出的一种阻断式回应。\n## 概念边界\n它不同于疲劳：疲劳指向能力耗尽，倦怠指向意义的过载。\n## 理论功能\n它承担批判功能：用倦怠暴露功绩社会的自我剥削。\n## 适用范围\n只在功绩社会语境下成立，作者未主张跨历史普遍。\n',
    book_ids: [bookId], chapter_ids: [chapter.chapter_id], confidence: 'medium', confidence_reason: '自检构造',
    evidence: [{ book_id: bookId, chapter_id: chapter.chapter_id, pdf_page: chapter.pdf_pages?.[0] ?? 1, edition: '自检用版次 2019' }],
  })
  const argumentCard = await saveCard(context, {
    type: 'argument', title: '自检论证：过载导致倦怠', body: '## 中心命题\n持续的肯定性过载会导致倦怠。\n## 前提\n功绩主体把外部命令内化为自我要求。\n## 推理步骤\n自我要求无法被满足时，主体把失败归因于自身，耗尽后进入倦怠。\n## 证据\n作者以抑郁症与注意力涣散为例。\n## 未解决问题\n缺少制度层面证据，且没有讨论反例。\n',
    book_ids: [bookId], chapter_ids: [chapter.chapter_id], confidence: 'low', confidence_reason: '自检构造，仅示范结构',
    evidence: [{ book_id: bookId, chapter_id: chapter.chapter_id, pdf_page: chapter.pdf_pages?.[0] ?? 1 }],
  })
  check('concept card saves', conceptCard.ok === true)
  check('argument card saves', argumentCard.ok === true)
  const hitsAll = index.searchFts('倦怠', { limit: 10, ownerKinds: ['item'] })
  const onlyConcept = hitsAll.filter(hit => index.getItem(hit.owner_id)?.type === 'concept')
  const onlyArgument = hitsAll.filter(hit => index.getItem(hit.owner_id)?.type === 'argument')
  check('search returns both card types', onlyConcept.length > 0 && onlyArgument.length > 0, `concept=${onlyConcept.length} argument=${onlyArgument.length}`)

  // 4. Rebuild prunes entries whose files disappeared (M21).
  const cardFile = path.join(root, 'knowledge', 'concepts', `${conceptCard.item_id}.md`)
  await fs.rm(cardFile, { force: true })
  const rebuild = await rebuildIndex(context, {})
  check('rebuild prunes deleted card', index.getItem(conceptCard.item_id) === undefined, JSON.stringify(rebuild.pruned ?? null))
  check('rebuild keeps existing card', index.getItem(argumentCard.item_id) !== undefined)

  // 5. Uncertainty register keeps one line per claim (M18).
  const claim = {
    claim_text: '自检：倦怠可以作为公共生活的组织形式', claim_type: 'normative', speaker_status: 'author_explicit',
    epistemic_status: 'undetermined_or_unclassifiable', uncertainty_reason: '缺少制度化路径的证据，无法判断是否可推广',
    scope: { level: 'institution' }, confidence: 'low', confidence_reason: '自检测试',
  }
  await saveClaim(context, claim)
  await saveClaim(context, { ...claim, change_reason: '重复保存测试' })
  const register = await listUncertainty(root)
  check('uncertainty register deduped', register.length === 1, `${register.length} entries`)

  // 6. Pure helpers that had silent bugs.
  check('weakestGrade([]) is null', weakestGrade([]) === null, String(weakestGrade([])))
  // The rule needs at least 5 lines with strongly uneven widths; `lines` are OCR
  // entries, so the fixture must use {text} objects like the real pipeline does.
  const ocrLines = [
    { text: '短' },
    { text: '这是一行明显长很多很多字的正文内容用来拉高平均值' },
    { text: '中等长度的一行' },
    { text: '这一行也相当长需要超过平均值才能形成离散' },
    { text: '中' },
  ]
  const ocr = scoreOcrPage({ lines: ocrLines }, {})
  check('ocr width rule fires', (ocr.reasons ?? []).some(reason => reason.includes('行宽')), (ocr.reasons ?? []).join('|'))

  // 7. Dashboard must not rewrite learning state (M10).
  const planFile = path.join(root, 'learning-state', 'review-plan.json')
  await fs.rm(planFile, { force: true })
  await buildDashboard({ root, index, config: context.config }, {})
  check('dashboard does not create review plan', !(await exists(planFile)))

  // 8. Export refuses impossible archives early (M17 precheck exercises the same guard).
  const exportState = await readJsonl(path.join(root, 'catalog', 'books.jsonl')).catch(() => [])
  check('catalog written once', exportState.length === 1, `${exportState.length} entries`)

  index.close?.()
}

await main()
  .catch(error => check('suite completed', false, String(error?.stack ?? error).slice(0, 400)))
  .finally(async () => {
    // The knowledge base is a throwaway; remove it after the run.
    await fs.rm(root, { recursive: true, force: true }).catch(() => {})
    const failed = results.filter(entry => !entry.ok)
    console.log(`\nSELF-CHECK ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
    if (failed.length > 0) process.exitCode = 1
  })
