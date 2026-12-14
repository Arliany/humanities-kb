# Phase 1 后续修复 · 根因诊断报告

> 任务书：`humanities-kb-Phase1-Followup-Dispatch-UX-Noise-OCR-Fix-Spec-v2.0`
> 诊断对象：当前工作树 `humanities-kb`（插件 `0.1.0`，DSH `0.2.2-rc.5`，Node v24.21.0）
> 诊断方式：逐文件读源码 + 现有测试 + 真实知识库 `humanities-kb-live` 的只读状态采样
> 生成时间：2026-11-27

## 0. 结论摘要

| 问题 | 根因分级 | 一句话根因 |
|---|---|---|
| 1 Worker 迟迟不领取 | **已由代码证实** | 学习任务在创建 Worker 池**之前**同步跑一轮 OCR（最多 2 本 × 24 页），Worker 池要等 OCR 结束才存在；且全链路没有阶段时间戳，延迟无法归因 |
| 2 性能监控工程语言 | **已由代码证实** | 面板直接把内部字段（`活跃 Worker`、`租约 live/staged/expired`、`吞吐（章/分）`）当主视图；无中文显示层、无折叠技术详情、错误无「原因+下一步」 |
| 3 长列表无普遍分页 | **已由代码证实** | 只有知识卡/主张/书籍 3 个列表有分页，且是**浏览器端**分页（先全量入内存再切 12 条）；服务端零分页 API；`/api/status` 每 2 秒返回全部书与全部 `waiting_books` |
| 4 无效页仍留在待办 | **已由代码证实** | 系统**完全没有页面级状态**：只有章节级 `classifyChapter()` 按「正文 <200 字」推成无效章节，不落盘、无回收站、不可恢复；OCR 失败/无文字层与「确认噪音」混为一谈 |
| 5 OCR 全量解锁不完整 | **已由代码证实** | `unlockAllPending` 对每章只跑一次且上限 120 页，跑完不续做；而 `unlockChapter` 在「正文 ≥200 字」时直接返回 `already_text`，导致 121—260 页的章节第 121 页起**永远不会被 OCR**；全程无页级账本、无持久化任务、守卫只是进程内布尔量 |

## 1. 问题一：Worker 领取延迟

### 1.1 已证实的阻塞点（P0 级发现）

`lib/learn/coordinator.js:655-676`：

```js
let ocr = null
if (options.ocr !== false && options.reconcileOnly !== true) {
  const { unlockPending } = await import('../ocr/unlock.js')
  ocr = await unlockPending({ root, index, config: context.config }, {
    maxBooks: ..., maxPagesPerBook: ... , minChars: 200, ...
  })
}
const writer = writerLoop()
const workers = ... Array.from({ length: maxWorkers }, ...)
await Promise.all(workers)
```

- `await unlockPending(...)` 在 **`workerLoop` 之前**执行，且是 `await`。
- `unlockPending` 默认 `maxBooks=2`、`maxPagesPerBook=24`（`lib/ocr/unlock.js:417-434`），即最多 48 页的「渲染 PDF → Windows OCR → 写正文 → 重建 chunk/向量」。
- 单页 300dpi 渲染 + OCR 的耗时是秒级；因此 Worker 池启动时间被这段 OCR 全额推后。**这正是「上传后 Worker 很久才领取」的机制性原因**，而不是 Worker 数量或轮询周期问题。

### 1.2 阶段时间线缺失

全仓搜索 `first_claim|worker_ready|runner_started|first_model_request|job_persisted` → **0 命中**（已证实）。
现有可用的只有：

| 现有字段 | 位置 | 说明 |
|---|---|---|
| `job.created_at` | `lib/learn/job-store.js` | 任务落盘时间 |
| `job.started_at` | `lib/learn/job-runner.js:191-196` | runner 开始 |
| `job.heartbeat_at` | `lib/learn/job-runner.js:198-201` | 15s 心跳 |
| `trace` 章节事件 | `lib/learn/perf-trace.js` | 只记录每章阶段，不含派发阶段 |

⇒ 任务书 §3.1 要求的 10 个事件（`learn_submit_received` … `first_batch_committed`）**一个都没有**，因此「慢在哪一段」在数据层不可回答。

### 1.3 领取链路事实（无重复领取）

- 领取串行化：`coordinator.js:197-202` `serialisedClaim`；租约由 `claimNextChapter` 原子写（`lib/learn/lease-store.js`）。
- 配额在串行区内预留：`coordinator.js:237-245`（`inFlight += 1`），注释明确说明「先释放锁再自增会让第二个 worker 多领一章」。
- 过期租约回收 + fencing：`coordinator.js:251-290`、`393-400`。
- 结论：**领取正确性不需要重做**，本次只修「启动时机 + 可观测性 + 跳过原因可读」。

### 1.4 章节不可领取时无可读原因

`nextClaim()`（`coordinator.js:220-248`）失败只返回 `code: 'no_work' | 'quota' | 'stopped'`；`claimNextChapter` 失败返回 `lease_active` 等。界面最终只能显示「本轮没有可领取章节」。任务书 §3.2E 要求每个候选给出原因（已学过/被占用/待 OCR/正文太短/…）——**缺失**。

## 2. 问题二：性能监控工程语言

`panel/server.mjs:1161-1195` `renderPerf()` 的默认主视图直接是：

- `并行上限 / 活跃 Worker / 吞吐（章/分）/ 模型请求 / 输入 Token / 输出 Token / 重试 / 限流 / 去重命中 / 批次 / 向量 新增/缓存/待补`
- `分阶段累计：排队 … · 模型 … · 验证 … · 写卡 … · 索引 … · 向量 …`
- `租约：live N · staged N · expired N`

`panel/server.mjs:1147-1156` `taskText()` 是唯一的状态中文词典，但只覆盖 job 状态，不覆盖阶段/等待原因。
⇒ 任务书 §4.3 要求的 21 项字段→中文映射、§4.4 的「原因+下一步建议」、§4.2 的「正在做什么/进展/为什么等/还要多久」四段结构**全部缺失**。

## 3. 问题三：长列表分页

服务端（已证实）：

| 接口 | 现状 | 证据 |
|---|---|---|
| `GET /api/library` | 全量返回全部 cards + claims + books(含 chapters) | `server.mjs:1740-1773` |
| `GET /api/status` | 全量全部 books、全部 `waiting_books`；`queued_chapters` 硬截 12 无总数；`cards` 硬截 10 | `server.mjs:265-284, 321-333, 286` |
| `GET /api/trash` | 全量回收站条目 | `server.mjs:1854`；`lib/maintenance/purge.js:453-463` |
| `GET /api/learning/perf` | 有 `limit/offset`，但每次请求**全量读取并逐行解析整个 JSONL** 再切片 | `server.mjs:2075`、`lib/learn/perf-trace.js:384-397` |

前端：`pageOf/renderPager`（`server.mjs:918-934`）只服务 `cards/claims/books`，且以 `rows.length` 为总数（数据必须已在内存）。性能明细写死 `limit=50` 无翻页（`server.mjs:1213`）。OCR 区没有明细列表，只有 4 个文本位。

⇒ 缺：服务端分页契约（`page/page_size/sort_by` 白名单、参数绑定、稳定排序、上限）、统一列表组件、OCR 待办/回收站/性能明细的列表与分页。

## 4. 问题四：页面级噪音与回收站

已证实的现状：

- **没有页面级状态**。全仓 `noise|classification|page-state` 在功能层零命中（仅两处注释）。
- 判定只在章节级：`lib/learning/state.js:55-72` `classifyChapter()`：`status==='unparsable'` 或 `text_chars < 200` → `learnable:false`，原因 `front_matter` / `no_text`。
- 这个判定**不落盘**、不可恢复、不可审计，也无法表达「用户确认这页是封面」。
- 现有「回收站」（`/api/trash`、`lib/maintenance/purge.js`）是**文件级删除回收站**，与「噪音页面回收站」不是同一概念。
- `book.parse.ocr_pages`（`lib/ingest/import.js:304-312`）已经记录了「无文字层页」的物理页码——这是页级身份的天然基础，但没有被任何状态机使用。

⇒ 必须新建：页状态五维存储（权威目录 `sources/<book>/page-state/`）、噪音规则、回收站视图与恢复/删除、派生学习视图（噪音正文确实仍混在章节 txt 中）。

## 5. 问题五：OCR 全量解锁

### 5.1 120 页以后的页面永远不会被处理（确证）

`lib/ocr/unlock.js:447-498` `unlockAllPending`：对每个短章节调用一次 `unlockChapter({ maxPages: perChapter })`（默认 120）。
`lib/ocr/unlock.js:170-172`：

```js
if (textChars >= minChars) {
  return { ok: true, ..., status: 'already_text', text_chars: textChars }
}
```

- 260 页扫描章节：第一次调用 OCR 1—120 页，若累计正文 ≥200 字即写出并返回 `unlocked_partial`。
- **第二次调用（含再次点「全部解锁」）在第 170 行直接 `already_text` 返回，121—260 页永不被 OCR。**
- 页面 `partial: true` 只写进 `chapter.ocr.partial` 与返回值，没有任何任务记住「还剩多少页」。

### 5.2 无持久化任务与页账本

- `POST /api/ocr`（`panel/server.mjs:2145-2155`）→ `startOcr`（`437-533`）：立即 `accepted: true`，返回体**没有 job id**；任务状态只存在进程内 `OCR` 对象（`server.mjs:401-421`），进程重启即丢。
- 守卫是 `if (OCR.running)`（`server.mjs:438`）内存标志，无锁文件、无 pid、无持久化；两个并发 POST 在 `await detectVisionRouter()` 之后才置位，存在竞态窗口。
- 没有任何「页级 manifest / 全库覆盖账本 / 目标页账本」；面板只展示章节数（`counts.scanned`，来自 `listShortChapterBooks`），**页数在 UI 上不存在**。
- `eligible_pages`/`total_pages` 口径混用：`chapterOcrText` 只拼接已存在的 artifact（`lib/ocr/pipeline.js:239-251`），没有任何地方核对「PDF 总页数 = 各桶之和」。

### 5.3 OCR 与学习无同资源协调

- `storeChapterText`（`lib/ocr/unlock.js:103-147`）直接 `fs.writeFile` 章节 txt、改 chapter-map、`index.upsertChapter` + `replaceChunks` + 向量，**不取任何锁**、不记录内容版本。
- 学习 Worker 在 `prepareChapter`（`lib/learn/worker.js:276-289`）读一次正文并算 fingerprint，**提交前不重新核对正文是否被 OCR 改写**；`assertLeaseOwner` 只校验租约 token（`coordinator.js:393`），不校验来源版本。
- ⇒ 任务书 §0.3 P0-3 描述的「模型读旧文本、卡片按新文本保存」错配窗口**真实存在**，且现在无检测。

## 6. 数据与迁移风险

| 风险 | 现状 | 处置 |
|---|---|---|
| 新增页状态字段 | 无旧字段可冲突 | 新文件 `sources/<book>/page-state/*.jsonl`，schema_version 校验；旧库不需要重导入 |
| 章节正文版本 | chapter-map 无 `source_version` | 新字段缺省 `null`；校验回退为「对正文重算 sha256」，旧数据无需迁移即可受保护 |
| OCR 任务目录 | 无 | 新增 `learning-state/ocr-jobs/`（运行态，可重建）；页级分类仍写权威目录 |
| 噪音迁移 | 历史 `unparsable/skipped/<200 字` 不得批量等同噪音 | 只做只读预览报告，默认不迁移；迁移必须显式触发且幂等 |
| 回滚 | — | 代码回滚后旧代码忽略新目录；权威 PDF/正文/卡片未改动 |

## 7. 最小修复方案（分批）

**批次 A（P0 数据安全）**

1. 新增 `lib/pages/state.js`：页状态五维 schema + 权威 `sources/<book>/page-state/{classification,audit}.jsonl` + 单写入者/原子替换 + 恢复语义。
2. 新增 `lib/pages/ledger.js`：全 PDF 页账本（8 互斥桶）+ 目标页账本 + 等式校验 + 报告。
3. 新增 `lib/ocr/job-store.js` / `lib/ocr/runner.js`：持久化 OCR job + 页级 manifest + 120 页自动拆批续做 + 重试上限 + 暂停/取消/恢复 + 完成状态分级。
4. 新增 `lib/learn/source-version.js`：章节 `source_version`（正文 hash）+ 提交前在同临界区内复核 + `source_changed_during_learning` 拒绝。
5. 新增 `lib/pages/view.js`：派生学习视图（排除 `noise_confirmed`，保留页级 anchor），学习 Worker 优先读取。

**批次 B（P1 资源与唤醒）**

6. OCR 并发=1（可配置 1—2）、逐页释放、临时目录清理、磁盘空间前检。
7. 重试：暂时性错误 ≤3 次指数退避+抖动；永久错误不重试；超限转 `manual_attention`。
8. Coordinator：Worker 池先于 OCR 启动（OCR 移出派发关键路径）；队列版本号 + 有界退避 + 丢失唤醒防护。

**批次 C（体验）**

9. 派发时间线 10 事件 + 面板阶段/等待原因中文展示 + 「设置 Worker 数 vs 实际运行数」「等待领取 vs 等待模型」分离。
10. 性能监控中文显示层 + 可展开技术详情 + 错误「原因+下一步」。
11. 分页契约（`page/page_size/sort_by` 白名单）+ 服务端分页列表 API + 统一分页组件覆盖各列表。
12. 噪音页面回收站 UI/API（筛选、分页、恢复、逻辑删除、清空二次确认）+ 派生视图失效重建。

## 8. 与任务书一致、无需重做的部分

- 原子领取 + 租约 TTL/心跳/fencing：`lease-store.js`、`coordinator.js:220-260, 380-400` —— 已满足 §3.3 第 3—6 条。
- 单写入者批量提交、outbox 崩溃恢复：`coordinator.js:462-570, 632-653`、`lib/learn/outbox.js` —— 已满足 §2.2；本次只加版本复核。
- provider limiter 与 Worker 数分离：`lib/learn/backpressure.js`、`coordinator.js:142-154` —— 数据已具备，缺 UI 分层展示。
- 章节状态机：`lib/learning/state.js:17-24, 307-326` —— 保持不动，页面状态不得塞入。
- 引文逐字校验：`lib/learn/worker.js:137-160` —— 保持不动。
- OCR 两种引擎与质量评分：`lib/ocr/pipeline.js:64-98`、`lib/ocr/unlock.js:257-327` —— 复用，不重写。

## 9. 未验证项（如实标注）

- 本报告未执行真实 PDF 导入 + 全量 OCR 的端到端计时（需要真实扫描书与 Windows OCR）。
- 「单页渲染+OCR 耗时」未实测，只按调用链与 300dpi 渲染成本判断量级。
- 面板 `/api/status` 每 2 秒全量读取的实际 CPU 开销未测量。
- 真实云端模型下的 Worker 领取时延未测（无凭据）。
