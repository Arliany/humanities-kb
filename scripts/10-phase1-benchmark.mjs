/**
 * Phase 1 A/B benchmark: baseline (backup copy) vs optimized (current tree).
 *
 * Same chapters, same protocol, same fake provider with a fixed 120 ms latency, same
 * embedding-disabled config. It measures orchestration overhead and the effect of the
 * bounded worker pool — NOT real model latency. Token counts are null (the fake
 * provider returns none) and are reported as "provider did not return".
 */
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { fileURLToPath } from 'node:url'

// This script lives in <plugin>/scripts, so the workspace root is two levels up.
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const NEW_DIR = path.resolve(SCRIPT_DIR, '..')
const WS = path.resolve(NEW_DIR, '..')
// Baseline = the pre-Phase-1 backup taken before any edit. Override for another copy:
//   HKB_PHASE1_BASELINE=C:\path\to\humanities-kb-backup node scripts/10-phase1-benchmark.mjs
const OLD_DIR = process.env.HKB_PHASE1_BASELINE ?? path.join(WS, 'backups', 'phase1-baseline-20261127-1625')
const OUT_DIR = path.join(NEW_DIR, 'reports', 'performance')
const UNITS = 60
const LATENCY_MS = 120

const NOTE = {
  '核心问题': '本章讨论学习引擎的吞吐、去重与写入边界。',
  '本章功能': '为基准测试提供完整章节笔记，确保通过最小小节门槛。',
  '关键论点': '并行只发生在模型推理；知识库写入必须经由单一通道。',
  '概念与用法': '此处的「吞吐」指每分钟可靠完成的阅读单元数。',
  '与前后的关系': '承接上一章的调度设计，并引出下一章的恢复协议。',
  '待复核': '基准测试使用假模型，所有结论仅用于机制验证。',
}
const CONCEPT = {
  title: '学习吞吐',
  '语境定义': '单位时间内可靠完成的阅读单元数，不含重复请求与被丢弃的结果，也不含被质量规则拒绝的草稿。',
  '概念边界': '只统计进入知识库且章节状态推进的单元，失败与跳过不计入分子；同一章节重复推理也不算新单元。',
  '理论功能': '把调度、重试、写入和向量化的开销统一折算成可比较的口径，用于判断瓶颈在推理还是在落盘。',
  '适用范围': '仅适用于同一书目、同一协议、同一模型与同一质量规则下的对照；跨模型对照只能看每章耗时分布。',
}

const chapters = Array.from({ length: UNITS }, (_, index) => ({
  chapter_id: `bk_bench_ch${String(index + 1).padStart(4, '0')}`,
  ordinal: index + 1,
  title: `基准第 ${index + 1} 章`,
  level: 1,
  parent_id: null,
  pdf_pages: [index * 3 + 1, index * 3 + 3],
  printed_pages: [null, null],
  status: 'pending',
}))

function makeChat(counter) {
  return async () => {
    counter.calls += 1
    await new Promise(resolve => setTimeout(resolve, LATENCY_MS))
    return JSON.stringify({
      chapter_note: NOTE,
      concepts: [CONCEPT],
      evidence: [
        { pdf_page: 1, anchor_snippet: '并行只发生在模型推理' },
        { pdf_page: 2, anchor_snippet: '知识库写入必须经由单一通道' },
      ],
      confidence: 'low',
      confidence_reason: '基准假模型',
    })
  }
}

async function loadArm(dir) {
  const url = rel => pathToFileURL(path.join(dir, rel)).href
  const [{ openIndex }, { rebuildIndex }, { ensureKb, normalizeConfig }, { layout }, fsx, runner, store] = await Promise.all([
    import(url('lib/search/index.js')),
    import(url('lib/ingest/rebuild.js')),
    import(url('lib/core/config.js')),
    import(url('lib/core/paths.js')),
    import(url('lib/core/fsx.js')),
    import(url('lib/learn/job-runner.js')),
    import(url('lib/learn/job-store.js')),
  ])
  return { openIndex, rebuildIndex, ensureKb, normalizeConfig, layout, fsx, runner, store }
}

async function seedArm(arm, root, counter) {
  await arm.ensureKb(root)
  await arm.fsx.writeJson(arm.layout(root).metadata('bk_bench'), {
    book_id: 'bk_bench', title: '基准测试书', primary_discipline: 'philosophy', file: { source_path: 'C:/nope.pdf' },
  })
  await arm.fsx.writeJson(arm.layout(root).chapterMap('bk_bench'), { book_id: 'bk_bench', chapters })
  await arm.fsx.ensureDir(path.join(arm.layout(root).sourceDir('bk_bench'), 'text'))
  for (const chapter of chapters) {
    await fs.writeFile(
      path.join(arm.layout(root).sourceDir('bk_bench'), 'text', `${chapter.chapter_id}.txt`),
      `${chapter.title}正文：` + '并行只发生在模型推理，知识库写入必须经由单一通道，恢复只能提交暂存结果。'.repeat(30),
      'utf8',
    )
  }
  const config = arm.normalizeConfig({})
  config.embedding = { ...config.embedding, model: '' }
  const index = await arm.openIndex(root)
  await arm.rebuildIndex({ root, index, config }, { embed: false })
  return { index, config }
}

async function measure(name, arm, dir) {
  const root = path.join(os.tmpdir(), `hkb-bench-${name}-${Date.now().toString(36)}`)
  await fs.rm(root, { recursive: true, force: true })
  const counter = { calls: 0 }
  const { index, config } = await seedArm(arm, root, counter)
  const started = Date.now()
  // `count` is capped at 20 per job (existing API contract), so run three jobs of 20
  // to reach 60 units. The cap is not the worker limit.
  let done = 0
  let failed = 0
  for (let round = 0; round < Math.ceil(UNITS / 20); round += 1) {
    const submitted = await arm.runner.submitAutoLearn(
      { root, index, config, chat: makeChat(counter), modelLabel: 'bench:fake' },
      { count: 20, ocr: false, maxWorkers: 4 },
    )
    const waited = await arm.store.waitForJob(root, submitted.job_id, { timeoutMs: 20 * 60 * 1000, pollMs: 200 })
    done += waited.job?.done ?? 0
    failed += waited.job?.failed ?? 0
  }
  const wallMs = Date.now() - started
  const cards = index.listItems({})
  const analyzed = index.listChapters('bk_bench').filter(chapter => chapter.status === 'analyzed').length
  const needsReview = cards.filter(card => card.review_status === 'needs_review').length
  const evidence = cards.reduce((sum, card) => sum + (card.evidence ?? []).length, 0)
  index.close?.()
  await fs.rm(root, { recursive: true, force: true }).catch(() => {})
  return {
    arm: name,
    units: UNITS,
    wall_ms: wallMs,
    chapters_per_minute: Number((UNITS / (wallMs / 60000)).toFixed(2)),
    model_calls: counter.calls,
    duplicate_model_calls: Math.max(0, counter.calls - UNITS),
    done,
    failed,
    analyzed,
    cards: cards.length,
    needs_review: needsReview,
    evidence,
    max_workers: name === 'optimized' ? 4 : null,
    input_tokens: null,
    output_tokens: null,
  }
}

const oldArm = await loadArm(OLD_DIR)
const newArm = await loadArm(NEW_DIR)
console.log('baseline:', OLD_DIR)
const before = await measure('baseline', oldArm, OLD_DIR)
console.log('baseline done:', JSON.stringify(before))
const after = await measure('optimized', newArm, NEW_DIR)
console.log('optimized done:', JSON.stringify(after))

const speedup = Number((before.wall_ms / after.wall_ms).toFixed(2))
const gainPct = Number((((before.wall_ms - after.wall_ms) / before.wall_ms) * 100).toFixed(1))
const report = {
  schema_version: 1,
  generated_at: new Date().toISOString(),
  condition: {
    units: UNITS,
    provider: 'fake fixed-latency chat (not a real model)',
    latency_ms: LATENCY_MS,
    embedding: 'disabled (model empty)',
    protocol: 'philosophy template',
    chapters: 'identical fixture for both arms',
    note: 'token counts are null: the fake provider returns no usage; no estimates are made',
  },
  baseline: before,
  optimized: after,
  delta: { wall_speedup: speedup, wall_reduction_pct: gainPct, cards_equal: before.cards === after.cards, evidence_equal: before.evidence === after.evidence },
}

await fs.mkdir(OUT_DIR, { recursive: true })
await fs.writeFile(path.join(OUT_DIR, 'phase1-ab-benchmark.json'), JSON.stringify(report, null, 2), 'utf8')
const md = [
  '# Phase 1 A/B benchmark (learning engine)',
  '',
  `Generated: ${report.generated_at}`,
  '',
  '> Provider: fake fixed-latency chat (120 ms/chapter). This is an orchestration benchmark, not real model throughput. Token counts: the fake provider returns none, so they are "not returned", never estimated.',
  '',
  '| Metric | Baseline | Optimized | Change |',
  '|---|---:|---:|---:|',
  `| Units | ${before.units} | ${after.units} | — |`,
  `| Wall clock (ms) | ${before.wall_ms} | ${after.wall_ms} | ${speedup}× (${gainPct}% less) |`,
  `| Chapters / minute | ${before.chapters_per_minute} | ${after.chapters_per_minute} | +${(after.chapters_per_minute - before.chapters_per_minute).toFixed(2)} |`,
  `| Max workers | 1 (sequential) | ${after.max_workers ?? 4} | — |`,
  `| Model calls | ${before.model_calls} | ${after.model_calls} | — |`,
  `| Duplicate model calls | ${before.duplicate_model_calls} | ${after.duplicate_model_calls} | — |`,
  `| Analyzed chapters | ${before.analyzed} | ${after.analyzed} | — |`,
  `| Cards | ${before.cards} | ${after.cards} | — |`,
  `| Cards needing review | ${before.needs_review} | ${after.needs_review} | — |`,
  `| Evidence entries | ${before.evidence} | ${after.evidence} | — |`,
  `| Input tokens | not returned | not returned | — |`,
  `| Output tokens | not returned | not returned | — |`,
  '',
  `Quality parity: cards ${report.delta.cards_equal ? 'equal' : 'DIFFERENT'}, evidence ${report.delta.evidence_equal ? 'equal' : 'DIFFERENT'}.`,
  '',
].join('\n')
await fs.writeFile(path.join(OUT_DIR, 'phase1-ab-benchmark.md'), md, 'utf8')
console.log(md)
