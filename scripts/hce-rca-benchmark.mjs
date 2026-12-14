/**
 * Run the deterministic RCA benchmark and write the Phase 2 report.
 *
 *   node scripts/hce-rca-benchmark.mjs
 *
 * This benchmark measures the normalization/validation pipeline, not an LLM's
 * extraction accuracy. The report states that limitation explicitly.
 */

import fs from 'node:fs/promises'
import path from 'node:path'

import { createRcaFixture } from '../test/fixtures/rca-fixture.mjs'
import { rcaSnippetKey } from '../lib/hce/rca/context-builder.js'
import { benchmarkCases } from '../test/fixtures/rca/benchmark-cases.mjs'
import { runBenchmark } from '../test/fixtures/rca/benchmark-runner.mjs'

const ROOT = path.resolve(import.meta.dirname, '..')
const fixture = await createRcaFixture()
try {
  const cardKey = rcaSnippetKey({ ref_type: 'knowledge_card', ref_id: fixture.cardId })
  const cases = benchmarkCases({ concepts: fixture.concepts, cardKey, lensId: fixture.lens.object_id })
  const benchmark = await runBenchmark(fixture, cases)
  const report = {
    generated_at: new Date().toISOString(),
    kind: 'deterministic-pipeline-benchmark',
    note: benchmark.note,
    metrics: {
      total: benchmark.total,
      family_count: benchmark.family_count,
      families_covered: benchmark.families_covered,
      type_accuracy: benchmark.type_accuracy,
      family_accuracy: benchmark.family_accuracy,
      direction_accuracy: benchmark.direction_accuracy,
      status_accuracy: benchmark.status_accuracy,
      publish_precision: benchmark.publish_precision,
      publish_recall: benchmark.publish_recall,
      auto_publish_false_positives: benchmark.auto_publish_false_positives,
      blocked_correct: benchmark.blocked_correct,
      blocked_expected: benchmark.blocked_expected,
    },
    results: benchmark.results,
    limits: [
      '候选由人工编写的 case 提供，不是线上模型输出；本报告不声明 LLM 抽取准确率。',
      'publish_ready 只表示门禁就绪度；dry-run 不持久化 Claim，因此未做真实自动发布。',
      '未由外部学科审阅者复核 gold label；正式发布前仍需人工标注基准与模型回归。',
    ],
  }
  const outDir = path.join(ROOT, 'reports', 'hce')
  await fs.mkdir(outDir, { recursive: true })
  await fs.writeFile(path.join(outDir, 'phase2-benchmark.json'), `${JSON.stringify(report, null, 2)}\n`)

  const failed = benchmark.results.filter(entry => !entry.type_correct || !entry.family_correct || !entry.direction_correct || !entry.status_correct)
  const lines = [
    '# HCE Phase 2 RCA 基准报告',
    '',
    `- 生成时间：${report.generated_at}`,
    '- 类型：确定性管线基准（fake model / authored cases）',
    `- 样例数：${benchmark.total}`,
    `- 覆盖关系族：${benchmark.families_covered.join('、')}`,
    '',
    '## 指标',
    '',
    '| 指标 | 结果 | 任务书目标 |',
    '|---|---:|---:|',
    `| Relation type 准确率 | ${benchmark.type_accuracy} | —（family 单列） |`,
    `| Family 分类准确率 | ${benchmark.family_accuracy} | ≥ 0.85 |`,
    `| 方向准确率 | ${benchmark.direction_accuracy} | ≥ 0.95 |`,
    `| 状态分类准确率 | ${benchmark.status_accuracy} | — |`,
    `| 自动发布门禁精确率 | ${benchmark.publish_precision} | ≥ 0.90 |`,
    `| 自动发布门禁召回率 | ${benchmark.publish_recall} | — |`,
    `| 期望拦截用例 | ${benchmark.blocked_correct}/${benchmark.blocked_expected} | 全部拦截 |`,
    `| 误放行（invalid → publish ready） | ${benchmark.auto_publish_false_positives.length} | 0 |`,
    '',
    '## 失败样例',
    '',
    failed.length === 0 ? '无。' : failed.map(entry => `- ${entry.id}：期望 ${JSON.stringify(entry.expected)}；实际 ${JSON.stringify(entry.predicted)}`).join('\n'),
    '',
    '## 限制（必须与指标一起读）',
    '',
    ...report.limits.map(item => `- ${item}`),
    '',
    '## 逐例结果',
    '',
    '| case | 期望状态 | 实际状态 | 期望类型 | 实际类型 | 方向 | 发布就绪 |',
    '|---|---|---|---|---|---|---|',
    ...benchmark.results.map(entry => `| ${entry.id} | ${entry.expected.status} | ${entry.predicted.status} | ${entry.expected.type ?? '—'} | ${entry.predicted.type ?? '—'} | ${entry.direction_correct ? '✓' : '✗'} | ${entry.predicted.publish_ready ? 'yes' : 'no'} |`),
    '',
  ]
  await fs.writeFile(path.join(outDir, 'phase2-benchmark-report.md'), `${lines.join('\n')}\n`)
  console.log(`benchmark: ${benchmark.total} cases, type=${benchmark.type_accuracy}, family=${benchmark.family_accuracy}, direction=${benchmark.direction_accuracy}, status=${benchmark.status_accuracy}, publish_precision=${benchmark.publish_precision}`)
  console.log(`report: ${path.join(outDir, 'phase2-benchmark-report.md')}`)
} finally {
  await fixture.close()
}
