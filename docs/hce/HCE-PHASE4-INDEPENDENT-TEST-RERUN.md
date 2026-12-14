# HCE Phase 4 独立测试复跑记录

- 时间：2026-11-30
- 源码：用户上传的 `humanities-kb` 完整 Markdown 导出快照
- 提取：321 个源码块，SHA-256/字节数 321/321 匹配
- Node：v22.16.0
- 平台：linux-x64

## 执行命令

```bash
node scripts/run-tests.mjs --only \
  hce-model-check,hce-store-check,hce-reference-check,hce-relation-check,\
  hce-focus-check,hce-framework-check,hce-migration-check,\
  hce-rca-benchmark-check,hce-rca-candidate-check,hce-rca-performance-check,\
  hce-rca-run-check,hce-rca-scope-check,hce-rca-validation-check,\
  hce-phase2-p1-check,hce-phase3-p1-fixes-check,\
  hce-phase4-application-check,hce-phase4-bridge-framework-check,\
  hce-phase4-run-check,hce-phase4-scope-check,hce-phase4-theory-lens-check,\
  hce-etsd-benchmark-check,hce-etsd-conditional-multilevel-check,\
  hce-etsd-feedback-check,hce-etsd-graph-check,hce-etsd-idempotency-check,\
  hce-etsd-mechanism-validation-check,hce-etsd-network-contradiction-check,\
  hce-etsd-pattern-check,hce-etsd-performance-check,hce-etsd-run-recovery-check,\
  hce-etsd-scope-check,hce-etsd-structure-validation-check,hce-etsd-version-check \
  --out /mnt/data/phase4-hce-regression-independent.json
```

## 结果

| 项目 | 结果 |
|---|---:|
| 测试套件 | 33/33 passed |
| 断言 | 466 passed / 0 failed |
| 失败套件 | 0 |

## 限制

该结果不等于全插件 95 个测试文件完整回归，也不等于 Windows/DeepSeek Harness 环境验收。`package.json` 声明 Node `>=22.19.0`，本次环境是 v22.16.0。另有 Phase 4 真实文本人工基准脚本明示 `0/20` 未完成。

## 独立审阅发现的反例

1. 两份 Lens Application 均为 `under_review`、Evidence refs 为空时，比较器仍返回 `ok:true`。
2. 该比较结果仍可进入 Bridge/Framework 阶段。
3. 比较器收集 `interpretations`，但没有比较它们；`incompatible` 固定为空数组。
4. Review Parser 对缺失/未知 verdict 的 JSON 存在默认通过路径；`revise` 被标记为 `passed_with_warnings` 且被 Validator 接受为 reviewed。

因此测试全绿只证明现有测试覆盖范围内没有失败，不能反证上述未被测试捕获的缺陷。
