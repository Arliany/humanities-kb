// Read-only preview of turning historical "invalid chapters" into page-level noise.
//
// The spec forbids bulk-migrating `unparsable` / `skipped` / `< 200 字` chapters into
// the noise recycle bin. This script *measures* what a migration would touch, on a
// COPY of a knowledge base, and writes the preview report. It never writes to the
// source knowledge base and never changes a classification.
//
//   node scripts/12-noise-migration-preview.mjs [--kb <path>]
//
// Default source: ../humanities-kb-data (a small real sample library, safe to copy).

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { normalizeConfig } from '../lib/core/config.js'
import { layout } from '../lib/core/paths.js'
import { readJson } from '../lib/core/fsx.js'
import { openIndex } from '../lib/search/index.js'
import { classifyChapter } from '../lib/learning/state.js'
import { readPageStates, pageIdOf, writePageStates } from '../lib/pages/state.js'
import { sweepBook } from '../lib/pages/sweep.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const pluginRoot = path.resolve(here, '..')

function argOf(name, fallback) {
  const at = process.argv.indexOf(`--${name}`)
  return at >= 0 && process.argv[at + 1] !== undefined ? process.argv[at + 1] : fallback
}

const source = path.resolve(argOf('kb', path.join(pluginRoot, '..', 'humanities-kb-data')))
const work = path.join(os.tmpdir(), `hkb-noise-preview-${Date.now().toString(36)}`)

async function main() {
  await fs.cp(source, work, { recursive: true, dereference: false })
  const config = normalizeConfig({})
  config.embedding = { ...config.embedding, model: '' }
  const index = await openIndex(work)
  try {
    const books = []
    let totalPages = 0
    let textlessPages = 0
    let chapters = 0
    let historicalInvalid = 0
    let withPageMap = 0
    let withOcrArtifacts = 0
    let pageStateRecords = 0
    let ruleConfirmed = 0
    let ruleCandidates = 0
    let affectedChapters = 0
    const samples = []
    for (const book of index.listBooks()) {
      const meta = await readJson(layout(work).metadata(book.book_id)).catch(() => undefined)
      if (meta === undefined) continue
      const pages = Number.isSafeInteger(meta.parse?.pages) ? meta.parse.pages : 0
      const empty = Array.isArray(meta.parse?.ocr_pages) ? meta.parse.ocr_pages.length : 0
      totalPages += pages
      textlessPages += empty
      const bookChapters = index.listChapters(book.book_id)
      chapters += bookChapters.length
      const invalid = bookChapters.filter(chapter => classifyChapter(chapter).learnable !== true)
      historicalInvalid += invalid.length
      for (const chapter of bookChapters) {
        if (Array.isArray(chapter.pdf_pages)) withPageMap += 1
        if (chapter.text_source === 'ocr' || chapter.ocr !== undefined) withOcrArtifacts += 1
      }
      const states = await readPageStates(work, book.book_id)
      pageStateRecords += states.size
      // Dry-run the rules: what a *user-triggered* sweep could propose today.
      const dry = await sweepBook({ root: work, book: meta }, { dryRun: true })
      ruleConfirmed += dry.confirmed
      ruleCandidates += dry.candidates
      for (const entry of dry.pages ?? []) {
        const chapter = bookChapters.find(candidate => {
          const range = candidate.pdf_pages
          return Array.isArray(range) && entry.pdf_page >= range[0] && entry.pdf_page <= (Number.isSafeInteger(range[1]) ? range[1] : range[0])
        })
        if (chapter !== undefined) affectedChapters += 1
        if (samples.length < 12) samples.push({ book: book.title ?? book.book_id, page: entry.pdf_page, classification: entry.classification })
      }
      books.push({ book_id: book.book_id, title: book.title, pages, textless_pages: empty, chapters: bookChapters.length, historical_invalid_chapters: invalid.length, page_states: states.size, rule_candidates: dry.candidates, rule_confirmed: dry.confirmed })
    }

    const severity = (historicalInvalid > 0 ? '注意：' : '') + `历史无效章节 ${historicalInvalid} 个，默认迁移数 0。`
    const lines = []
    lines.push('# 噪音页面迁移预览（只读）')
    lines.push('')
    lines.push(`- 生成时间：${new Date().toISOString()}`)
    lines.push(`- 数据来源：\`${source}\` 的**副本**（原知识库未被读写）`)
    lines.push(`- 候选总数（规则可提议）：${ruleCandidates + ruleConfirmed}`)
    lines.push(`- 可明确确认数（规则强证据）：${ruleConfirmed}`)
    lines.push(`- 不确定数（仅候选，需人工确认）：${ruleCandidates}`)
    lines.push(`- OCR 失败/低质量页：见各书页级状态；本次预览未把 OCR 问题当作噪音`)
    lines.push(`- 无页级定位的章节：${chapters - withPageMap}（这些章节不会自动迁移任何页面）`)
    lines.push(`- 将影响的章节数：${affectedChapters}`)
    lines.push(`- 历史无效章节（unparsable / 无正文 / 书框标题）：${historicalInvalid}`)
    lines.push(`- 现有页级状态记录：${pageStateRecords}`)
    lines.push('')
    lines.push('## 结论')
    lines.push('')
    lines.push(`- ${severity}`)
    lines.push('- 一次规则扫描最多产出**候选**；`noise_confirmed` 需要用户确认或强证据（见 lib/pages/rules.js）。')
    lines.push('- 未做任何写入：本报告由 `scripts/12-noise-migration-preview.mjs` 在临时副本上计算。')
    lines.push('- 迁移幂等、可回滚：分类记录写在 `sources/<book>/page-state/classification.jsonl`，审计写在 `audit.jsonl`；恢复只改分类字段。')
    lines.push('')
    lines.push('## 逐书明细')
    lines.push('')
    lines.push('| 书籍 | 页数 | 无文字层页 | 章节 | 历史无效章节 | 页级状态 | 规则候选 | 规则确认 |')
    lines.push('|---|---:|---:|---:|---:|---:|---:|---:|')
    for (const book of books) {
      lines.push(`| ${book.title ?? book.book_id} | ${book.pages} | ${book.textless_pages} | ${book.chapters} | ${book.historical_invalid_chapters} | ${book.page_states} | ${book.rule_candidates} | ${book.rule_confirmed} |`)
    }
    lines.push('')
    if (samples.length > 0) {
      lines.push('## 规则会提议的页面（样例，最多 12 条）')
      lines.push('')
      for (const sample of samples) lines.push(`- 《${sample.book}》第 ${sample.page} 页 → ${sample.classification}`)
      lines.push('')
    }
    lines.push('## 迁移步骤（默认不执行）')
    lines.push('')
    lines.push('1. 在面板「噪音页面回收站」点「识别书籍框架页（本地规则）」——只产生候选/确认，不改原文。')
    lines.push('2. 逐条查看理由、来源与置信度；把候选确认为噪音（或标为可学习）。')
    lines.push('3. 需要回退时点「恢复」：只恢复分类字段，OCR/学习/索引状态保持不动。')
    lines.push('4. 原始 PDF、OCR 工件与章节原文永不删除。')
    lines.push('')
    const out = path.join(pluginRoot, 'reports', 'noise-page-migration-preview.md')
    await fs.mkdir(path.dirname(out), { recursive: true })
    await fs.writeFile(out, lines.join('\n'), 'utf8')
    console.log(lines.join('\n'))
    console.log(`\nwrote ${out}`)
  } finally {
    index.close?.()
    await fs.rm(work, { recursive: true, force: true }).catch(() => {})
  }
}

main().catch(error => {
  console.error('PREVIEW FAILED:', error?.stack ?? error)
  process.exitCode = 1
})
