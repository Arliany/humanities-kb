# Phase 1 学习引擎优化 · 变更报告

> 任务书：`humanities-kb-Phase1-Learning-Engine-Optimization-Development-Spec.md`
> 基线：插件 `0.1.0` / DSH `0.2.2-rc.5` / Node `v24.21.0`
> 完成日期：2026-11-27 · 范围：学习任务去重、原子章节领取、受控并行 Worker、批量索引/向量、性能监控与基准

---

## A. 修改摘要

### 新增模块

| 文件 | 作用 |
|---|---|
| `lib/learn/lease-store.js` | 章节租约：原子领取、续期、过期回收、fencing token |
| `lib/learn/coordinator.js` | 唯一领取入口 + 有界 Worker Pool + 单一写入者 + 崩溃恢复核对 |
| `lib/learn/outbox.js` | durable staging / commit marker / 恢复清单 / 有界清理 |
| `lib/learn/perf-trace.js` | 章节级阶段计时 + Job 级聚合 + JSONL + 内存快照 |
| `lib/learn/backpressure.js` | Provider 并发上限、429/5xx/网络/超时分类、Retry-After、有限重试 |

### 修改模块

| 文件 | 变更 |
|---|---|
| `lib/learn/worker.js` | 拆分为 `prepareChapter`（模型+校验，不落卡）与 `commitPrepared`（落卡+推进状态）；`learnChapter` 保留为两者组合，旧调用方行为不变 |
| `lib/learn/job-runner.js` | 后台运行改由 Coordinator 驱动；`max_workers` 解析（1–6）；配额耗尽的中断任务改为「只核对已提交结果」续跑；终态前先释放 active 标记 |
| `lib/learn/job-store.js` | 无破坏性变更；沿用任务状态机与 active.json 语义 |
| `lib/knowledge/store.js` | 抽出 `commitCardFiles`（单卡/批量共用）；新增 `saveCardsBatch`、`pushReviewQueueMany`；同一 fingerprint 的重提交不产生新版本 |
| `lib/knowledge/frontmatter.js` | 修复列表项解析：`fingerprint:xxx` / `model:xxx` 这类标量不再被误解析为对象（修复 tag 往返损坏） |
| `lib/search/index.js` | 新增 `transaction()`、`replaceChunksMany()`、`upsertItemsMany()`；`embeddings.text_hash` 列与按文本哈希取向量；JSON 后端等价实现 |
| `lib/search/vectors.js` | 新增 `embedOwnersBatch`：一次探活、按文本 hash 缓存复用、批内去重、失败可补算；`embedOwner` 复用同一实现 |
| `lib/core/config.js` | 新增 `learning.maxWorkers`（默认 4，范围 1–6，非法值回落并产生 warning） |
| `lib/tools/index.js` | `hkb_auto_learn` 新增 `max_workers` 参数；`hkb_status` 输出 `learning.max_workers` |
| `panel/server.mjs` | `/api/status` 增加 learning/perf/leases；新增只读 `GET /api/learning/perf`；性能面板；忙碌守卫改为读取真实 Job（旧 `JOB` 常量从未赋值）；`/api/learn` 先 `recoverJobs` 再判忙；并发设置持久化到 `config/panel.json` |
| `test/job-check.mjs` | 取消场景改为 6 章（并行下保持取消窗口），断言不变 |
| `test/config-check.mjs` | 增加 `learning.maxWorkers` 边界断言 |

### 新增测试（9 个）

`learning-lease-check` · `learning-lease-recovery-check` · `learning-worker-pool-check` · `learning-provider-backpressure-check` · `learning-batch-write-check` · `learning-batch-recovery-check` · `learning-embedding-cache-check` · `learning-performance-check` · `learning-panel-performance-check`

### 明确未改

工具名与主要参数语义、章节状态机语义、卡片 ID/证据/版本、`hkb_ask`、上下文编译、学科协议、默认模型与嵌入模型、根目录解析、删除机制。

---

## B. 关键实现说明

### B.1 原子领取的持久化原语

- 每 `(job_id, chapter_id)` 一个租约文件：`learning-state/leases/<job_id>/<chapter_id>.json`。
- 领取在**按 Job 串行的临界区**内完成（进程内 `withFileLock` + 原子写）。跨进程由整库 `.hkb-writer.lock` 保证只有一个写者，因此不需要第二个跨进程锁。
- 竞争失败返回 `lease_active`；重试由串行队列自然排队；不会出现两个 Worker 同时持有同一章节。
- 候选章节只由 Coordinator 通过 `pickPendingChapters` 选出，Worker 不得自行扫描（代码中 Worker 只消费 claim 结果）。

### B.2 租约续期、过期、恢复、fencing

| 项 | 实现 |
|---|---|
| TTL / 心跳 | 60s / 10s；模型请求期间定时续期，避免「响应慢被抢」 |
| 过期判定 | 仅 `leased` 状态按 `lease_expires_at` 过期；`staged` **永不**被回收（结果已持久化，必须提交） |
| 过期回收 | `reapExpiredLeases` 标记 `expired`，之后可被重新领取（`attempt_count + 1`，新 token） |
| 迟到结果 | 提交前 `assertLeaseOwner` 校验 token；接管后旧 token 不匹配 → 拒绝写入，并清理其 staged |
| 重启 | 任务文件 + 租约 + outbox 均在库内；重启后先回收过期租约、再提交 staged 结果，最后才允许新领取 |

### B.3 Worker Pool 与背压

- 默认 `maxWorkers = 4`，配置 1–6；单次任务可用 `hkb_auto_learn { max_workers }` 覆盖，边界同样校验。
- 并发上限由 Provider limiter 的第二层信号量强制（`maxConcurrent = maxWorkers`）。
- 配额按「已消费 + 在途」计算，在串行领取区内预留，实测不会多学一章（基准与测试均验证）。
- 429：读取 `Retry-After`，暂停该 Provider 队列；总尝试次数 2（1 次重试），指数退避 + 抖动。
- 5xx / 网络 / 超时可重试一次；取消（`CANCELLED`）与内容/JSON 质量失败不重试。
- 取消：停止领取、中止在途请求、已 staged 的结果仍会被安全提交；终态前释放 active 标记。

### B.4 staging / outbox 提交协议

```
领取 → 模型 → JSON 解析 → 逐字证据校验 → 写入 staged/<chapter>.<lease_token>.json
     → （单一写入者）批量：卡片文件 → 单次 SQLite 事务 → progress（每批一次）
     → 写 committed/<chapter>.json → 清理 staged → 租约标记 committed
```

- 崩溃点恢复：
  - staged 未提交 → 直接提交，**不重新调用模型**；
  - 卡片已写、marker 未写 → 重提交时按 fingerprint 判定内容一致，**不产生 v0002**；
  - 已提交但 Job 记录丢失 → 启动时按 commit marker 核对章节状态与 Job 账本；
  - 过期租约的 staged → 拒绝写入并丢弃，由新一次有效领取重新学习。
- 批次触发：20 张卡 / 1 秒 / 一个 Worker 波次 / 最后 Worker / 取消；缓冲区有界（每次 flush 最多 80 条记录）。

### B.5 SQLite / FTS5 / embedding 批处理

- 卡片文件仍逐卡加锁写入（版本号必须独立），索引写入合并为**一个事务**（`BEGIN IMMEDIATE` → `replaceChunksMany` + `upsertItemsMany` → `COMMIT`）。
- JSON 后端为直通实现，批量后统一 `flush`（Coordinator 结束时调用），语义与 SQLite 一致（`index-parity-check` 通过）。
- 向量：每次 flush 只探活一次；缓存键 = 文本 hash + model + dim + profile fingerprint；批内同文本只请求一次；失败计入 `failed_pending`，可由 `backfillOwner` 补算。
- 向量在提交完成**之后**计算：慢的 embedding 服务不会延迟章节的持久完成（失败仅降级为全文检索）。

### B.6 避免重复模型请求与重复向量

- 领取前：Job 账本 / commit marker 已完成的章节直接跳过（不发租约）。
- 模型调用前：现有 fingerprint（`kb_id|book|chapter|sha256(text)|sha256(protocol)|model`）命中已有卡片 → `already_learned`，只核对状态。
- staging 恢复：有 staged 结果就不调用模型。
- 向量：profile 指纹变化 → 旧向量不参与查询、不误复用；相同文本不重复请求。

---

## C. 性能监控说明

| 项 | 内容 |
|---|---|
| 章节记录 | `reports/performance/learning-<job_id>.jsonl`，一行一个事件（`chapter` / `batch` / `embedding` / `lease`） |
| Job 汇总 | `reports/performance/learning-<job_id>.summary.json` |
| 内存快照 | Runner 维护，面板轮询读取快照，不反复扫描 JSONL |
| 面板入口 | 第 8 节「学习性能监控」：并行 Worker 设置、活跃 Worker、吞吐、Token、重试/限流、去重、批次、向量新增/缓存/待补、分阶段累计与 p95、每章耗时降序表 |
| API | `GET /api/learning/perf[?job_id=&limit=&offset=]`：`current`（内存快照）、`summary`、`chapters[]`、`batches`、`embedding`，`source=memory|disk` |
| 字段 | 队列等待、领取、模型延迟、JSON 解析、证据校验、写卡、SQLite、embedding、进度提交、重试/429、去重、卡片与证据计数 |
| Token | Provider 未返回时写 `null`，面板显示「—」，**不估算** |
| 隐私 | 白名单字段：只有 ID、计时、计数、fingerprint；不含 Prompt、正文、密钥、绝对路径 |
| 轮转 | 只对性能日志做有界清理（commit marker 保留 200 条）；不清除知识卡、审计或删除记录 |

---

## D. 测试结果

命令统一为 `& $node test/<file>.mjs`（`$node` = DSH 自带 Node v24.21.0，`node` 不在 PATH）。

### 新增测试

| 测试 | 结果 | 摘要 |
|---|---|---|
| `learning-lease-check.mjs` | **23/23 通过** | 50 并发领取 → 1 个租约；续期/fencing；过期回收；staged 不被回收；模型调用前 dedupe |
| `learning-lease-recovery-check.mjs` | **10/10 通过** | 过期回收后重新领取；旧 token 不能写；staged 跨"重启"可见且阻止新领取；已提交不再进入恢复 |
| `learning-worker-pool-check.mjs` | **12/12 通过** | 峰值并发 ≤ 3 且 ≥2；单章失败隔离；取消保留已完成章节；active 标记释放；trace 记录并发 |
| `learning-provider-backpressure-check.mjs` | **22/22 通过** | 429/Retry-After、5xx 重试一次、400 不重试、取消不重试、错误分类、usage 透传 |
| `learning-batch-write-check.mjs` | **18/18 通过** | 批量卡片/索引/复核队列；重复卡隔离；单卡路径兼容；JSON 后端一致 |
| `learning-batch-recovery-check.mjs` | **17/17 通过** | staged 恢复零模型调用；已写文件不产生 v0002；过期租约 staged 被拒绝并重新学习 |
| `learning-embedding-cache-check.mjs` | **13/13 通过** | 同文本只嵌一次、跨 owner 复用、profile 变化失效、失败可补算 |
| `learning-performance-check.mjs` | **16/16 通过** | 阶段计时、Token null、Job 聚合、失败/跳过记录、隐私字段 |
| `learning-panel-performance-check.mjs` | **14/14 通过** | 性能 API/UI、快照读取、Job 唯一性 409、忙碌时 purge 被拒 |

### 现有回归

| 测试 | 结果 |
|---|---|
| `job-check.mjs`（单独运行） | **24/24** |
| `fault-check.mjs` | **12/12**（子进程被杀 → interrupted → 恢复，无重复卡） |
| `stress-check.mjs` | **13/13** |
| `models-check.mjs` | **18/18** |
| `hybrid-check.mjs` | **9/9** |
| `ask-check.mjs` | **14/14** |
| `index-parity-check.mjs` | **8/8** |
| `embedding-check.mjs` | **31/31 模拟 + 1 真实探针** |
| `migration-no-ollama-check.mjs` | **14/14** |
| `root-check.mjs` | **15/15** |
| `config-check.mjs` | **17/17**（新增并发配置边界） |
| `panel-ui-check.mjs` | **16/16** |
| `import-check.mjs` | **63 模块 / 0 失败** |
| `smoke.mjs` | **35/35** |
| `self-check.mjs` | **16/16** |
| `security-check.mjs` | **24/24** |
| `purge-check.mjs` | **36/36** |
| `chain-check.mjs` | **14/14** |
| `model-timeout-check.mjs` | **7/7** |
| `ocr-unlock.mjs` | **8/8** |

### 未运行（如实标注，不计入通过）

| 项目 | 原因 |
|---|---|
| `real-model-check.mjs` | 需要网络与云端凭据；本阶段未执行真实模型学习 |
| `retrieval-benchmark.mjs` | 检索基准，不属于本次学习引擎改动；未运行 |
| 真实模型 A/B | 见 §E：本次 A/B 使用固定延迟假 Provider |
| 面板新性能区的完整浏览器交互 | API 与 HTML 已自动化验证；浏览器点击级验证见 §G |

---

## E. 性能对比

**条件**：同一批 60 个阅读单元（3 个 Job × 20 章上限）、同一书目与章节划分、同一 philosophy 协议模板、同一假 Provider（固定 120 ms/章）、embedding 关闭、同一质量规则。旧版来自备份 `backups/phase1-baseline-20261127-1625`，新版为当前工作树。

| 指标 | 旧版 | 新版 | 变化 |
|---|---:|---:|---:|
| 测试章节数 | 60 | 60 | — |
| 墙钟总时间 | 9,350 ms | 3,701 ms | **2.53×（少 60.4%）** |
| 章节 / 分钟 | 385.03 | 972.71 | +587.68 |
| 最大 Worker 数 | 1（顺序） | 4 | — |
| 模型请求总数 | 60 | 60 | 相同 |
| 重复模型请求 | 0 | 0 | 相同 |
| 输入 Token | Provider 未返回 | Provider 未返回 | — |
| 输出 Token | Provider 未返回 | Provider 未返回 | — |
| 卡片总数 | 61 | 61 | 相同 |
| 引文通过数 | 122 | 122 | 相同 |
| 卡片 `needs_review` | 61 | 61 | 相同 |
| SQLite 写入批次数 | 逐卡（60 次小事务） | 按批（每次 flush 一个事务） | 减少 |
| embedding 新增 / 缓存命中 | 0 / 0（关闭） | 0 / 0（关闭） | — |

**说明**：这是调度与写入开销的对照，不是真实模型吞吐。历史 855 单元 / 201 分钟（≈4.25 单元/分）仅作参考，不与本次数字混用。目标（≥30%）已达到；质量指标完全一致。

产物：`reports/performance/phase1-ab-benchmark.{json,md}`；复现脚本 `scripts/10-phase1-benchmark.mjs`。

---

## F. 数据安全与回滚

| 项 | 说明 |
|---|---|
| 生产知识库 | **全程未写入** `humanities-kb-live`；所有测试/基准使用 `os.tmpdir()` 下的临时库 |
| 备份 | 改动前完整备份：`backups/phase1-baseline-20261127-1625`（334 文件 / 16.4 MB，排除 tmp） |
| 原始 PDF / 卡片 / 版本 / 根目录 | 未删除、未覆盖、未迁移；新增数据均在库内 `learning-state/leases`、`learning-state/outbox`、`reports/performance/` |
| 旧配置兼容 | 不配置 `learning` 时默认 4；旧 profile 可正常启动 |
| 旧 Job 兼容 | 旧 job 文件缺新字段时按默认值读取；新代码可读写旧 job |
| 旧卡片兼容 | 未改 ID/版本/证据字段；新增 text_hash 列对旧向量为空，不影响检索（旧向量按 profile 指纹继续可用） |
| 回滚步骤 | 1) 卸载/禁用插件；2) 用备份目录覆盖 `humanities-kb/`；3) 删除 `learning-state/leases`、`learning-state/outbox`、`reports/performance`（本次新增运行态/诊断数据）；4) 重新加载插件。删除 `indexes/hkb.sqlite` 可强制重建（派生数据）。 |

---

## G. 遗留问题

1. **真实模型 A/B 未执行**：本次基准使用固定延迟假 Provider。真实 DeepSeek 的并发配额、429 分布与长尾延迟需要在真实书单上复测；建议后续用 50 单元、同一模型跑一轮，并记录 Token 与 p95。
2. **Token 计量依赖 Provider**：`chatOpenAI`/`chatOllama` 已透传 usage；DSH 账号路由（`dshChat`）当前拿不到 usage，记录为 `null`。
3. **面板性能区的浏览器交互**：API 与 HTML 有自动化断言，本阶段未做点击级浏览器回归（上传/批量复核/迁移/删除等既有交互也不在本次自动化范围）。
4. **索引提交失败的自动重试**：索引事务失败时结果保留在 outbox 并标记 `failed`，下次 resume 会重提；未实现「同一 Job 内自动重试索引 N 次」。
5. **outbox/租约清理策略**：commit marker 保留 200 条、staged 在提交后删除；长期运行的历史 Job 目录需要后续统一 GC（本次未自动删除历史 Job 文件，符合不破坏旧数据原则）。
6. **自适应并发未实现**：按任务书要求，第一版只做固定上限 + Provider 背压；429 触发时暂停队列，不做动态降并发。
7. **`hkb_auto_learn` 的 `wait_ms` 上限仍等于工具超时**（120s），长任务仍应以后台 job 查询为主。

---

## H. Phase 1 Follow-up v2.0 补记（2026-11-27）

> 对应任务书 `Phase1-Followup-Dispatch-UX-Noise-OCR-Fix-Spec-v2.0`。本节只记录本次新增/修改，不回写上面的历史结论。

### H.1 新增模块

| 文件 | 作用 |
|---|---|
| `lib/pages/state.js` | 页状态五维 + 权威存储（`sources/<book>/page-state/`）+ 恢复/移除分类 + 回收站视图 |
| `lib/pages/rules.js` | 本地可解释噪音规则（保守：短文本/空文本/OCR 失败不直接成为噪音） |
| `lib/pages/ledger.js` | 全 PDF 八桶互斥账本 + 目标页账本 + 等式校验 + 报告 + 终态判定 |
| `lib/pages/view.js` | 派生学习视图（排除 `noise_confirmed`，保留物理页 anchor；无映射时保留原文） |
| `lib/pages/sweep.js` | 书籍框架页扫描（真实 PDF 前几页文字层 + 现有 OCR 产物；不覆盖用户决定） |
| `lib/ocr/job-store.js` | 持久化 OCR job + 页级 manifest + 单活动任务守卫 + 中断恢复 |
| `lib/ocr/runner.js` | 后台 OCR 执行器：逐页 checkpoint、120 页续做、重试上限、错误分类、报告 |
| `lib/ocr/targets.js` | 按页判定待 OCR（不再按章节字数），带短 TTL 缓存 |
| `lib/learn/source-version.js` | 章节正文版本 + 章节写锁 + 提交前同临界区复核 |
| `lib/learn/timeline.js` | 派发里程碑与阶段耗时 |
| `lib/panel/paging.js` | 统一分页解析/校验/稳定排序 |
| `lib/panel/natural.js` | 性能/错误的中文自然语言层 |

### H.2 行为变更（用户可见）

| 变更 | 之前 | 现在 |
|---|---|---|
| 学习任务是否顺带 OCR | 默认在 worker 启动前跑 OCR（最多 2×24 页），派发被推迟 | 默认 `ocr=false`；OCR 走独立持久化任务 |
| “全部解锁” | 每章最多 120 页且第二次调用直接早退，121 页后永不处理 | 一个任务内自动拆批续做；页数账本证明覆盖 |
| OCR 完成口径 | 接口返回 + 章数统计 | 页账本等式 + `completed/completed_with_issues/coverage_incomplete` |
| 待解锁计数 | 按“正文 <200 字的章节” | 按“无文字层且未成功 OCR 的页” |
| 无效页处理 | 章节级推断，不落盘、不可恢复 | 页面五维状态 + 噪音回收站 + 可恢复/可审计 |
| 噪音过滤 | 只影响列表展示 | 派生学习视图真正把确认噪音排除出模型输入 |
| 并发一致性 | 提交前只校验租约 token | 额外校验来源版本，旧结果拒绝入库 |
| 长列表 | 浏览器端全量分页 | 服务端分页契约 + 白名单排序 + 参数校验 |
| 性能页 | 工程字段直出 | 中文自然语言 + 可折叠技术详情 + 错误下一步 |
| 取消 | 同进程有效 | 跨进程（面板）也生效 |
| 崩溃恢复 | 等 60 秒 TTL | 持有进程已退出立即回收租约 |

### H.3 测试

新增：`page-state-check`（39）、`ocr-job-check`（46）、`dispatch-check`（26）、`pagination-check`（42）、`noise-page-check`（16）、`panel-api-check`（30）。
回归：全部 32 个既有测试通过（见 `reports/phase1-followup-acceptance.md` §5）。真实云端模型 `real-model-check` 7/7。

### H.4 未覆盖

混合文字层章节的正文合并需要人工确认；学习任务无“暂停”；性能 JSONL 仍是整份解析；OCR 并发固定 1；真实扫描书整库 OCR 未在本机重跑（原 PDF 路径失效）。详见 `reports/phase1-followup-acceptance.md` §9。

### H.5 交付记录

- 2026-11-28：交付手册升级为 **v2.0（全量运作工程面貌）**，前序 v1.1 快照归档在 `docs/archive/DELIVERY-MANUAL-2026-11-27-v1.1.md`。
- 本次交付记录为**包含可见 PUA 输出的交付**；**不记录评分**。
- 与代码对齐的补充修复：导入/重解析路径写入 `source_version` 与 `page_text_map`（`test/import-version-check.mjs` 13/13）；`hkb_auto_learn` 的 `ocr` 默认对齐为 false；回收站分页不再受 50 行窗口限制（`panel-api-check` 32/32）。
