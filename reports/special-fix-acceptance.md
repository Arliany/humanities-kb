# 专项修复逐项验收表

> 任务书 §8.1 / §8.2；时间 2026-11-26 17:55（Asia/Shanghai）。
> 证据等级：**REAL** = 真实模型/真实 OCR/真实进程；**SIM** = 确定性模拟；**NOT RUN** = 未执行，不计入 PASS。

---

## 1. 缺陷逐项证据表（FIX-001 – FIX-011）

| 缺陷编号 | 修改前可复现结果 | 根因 | 修改文件 / 函数 | 修改后测试命令 | 实际测试结果 | 证据文件 | 状态 |
|---|---|---|---|---|---|---|---|
| FIX-001 根目录分裂 | 工具落 `<workspace>/humanities-kb`，面板落 `插件目录/../humanities-kb-live` | 工具/面板各自回退，无统一解析与绑定 | `lib/core/root.js`（新增）、`lib/core/paths.js`、`index.js`、`panel/server.mjs`、`lib/tools/index.js` | `node test/root-check.mjs`；`node test/smoke.mjs` | **15/15 + 35**；真实面板与工具同一 `kb_id=kb_af13d914884c`；ROOT_MISMATCH 生效 | [root 报告](root-cause-report.md) | **PASS** |
| FIX-002 自动学习超时 | 工具 120s 先于内部 300s 触发，长章必失败 | 工具注册超时未覆盖后台任务；模型第二参超时被忽略 | `index.js` TIMEOUTS、`lib/learn/job-runner.js`（新增）、`lib/learn/worker.js`、`lib/learn/providers.js` | `node test/job-check.mjs`；`node test/model-timeout-check.mjs`；`node test/real-model-check.mjs` | **24/24 + 7/7 + 7/7**；真实云端 1 章完成 | [任务报告](auto-learn-jobs-report.md)、[测试报告](special-fix-test-report.md) | **PASS** |
| FIX-003 后台恢复与防崩溃 | 重启后状态丢失，无 job_id/取消，调用线程被占用 | 同步 await + 内存 JOB | `lib/learn/job-store.js`、`job-runner.js`、`worker.js`、`lib/tools/index.js`、`panel/server.mjs` | `node test/job-check.mjs`；`node test/fault-check.mjs`；`node test/stress-check.mjs` | **24/24 + 12/12 + 13/13**；杀进程→interrupted→续跑；剩余配额；指纹幂等 | [测试报告](special-fix-test-report.md) | **PASS** |
| FIX-004 指定嵌入模型探测 | 只装聊天模型也当可用；维度/NaN 不校验 | 探测只看 `/api/tags`；`embedText` 无校验 | `lib/infra/ollama.js`（`probeEmbedding`/`validateVector`）、`lib/tools/index.js`、`panel/server.mjs` | `node test/embedding-check.mjs` | **31/31 SIM + 1 REAL**（bge-m3:latest，digest `7907…6bab`，1024 维） | [嵌入报告](embedding-profile-report.md) | **PASS** |
| FIX-005 向量身份与迁移 | 无 profile；导出无模型身份；换模型混查 | embeddings 只存短名；无指纹 | `lib/search/embedding-profile.js`（新增）、`lib/search/index.js`、`lib/search/vectors.js`、调用点 | `node test/embedding-check.mjs`；`node test/migration-no-ollama-check.mjs` | **31/31 + 14/14**；profile 随包；无 Ollama 全文可用、语义如实不可用；同指纹复用 | [迁移报告](migration-no-ollama-report.md) | **PASS**（真实第二台设备 NOT RUN） |
| FIX-006 混合检索融合 | 同一问题两个入口排序不同 | 两套融合公式 | `lib/search/hybrid.js`（新增）、`lib/knowledge/ask.js`、`lib/tools/index.js` | `node test/hybrid-check.mjs`；`node test/retrieval-benchmark.mjs` | **9/9 + 5/5**；同序 c1/c5/c9；hybrid Recall@5 1.000 vs 全文 0.846 | [基准报告](retrieval-benchmark-report.md) | **PASS** |
| FIX-007 Reranker（如实现） | 无接口 | 无二阶段重排 | `lib/search/rerank.js`（新增）、`lib/search/hybrid.js` | `node test/retrieval-benchmark.mjs` | **5/5**；坏端点安全退回；只重排不改文本 | 同上 | **PASS**（接口/回退）；真实重排效果 **NOT RUN** |
| FIX-008 panelPort | 配置被丢弃，恒 7860 | `normalizeConfig` 未声明 | `lib/core/config.js`、`index.js` | `node test/config-check.mjs` | **11/11**；7899 生效；非法值回落 + 告警 | [安全报告](security-and-lock-report.md) | **PASS** |
| FIX-009 ocr.unlockDpi | 配置被丢弃，恒 300 | 同上 | `lib/core/config.js`、`lib/ocr/unlock.js` | `node test/config-check.mjs` + 真实 OCR 工件 | **11/11**；`RESOLVED_DPI=250 ARTIFACT_DPI=250`（真实扫描 PDF） | [测试报告](special-fix-test-report.md) | **PASS** |
| FIX-010 API Key 安全存储 | 明文在 `config/panel.json`，导出可带出 | 面板直接写明文 | `lib/security/credentials.js`（新增）、`panel/server.mjs`、`lib/export/pack.js` | `node test/security-check.mjs` | **24/24**；DPAPI 迁移；知识库/导出/ZIP 无明文；撤销生效；失败不静默丢弃 | [安全报告](security-and-lock-report.md) | **PASS**（历史明文已清理，建议轮换） |
| FIX-011 多进程边界 | 两个进程可同时写 | 仅进程内锁 | `lib/core/process-lock.js`（新增）、`index.js`、`panel/server.mjs` | `node test/security-check.mjs` | **24/24**；第二进程拒绝并给 holder；死进程恢复；PID 复用/损坏锁拒绝 | 同上 | **PASS** |

---

## 2. 任务书 §8 交付物

| # | 要求 | 文件 | 状态 |
|---|---|---|---|
| 1 | 修改前基线与复现证据 | `reports/special-fix-baseline.md` | 有 |
| 2 | 逐项修改记录 | `reports/special-fix-changelog.md`（阶段二～七） | 有 |
| 3 | 测试命令/环境/输出/状态 | `reports/special-fix-test-report.md` | 有 |
| 4 | 检索基准 | `reports/retrieval-benchmark-report.md` | 有 |
| 5 | 嵌入模型身份 | `reports/embedding-profile-report.md` | 有 |
| 6 | 无 Ollama 迁移 | `reports/migration-no-ollama-report.md` | 有 |
| 7 | 密钥与锁 | `reports/security-and-lock-report.md` | 有 |
| 8 | 配置/schema 迁移与回滚 | `docs/MIGRATION-AND-ROLLBACK.md`（schema `ALTER`、profile、DPAPI、锁、整体回滚） | 有 |
| 9 | 自动化测试与夹具 | `test/` 21 套 + `test/fixtures/retrieval-benchmark/` | 有 |
| 10 | README 与技术手册一致 | `README.md` §8.1/§8.2（已按当前实现重写） | 有 |

---

## 3. 端到端场景（§7.2）

| 场景 | 结果 | 证据 |
|---|---|---|
| **A 根目录一致性** | **PASS（身份）/ NOT RUN（工具入口自动学习）**：面板导入迁移包写入 → `hkb_ask` 读到同一卡（`k_5602a69d61c5`），面板 `/api/card`、`/api/library` 同见；`kb_id=kb_af13d914884c` 一致。工具入口执行 `hkb_auto_learn` 受 preset 限制，独立进程无法触发 | 本轮 E2E 输出（见测试报告 §2 补充）；`test/root-check.mjs` |
| **B Harness 长任务** | **PASS（SIM）**：模型延迟由假 chat 模拟；超时/取消/杀进程/恢复均有测试；真实断网/模型服务停止 **NOT RUN** | `test/job-check`、`test/model-timeout-check`、`test/fault-check` |
| **C 无 Ollama 迁移** | **PASS（SIM 运行时）**：数据完整、profile 身份、全文可用、语义如实不可用、同指纹复用；真实第二台设备 **NOT RUN** | `test/migration-no-ollama-check`、[迁移报告](migration-no-ollama-report.md) |
| **D 检索质量** | **PASS（REAL 嵌入）**：四模式指标、跨语言/近义/同名/精确引文/无材料；两入口同序；证据保留原文 | [基准报告](retrieval-benchmark-report.md)；真实 Reranker **NOT RUN** |
| **E 安全与并发** | **PASS（REAL 进程）**：密钥不入库/包/日志；第二进程被拒；已有进程数据不受影响 | `test/security-check`、[安全报告](security-and-lock-report.md) |

---

## 4. §8.2 交付判定

| 条件 | 结论 | 依据 |
|---|---|---|
| P0 全部修复并通过测试 | **满足** | FIX-001/002/003/004/005/010/011 全部 PASS |
| P1 已实现或明确列为未完成 | **满足** | FIX-006/007/008/009 PASS；真实 Reranker 效果、真实第二设备、DSH 工具入口 E2E 明确 NOT RUN |
| 没有未解释的测试失败 | **满足** | 21 套全绿；失败均记录原因并修复（含测试夹具问题） |
| 真实与模拟分开报告 | **满足** | 报告逐项标注 REAL/SIM/NOT RUN |
| 无 Ollama 迁移可用且状态准确 | **满足** | 14/14；`runtime_missing_but_index_present` + `fulltext_only` |
| 密钥不明文进入包/日志/配置 | **满足（修复后）** | DPAPI；导出结构化拦截；工作区复扫 0；历史明文已清理，建议轮换 |
| 根目录无隐式分裂 | **满足** | 统一解析/绑定；ROOT_MISMATCH；面板/工具同 kb_id |
| 学习超时/取消/中断/恢复可复现 | **满足** | job/fault/stress 套件 |
| 用户已有库经备份/迁移/回滚检查 | **满足（有说明）** | 阶段一备份存在且已脱敏；用户主动重置前的导出包保留；迁移/恢复测试通过 |

**最终判定：专项修复完成（P0 全部 PASS，P1 全部实现；受限项 NOT RUN 已逐条列明，不冒充通过）。**

**须用户处理的一件事**：云端密钥曾在修复前以明文存在于知识库与备份中，建议在 DeepSeek 控制台**轮换密钥**；迁移后新保存的密钥已由 DPAPI 保护。
