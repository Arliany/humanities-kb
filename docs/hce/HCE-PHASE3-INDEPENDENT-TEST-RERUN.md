# Phase 3 ETSD 独立定向测试复跑记录

- 日期：2026-11-29
- 源码：`humanities-kb` 导出中 287 个源码块；逐块 SHA-256 校验 287/287 一致
- 环境：Node.js v22.16.0 / linux-x64
- 执行范围：13 个 ETSD 专项测试 + 1 个 Phase 2 P1 修复测试
- 结果：14/14 套件通过；132/132 断言通过

| 测试套件 | PASS 断言 | FAIL 断言 | 退出码 |
|---|---:|---:|---:|
| hce-etsd-benchmark-check | 7 | 0 | 0 |
| hce-etsd-conditional-multilevel-check | 7 | 0 | 0 |
| hce-etsd-feedback-check | 8 | 0 | 0 |
| hce-etsd-graph-check | 11 | 0 | 0 |
| hce-etsd-idempotency-check | 6 | 0 | 0 |
| hce-etsd-mechanism-validation-check | 5 | 0 | 0 |
| hce-etsd-network-contradiction-check | 8 | 0 | 0 |
| hce-etsd-pattern-check | 7 | 0 | 0 |
| hce-etsd-performance-check | 6 | 0 | 0 |
| hce-etsd-run-recovery-check | 19 | 0 | 0 |
| hce-etsd-scope-check | 5 | 0 | 0 |
| hce-etsd-structure-validation-check | 11 | 0 | 0 |
| hce-etsd-version-check | 6 | 0 | 0 |
| hce-phase2-p1-check | 26 | 0 | 0 |
| **Total** | **132** | **0** | **14/14 passed** |

## 定向反例复现

### Scope locator 越界

在独立临时 root 创建 A→B 与 C→D 两条关系，只把概念 A 放入请求 scope，并设置 `max_nodes=1`。结果：

- scope resolver：`ok=true`；
- scope.books：空数组；
- 请求指定概念：仅 A；
- graph 中仍包含 A→B 与 C→D；
- `outside_relation_included=true`；
- graph node_count=4，超过 max_nodes=1；
- manifest 未标记 truncated。

这验证了 P3-01 和 P3-03 的范围/预算问题。

### Feedback Claim / Evidence 部分重叠

为两条反向边设置部分重叠的 Claim 集合 `{c1, shared}` / `{shared, c2}` 和 Evidence 集合 `{e1, shared_e}` / `{shared_e, e2}`。当前 `isIndependent()` 返回 `true`。这验证了 P3-02 的判定问题。

## 全量回归说明

Agent 报告称 Windows 环境全量回归 89/89 通过，但其报告引用的 `phase3-etsd-regression-run.json` 未包含在本次收到的 ZIP 中。本次容器的全量测试执行未能完成，且运行环境为 Linux / Node v22.16.0，而插件声明 `engines.node >=22.19.0`，OCR 测试依赖 Windows PowerShell / Windows 路径。因此本文件只证明上述 14 套定向测试在当前环境通过，不证明插件全量回归通过。

机器可读原始输出：`etsd-independent-rerun.json`。
