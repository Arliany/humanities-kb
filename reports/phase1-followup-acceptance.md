# Phase 1 Follow-up v2.0 · 验收报告

> 任务书：`humanities-kb-Phase1-Followup-Dispatch-UX-Noise-OCR-Fix-Spec-v2.0`
> 交付日期：2026-11-27
> 代码位置：`<workspace>/humanities-kb`（DSH profile `desktop` 通过 junction 指向同一目录）
> 证据口径：**所有数字来自本机实际执行**；命令与输出见 §7、§8。未执行的项目单独列在 §9，不计入通过。

---

## 1. 结论

| 五项问题 | 状态 | 关键证据 |
|---|---|---|
| ① Worker 迟迟不领取 | **已修复** | 学习任务默认不再内嵌 OCR；Worker 池先启动；10 个派发里程碑落盘。实测「池就绪 → 首次领取」8 ms，「领取 → 模型开始」8 ms（§4） |
| ② 性能监控工程语言 | **已修复** | 默认视图为中文自然语言（在做什么/进度/为什么等/还要多久），工程字段收进「技术详情」折叠区；错误给「原因 + 下一步」 |
| ③ 长列表无普遍分页 | **已修复** | 统一分页契约（`page`/`page_size` 只允许 12/24/50、`sort_by` 白名单、稳定排序、offset 上限）；性能明细、OCR 任务、噪音回收站均服务端分页；0—1000 条无重复无遗漏 |
| ④ 无效页仍在待办 | **已修复** | 新增页状态五维（内容/OCR/写回/学习/索引）与权威存储 `sources/<book>/page-state/`；新增噪音页面回收站（确认/恢复/移除分类）；确认噪音页从学习/OCR 待办移除；派生学习视图真正把噪音正文排除出模型输入 |
| ⑤ OCR“全部解锁”不完整 | **已修复** | 持久化 OCR job + 页级 manifest + 全库页账本；260 页章节一次任务内 3 段（120/120/20）跑完；崩溃/暂停后从 manifest 续跑；完成状态由页数等式判定 |

补充修复（任务书 §0.3 之外的实测缺陷）：

- **死进程租约立即回收**：原来只按 TTL 等 60 秒，崩溃恢复会跳过被死进程占用的章节（fault-check 实测会少学一章）。
- **本轮已处理章节不再重复领取**：修掉「候选窗口被本轮章节占满 → 误判无任务 → 配额没用满」。
- **`needs_review` 不再被重新学习**：原来会把「待复核」降级回「已分析」。
- **跨进程取消生效**：面板写 `cancel_requested` 后运行中的任务会真正停下，而不是跑完才认。
- **writer 不再提前退出**：提交循环原来在 Worker 启动前就退出，导致所有提交挤到任务收尾。

---

## 2. 根因诊断

见 [`reports/phase1-followup-diagnosis.md`](phase1-followup-diagnosis.md)，每条根因都带 `文件:行号` 证据，并区分「已证实 / 高概率 / 证据不足」。要点：

1. 派发延迟的真凶是 `lib/learn/coordinator.js` 在启动 Worker 池**之前**同步跑 OCR（最多 2 本 × 24 页渲染+识别），而不是 Worker 数或轮询周期。
2. “全部解锁”在 `lib/ocr/unlock.js` 每章只跑一次且上限 120 页，而第二次调用会因「正文已有 ≥200 字」直接早退 → **第 121 页起永远不 OCR**。
3. 系统原本**没有页面级状态**：只有按正文长度推出来的章节级 `无效章节`，不落盘、不可恢复、不可审计。
4. 全仓没有服务端分页 API；`/api/status` 每 2 秒返回全部书与全部待学书。
5. 学习链路没有阶段时间戳，也没有「模型读的正文是否仍是提交时的正文」的校验。

---

## 3. 交付内容

### 3.1 新增模块

| 文件 | 作用 |
|---|---|
| `lib/pages/state.js` | 页状态五维 schema、权威存储（`sources/<book>/page-state/{classification,audit,meta}.jsonl/json`）、恢复/移除分类、回收站视图、迁移预览基础 |
| `lib/pages/rules.js` | 本地可解释噪音规则（封面/版权页/空白页；短诗、表格、公式不因短文本成噪音） |
| `lib/pages/ledger.js` | 全 PDF 八桶互斥账本 + 目标页账本 + 等式校验 + 报告渲染 + 终态判定 |
| `lib/pages/view.js` | 派生学习视图：排除 `noise_confirmed` 页并保留物理页码 anchor；无可靠页映射时声明不安全、保留原文 |
| `lib/pages/sweep.js` | 书籍框架页扫描（真实 PDF 前几页文字层 + 现有 OCR 产物；只写候选/确认，不覆盖用户决定） |
| `lib/ocr/job-store.js` | 持久化 OCR job + 页级 manifest + 单活动任务守卫 + 中断恢复 + 暂停/继续/停止标记 |
| `lib/ocr/runner.js` | 后台 OCR 执行器：逐页 checkpoint、120 页自动拆批、重试上限、错误分类、完成状态分级、报告 |
| `lib/ocr/targets.js` | 按页判定“还要不要 OCR”（不再按章节字数），带短 TTL 缓存供面板轮询 |
| `lib/learn/source-version.js` | 章节正文版本（SHA-256）+ 章节级写锁；提交前在同临界区复核来源 |
| `lib/learn/timeline.js` | 派发里程碑与阶段耗时计算 |
| `lib/panel/paging.js` | 统一分页解析/校验/稳定排序 |
| `lib/panel/natural.js` | 性能与错误的中文自然语言层（无样本不估算、错误给下一步） |

### 3.2 主要修改

| 文件 | 变更 |
|---|---|
| `lib/learn/coordinator.js` | OCR 移出派发关键路径（默认关闭，可显式开启并记时间线）；Worker 池先启动；本轮章节只领一次；死进程租约回收后可直接接手；提交前在章节锁内复核 `source_hash`，不符则丢弃旧结果并记 `source_changed_during_learning`；跨进程取消轮询；`workers_active` 实时写入；可读的领取拒绝原因 |
| `lib/learn/worker.js` | `prepareChapter` 记录 `source_hash`，改用派生学习视图；`commitPrepared` 在同临界区做版本校验；`pickPendingChapters` 跳过 `needs_review`；模型请求前回调里程碑 |
| `lib/learn/job-runner.js` | 提交时写 4 个里程碑；默认 `ocr: false`；运行中写 `runner_started`/`pool_ready`/`workers_active`；跨进程取消计入终态 |
| `lib/learn/lease-store.js` | 租约回收同时看 TTL 与「持有进程已退出」（同机 pid + 心跳年龄）；领取拒绝返回逐章原因 |
| `lib/ocr/unlock.js` | `storeChapterText` 改为持锁原子写 + `page_text_map` + 三阶段状态（OCR/写回/索引）分离；`unlockChapter` 只 OCR 真正无文字层的页、跑满 120 页后自动续做；新增 `mergeChapterArtifacts`（混合文字层章节拒绝覆盖原正文并说明原因） |
| `panel/server.mjs` | 新增 `/api/noise*`、`/api/ocr/jobs|job|control|ledger`；`/api/ocr` 改为返回持久化 `ocr_job_id`；`/api/learning/perf` 白名单排序 + 分页 + 自然语言块；`/api/status` 增加派发阶段、按页 OCR 待办、账本结论、回收站计数；面板新增噪音回收站区块、OCR 任务与页账本、派发时间线、性能中文视图与分页；`/api/ocr` 的本地分支不再同步执行 OCR |

### 3.3 API 变化

| 路由 | 变化 |
|---|---|
| `POST /api/ocr` | 本地引擎不再在请求内跑 OCR；返回 `{ ok, accepted, mode:'local-ocr', ocr_job_id, job, ... }`；相同范围活动任务返回 409 + 现有任务。视觉分支仍返回转写计划 |
| `GET /api/ocr/jobs` | 新增；分页列表（`page`/`page_size`/`sort_by`） |
| `GET /api/ocr/job?job_id=` | 新增；任务记录 + manifest 汇总 + 未完成页 + 页账本 |
| `POST /api/ocr/control` | 新增；`{ job_id, action: pause\|resume\|cancel }` |
| `GET /api/ocr/ledger` | 新增；全库八桶账本 + 逐书明细 + `equation_ok`/`conclusion` |
| `GET /api/noise` | 新增；分页回收站 + 待确认候选 + 书籍清单 |
| `POST /api/noise/scan` | 新增；本地规则扫描（`dry_run` 可试运行） |
| `POST /api/noise/confirm` | 新增；用户确认噪音（或标为可学习） |
| `POST /api/noise/restore` | 新增；恢复分类（保留 OCR/学习/索引状态，写审计） |
| `POST /api/noise/remove` | 新增；移除分类（不删除原始 PDF/OCR 产物） |
| `GET /api/learning/perf` | `page`/`page_size` 校验（12/24/50）、`sort_by` 白名单、`pagination` 块、`natural`（overview/stages/errors/throughput/remaining/dispatch）；旧的 `limit`/`offset` 仍兼容但上限 50 |
| `GET /api/status` | 新增 `learning.dispatch`（阶段、真实 Worker 数、里程碑耗时、时间线）、`ocr.targets`（按页）、`ocr.ledger`、`noise.*`、`counts.scanned_pages`；`counts.scanned` 语义改为「待 OCR 页数」 |

---

## 4. 真实小规模验收（§13 Step 6）

脚本：`scripts/11-phase1-followup-acceptance.mjs`（真实 PDF + 真实 Windows OCR；模型为确定性假 Provider，真实模型另见 `test/real-model-check.mjs`）。
原始数据：[`reports/phase1-followup-acceptance.json`](phase1-followup-acceptance.json)。

| 项目 | 实测结果 |
|---|---|
| 导入 PDF | `tmp/synthetic-layout.pdf`，5 页，识别 3 章；警告：第 4 页无文字层（扫描页） |
| 页文字层盘点 | 5 页 = 4 页有文字层 + 1 页 `ocr_pages=[4]` |
| OCR 前账本 | `total=5`，`text_layer_available=4`，`ocr_pending=1`，等式成立 |
| OCR 任务 | `ocr_…_0n51u5`，真实 Windows OCR 处理第 4 页（空白页）→ `low_quality`；`manifest_pages=1`，重试 0 |
| OCR 后账本 | `4 + 1(low_quality) = 5`，`equation_ok=true`，`conclusion=ok` |
| 任务终态 | `completed_with_issues`（有低质量页 → **不得**显示“全部完成”） |
| 全量报告 | `reports/ocr/ocr-all-acceptance-sample.md`（由任务生成，见 §6） |
| 噪音扫描 | 试运行与落盘一致：4 个候选、0 个确认（合成文档前几页是书框内容，只有弱证据） |
| 回收站 | 0 条（没有 `noise_confirmed`）——候选与正式回收站分开 |
| 派发时间线 | 11 个里程碑齐全；总派发 153 ms（见下表） |
| 学习任务 | 1 章完成、1 章失败（假 Provider 的引文字面只出现在第 1 章，第 2 章逐字核对失败属预期） |

派发阶段实测（毫秒）：

| 阶段 | 实测 |
|---|---:|
| 收到请求 → 任务已保存 | 7 |
| 任务已保存 → 后台流程启动 | 2 |
| 后台流程 → 工作单元就绪 | 8 |
| 工作单元就绪 → 首次领取章节 | 8 |
| 领取章节 → 模型开始推理 | 8 |
| 模型开始 → 结果暂存 | 76 |
| 结果暂存 → 首批写入知识库 | 44 |
| **合计（到首批落库）** | **153** |

对照任务书 §11.1 的初步目标（提交→持久化 P95 ≤2 s、runner→池就绪 ≤3 s、池就绪→首次领取 ≤2 s）：本次单次实测分别为 7 ms、10 ms、8 ms，**远低于目标**；仍未做 P95（需多样本），见 §9。

---

## 5. 自动化测试结果

命令：`& $node test/<file>.mjs`（`$node` = DSH 自带 Node v24.21.0；本机 `node` 不在 PATH）。
**38 个测试文件全部通过**，其中 **6 个为本次新增**（另有既有测试做了配套修改，见 §5.2 末两条说明）。

### 5.1 新增测试

| 测试 | 结果 | 覆盖 |
|---|---|---|
| `page-state-check.mjs` | **39/39** | 五维独立、用户决定不被规则覆盖、恢复保留其他状态、清理 `learning-state` 后仍可重建、八桶账本等式、派生视图排除噪音且 anchor 指回物理页、不安全时保留原文 |
| `ocr-job-check.mjs` | **46/46** | 620 页（119/120/121/260 章）一次任务跑完、不重复 OCR 已完成页、暂停/恢复不重做、暂时错误重试 2 次后成功、永久错误不重试、失败/低质量/人工分桶、`completed_with_issues`/`interrupted`/`coverage_incomplete` 判定、页账本与目标页账本等式 |
| `dispatch-check.mjs` | **26/26** | 10 个派发里程碑、默认不内嵌 OCR、来源被改写时旧结果不入库、配额用满且同章只调用一次、`needs_review` 不重学、跨进程取消、死进程租约立即回收 |
| `pagination-check.mjs` | **42/42** | 0/1/12/13/24/25/100/1000 条逐页无重复无遗漏、非法参数拒绝、时间戳相同仍稳定、自然语言层「样本不足不估算」「错误有下一步」 |
| `noise-page-check.mjs` | **16/16** | 封面/版权页可确认、短诗/表格/OCR 失败/未识别页不成为噪音、试运行不写盘、仅章节级证据最多候选、用户决定不被覆盖、确认噪音移出 OCR 待办 |
| `panel-api-check.mjs` | **30/30** | 分页参数拒绝、噪音扫描/确认/恢复/移除、`POST /api/ocr` 10 ms 返回 `ocr_job_id`、重复任务 409、任务详情带账本、暂停/停止、状态接口的派发/待办/账本字段 |

### 5.2 回归（原有测试）

| 测试 | 结果 |
|---|---|
| `ask-check` / `chain-check` / `config-check` / `hybrid-check` | 14 / 14 / 17 / 9 全通过 |
| `job-check` / `fault-check` / `stress-check` | 24 / 12 / 13 全通过 |
| `learning-lease-check` / `learning-lease-recovery-check` | 23 / 10 全通过 |
| `learning-worker-pool-check` / `learning-provider-backpressure-check` | 12 / 22 全通过 |
| `learning-batch-write-check` / `learning-batch-recovery-check` | 18 / 17 全通过 |
| `learning-performance-check` / `learning-panel-performance-check` / `learning-embedding-cache-check` | 16 / 14 / 13 全通过 |
| `panel-ui-check` / `panel-learning-ux-check` | 16 / 25 全通过 |
| `ocr-unlock` | 8 全通过 |
| `index-parity-check` / `root-check` / `security-check` / `purge-check` | 8 / 15 / 24 / 36 全通过 |
| `models-check` / `model-timeout-check` / `embedding-check` | 18 / 7 / 31 全通过 |
| `migration-no-ollama-check` / `self-check` / `smoke` / `import-check` | 14 / 16 / 35 / 76 模块 0 失败 |
| `real-model-check` | **7/7 真实云端模型**（真实网络调用，1 章学习 + 1 次带引用问答） |
| `retrieval-benchmark` | 5 断言通过（基准，非本次改动） |

---

## 6. 全量 OCR 报告样例

`reports/ocr/ocr-all-acceptance-sample.md`（真实任务 `ocr_20261127T154518_0n51u5` 生成）。内容包括：

- 扫描书籍数、全库总页数、目标页数、任务状态与终止原因；
- 八个互斥覆盖桶及**等式结论**；
- 目标页账本（`succeeded/low_quality/failed/pending/running/manual_attention/skipped_reclassified`）；
- 逐书明细（每本书每个桶的页数、账本是否相等）；
- 未完成/需人工处理页清单（本样例为空，因为低质量页单独成桶）；
- 正文写回失败、索引失败**单独成节**（不混入 OCR 失败）。

结论行只在等式成立时写“相等 ✔”；否则写“覆盖统计不完整”，不得显示“全部完成”。

---

## 7. 数据迁移与回滚

### 7.1 兼容性

| 数据 | 兼容策略 |
|---|---|
| 页状态文件 | 新目录 `sources/<book>/page-state/`；旧库没有即视为空；`schema_version=1` + 校验器；缺字段自动补默认值 |
| 章节正文版本 | `chapter.source_version` 缺省为 `null`，校验回退为「对正文重算 SHA-256」，旧库无需迁移即受保护 |
| 章节页映射 | `chapter.page_text_map` 缺省为空；为空时派生视图声明不安全并保留原文（不猜 offset） |
| OCR 任务 | 新目录 `learning-state/ocr-jobs/`，属于运行态，可删可重建；旧 job 文件继续可读 |
| 旧 OCR 工件 | 路径与字段未变，继续复用；`ocr_status` 由页状态补充，不改工件 |
| 旧 `unparsable` / 短章 | **不自动迁移**为噪音；只生成只读预览（`reports/noise-page-migration-preview.md`） |
| 性能日志 | JSONL 字段未删；新增显示层只读不改写 |

### 7.2 回滚步骤

1. 停止学习任务与 OCR 任务（面板「停止学习」/「停止」）。
2. 代码回滚：用改动前的 `humanities-kb/` 备份覆盖（本次改动前基线的完整拷贝请按团队现有备份流程取得；本次工作未覆盖用户正式知识库）。
3. 删除本次新增的运行态目录（可选，均可重建）：`learning-state/ocr-jobs/`、`learning-state/derived/`。
4. 页状态文件可保留（旧代码忽略未知目录）；若要彻底回到旧行为，可删除各书 `sources/<book>/page-state/`——但**这会丢掉用户已确认的噪音决定**，删除前请先导出该文件。
5. 索引无需重建（未改表结构）；如怀疑不一致可删除 `indexes/hkb.sqlite` 让其重建（派生数据）。

> 原始 PDF、章节正文、知识卡、OCR 工件在本次改动中**从未被删除或覆盖**（验收脚本全部在临时库执行）。

---

## 8. 证据索引

| 证据 | 位置 |
|---|---|
| 根因诊断（含 file:line） | `reports/phase1-followup-diagnosis.md` |
| 验收原始数据（JSON） | `reports/phase1-followup-acceptance.json` |
| 全量 OCR 报告样例 | `reports/ocr/ocr-all-acceptance-sample.md` |
| 噪音迁移只读预览 | `reports/noise-page-migration-preview.md` |
| 验收脚本 | `scripts/11-phase1-followup-acceptance.mjs`、`scripts/12-noise-migration-preview.mjs` |
| 新增测试 | `test/page-state-check.mjs`、`ocr-job-check.mjs`、`dispatch-check.mjs`、`pagination-check.mjs`、`noise-page-check.mjs`、`panel-api-check.mjs` |

---

## 9. 未执行 / 已知限制（不计入通过）

1. **真实扫描书的整库 OCR 未重跑**：`humanities-kb-live` 记录的原始 PDF 路径（`E:\KnowledgeHub\Basicsense\.hkb-stage\…`）在本机已不存在。因此：
   - 遍历正确性由 `ocr-job-check` 的 119/120/121/260 页 fixture（假 OCR 引擎，走同一条 runner 代码）验证；
   - 真实 Windows OCR 只跑了合成 PDF 的第 4 页（空白页）；
   - **建议**：把原始 PDF 重新关联后，在面板点一次「全部待解锁」，用页数账本确认等式与失败页清单。
2. **P95 未测**：§4 的派发数字是单次样本；要达到任务书 §11.1 的 P95 结论需要多次提交（≥20 次）取分位。
3. **混合文字层章节**：章节同时含文字层页与扫描页、且没有可靠页映射时，系统**拒绝覆盖原正文**，把页标记为写回失败并提示人工处理。这是有意的保守行为（避免丢掉已有正文），但意味着这类章节的 OCR 文本暂不会自动并入正文。
4. **学习任务暂停未实现**：只有「停止」（保留已完成）与「续跑」；OCR 任务支持暂停/继续。
5. **性能明细的 JSONL 仍是整文件解析**：响应侧已分页（12/24/50），但单次请求仍会把该 job 的 JSONL 读入内存；超长任务需要后续改成流式扫描。
6. **OCR 并发固定为 1**：任务书要求默认 1–2 有界并发；当前实现保守取 1（逐页渲染并释放），未提供面板可调。
7. **日志类数据未做 cursor 分页**：目前是 offset + 硬上限（`offset ≤ 100000`）；列表规模再上一个量级时需要改成 seek/cursor。
8. **浏览器点击级回归未做**：面板有 HTML 结构与 HTTP 接口自动断言（`panel-ui-check`、`panel-learning-ux-check`、`panel-api-check`），本轮未用真实浏览器逐项点击。
9. **噪音规则会在论文/期刊前几页产生候选**：这些页文本很短且在书框位置，规则只给 `noise_candidate`（待确认），不会进入回收站、也不影响学习队列；是否确认由用户决定。
10. **书籍列表与知识卡列表仍是浏览器端分页**：知识卡是任务书明确允许保留的既有实现；书籍列表来自 `/api/status` 的全量 `books[]`（现有交互未改）。真正的高增长列表（性能明细、OCR 任务、回收站）已服务端分页。
11. **OCR 未完成页明细以计数呈现**：`GET /api/ocr/job` 会返回未完成/低质量/失败页（最多 50 条），面板当前展示各桶计数与任务终态，逐页明细在 `reports/ocr/ocr-all-<job>.md` 中。需要面板内逐页浏览时可复用现有分页组件补一个区块。
12. **`humanities-kb-live` 未被打开**：该库当前有进程持有写锁（`.hkb-writer.lock`）。本次所有验收都在临时库执行，避免与用户正在使用的面板争抢单写者。
