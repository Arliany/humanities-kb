/**
 * Run the deterministic ETSD detector benchmark and write Phase 3 reports.
 *
 *   node scripts/hce-etsd-benchmark.mjs
 */

import fs from 'node:fs/promises'
import path from 'node:path'

import { runEtsdBenchmark } from '../test/fixtures/etsd/benchmark-runner.mjs'

const ROOT = path.resolve(import.meta.dirname, '..')
const benchmark = runEtsdBenchmark()
const report = {
  generated_at: new Date().toISOString(),
  kind: 'deterministic-detector-benchmark',
  note: benchmark.note,
  metrics: {
    total: benchmark.total,
    detection_accuracy: benchmark.detection_accuracy,
    positive_recall: benchmark.positive_recall,
    negative_specificity: benchmark.negative_specificity,
    support_accuracy: benchmark.support_accuracy,
    false_positives: benchmark.false_positives,
    failures: benchmark.failures,
  },
  results: benchmark.results,
  limits: [
    '20 例为人工编写的合成拓扑 case，不是真实文本人工标注集；本报告不声明 LLM 解释质量或真实结构发现精确率。',
    '任务书要求的 20 个真实文本、学科审阅者标注 benchmark 尚未完成；合成通过率不能替代该门槛。',
    'ETSD 默认只生成 candidate/under_review，从不自动发布。',
  ],
}
const outDir = path.join(ROOT, 'reports', 'hce')
await fs.mkdir(outDir, { recursive: true })
await fs.writeFile(path.join(outDir, 'phase3-etsd-benchmark.json'), `${JSON.stringify(report, null, 2)}\n`)

const lines = [
  '# HCE Phase 3 ETSD 基准报告', '',
  `- 生成时间：${report.generated_at}`,
  '- 类型：确定性 detector 拓扑基准（合成 case）',
  `- 样例数：${benchmark.total}`,
  '',
  '## 指标', '',
  '| 指标 | 结果 |',
  '|---|---:|',
  `| 拓扑检测准确率 | ${benchmark.detection_accuracy} |`,
  `| 正例召回 | ${benchmark.positive_recall} |`,
  `| 负例特异度 | ${benchmark.negative_specificity} |`,
  `| feedback/conditional 支持性判定准确率 | ${benchmark.support_accuracy} |`,
  `| 假阳性 | ${benchmark.false_positives.join(', ') || '0'} |`,
  `| 失败样例 | ${benchmark.failures.join(', ') || '无'} |`,
  '',
  '## 逐例结果', '',
  '| case | 期望类型 | 是否出现 | 期望支持 | 实际支持 | 结果 |',
  '|---|---|---|---|---|---|',
  ...benchmark.results.map(entry => `| ${entry.id} | ${entry.expected_type} | ${entry.present ? 'yes' : 'no'} | ${entry.expected_supported ?? '—'} | ${entry.supported ? 'yes' : 'no'} | ${entry.correct && entry.support_correct ? 'ok' : 'fail'} |`),
  '',
  '## 限制（必须与指标一起读）', '',
  ...report.limits.map(item => `- ${item}`),
  '',
]
await fs.writeFile(path.join(outDir, 'phase3-etsd-benchmark-report.md'), `${lines.join('\n')}\n`)
console.log(`etsd benchmark: ${benchmark.total} cases detection=${benchmark.detection_accuracy} support=${benchmark.support_accuracy}`)
