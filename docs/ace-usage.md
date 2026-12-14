# 全库整体观念（ACE V1.0）使用说明

面向工作室成员和 Agent：如何用自然语言启动、查看、修正整体观念，以及数据落在哪里、边界是什么。

## 1. 它是什么

ACE（HCE Auto-Conception Engine）在现有 `humanities-kb` 上增加一条**派生**流水线：

```
全库清点 → 知识卡分批分析 → 单书认知档案 → 学科认知地图
        → 跨学科综合 → 整体观念 → 版本化工作区
```

- 不需要你指定书籍、章节或卡片 ID。
- 不修改原始知识卡，不发布正式 HCE Theory/Lens/Framework。
- 成果是**工作性整体观念**，可被 `hkb_ask` 检索，也可被对话修正并保留版本。

## 2. 首次全库生成

在 `humanities` preset 会话里直接说：

> 请根据 humanities-kb 当前已有的全部知识，自动生成整体观念体系。不要让我逐个指定书籍或知识卡片。请在后台运行，并在完成后告诉我整体观念工作区的位置和主要成果。

Agent 调用 `hce_synthesize_all`（不填 locator），立即拿到 `job_id`，后台继续跑。

可选参数（都有硬上限）：

| 参数 | 默认 | 范围 | 说明 |
|---|---:|---:|---|
| `mode` | `auto` | auto / full / incremental | 没有工作区时 full，有工作区时 incremental |
| `max_workers` | 2 | 1–4 | 并发模型批次数 |
| `max_retries` | 2 | 0–5 | 单批 JSON 失败重试 |
| `max_model_calls` | 400 | 1–2000 | 本次任务模型调用预算 |

## 3. 查看进度与管理任务

> 查看整体观念生成任务的进度。

`hce_synthesis_status`：

- `action: "list"` 最近任务
- `action: "get"` 指定或最近任务的阶段、批次计数、卡片覆盖、模型调用数、`resumable`
- `action: "pause"` 在安全检查点暂停（当前批次完成后停止，已完成批次保留）
- `action: "resume"` 从最后检查点继续；已成功批次不会再次调用模型
- `action: "cancel"` 取消；已完成结果保留，可之后 resume

宿主重启后，遗留的 running 任务会被标记为 `interrupted`，不会被误报为完成；resume 可继续。

## 4. 读取整体观念

> 展示当前 humanities-kb 的整体观念。

`hce_synthesis_get`：

| view | 作用 |
|---|---|
| `overview` | 工作区版本、生成状态、覆盖、框架、主要观念、开放问题 |
| `concept` + `id` | 单条观念、来源卡片、关系 |
| `discipline` + `id` | 学科认知地图 |
| `book` + `id` | 单书认知档案 |
| `search` + `query` | 按自然语言检索最相关观念（最多 5 条） |

> 展示经济学和社会学之间已经形成的观念联系。

可以先用 `view=overview` 看学科列表，再按 `discipline` 读取；`cross_disciplinary` 也在 overview 的框架入口中。

## 5. 对话式修正

> 我认为“个体行为完全由制度结构决定”这个观念不准确。请把主体能动性补充进去，并更新相关整体框架。

`hce_synthesis_feedback` 的意图映射：

| 成员说法 | operation |
|---|---|
| 请修改 / 补充 / 纠正 / 重构 | `apply` |
| 我有一个看法 / 建议 / 可能不对 | `suggest` |
| 这两个观念是一回事，请合并 | `merge` + `target_ids` |
| 这个观念以后不要用 | `archive` |
| 恢复到之前的版本 | `restore` + `version` |

- 有明确 `target_id` 时直接修改。
- 只有自然语言时按相关性匹配；**多个同等匹配会返回候选而不改动**。
- `apply` / `merge` 生成新版本；旧版本只读保留在 `versions/`。
- `suggest` 只写反馈日志，不改 current。
- 归档是软归档；合并保留被合并对象的历史并记录 `derived_from`。
- 模型只生成补丁；引用校验、版本化和原子写入由本地代码完成。

## 6. 增量更新

> 知识库最近新增了几本书，请更新整体观念体系。

- 没有工作区 → `full`
- 已有工作区且未要求重建 → `incremental`
- 明确说“重新生成全部 / 全量重建” → `full`（旧版本仍保留）

增量只重算新增/变化卡片所在批次，再重算受影响书籍、学科和末端整体观念；未变化的书籍/学科复用上一版。删除或无法解析的卡片只标记 `stale`，不会物理删除既有观念。

## 7. 超大型著作：分段建档与书级档案修复

一部 1,000+ 张卡的书，把全部批次摘要塞进一次 prompt 会到百万字符级别。ACE 的判定不是"卡片多就算大"，而是**渲染后 prompt 的实际字符数**：

- ≤ `dossier_max_input_chars`（默认 20,000）：保留原来的单次 `buildBookDossier()`；
- 超过：自动切换分层路径，章节片段（`chapter_segment`）→ 章节组（`section_merge`）→ 卷（`volume_merge`）→ 根（`root_merge`）。

每个节点的 prompt 在调用前实测，超限由规划器继续拆分；单个批次摘要本身超限时标 `degraded` 并写 warning，**不截断尾部假装完成**。节点按内容指纹持久化到 `book-dossier-parts.jsonl`，resume 只复用身份、输入指纹、策略版本都一致的 `completed/degraded` 节点，失败节点单独重试。

如果历史运行已经完成卡片分批分析、只差书级档案（典型症状：`generation_status: failed/stale`），用专项工具从历史 run 重建，**不会重新学习任何卡片**：

> 这本书的书级档案坏了，用上次的分批结果重新汇总。

`hce_rebuild_book_dossier` 参数：

| 参数 | 默认 | 范围 | 说明 |
|---|---:|---:|---|
| `book_title` | 必填 | — | 规范化精确匹配（忽略尾部括号里的编者/来源注记）；重名必须改用 `book_id` |
| `source_run_id` | 必填 | — | `ace_run_...`，只接受 ID，不接受路径 |
| `book_id` | — | — | 书名不唯一时显式指定 |
| `max_workers` | 2 | 1–3 | 并发模型节点数 |
| `max_retries` | 2 | 0–5 | 单节点失败重试 |
| `max_model_calls` | 240 | 1–2000 | 只用于分段档案、层级合并和必要下游综合 |
| `dossier_max_input_chars` | 20000 | 4000–60000 | 单次档案/合并 prompt 字符上限 |

启动前的只读预检会核对：run 元数据、书名唯一性、当前卡片集合与**每张卡的指纹**、每个批次是否属于本书、每张引用卡是否可解析，并给出真实覆盖率、预计叶节点数与模型调用预算。任何不一致都返回结构化错误并拒绝启动：

| 错误码 | 含义 |
|---|---|
| `BAD_SOURCE_RUN_ID` | `source_run_id` 不是 `ace_run_...` 形式 |
| `SOURCE_RUN_NOT_FOUND` / `SOURCE_INVENTORY_MISSING` | 历史运行或其 inventory 不存在 |
| `BOOK_NOT_FOUND` / `BOOK_AMBIGUOUS` | 书名匹配不到或匹配到多本（返回候选） |
| `KB_ID_MISMATCH` | 历史运行属于另一个知识库 |
| `CARD_SET_CHANGED` | 卡片集合或指纹已变化：必须先重新评估变化的卡片 |
| `MISSING_CARDS` | 有卡片没有成功批次，不能声称 100% 覆盖 |

修复任务会新建 run 与 job，只把目标书的成功批次复制到新 run 的 `batch-results.jsonl`，替换 `state.dossiers` 中该书一项，然后重算受影响的学科地图、跨学科综合与整体观念，最后提交新版本；旧版本与历史 run 保持只读。

## 8. 后续问答

> 请运用我们目前形成的整体观念，分析现代社会中的个体工具化现象。

`hkb_ask` 会同时检索：

1. 原始知识卡/章节证据（`[E#]`）
2. 既有 Epistemic Claim
3. 当前整体观念工作区中最相关的 3–5 条观念（`[S#]`）

回答会明确区分：`[E#]` 是原始证据，`[S#]` 是 AI 综合的工作性成果、可能经过成员修订，不能当作者原话。工作区不存在或损坏时，`hkb_ask` 保持原有行为。

## 9. 数据位置

```
<知识库根>/
├── reports/hce/corpus-synthesis/runs/<run_id>/
│   ├── run.json
│   ├── inventory.json
│   ├── source-manifest.json
│   ├── batch-results.jsonl
│   ├── book-dossiers.jsonl
│   ├── book-dossier-parts.jsonl   # 分层档案的叶/合并节点
│   ├── discipline-maps.jsonl
│   ├── cross-disciplinary-results.jsonl
│   ├── overall-conceptions.jsonl
│   ├── checkpoints.jsonl
│   ├── errors.jsonl
│   └── summary.md
├── hce/corpus-synthesis/workspace/
│   ├── manifest.json
│   ├── current.json
│   ├── source-map.json
│   ├── feedback.jsonl
│   └── versions/v0001.json …
└── learning-state/ace-jobs/
    ├── <job_id>.json
    └── active.json
```

- `current.json` 是问答读取的当前版本；`versions/` 是不可变快照。
- `manifest.json` 是版本索引；`feedback.jsonl` 是追加式反馈历史。
- 所有路径经 `lib/core/paths.js layout()` 解析，位于当前 KB root 内。

## 10. 常见问题

| 现象 | 原因 / 处理 |
|---|---|
| `MODEL_UNAVAILABLE` | 当前宿主没有可用 `ctx.llm` 路由；先在会话启用 DeepSeek 路由再启动 |
| `WORKSPACE_MISSING` | 还没有工作区；先 `hce_synthesize_all` |
| `BUSY` / `accepted:false` | 同一 KB 已有任务在写工作区；先查状态或取消 |
| `TARGET_AMBIGUOUS` | 反馈同时匹配多个观念；把候选的 `conception_id` 作为 `target_id` 再调用 |
| 任务 `completed_with_warnings` | 部分批次/档案失败或预算耗尽；看 `warnings` 与 coverage，可 resume 重试 |
| 任务 `interrupted` | 宿主重启或进程退出；resume 从检查点继续 |
| 预算耗尽 | `max_model_calls` 用完；已完成结果保留，可提高预算后 resume |

## 11. 回滚

1. 恢复备份的 6 个文件（`backups/ace-preflight-20261201-121818/`）。
2. 删除新增文件/目录：`lib/hce/corpus-synthesis/`、`lib/tools/corpus-synthesis.js`、`lib/knowledge/tokenize.js`、8 个 `test/corpus-synthesis-*` 测试与 fixture。
3. 删除知识库内的派生数据（可选）：`reports/hce/corpus-synthesis/`、`hce/`、`learning-state/ace-jobs/`。
4. 原始知识卡与正式 HCE 对象不在回滚范围内——本功能从未写入它们。
