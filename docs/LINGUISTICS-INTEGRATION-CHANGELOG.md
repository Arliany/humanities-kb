# 语言学认知支持层接入变更记录

- 日期：2026-11-28
- 插件：`humanities-kb` 0.1.0
- 依据：`humanities-kb-语言学认知支持层接入开发任务书.md` v1.0；`AI_Agent_Linguistics_Learning_Guideline.md` v1.0；`docs/humanities-kb-ARCHITECTURE.md` v2.1
- 性质：增量接入，不重写知识库、不新增第二知识库、不新增第六种卡片类型

## 1. 结论先行

| 项 | 结果 |
|---|---|
| 新增工具 | **1 个只读**：`hkb_linguistic_search`（工具总数 34 → 35） |
| 新增协议 | **1 份**：`linguistics`（协议总数 6 → 7） |
| 新增卡片类型 | **0**（仍为 concept / argument / close_reading / chapter_note / book_overview） |
| 图式层 | **0 新增**（仍为 10 层；11 维校验未改） |
| 通用关系类型 | **0 新增**（语言学的 `metaphor_maps_to` 等只存在于注释文本，不写入关系白名单） |
| 索引/embedding/分块/融合权重 | **未改** |
| 活库写入 | **无**（所有测试在系统临时目录） |
| 真实知识库迁移 | **不需要**（注释在卡片 Markdown 正文内，独立版本号） |

## 2. 新增文件

| 文件 | 职责 |
|---|---|
| `config-templates/protocols/linguistics.md` | 语言学阅读协议：L0–L7 分析层级、卡映射、隐喻/转喻程序、认识论状态、注释契约、质量自检 |
| `lib/linguistics/index.js` | 领域层 API 汇总 |
| `lib/linguistics/protocol.js` | 协议解析、模板复制、规范化哈希、快照 |
| `lib/linguistics/annotation.js` | 注释区块解析/序列化、稳定 `unit_id`、section upsert |
| `lib/linguistics/validate.js` | 注释枚举、隐喻结构、证据引用、替代解释策略校验 |
| `lib/linguistics/classify.js` | 语言学任务类型与既有十层优先级 |
| `lib/linguistics/map-schema.js` | L0–L7 / unit_type → 既有十层映射 |
| `lib/linguistics/retrieve.js` | 基于既有 hybrid 检索的候选召回与单位过滤 |
| `test/linguistics-*.mjs` | 8 个专项测试（协议、指纹、卡片、注释、现象、图式、检索、元学习） |
| `reports/linguistics-integration/preflight.md` | Phase 0 工程体检 |
| `reports/linguistics-integration/acceptance.md` | 验收结果 |
| `reports/linguistics-integration/development-report.md` | 对外开发报告 |

## 3. 修改文件

| 文件 | 变更 |
|---|---|
| `index.js` | `READ_ONLY` 增加 `hkb_linguistic_search` |
| `lib/tools/index.js` | `hkb_init` 改用 `ensureProtocolTemplates`；`hkb_learn_next` / `hkb_auto_learn` 增加 `protocol_id`；`hkb_context_packet` task_type 枚举扩展；新增 `hkb_linguistic_search` |
| `lib/learn/worker.js` | 协议快照优先；扩展协议指纹分支；语言学提示词与注释生成；单元级预校验 |
| `lib/learn/coordinator.js` | 向 `prepareChapter` 透传 `protocolSnapshot` |
| `lib/learn/job-runner.js` | 提交时保存快照；resume 复用快照；`protocol` 身份回显 |
| `lib/learn/job-store.js` | job 顶层保存 `protocol_snapshot`；`jobSummary` 只暴露 id/hash/source |
| `lib/knowledge/store.js` | 保存时解析/校验注释；坏块不阻断写入但降级 `needs_review`；结果携带 `linguistics` 摘要 |
| `lib/knowledge/quality.js` | 复核时增加注释结构/证据问题与摘要 |
| `lib/schema/compile.js` | 六个语言学任务类型、十层优先级、语言学候选召回、预算裁剪与证据去重 |
| `lib/meta/strategy.js` | 基线增加 `retrieval.linguistic.{enabled,candidate_limit,require_alternative_analysis}` |
| `lib/meta/test-cases.js` | 可观测字段 + 语言学探针/不变式 |
| `lib/meta/store.js` | `status.effective` 暴露语言学策略 |
| `lib/core/errors.js` | 新增 4 个错误码（不改旧码） |
| `README.md` / `docs/DELIVERY-MANUAL.md` | 工具/协议/测试与回滚说明 |

## 4. 分阶段实现

### Phase 1：协议接入

- `hkb_init` 首次复制 7 份协议；已有文件一律不覆盖（用户改过的协议不会被模板覆盖）。
- `hkb_learn_next(protocol_id)` 与 `hkb_auto_learn(protocol_id)` 都通过同一 `resolveLinguisticsProtocol` 解析；省略参数时保持原 `book.primary_discipline` 路径。
- 自动学习在提交时把 `{id,hash,source,extension,text}` 快照写入 job；coordinator/worker/resume 只读快照。
- 指纹：`linguistics` 使用 `ext:<id>:<规范化哈希>` 分支；六份既有学科仍用 `sha256(protocol)` 公式，旧章节不会因本次接入被判定为未学习。

### Phase 2：卡片兼容与注释

- 注释位于正文，使用 `hkb-linguistics-annotation/v1`，不写 frontmatter。
- `unit_id = la_ + sha256(book|chapter|unit_type|规范化表达|anchor_snippet)[:16]`，重复学习覆盖同一单元。
- 保存路径校验：枚举、隐喻源域/目标域/映射对、`supported` 必须有证据、证据必须可回查；未知版本保留原文并警告；坏 JSON 只报错，正文按原样落盘。
- 自动学习：模型给出的 `linguistic_units` 必须逐字命中本章正文；单元先单独校验，只把合法单元写入卡片；所有单元证据同时并入卡片 evidence，保证可从 frontmatter 回查。

### Phase 3：图式与上下文包

- 新增六个任务类型：`linguistic_analysis`、`sense_disambiguation`、`frame_analysis`、`metaphor_metonymy_analysis`、`pragmatic_analysis`、`discourse_analysis`；仅改变既有十层的优先级。
- `hkb_context_packet` 在语言学任务下从既有 hybrid 结果召回带注释的卡片，返回候选、单元、证据、召回理由与候选政策；被预算裁剪时写入 `dropped_for_budget`。
- 非语言学问题不调用语言学召回；无匹配仍返回既有 `NO_SCHEMA_MATCH`。

### Phase 4：混合检索

- 新工具 `hkb_linguistic_search`：hybrid 找候选卡 → 解析注释 → 按 `unit_type` / `mechanism` / `knowledge_kind` 过滤。
- 不新增索引、不新建向量库、不改融合权重；相似度只写入 `recall`，不生成同义/隐喻/谱系关系。
- 无注释卡跳过；无匹配返回明确 `gap`；向量不可用时降级并在结果标注。

### Phase 5：元学习治理

- 基线新增 3 个有真实读取者的字段：
  - `enabled` / `candidate_limit` → `schema/compile.js` 与 `retrieve.js`；
  - `require_alternative_analysis` → `knowledge/store.js` 与 `quality.js`。
- `meta/test-cases.js` 增加可观测字段与两个探针；沙盒能证明“改动确实翻转行为”。
- 批准仍要求 `approve:<proposal_id>:<hash12>`；未批准不发布；回滚恢复旧哈希，消费者行为随活动策略恢复。

## 5. 兼容性承诺与证据

| 承诺 | 证据 |
|---|---|
| 旧卡片无注释时不产生额外行为 | `linguistics-card-compat-check`（普通卡保存/读取/版本） |
| 五种卡类型不变 | `linguistics-card-compat-check`（第六类型被拒） |
| 旧协议不被覆盖 | `linguistics-protocol-check`（用户编辑保留、二次初始化 0 复制） |
| 旧指纹公式不变 | `linguistics-fingerprint-check`（无快照/显式旧协议均等于旧公式） |
| 十层/11 维不变 | `linguistics-schema-compile-check`（10 层名称断言、无语言学维度） |
| 相似度不升级为关系 | `linguistics-retrieval-check`（无 `metaphor_maps_to` 等字段） |
| 未批准策略不生效 | `linguistics-meta-learning-check`（发布前阻断、回滚恢复） |
| 不写活库 | 所有测试 root 在系统临时目录；测试不读取 `humanities-kb-live` |

## 6. 回滚

1. 策略回滚：`hkb_meta_learning action=rollback version=1.0.0 reason=…`（若发布过语言学策略）。
2. 代码回滚：`backups/linguistics-integration-20261128-200548/` 覆盖 13 个修改文件；删除 7 个 `lib/linguistics/` 文件、协议模板与 8 个测试。
3. 数据回滚：不需要批量迁移；注释在 Markdown 正文，删除区块即回旧语义，索引可重建。
4. 回滚后回归：`config-check`、`chain-check`、`index-parity-check`、`hybrid-check`、`learning-lease-check`、`dispatch-check` 与全部 `linguistics-*`。

## 7. 未做/边界

- 未新增独立关系存储；细粒度语言学关系仍只存在于注释，不进入通用关系 JSONL 或谱系。
- 未新增索引字段、未改 embedding / 分块 / 融合权重。
- 未对 `humanities-kb-live` 执行迁移、重建、批量学习或状态重置。
- 真实云端模型的端到端语言学学习未在本次自动执行（需要凭据与用户授权）；worker 的注释生成路径由 fake provider 测试覆盖。
- 面板未新增路由；面板初始化会按目录自动复制新协议（无需改面板代码）。
