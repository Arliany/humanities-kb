/**
 * Write Phase 4 benchmark/l human-review status files.
 *
 * The task book requires >=20 real-text, discipline-reviewed cases. No human
 * reviewer is available in this environment, so these files record the missing
 * gate instead of fabricating metrics.
 *
 *   node scripts/hce-phase4-benchmarks.mjs
 */

import fs from 'node:fs/promises'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')
const out = path.join(ROOT, 'reports', 'hce')
await fs.mkdir(out, { recursive: true })
const now = new Date().toISOString()

const common = {
  status: 'not_completed',
  generated_at: now,
  required_cases: 20,
  completed_cases: 0,
  reason: '需要真实文本与学科审阅者标注；当前环境无外部审阅者，禁止用合成数据冒充学术质量基准。',
  hard_gates_not_claimed: [
    'human adjudication',
    'real-text bridge validity',
    'non-equivalence retention',
    'framework scope leakage',
    'hallucinated-ref rate',
  ],
}

const deliverables = {
  'phase4-theory-benchmark.json': { ...common, benchmark: 'theory profile completeness and traceability' },
  'phase4-lens-comparison-benchmark.json': { ...common, benchmark: 'independent lens application and comparison fairness' },
  'phase4-bridge-benchmark.json': { ...common, benchmark: 'bridge validity and non-equivalence' },
  'phase4-framework-benchmark.json': { ...common, benchmark: 'framework integration, scope leakage and competing frameworks' },
}
for (const [file, value] of Object.entries(deliverables)) {
  await fs.writeFile(path.join(out, file), `${JSON.stringify(value, null, 2)}\n`)
}

const protocol = `# Phase 4 人工审阅协议

- 状态：**未执行**（无外部学科审阅者）
- 目标：不少于 20 个真实文本案例，覆盖哲学传统与社会科学理论、跨学科解释差异、不可通约、竞争解释与理论内部争论。
- 每位审阅者独立标注：
  1. Theory profile（问题、前提、概念、方法、范围、争论）；
  2. Lens procedure（问题矩阵、程序、证据规则、禁止推论、盲点）；
  3. 同一材料的独立 Lens 应用结果；
  4. 关键分歧、不可比条件与不可等价项；
  5. Bridge 是否成立及所需额外假设；
  6. Framework 组成、竞争解释、开放问题与解释限制。
- 至少两名审阅者独立标注；记录分歧，不把单一标注视为客观真理。
- 在查看模型结果前固定指标与门槛，不能事后调整。
- 硬门槛：伪造 ref/evidence 0；scope leakage 0；所有 Bridge 有规则/假设/不可等价项；审查失败不能解锁发布。
- 结果写入 \`phase4-human-review-results.md\`，不得用程序测试自评代替。
`
await fs.writeFile(path.join(out, 'phase4-human-review-protocol.md'), protocol)

const results = `# Phase 4 人工审阅结果

- 状态：**未执行**
- 完成案例：0 / 20
- 原因：本环境没有可用的学科审阅者；任务书禁止用合成案例代替真实文本人工基准。
- 已完成的程序验证（不等同于学术质量验收）：
  - Phase 4 专项测试：Theory/Lens/Application/Comparison/Bridge/Framework/Run；
  - 全量回归见 \`phase4-regression-run.json\`；
  - 硬性 ref/evidence 白名单、scope、review 门禁、dry-run/commit 有自动测试。
- 未验证：Theory 完整性的人文学术判断、Lens 程序保真度、跨学科 Bridge 真实性、Framework 学术可接受度。
`
await fs.writeFile(path.join(out, 'phase4-human-review-results.md'), results)
console.log('wrote phase4 benchmark status files + human review protocol/results (not completed)')
