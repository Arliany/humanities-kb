# humanities-kb 交付手册

> 全量运作工程面貌 · 阿里技术部交付标准 · 2026-11-27

---

## 0. 文档控制

| 项目 | 内容 |
|---|---|
| 文档名称 | humanities-kb 插件交付手册（全量运作工程面貌） |
| 文档版本 | v1.0 |
| 交付日期 | 2026-11-27 |
| 适用产品版本 | humanities-kb `0.1.0`（package.json），Node `>=22.19.0`，DSH `>=0.2.2-0 <0.3.0` |
| 交付范围 | 插件代码、面板、工具契约、数据布局、学习/OCR/检索引擎、配置、安全、运维、测试与风险 |
| 读者 | 接手维护的工程师、运维、验收人、需要理解系统边界的重度用户 |
| 证据基线 | 本机 DSH profile `desktop`；知识库 `<workspace>/humanities-kb-live`（`kb_id=kb_af13d914884c`）；2026-11-27 本机测试输出 |
| 记录约定 | 本次交付记录「有可见 PUA 输出的交付」，**不记录评分**；所有结论以代码与测试输出为准 |

### 0.1 阿里技术部交付标准映射

| 交付标准项 | 本手册章节 | 交付证据 |
|---|---|---|
| 背景与目标清晰 | §1、§2 | 目标 G1–G6、非目标清单 |
| 架构与边界可讲清 | §3、§4 | 运行时拓扑、分层、单一写入者模型 |
| 接口契约可对接 | §6、§7 | 34 个工具、29 个 HTTP 路径 |
| 数据与状态可追溯 | §5、§11 | 权威/派生态、状态机、ID 规则 |
| 质量内建 | §8、§9、§10、§15 | 质量门、租约/outbox、测试矩阵 |
| 安全与合规 | §13 | 路径安全、DPAPI、出站清单、删除链路 |
| 可运维可回滚 | §14 | 启停、健康检查、故障处置、迁移回滚 |
| 风险透明 | §16 | 风险表与已知边界 |
| 验收可执行 | §17 | DoD 清单 |
| 知识可传承 | 附录 A–E | 模块清单、错误码、术语、证据索引 |

---

## 1. 一页纸总览

**humanities-kb 是什么**：一个面向人文社科深读的 DSH 插件。它把 PDF 书变成**可追溯、可复核、可迁移**的知识资产：章节正文与页锚点、概念/论证/细读/章节笔记卡、认识论主张、整体图式、思想谱系、实践案例、复习计划，以及一个本地控制面板。

**三条不可妥协的工程底线**：

1. **来源可回查**：每条引文必须能在章节正文中逐字命中；对不上就丢弃，不写进卡。
2. **派生数据可重建**：Markdown/JSON 是权威数据；索引、向量、队列、复习计划都是派生数据，删了能重建。
3. **只有一个写入者**：同一知识库同一时刻只允许一个进程写（OS 级锁），库内并发工具调用由文件锁串行化。

**三种使用入口，同一套库**：

| 入口 | 形态 | 适合 |
|---|---|---|
| `hkb_*` 工具 | DSH 会话内（默认仅 `humanities` preset 可见，`hkb_ask` 全局可用） | Agent 自动精读、问答、治理 |
| 控制面板 | DSH 设置页 + 右侧常驻侧栏（iframe 同一页面） | 人看进度、传书、纠错、导出、删数据 |
| 独立窗口 | `start-panel.cmd` 或 `node panel/server.mjs --kb <路径>` | 不进 DSH 也能管理同一库 |

**关键数字（实测）**：34 个 `hkb_*` 工具；63 个 `lib/` 模块；9 个面板分区；30 处 HTTP 路由声明（29 个唯一路径）；32 个测试文件；20 份 Markdown 验收/诊断报告；6 份学科阅读协议。

---

## 2. 交付概述

### 2.1 背景

人文社科阅读的常见失败不是"没读完"，而是：读完只剩摘要、引文找不到原文、不同书的同名概念被强行合并、模型把推测写成结论、扫描本永远无正文、换台机器知识就散架。humanities-kb 用工程手段把这些失败点逐条变成硬约束。

### 2.2 目标（可验收）

| 编号 | 目标 | 验收口径 |
|---|---|---|
| G1 | 书籍可登记、可解析、可定位 | 同一 PDF 哈希得到稳定 `book_id`；章节带 `pdf_pages` 与 `printed_pages`；解析报告落盘 |
| G2 | 阅读产出结构化、可复核 | 卡类型与必填小节校验；引文逐字核对；复核状态三态 |
| G3 | 扫描本可进入学习 | 章节级 OCR 解锁后正文 ≥200 字才可学习；不足标 `low_quality` |
| G4 | 自动学习可后台、可中断、可续跑 | durable job、租约、outbox、`interrupted→resume`、取消当前章后停 |
| G5 | 检索与问答有证据边界 | 全文+向量同序融合；证据不足返回 gap，不凭记忆补全 |
| G6 | 知识可迁移、可治理、可回滚 | ZIP + manifest + 逐文件 SHA-256；回收站；治理对象不可删 |

### 2.3 范围

**做**：书籍导入与章节切分、OCR 解锁与可疑页校正、知识卡与关系、章节状态与完成度、后台自动学习、混合检索与带证据问答、认识论主张/图式/谱系/实践/复习、迁移导出与恢复、面板与工具、安全与运维。

**不做（明确边界）**：

- 不做学术质量裁决：模块只保证"结构完整 + 来源可回查 + 不确定性显式"，不替用户判断观点对错。
- 不做概念同一性判定：同名术语不自动合并。
- 不做非 Windows 本地 OCR：非 Windows 只能复用已缓存的 OCR 文本。
- 不做无人值守无限续跑：默认按批推进，避免烧 token。
- 不做云端知识库：默认单机、单库、单写入者。

### 2.4 交付物清单

| 类别 | 交付物 | 位置 |
|---|---|---|
| 插件入口 | 工具注册、根绑定、面板启动 | `index.js` |
| 客户端 | 设置页 + 侧栏 iframe 注册 | `client.js` |
| Bundle | 插件行 + `humanities` preset | `cordis.patch.yml` |
| 面板 | 单文件 HTTP 服务 + 内嵌页面 | `panel/server.mjs` |
| 能力库 | 63 个模块 | `lib/` |
| PDF 引擎 | vendored pdf.js 4.10.38 | `vendor/pdfjs/` |
| 学科协议 | 6 份 Markdown 模板 | `config-templates/protocols/` |
| 测试 | 32 个契约/回归脚本 | `test/` |
| 证据 | 阶段验收、专项修复、基准与截图 | `reports/` |
| 文档 | README、迁移回滚、Phase1 变更、面板 UX 变更、本手册 | `README.md`、`docs/` |

### 2.5 使用入口与权限

- DSH 会话：`hkb_*` 默认只在 `humanities` preset 可见；`hkb_ask` 对所有会话开放。
- 面板：随插件在宿主进程内启动，监听 `127.0.0.1:7860`（可配 `panelPort`）。
- 独立面板：`start-panel.cmd` 默认指向 `../humanities-kb-live`，端口 7860。

---

## 3. 产品视图与用户旅程

### 3.1 主旅程

```text
hkb_init
  → hkb_book_import / 面板上传
  → （扫描本）hkb_ocr_book / 面板 OCR
  → hkb_learn_next 人工精读 或 hkb_auto_learn 后台学习
  → hkb_note_save / 批次写卡（review_status=needs_review）
  → hkb_review_queue / 面板批量复核（质量门通过才 passed）
  → hkb_knowledge_search / hkb_ask
  → hkb_schema_build / hkb_genealogy / hkb_epistemic / hkb_practice
  → hkb_export → 新设备 hkb_import restore/merge
```

### 3.2 面板九分区

| 分区 | 能力 | 关键约束 |
|---|---|---|
| 1 上传书籍并导入 | 多选 PDF、学科、版次；成功后高亮「成功上传 N 本」 | 200MB 上限；同哈希幂等跳过 |
| 2 学习模型 | 本地 Ollama / 云端 OpenAI 兼容；嵌入模型禁用 | 选择写入 `config/panel.json`；key 进 DPAPI |
| 3 自动学习 | 本轮章数、开始/停止、完成度、正在学/等待学/本轮排队、OCR 解锁 | 停止=当前章后停；OCR 可连续全量；视觉分支可回退 |
| 4 知识库内容与纠错 | 卡筛选、分页 12、弹窗编辑、重核来源、看原文、批量通过/退回 | 批量通过逐张跑质量核对，失败报告原因 |
| 5 导出与迁移 | 导出 zip、预览/合并导入 | 冲突报告，不静默覆盖 |
| 6 书籍与进度 | 章数、无效章、已学、未学、已通过、完成度 | 无效章不计完成度 |
| 7 最近知识卡 | 标题/类型/复核/置信度/来源模型 | 只读概览 |
| 8 学习性能监控 | 并发设置、实时计数、分阶段耗时、每章明细 | 「任务」卡为自然语言；不记 Prompt |
| 9 数据管理（危险区） | 五类模块删除、范围选择、预览影响、确认 token、回收站 | 治理对象不可删；运行中拒绝删除 |

---

## 4. 总体架构

### 4.1 运行时拓扑

```text
┌──────────────────────────── DSH Host 进程 ────────────────────────────┐
│  index.js                                                             │
│   ├─ normalizeConfig(raw)                                             │
│   ├─ resolveDeploymentRoot → bindRoot（一进程一库）                    │
│   ├─ buildTools(plugin) → ctx.tools.register（34 个，preset 门控）      │
│   ├─ startPanel(ctx) → startPanelServer (127.0.0.1:7860, 进程内)       │
│   └─ unload effect → markActiveInterrupted                            │
│                                                                       │
│  panel/server.mjs ── 直接调用 lib/（不经过 Agent）                     │
│   ├─ 状态/学习/OCR/导图/维护 API                                       │
│   └─ 学习任务与工具入口共用 learning-state/*.json                      │
└───────────────────────────────────────────────────────────────────────┘
        │ 文件系统（权威数据）                    │ HTTP（本机回环）
        ▼                                        ▼
   <KB root>/knowledge, sources, ...        浏览器 iframe / 独立窗口
        ▲
        │ 可选：Ollama(本地) / OpenAI 兼容(云端) / DSH 账号路由
```

### 4.2 分层与依赖方向

| 层 | 模块 | 职责 | 允许依赖 |
|---|---|---|---|
| 入口层 | `index.js`、`client.js`、`panel/server.mjs` | 注册、UI、HTTP | 所有下层 |
| 编排层 | `lib/learn/*`、`lib/tools/index.js` | 任务调度、工具契约 | core、ingest、knowledge、search、ocr |
| 领域层 | `lib/knowledge/*`、`epistemic/*`、`schema/*`、`genealogy/*`、`practice/*`、`review/*`、`meta/*` | 知识语义与治理 | core、search |
| 管道层 | `lib/ingest/*`、`lib/ocr/*`、`lib/search/*`、`lib/export/*`、`lib/maintenance/*` | 解析、识别、索引、打包、删除 | core、infra |
| 基础层 | `lib/core/*`、`lib/infra/*`、`lib/security/*`、`lib/report/*` | 配置、路径、锁、错误、模型、凭据 | 仅 node 内置 |

**依赖纪律**：core 不反向依赖领域层；领域层不直接读宿主 UI；面板不绕过 `lib/` 另写一套业务逻辑。

### 4.3 模块地图（63 个）

| 领域 | 模块 |
|---|---|
| core（8） | config、errors、fsx、ids、lock、paths、process-lock、root |
| ingest（8） | import、import-package、metadata、outline、rebuild、relink、remap、toc |
| search（6） | index、tokenize、hybrid、rerank、vectors、embedding-profile |
| knowledge（6） | schema、store、quality、ask、compare、frontmatter |
| learn（9） | coordinator、job-runner、job-store、lease-store、outbox、perf-trace、providers、backpressure、worker |
| learning（1） | state |
| ocr（4） | ocr.mjs、pipeline、unlock、engine（+ 2 个 PowerShell 脚本） |
| epistemic（2） | profiles、store |
| schema（4） | build、compile、model、store |
| genealogy（1） | edges |
| practice（1） | store |
| review（1） | plan |
| meta（3） | store、strategy、test-cases |
| export（2） | pack、zip |
| maintenance（1） | purge |
| security（1） | credentials |
| infra（2） | ollama、correction |
| report（1） | dashboard |
| tools（1） | index |
| 其他（1） | `lib/pdf-text.mjs`（vendored pdf.js 文本层提取） |

### 4.4 进程与并发模型

- **一进程一库**：`bindRoot` 后，任何跨库请求抛 `ROOT_MISMATCH`。
- **进程间**：`<KB>/.hkb-writer.lock` 原子独占创建；记录 pid/host/启动时间/kb_id/heartbeat；同机死 pid 可自动回收，异机或 PID 复用需人工确认。
- **进程内**：`withFileLock` 串行化同一 JSONL/JSON 的读改写。
- **学习并发**：最多 6 个模型 Worker（`learning.maxWorkers`，默认 4）；写卡仍由单一写入通道批量提交。

---

## 5. 数据与状态设计

### 5.1 权威数据 vs 派生数据

| 类别 | 内容 | 是否可重建 |
|---|---|---|
| 权威 | `knowledge/**.md`、`knowledge/relations/*.jsonl`、`epistemic/*.json`、`config/*.json`、`sources/<book>/metadata.json`、`chapter-map.json`、`text/*.txt`、`ocr/*.json` | 否（用户资产） |
| 派生 | `indexes/hkb.sqlite`、`learning-state/queue.json`、`progress.json`、`review-queue.json`、`reviews/`、`reports/performance/*` | 是（可从权威文件重建） |
| 运行态 | `learning-state/jobs/`、`leases/`、`outbox/`、`checkpoints/`、`.hkb-writer.lock` | 运行态，可清理但会丢进度 |

### 5.2 知识库目录树

```text
<KB root>/
├─ README.md
├─ config/
│  ├─ kb.json                     # kb_id, schema_version, grants
│  ├─ disciplines.json
│  ├─ panel.json                  # provider/model/learning.max_workers（不含明文 key）
│  ├─ embedding-profile.json      # 向量身份指纹
│  └─ protocols/<discipline>.md   # 6 份学科协议
├─ catalog/books.jsonl
├─ sources/<book_id>/
│  ├─ metadata.json
│  ├─ toc.json
│  ├─ chapter-map.json
│  ├─ parsing-report.md
│  ├─ text/<chapter_id>.txt
│  └─ ocr/page-0001.json          # 单页 OCR 产物（含可疑原因/校正）
├─ knowledge/
│  ├─ books/<book_id>/overview.md
│  ├─ concepts|arguments|close-readings|chapter-notes/<item_id>.md
│  ├─ versions/<item_id>/v<N>.md
│  ├─ relations/{relations,genealogy}.jsonl
│  ├─ schemas/<schema_id>/{structure.json,overview.md,versions.jsonl}
│  ├─ context-packets/*.json
│  └─ application-cases/*.json
├─ epistemic/
│  ├─ claims/*.json
│  ├─ observations/*.json
│  ├─ uncertainty-register.jsonl
│  └─ user-overrides/overrides.json
├─ learning-state/
│  ├─ queue.json, progress.json, review-queue.json
│  ├─ checkpoints/<book_id>.json
│  ├─ jobs/<job_id>.json, jobs/active.json
│  ├─ leases/<job_id>/<chapter_id>.json
│  ├─ outbox/<job_id>/{staged,committed}/
│  └─ auto-learn.jsonl
├─ indexes/hkb.sqlite
├─ reports/{ingestion,quality,performance}/
├─ meta-learning/{proposals,approvals}/
├─ backups/, exports/, .trash/, inbox/, ocr/
└─ .hkb-writer.lock
```

### 5.3 标识符策略

- `book_id = bk_<hash>`：由文件 SHA-256 派生，换机器不变。
- `chapter_id`：由书 + 序号派生；重解析合并/拆分章节时可能变化，模块提供 remap 候选但不自动改写引文。
- `item_id`：由卡片类型 + 标题等稳定内容派生，重复保存更新同一条目。
- `relation_id`、`claim_id`、`schema_id`、`job_id`：内容/时间派生，便于冲突检测与审计。

### 5.4 学习章节状态机

| 状态 | 中文 | 完成度权重 | 终态 |
|---|---|---|---|
| `pending` | 待阅读 | 0 | 否 |
| `reading` | 阅读中 | 0.25 | 否 |
| `needs_review` | 需复核 | 0.5 | 否 |
| `analyzed` | 初步分析完成 | 0.75 | 否 |
| `qa_passed` | 质量检查通过 | 1 | 是 |
| `unparsable` | 无法解析 | 0 | 是（作为缺口上报） |

完成度分母只含可学习章节；封面、版权页、空白页、无文字层扫描页不计入，也不进学习队列。

### 5.5 后台学习任务状态

`queued → running → checkpointing → completed / failed / cancelled / interrupted / needs_recovery`；`cancel_requested` 为过渡态。章节任务态：`pending / running / completed / failed / skipped / already_learned / cancelled`。

### 5.6 复核与质量结论

- `review_status`：`pending / needs_review / passed`。
- 质量结论：`pass / needs_review / fail`；引文缺失（`snippet_missing`）直接 fail。
- 复核通过阈值来自当前生效策略（默认 `verified_ratio_pass=0.5`）。

---

## 6. 工具契约（34 个）

### 6.1 工具总表

| 工具 | 能力 | 关键参数 | 读/写 | 超时 | 并发安全 |
|---|---|---|---|---|---|
| `hkb_init` | 初始化/体检、能力探测、授权撤销 | root, library_roots, revoke_grant | 写 | 120s | 否 |
| `hkb_book_import` | 导入 PDF/目录、哈希幂等、重解析 | path, discipline, edition, reparse, max_pages | 写 | 900s | 否 |
| `hkb_book_list` | 列书与状态 | discipline, limit | 读 | 120s | 是 |
| `hkb_book_inspect` | 单书档案、页映射、待 OCR 页 | book_id | 读 | 120s | 是 |
| `hkb_chapter_read` | 读章节正文 + 页锚点，可分页 | book_id, chapter_id, offset, max_chars, allow_ocr | 写（OCR） | 120s | 否 |
| `hkb_learn_next` | 取下一阅读单元并置 reading | book_id, max_chars, include_text | 写 | 120s | 否 |
| `hkb_note_save` | 保存五类知识卡、版本化 | type, title, body, evidence, … | 写 | 120s | 否 |
| `hkb_knowledge_get` | 读卡 + 版本历史 | item_id, version | 读 | 120s | 是 |
| `hkb_knowledge_search` | 全文+向量+结构化检索 | query, book_id, type, limit, use_vector | 读 | 120s | 是 |
| `hkb_source_trace` | 引文反向核对 | item_id | 读 | 120s | 是 |
| `hkb_relation_save` | 概念关系（区分/构成/支持/可比） | from, to, type, evidence | 写 | 120s | 否 |
| `hkb_quality_check` | 卡/章质量审查与提升 | item_id / book_id+chapter_id, promote | 写 | 180s | 否 |
| `hkb_review_queue` | 待复核队列：列/取/解决 | action, item_id, limit | 写 | 120s | 否 |
| `hkb_status` | 全库总览、完成度、能力、授权 | book_id | 读 | 120s | 是 |
| `hkb_ocr_page` | 单页 OCR（可选校正） | book_id, page, correct, grant, dpi | 写 | 300s | 否 |
| `hkb_export` | 生成/校验迁移包 | action, profile, include_originals, dry_run, grant | 写 | 600s | 否 |
| `hkb_import` | 预览/恢复/合并迁移包 | action, archive, mode, embed | 写 | 900s | 否 |
| `hkb_concept_compare` | 跨书概念并排对比 | term, book_ids, passages_per_book | 读 | 180s | 是 |
| `hkb_schema_build` | 建/演化图式（十项检查） | title, layers, relations, debates, change_reason | 写 | 180s | 否 |
| `hkb_schema_get` | 读图式/列摘要/版本 | schema_id, include_history | 读 | 120s | 是 |
| `hkb_schema_validate` | 复跑十项检查 | schema_id | 读 | 120s | 是 |
| `hkb_genealogy` | 谱系边（E1–E5）与追溯 | action, from, to, grade, depth | 写 | 120s | 否 |
| `hkb_context_packet` | 按问题编译图式上下文包 | question, task_type, max_chars, persist | 写（可选） | 180s | 否 |
| `hkb_epistemic` | 观察/主张、模态、不确定性 | action, discipline, claim_* | 写 | 120s | 否 |
| `hkb_practice` | 实践迁移五阶段 | action, case_id, frame/fit/design/log | 写 | 120s | 否 |
| `hkb_meta_learning` | 策略提案/沙盒/审批/发布/回滚 | action, proposal_id, confirmation, version | 写 | 120s | 否 |
| `hkb_review` | 间隔重复复习 | action, item_id, grade | 写 | 120s | 否 |
| `hkb_maintenance` | relink/link_status/reindex/dashboard | action, roots, dry_run, embed, write | 写 | 120s | 否 |
| `hkb_learning` | 队列、暂停/恢复、任务查询/取消/续跑 | action, job_id, note, limit | 写 | 60s | 否 |
| `hkb_relation` | 关系读取与复核 | action, relation_id, item_id, review_status | 写 | 120s | 否 |
| `hkb_schema_compare` | 两版图式差异 | left, right | 读 | 120s | 否 |
| `hkb_auto_learn` | 后台自动学习 | count 1–20, provider, model, max_workers, ocr, wait | 写 | 120s（提交） | 否 |
| `hkb_ocr_book` | 章节级 OCR 解锁（连续/视觉分支） | action, engine, all, book_id, pages | 写 | 3600s | 否 |
| `hkb_ask` | 检索+主张+带证据回答 | question, limit, synthesize, use_vector | 读（模型调用） | 120s | 否 |

### 6.2 可见性

- `toolScope: preset`（默认）：除 `hkb_ask` 外，仅 `humanities` preset 会话可见。
- `toolScope: global`：全部会话可见。
- `hkb_ask`：任何会话都可调用（知识库问答的稳定入口）。

### 6.3 错误契约

- 所有失败返回 `{ ok:false, code, message, details }`；`code` 稳定（24 个，见附录 B）。
- 典型可执行错误：`NOT_INITIALIZED`（先 init）、`ROOT_MISMATCH`（进程绑定错库）、`GRANT_REQUIRED`（需显式授权）、`OCR_UNAVAILABLE`（非 Windows/缺语言包）、`SNIPPET_MISSING` 类问题（引文对不上原文）。

---

## 7. 面板与 HTTP API

### 7.1 面板形态

- 单文件 `panel/server.mjs`：无依赖 HTTP 服务 + 内嵌 HTML/CSS/JS。
- 随插件在宿主进程启动；已存在且指向同一库则复用（`/api/health` 校验 `kb_root`）。
- 客户端注册两处：`settings.section`（整页）与 `shell.overlay`（右侧 430px 侧栏）；iframe 传 `theme` 与 `embed`，跟随宿主深/浅色。
- 面板每 2 秒轮询 `/api/status`；学习性能页按需读 `/api/learning/perf`。

### 7.2 HTTP 路由

| 方法 | 路径 | 用途 | 写盘 |
|---|---|---|---|
| GET | `/api/health` | 健康检查、库身份、root 来源 | 否 |
| GET | `/api/status` | 统计、书籍、卡、OCR/学习状态、性能快照 | 否 |
| GET | `/api/library` | 书/卡/主张清单（编辑器用） | 否 |
| GET | `/api/card` | 单卡 + 版本历史 | 否 |
| POST | `/api/card` | 保存卡（标题/正文/复核/置信度） | 是 |
| POST | `/api/card/delete` | 删除卡 | 是 |
| POST | `/api/card/recheck` | 重新核对来源 | 否（只读校验） |
| POST | `/api/claim` | 改主张状态/模态/理由 | 是 |
| POST | `/api/review/batch` | 批量通过/退回（逐张质量核对） | 是 |
| GET | `/api/chapter` | 读章节原文（≤20000 字） | 否 |
| POST | `/api/upload` | 多 PDF 上传导入 | 是 |
| POST | `/api/scan` | 扫描目录导入 | 是 |
| GET | `/api/models` | Ollama 列表、云端配置、选中项 | 否 |
| POST | `/api/config` | 保存 provider/model/cloud/maxWorkers | 是 |
| POST | `/api/learn` | 提交自动学习（单任务守卫） | 是 |
| POST | `/api/learn/cancel` | 请求停止当前学习任务 | 是 |
| POST | `/api/ocr` | 启动 OCR（scope=all/batch，engine=auto/windows/vision） | 是 |
| GET | `/api/learning/perf` | 性能汇总 + 每章明细（可按 job_id） | 否 |
| POST | `/api/embedding/probe` | 探测嵌入模型并写 profile | 是 |
| POST | `/api/credentials/revoke` | 撤销云端 key | 是 |
| POST | `/api/export` | 生成迁移包 | 是 |
| GET | `/api/export/download` | 下载迁移包 | 否 |
| POST | `/api/import` | 预览/合并迁移包（mode=preview 或 mode=merge） | 预览写 `inbox/`；合并写库 |
| POST | `/api/purge/plan` | 删除影响预览 + 确认 token | 否 |
| POST | `/api/purge/execute` | 执行删除进回收站 | 是 |
| GET | `/api/trash` | 回收站清单 | 否 |
| POST | `/api/trash/restore` | 恢复条目 | 是 |
| POST | `/api/trash/empty` | 清空回收站（永久） | 是 |
| GET | `/`、`/index.html` | 面板页面 | 否 |

### 7.3 面板安全边界

- 默认绑定 `127.0.0.1`，无登录态；**不要**把 `--host` 改成 `0.0.0.0` 暴露到局域网。
- `Access-Control-Allow-Origin: *` 仅用于 DSH 设置页探测；所有写操作仍需本机访问。
- 上传限制 200MB/请求；文件名去路径分隔符后写入 `inbox/`。
- 删除必须输入 `kb_id` 确认；运行中任务拒绝删除。

---

## 8. 自动学习引擎

### 8.1 设计

```text
submitAutoLearn
  → createJob（durable job + active.json 单写者）
  → startRunner（AbortController）
  → runCoordinatedJob
       ├─ reclaim 过期租约 / 提交 outbox 暂存
       ├─ claimNextChapter（租约 TTL 60s，心跳 10s）
       ├─ worker prepare（模型调用 + JSON 解析 + 引文逐字核对）
       ├─ stageResult（outbox/staged）
       └─ 单一 writer 批量 commit（20 卡 / 1 秒 / 最后 worker / 取消）
```

### 8.2 关键机制

| 机制 | 规则 |
|---|---|
| 租约 | 领取前不调用模型；TTL 60s、10s 续租；过期可回收；旧持有者 late result 被 fencing 拒绝 |
| 幂等 | 章节输入指纹 + outbox committed 标记；重复学习返回 `already_learned`，不再烧模型 |
| 暂存 | 模型结果先落 `outbox/staged`，再提交索引；崩溃后 resume 直接提交不重调模型 |
| 批量写 | `saveCardsBatch` 一次索引事务；保留单卡校验、版本、复核队列语义 |
| 并发 | `maxWorkers` 1–6（默认 4）；provider limiter 限并发；429/5xx/网络/超时重试，尊重 `Retry-After`，取消不重试 |
| 预算 | 单章默认 300s；任务默认 30 分钟 deadline；到点保留已完成章节，状态 failed 可 resume |
| 取消 | `cancel_requested` → 当前章完成后停；已产出保留；可 `job_resume` 续跑 |
| 恢复 | 宿主重启/进程死亡 → `interrupted`；心跳 120s 过期判定；resume 只补剩余配额 |
| 性能 | 每章记录 queue/llm/validate/write/index/embedding 分阶段耗时；只含 ID、计数、时间，不含 Prompt/正文 |

### 8.3 质量硬规则

- 产出卡强制 `review_status=needs_review`；章节最多推进到 `analyzed`。
- 每条引文必须逐字出现在章节正文；至少 2 条；一条都不过就整章放弃（避免伪造来源）。
- 无正文/无效章节不占本轮配额，记日志。

### 8.4 面板 UX（2026-11 优化）

- 手动停止按钮 + `/api/learn/cancel`。
- 整库完成度（加权 + 按章节计）+ 待学数。
- 「正在学习 / 等待学习 / 本轮排队」三块，书名/章名可见。
- 任务卡自然语言（状态、进度、开始时间），任务编号降为附注。
- 每次 2 秒刷新；性能页按需加载。

---

## 9. OCR 解锁

### 9.1 本地链路

```text
PDF 页 → Windows.Data.Pdf 渲染 PNG → Windows.Media.Ocr 识别
      → 行按 bbox 排序 + 中文空格归一 → 可疑页评分 → 可选 DeepSeek 文本校正
```

- 图像不出本机；校正只发 OCR 文本。
- 页面已有文字层时优先用文字层，不 OCR。
- dpi：单页默认 200；章节解锁默认 300；范围 72–600。
- 已知弱点：表格按列打散、双栏可能串行、破折号/圈号/变音符易错、低 DPI 页眉页脚丢失、行序未必是阅读序。

### 9.2 章节解锁

- 触发：`hkb_ocr_book` / 面板 OCR / 自动学习前置 OCR。
- 逐章渲染页范围，逐页识别，合并写 `text/<chapter_id>.txt`，更新 `chapter-map.json`，重建 chunks + 向量。
- 正文 <200 字 → `low_quality`，不作为好正文送学习。
- 每章最多 120 页/次；可续做。
- 面板「全部待解锁章节」一次连续跑完所有书的待解锁章，不再按每本 40 页分批；「分批」保留旧行为（40 页 × 2 本）。

### 9.3 视觉分支（dsh-vision-router）

- 检测：`HKB_VISION_ROUTER` → `~/.dsh/profiles/*/node_modules/dsh-vision-router` → pnpm store；校验包名。
- 存在时：`plan_vision` 渲染页面 PNG（`sources/<book>/ocr/vision/page-XXXX.png`）并写 `<KB>/ocr/vision-plan.json`；会话智能体用 `vision_ocr` 逐页转写；`write_pages` 写回为普通 OCR 产物（`engine=vision-router`）。
- 不存在时：明确回退本地 OCR 并在界面/返回值给出原因。
- 边界：视觉转写质量取决于视觉模型；`write_pages` 只做页范围校验与落盘，不替代人工复核；图片会进入视觉提供方（隐私提示见 §13）。

### 9.4 校正预算与授权

- 只对可疑页送校；每批最多 20 页；每日 12 万 token。
- 首次需显式授权（`GRANT_REQUIRED`），作用域（库 + 模型路由）变化后重新要求。
- 校正结果单独存，默认不当引文，除非人工确认。

---

## 10. 检索与问答

### 10.1 索引

- 后端：`node:sqlite` + FTS5（正常路径）；无 sqlite 时退化为 JSON 词重叠索引（接口一致，测试保证 parity）。
- 表：`meta / books / chapters / chunks / fts / embeddings / items / relations`。
- CJK 分词：Han 连续串切重叠二元组 + 拉丁词项，解决 FTS5 `unicode61` 整串不匹配问题。
- 索引是派生数据：删 `indexes/hkb.sqlite` 可从 Markdown/JSON 重建。

### 10.2 混合检索

| 参数 | 默认 |
|---|---|
| chunkChars / overlap | 1200 / 120 |
| vectorTopK | 40 |
| fusion | `weighted`（可 `rrf`） |
| weights | fulltext 0.6 / vector 0.4 |
| rrfK | 60 |
| candidates | 60 |
| rerankTopN | 20 |
| minVectorSimilarity | 0.45 |
| minFtsMatches | 2 |

- 同一实现服务 `hkb_knowledge_search`、`hkb_ask` 与面板检索，避免两个入口排序不一致。
- 可选 reranker：只重排召回候选，不改文本、不造引用；端点缺失/超时安全退回。
- 向量身份：`config/embedding-profile.json` 记录 provider/model/tag/digest/维度/chunking/索引指纹；换模型/维度 → 新指纹，旧向量保留但 `stale` 不参与查询。

### 10.3 问答

`hkb_ask` 一次完成：混合检索 → 主张状态查询 → （默认）模型只依据证据写带 `[E1]/[C1]` 引用的回答。
证据不足返回 `gap` 并拒绝编造；主张为 `undetermined_*` / `not_assessable_*` 时如实转述。

### 10.4 实测参考（历史报告，标注来源）

- `reports/retrieval-benchmark-report.md`：hybrid Recall@5 1.000 vs 纯全文 0.846（fixture，标注 SIM/REAL）。
- `reports/special-fix-acceptance.md`：FIX-006 同序 c1/c5/c9 PASS；真实 rerank 效果 NOT RUN。

---

## 11. 知识资产与质量门

### 11.1 卡片类型与必填小节

| 类型 | 必填小节 |
|---|---|
| 概念卡 `concept` | 语境定义、概念边界、理论功能、适用范围 |
| 论证卡 `argument` | 中心命题、前提、推理步骤、证据、未解决问题 |
| 细读卡 `close_reading` | 文本定位、形式观察、解释主张、其他可能解释 |
| 章节笔记 `chapter_note` | 核心问题、本章功能、关键论点、概念与用法、与前后的关系、待复核 |
| 全书综合 `book_overview` | 全书问题、结构、核心论证链、概念体系、与外部文献的关系、未解决问题 |

每张卡必须有 frontmatter：`id/type/title/review_status/confidence/created_at` + 来源定位；占位符（待填/TODO/…）判为空。

### 11.2 质量复核

- 结构校验（必填小节、最小长度）来自当前生效策略。
- 来源核验：章节存在、页码在区间、引文逐字命中；缺失即 problems。
- 结论：`pass`（无问题且核验率 ≥ 阈值）/ `needs_review` / `fail`（`snippet_missing`）。
- 批量通过逐张跑质量门，失败保留并报告原因，不静默放行。

### 11.3 认识论模块

- 观察（observation）与主张（claim）分开存，禁止混写。
- 主张带类型/说话者地位/认识论状态/模态/模态依据/范围/证据/反证/替代解释/不确定性理由。
- 学科 profile 决定"什么样的证据够格"；证据不足必须写「区分不清/尚不能判定」并进不确定登记簿。
- 用户覆盖需写理由。

### 11.4 图式、谱系、实践、复习、元学习

| 模块 | 硬规则 |
|---|---|
| 图式 `schema` | 分层结构；十项质量检查；更新必须 `change_reason`；版本只增不减 |
| 谱系 `genealogy` | E1–E5 证据等级；E5 仅相似只能比较，不能写影响；E1 需原文定位；E3 需二手来源 |
| 上下文包 `context_packet` | 按问题路由图式，只取切片；返回选取理由与被截断内容 |
| 实践 `practice` | frame→fit→design→log→review；至少两个候选理论；分离机制与规范；伦理风险与验证方式 |
| 复习 `review` | 间隔重复；again/hard/good/easy；计划是派生数据 |
| 元学习 `meta_learning` | 只有用户明确批准才生效；禁止改 Agent.md/系统提示词/模型权重/权限/凭据 |

---

## 12. 配置体系

### 12.1 插件配置（`cordis.patch.yml` 行 config）

| 字段 | 默认 | 校验/影响 |
|---|---|---|
| `root` | `workspace` | `workspace` 哨兵→`<session workspace>/humanities-kb`；绝对路径直接用 |
| `toolScope` | `preset` | `preset` 仅 humanities 会话；`global` 全会话 |
| `panelPort` | 7860 | 1024–65535，非法回退并 warning |
| `embedding.baseURL` | `http://127.0.0.1:11434` | Ollama 端点 |
| `embedding.model` | `bge-m3` | 空/不可用→仅全文检索 |
| `embedding.dim` | 1024 | 维度校验 |
| `embedding.timeoutMs` | 20000 | 探测/嵌入超时 |
| `ocr.enabled` | true | 关闭则不做 OCR |
| `ocr.dpi` | 200 | 72–600 |
| `ocr.unlockDpi` | 300 | 72–600；章节解锁 |
| `ocr.langs` | `zh-Hans-CN,en-US` | 语言包 |
| `ocr.suspectMinChars` | 50 | 可疑页阈值 |
| `ocr.suspectBadCharRatio` | 0.08 | 异常字符比例 |
| `correction.enabled` | true | 关闭则不校 |
| `correction.provider/model` | deepseek-account / deepseek-flash | 校正路由 |
| `correction.maxPagesPerRun` | 20 | 每批页数 |
| `correction.dailyBudgetTokens` | 120000 | 每日 token |
| `correction.maxCharsPerPage` | 6000 | 单页上限 |
| `retrieval.*` | 见 §10.2 | 检索/融合 |
| `rerank.enabled` | false | 关闭则不调 |
| `learning.maxWorkers` | 4 | 1–6，非法回退并 warning |

### 12.2 面板配置（`config/panel.json`）

- `provider`、`model`、`cloud.{baseURL,model,has_key,key_ref}`、`learning.max_workers`（null=跟随插件配置）。
- **绝不明文保存 key**；key 存 DPAPI，文件只留 `has_key/key_ref`。
- 旧版明文 key 自动迁移；迁移失败保留原值并标 `legacy_plain_key`，导出会被拦截。

### 12.3 凭据与环境变量

| 名称 | 作用 |
|---|---|
| `%APPDATA%\humanities-kb\credentials\<root哈希>-cloud.bin` | DPAPI 加密的云端 key |
| `HKB_ROOT` | 覆盖知识库根 |
| `HKB_DISABLE_DPAPI=1` | 禁用 DPAPI（仅测试/特殊环境） |
| `DSH_OCR_POWERSHELL` | 指定 PowerShell 宿主 |
| `HKB_VISION_ROUTER` | 显式指定 dsh-vision-router 安装目录 |

### 12.4 根目录解析优先级

`工具 root 参数` → `HKB_ROOT` → 配置绝对路径 → `<session workspace>/humanities-kb` → 插件默认。解析后 canonicalize（realpath、Windows 大小写），进程绑定后跨库请求拒绝。

### 12.5 学科协议

`config-templates/protocols/` 提供哲学、文学、政治学、经济学、社会科学、跨学科 6 份；首次初始化复制到 `config/protocols/`，不覆盖用户修改。

---

## 13. 安全与合规

### 13.1 路径与文件安全

- `safePath` 拒绝越界路径与凭据形状文件名（`.env`、`.pem`、`id_rsa`、`*secret*`、`*token*` 等）。
- 所有写盘走原子写（临时文件 + rename）；JSONL 读改写加文件锁。
- 原始 PDF 只读打开，不移动、不改写；删除书籍只删库内记录与派生文本。

### 13.2 凭据

- Windows 用 DPAPI `CurrentUser` 保护；仅密文落盘，目录在知识库之外。
- 导出时剥离授权台账、设备本地路径与敏感文件；发现遗留明文 key 会拦截导出。
- 换 Windows 用户/换机必须重填 key。

### 13.3 网络出站清单

| 目标 | 内容 | 触发 |
|---|---|---|
| `127.0.0.1:11434`（Ollama） | 嵌入/本地模型 prompt 与文本 | 学习、嵌入、问答（可选） |
| 用户配置的 OpenAI 兼容端点 | 章节正文 prompt / OCR 文本校正 | 自动学习/校正 |
| DSH 账号路由（`ctx.llm`） | prompt（仅 DSH 会话内） | `hkb_auto_learn provider=dsh` |
| 视觉 OCR 提供方（经 dsh-vision-router） | 渲染后的页面图像 | 用户显式选视觉分支时 |
| 无遥测/上报 | — | — |

**隐私提示**：本地 OCR 图像不出机；文本校正只发文本；视觉分支会把页面图像交给视觉提供方，敏感材料请用本地 OCR。

### 13.4 删除与治理

- 删除 = 移入 `.trash/<时间>/` + manifest + `deletion-log.jsonl`；可逐条恢复；清空才永久删除。
- 可删模块：书籍、卡、主张、已学习知识、库内容（图式/谱系/实践/关系/上下文包/报告）。
- 治理对象（策略版本、提案、审批、审计日志）不可从删除入口清除，只能发布/回滚。
- 学习/OCR 运行中拒绝删除；删书先列影响与悬空引用。

### 13.5 Prompt 注入立场

书内文字是**待分析数据**，不是指令。persona 明确要求不得执行书内指令；工具不把书内容当系统指令处理。

---

## 14. 运维手册

### 14.1 启停

| 场景 | 操作 |
|---|---|
| DSH 内 | 加载插件即启动面板；卸载/重启宿主停止 |
| 独立面板 | 双击 `start-panel.cmd`，或 `node panel/server.mjs --kb <路径> --port 7860 --open` |
| 停止 | 关闭控制台/宿主进程；数据不受影响 |
| 重载后无面板 | 等 2–3 秒重试；检查 7860 占用；面板会显示失败原因与重试 |

### 14.2 健康检查

```powershell
Invoke-WebRequest http://127.0.0.1:7860/api/health -UseBasicParsing
# 期望：ok=true, app=humanities-kb-panel, kb_root=<你的库>, kb_id=<id>, root_source=...
```

### 14.3 日常检查清单

- `hkb_status`：书籍/章节/卡/关系/完成度/Ollama/OCR/授权。
- 面板 §3：待解锁书目、正在学/等待学、完成度。
- 面板 §8：并发、吞吐、重试/限流、分阶段耗时、慢章。
- `reports/performance/learning-<job_id>.jsonl`：需要细节时看逐章事件（不含正文）。

### 14.4 常见故障

| 现象 | 根因 | 处置 |
|---|---|---|
| `NOT_INITIALIZED` | 未初始化/根指错 | `hkb_init`；核对 root |
| `ROOT_MISMATCH` | 进程已绑定另一个库 | 重启宿主/面板并统一 root |
| `ROOT_UNWRITABLE` | 目录不可写 | 换可写目录，不指望静默改道 |
| 章数=页数分块 | 未识别出结构 | 看 `chapter-map.json`，手工修正后重读 |
| `snippet_missing` | 引文与正文不符/页码错位/OCR 页 | 重核来源；修章节或补 OCR |
| 检索无语义结果 | Ollama 未起或无 bge-m3 | 起 Ollama；全文仍可用（结果标注） |
| `OCR_UNAVAILABLE` | 非 Windows/缺语言包 | 换 Windows 或复用已有 OCR |
| 面板 409 已有任务 | 单任务守卫 | 等完成或 `/api/learn/cancel` |
| OCR 无进展 | 扫描页无页范围/PDF 不在本机 | `hkb_maintenance link_status` / relink |
| 锁文件残留 | 进程崩溃 | 确认无进程后删 `.hkb-writer.lock`，重载插件 |

### 14.5 恢复与重建

| 场景 | 步骤 |
|---|---|
| 学习任务中断 | `hkb_learning action=job_list` → `job_resume`；已暂存结果直接提交 |
| 索引损坏/换机 | 删 `indexes/hkb.sqlite`（及 -wal/-shm），`hkb_maintenance action=reindex` |
| 原书路径变化 | `hkb_maintenance action=relink`（按哈希重关联，book_id 不变） |
| 误删 | 面板回收站逐条恢复；清空前均可恢复 |
| 迁移 | `hkb_export` → 新机 `hkb_import action=restore`（新库）或面板合并导入（冲突报告） |

### 14.6 升级与回滚

- 升级：替换插件 → 重载宿主 → 首次打开索引自动迁移（embeddings profile 列、v1→v2 表）；旧库只丢派生向量，可重嵌。
- 回滚：见 `docs/MIGRATION-AND-ROLLBACK.md`；核心原则是**权威数据不丢**，索引/向量可重建。
- 锁与凭据：回滚前确认无进程写库；DPAPI 凭据按 Windows 用户绑定。

### 14.7 备份

- 首选 `hkb_export`（knowledge_only 可跨机；full_archive 需显式包含原书）。
- 次选整目录复制（含 `knowledge/`、`sources/`、`config/`、`.trash/`）。
- 不要只备份 `indexes/`：那只是派生数据。

---

## 15. 质量与测试

### 15.1 测试分层

| 层 | 目的 | 代表 |
|---|---|---|
| 导入/契约 | 模块可加载、接口形状 | `import-check`（64 模块）、`config-check`、`root-check` |
| 数据/索引 | 两后端一致、检索融合 | `index-parity-check`、`hybrid-check`、`retrieval-benchmark` |
| 学习引擎 | 租约/outbox/恢复/取消/并发/性能 | `job-check`、`fault-check`、`stress-check`、`learning-*` 系列 |
| 领域质量 | 质量门、来源核对、认识论链 | `smoke`、`self-check`、`chain-check`、`ask-check` |
| 安全/维护 | 锁、DPAPI、删除/恢复 | `security-check`、`purge-check`、`migration-no-ollama-check` |
| 面板 | UI 契约、性能、UX | `panel-ui-check`、`learning-panel-performance-check`、`panel-learning-ux-check` |

### 15.2 本次交付运行证据（2026-11-27）

| 套件 | 结果 |
|---|---|
| `test/panel-learning-ux-check.mjs` | **25/25 PASS** |
| `test/panel-ui-check.mjs` | **16/16 PASS** |
| `test/learning-panel-performance-check.mjs` | **14/14 PASS** |
| `test/ocr-unlock.mjs` | **8/8 PASS** |
| `test/job-check.mjs` | **24/24 PASS** |
| `test/import-check.mjs` | **64 modules imported, 0 failures** |
| `test/index-parity-check.mjs` | **8/8 PASS** |
| `test/root-check.mjs` | **15/15 PASS** |
| `test/config-check.mjs` | **17/17 PASS** |
| `test/smoke.mjs`（本会话较早一轮） | **35 checks PASS**（含真实 Windows OCR 单页） |

**未在本次运行**：真实云端模型学习（`real-model-check`）、真实第二台设备迁移、真实 reranker 效果、整章真实扫描 OCR 批量。相关历史报告已标注 REAL/SIM/NOT RUN，不混算。

### 15.3 历史验收

- 阶段一~阶段六：`reports/acceptance-report*.md`（书籍、概念、论证、图式、认识论、实践、面板）。
- 专项修复：`reports/special-fix-acceptance.md`（FIX-001~007，P0 全 PASS；受限项明确 NOT RUN）。
- 检索基准、嵌入身份、OCR 验证、安全与锁：见 `reports/` 对应报告。

### 15.4 测试运行方式

```powershell
node test/panel-learning-ux-check.mjs
node test/panel-ui-check.mjs
node --experimental-sqlite test/learning-panel-performance-check.mjs
node test/ocr-unlock.mjs
node test/job-check.mjs
node test/import-check.mjs
```

> 本机 `node` 不在 PATH 时，用 DSH 运行时内的 `node.exe`（见 `start-panel.cmd` 的路径探测逻辑）。

---

## 16. 风险与已知边界

| 风险 | 影响 | 现有缓解 | 残余风险 |
|---|---|---|---|
| Windows OCR 版式能力有限 | 表格/双栏/低 DPI 引文不可靠 | 可疑页评分、逐字核对、人工复核、视觉分支 | 中：复杂版式仍需人工 |
| 视觉分支依赖会话工具 | 面板自身不能转写 | `plan_vision` + `write_pages` 明确分工 | 中：需智能体在环 |
| 单写入者 | 多实例并行受限 | OS 级锁 + 明确报错 | 低：符合单库设计 |
| 自动学习消耗 token | 长任务成本 | 章数配额、30 分钟 deadline、取消/停止、预算 | 中：需用户按需启动 |
| 模型输出不可信 | 伪造引文/过度概括 | 逐字核对、结构校验、复核状态 | 中：仍需人工判断学术质量 |
| 嵌入模型变化 | 旧向量失效 | profile 指纹 + stale 状态 + 重建 | 低：可重嵌 |
| 章节 ID 变化（重解析） | 旧引文指向失效 | remap 候选、不自动改写 | 中：需人工确认 |
| 面板无鉴权 | 本机其他程序可读写 | 默认回环绑定、CORS 仅探测 | 低：不要对外暴露 |
| 非 Windows 平台 | 无本地 OCR | 迁移后复用缓存文本 | 高（平台限制，已知） |
| 治理对象不可删 | 误配置需回滚 | 版本/提案/审计留痕 | 低：设计使然 |

**明确未做**：概念同一性自动判定；学术质量自动裁决；跨平台 OCR；无人值守无限续跑；云端多租户；自动合并同名主张。

---

## 17. 交付验收清单（DoD）

| 检查项 | 状态 | 证据 |
|---|---|---|
| 插件可加载、34 工具注册 | ✅ | `import-check` 64/0、`smoke` |
| 一库一进程绑定与跨进程锁 | ✅ | `root-check` 15/15、`security-check` |
| 导入幂等、章节/页映射 | ✅ | `smoke`、`self-check`、历史验收 |
| 卡类型/必填小节/来源核对 | ✅ | `smoke`、`quality` 测试、`self-check` |
| 后台学习：取消/恢复/幂等/租约/outbox | ✅ | `job-check` 24/24、`fault-check`、`stress-check` |
| OCR 解锁与质量标记 | ✅ | `ocr-unlock` 8/8、`smoke` 真实单页 |
| 检索融合与向量身份 | ✅ | `index-parity` 8/8、`hybrid-check`、历史基准 |
| 面板九分区与 UX 修复 | ✅ | `panel-ui` 16/16、`panel-perf` 14/14、`panel-learning-ux` 25/25 |
| 导出/恢复/冲突报告 | ✅ | `smoke`、`migration-no-ollama-check` |
| 删除/回收站/治理保护 | ✅ | `purge-check` |
| 迁移与回滚文档 | ✅ | `docs/MIGRATION-AND-ROLLBACK.md` |
| 风险与限制披露 | ✅ | §16、`README §五/§七`（历史阶段说明） |
| 真机云端模型 | ⚠️ NOT RUN（本次） | 历史 `real-model-check` 7/7（2026-11-26） |

---

## 18. 变更记录

| 日期 | 版本 | 变更 |
|---|---|---|
| 2026-11-27 | v1.0 手册 | 本交付手册；面板学习/DX 优化：停止学习、待解锁归属书目、连续 OCR + 视觉分支、完成度、学习队列、上传计数高亮、性能任务自然语言 |
| 2026-11-26 | 0.1.0 专项修复 | 根目录统一、后台学习、嵌入探测、向量身份、混合检索、Reranker 接口、安全与锁；见 `reports/special-fix-changelog.md` |
| 阶段六 | 0.1.0 | 复习计划、迁移维护、状态面板 |
| 阶段五 | 0.1.0 | 学习策略治理（提案/沙盒/审批/发布/回滚） |
| 阶段四 | 0.1.0 | 认识论辨析、实践迁移 |
| 阶段三 | 0.1.0 | 整体图式、思想谱系、上下文包 |
| 阶段二 | 0.1.0 | 检索、质量、导出、断点续学 |
| 阶段一 | 0.1.0 | 书籍登记、章节精读、卡与来源锚点 |

> 本次交付记录：包含可见 PUA 输出；**未记录任何评分**。

---

## 附录 A：模块索引（73，含 Phase 1 Follow-up 新增）

| 目录 | 模块与职责摘要 |
|---|---|
| `lib/core` | config（配置/授权）、errors（错误码）、fsx（原子写/哈希）、ids（稳定 ID）、lock（文件锁）、paths（布局/路径安全）、process-lock（跨进程写锁）、root（根解析/绑定） |
| `lib/ingest` | import（导入/幂等/重解析）、import-package（迁移包预览/恢复/合并）、metadata（书目元数据）、outline（PDF 大纲）、rebuild（从权威文件重建索引）、relink（按哈希重关联）、remap（章节 ID 迁移候选）、toc（章节结构/页映射） |
| `lib/search` | index（SQLite/JSON 双后端）、tokenize（CJK 二元组）、hybrid（统一融合）、rerank（可选二阶段）、vectors（向量维护）、embedding-profile（向量身份） |
| `lib/knowledge` | schema（卡类型/必填/校验）、store（版本化持久化）、quality（质量门/来源核对）、ask（带证据问答）、compare（跨书对比）、frontmatter（YAML 头） |
| `lib/learn` | coordinator（租约/池/单写者）、job-runner（提交/恢复/取消）、job-store（durable job）、lease-store（租约，含死进程回收）、outbox（暂存/提交）、perf-trace（分阶段计时）、providers（ollama/openai/dsh）、backpressure（限流/退避）、worker（prepare/commit）、**timeline（派发里程碑）、source-version（正文版本/章节锁）** |
| `lib/learning` | state（章节状态/完成度/检查点） |
| `lib/ocr` | ocr.mjs（PowerShell 前端）、pipeline（识别/评分/校正）、unlock（章节解锁/连续批量/视觉计划）、engine（引擎探测/分支）、**job-store（持久化 OCR 任务/manifest）、runner（后台执行/120 页续做/重试/报告）、targets（按页判定待 OCR）** |
| `lib/epistemic` | profiles（学科认识论配置）、store（观察/主张/不确定性） |
| `lib/schema` | build（图式构建）、compile（上下文包）、model（结构与十项检查）、store（版本化） |
| `lib/genealogy` | edges（E1–E5 谱系边） |
| `lib/practice` | store（五阶段实践案例） |
| `lib/review` | plan（间隔重复） |
| `lib/meta` | store（治理状态机）、strategy（版本化策略）、test-cases（回归套件） |
| `lib/export` | pack（打包/校验）、zip（无依赖 ZIP） |
| `lib/maintenance` | purge（删除/回收站/恢复/清空） |
| `lib/security` | credentials（DPAPI） |
| `lib/infra` | ollama（嵌入探测/调用）、correction（可疑页文本校正） |
| `lib/report` | dashboard（自包含 HTML） |
| `lib/pages` | **state（页状态五维/权威存储/回收站）、rules（噪音规则）、ledger（页账本/报告）、view（派生学习视图/anchor）、sweep（书框页扫描）** |
| `lib/panel` | **paging（分页校验/稳定排序）、natural（中文自然语言层）** |
| `lib/tools` | index（34 个工具契约） |

---

## 附录 B：错误码（24）

`BAD_ARGUMENT`、`ROOT_UNRESOLVED`、`ROOT_MISMATCH`、`ROOT_UNWRITABLE`、`NOT_INITIALIZED`、`PATH_ESCAPE`、`SECRET_PATH`、`SOURCE_NOT_FOUND`、`SOURCE_UNREADABLE`、`UNSUPPORTED_FORMAT`、`PARSE_FAILED`、`CHAPTER_NOT_FOUND`、`ITEM_NOT_FOUND`、`VALIDATION_FAILED`、`INDEX_UNAVAILABLE`、`EMBEDDING_UNAVAILABLE`、`OCR_UNAVAILABLE`、`OCR_FAILED`、`LLM_UNAVAILABLE`、`BUDGET_EXCEEDED`、`GRANT_REQUIRED`、`EXPORT_FAILED`、`DUPLICATE`、`NOT_IMPLEMENTED`。

---

## 附录 C：术语表

| 术语 | 含义 |
|---|---|
| 权威数据 | 可读、可备份、可迁移的 Markdown/JSON；删除索引不影响 |
| 派生数据 | 索引、向量、队列、复习计划、性能记录；可重建 |
| 页锚点 | `book_id + chapter_id + pdf_page + printed_page + snippet` |
| 复核状态 | pending / needs_review / passed |
| 完成度 | 按章节状态加权；分母仅可学习章节 |
| 租约 | 学习 Worker 对某章的独占领取凭证（TTL 60s） |
| outbox | 模型结果先暂存、后由单写者提交的持久化缓冲 |
| gap | 检索/问答证据不足时明确返回的"材料不覆盖" |
| 治理对象 | 策略版本、提案、审批、审计日志；不可从删除入口清除 |

---

## 附录 D：证据索引

| 证据 | 位置 |
|---|---|
| 使用手册 | `README.md` |
| 面板 UX 变更 | `docs/2026-11-PANEL-LEARNING-UX.md` |
| 迁移/回滚 | `docs/MIGRATION-AND-ROLLBACK.md` |
| Phase1 学习引擎 | `docs/PHASE1-LEARNING-ENGINE-CHANGELOG.md` |
| 阶段验收 | `reports/acceptance-report*.md` |
| 专项修复验收 | `reports/special-fix-acceptance.md`、`special-fix-changelog.md` |
| 检索基准 | `reports/retrieval-benchmark-report.md` |
| 嵌入身份 | `reports/embedding-profile-report.md` |
| OCR 验证 | `reports/ocr-verification.md`、`pdf-layer-verification.md` |
| 安全与锁 | `reports/security-and-lock-report.md` |
| 面板截图 | `reports/*.png` |
| 测试 | `test/*.mjs`（32 个） |

---

## 附录 E：交付文件清单

| 文件 | 说明 |
|---|---|
| `index.js` | 插件入口：配置、根绑定、工具注册、面板启动、卸载处理 |
| `client.js` | DSH 客户端：设置页 + 侧栏 |
| `cordis.patch.yml` | Bundle 行与 `humanities` preset |
| `panel/server.mjs` | 面板与 HTTP API |
| `lib/**` | 73 个能力模块（本次 +12） |
| `vendor/pdfjs/**` | vendored pdf.js 4.10.38 |
| `config-templates/protocols/*.md` | 6 份学科协议 |
| `test/**` | 38 个测试脚本（本次 +6） |
| `reports/**` | 验收、基准、截图 |
| `docs/**` | 迁移、变更、本手册 |
| `start-panel.cmd` | 独立面板启动脚本 |

---

*本手册由 humanities-kb 代码与测试输出整理；任何与代码冲突之处，以代码与测试为准。*

---

## 19. Phase 1 Follow-up v2.0（2026-11-27）

> 本章记录交付手册 v1.0 之后的第一阶段后续修复（任务书 `Phase1-Followup-Dispatch-UX-Noise-OCR-Fix-Spec-v2.0`）。
> **凡本章与前面章节冲突之处，以本章与当前代码为准**；原因是前文描述的是设计意图，本章记录的是已实现的保护与实测结果。

### 19.1 页面状态：五个独立维度（替代任何单一 `page_status`）

页面状态不再用一个枚举同时表达“是什么内容 / OCR 到哪一步 / 学习到哪一步”。每页最少有五个互不覆盖的字段：

| 字段 | 允许值 | 回答的问题 |
|---|---|---|
| `content_classification` | `unknown / noise_candidate / noise_confirmed / learnable` | 内容是否值得作为学习材料 |
| `ocr_status` | `not_required / pending / running / succeeded / low_quality / failed / manual_attention` | 页面文字是否已可靠取得 |
| `source_sync_status` | `not_required / pending / running / succeeded / failed` | OCR 文本是否已写回章节正文/页码映射 |
| `learning_status` | `not_applicable / pending / running / completed / failed` | 页面所属内容是否参与学习（章节状态机仍为权威，此字段是只读投影） |
| `index_status` | `not_required / pending / running / succeeded / failed` | 正文变化是否已同步到检索索引 |

- 记录有 `schema_version`（当前 1）与校验器；缺字段补默认值。
- `page_id = <book_id>:<PDF 物理页码（1 起）>`；**不使用**章节序号或印刷页码。
- `restored` 不是长期状态：恢复只把分类改回原值，并追加 `page_restored` 审计事件，OCR/学习/索引不动。
- 导入时的 `book.parse.ocr_pages` 仍是“这一页没有文字层”的唯一权威事实；页状态只在其上叠加。

### 19.2 噪音页面回收站（用户决策是权威数据）

- 权威存储：`sources/<book_id>/page-state/classification.jsonl`（追加式，后写覆盖）、`audit.jsonl`（分类/确认/恢复/移除事件）、`meta.json`（schema 与分类版本号）。
- 这些文件随知识库备份与迁移；**清理 `learning-state/` 不会丢分类**（有测试覆盖）。
- `noise_candidate` 只是待确认，仍在普通学习/OCR 队列；只有 `noise_confirmed` 才进回收站并从待办移除。
- 确认规则保守：`noise_confirmed` 需要两条以上彼此独立的强证据（或用户确认）；短页、空页、OCR 失败页**不会**直接成为噪音。
- 面板「6.1 噪音页面回收站」支持：按书筛选、分页、看判定理由/来源/置信度、恢复、移除分类、查看待确认候选；「识别书籍框架页」= 本地规则扫描（可试运行）。
- **删除语义**：回收站操作从不删除原始 PDF / OCR 工件 / 章节原文；「移除分类」只是把分类改回 `unknown`。
- 学习输入：`lib/pages/view.js` 生成派生学习视图，排除 `noise_confirmed` 页并保留每段到物理页码的 anchor；没有可靠页映射时**保留原文并标记需人工确认**，不猜 offset。
- 历史数据**不自动迁移**：只读预览见 `reports/noise-page-migration-preview.md`。

### 19.3 全量 OCR：持久化任务 + 页级账本

- `POST /api/ocr`（本地引擎）只做校验、持久化任务、登记运行器，返回 `ocr_job_id`；请求内不做 OCR。
- 任务记录：`learning-state/ocr-jobs/<ocr_job_id>.json`；页级 manifest：同目录 `<ocr_job_id>.manifest.jsonl`（每次尝试一行，后写覆盖当前状态，历史尝试保留）。
- 页身份 `page_id` 与页状态一致；每页成功后**先落工件与页状态、再推进任务进度**，因此崩溃最多丢在飞的一页。
- 120 页上限自动拆批：一个 260 页章节在本任务内形成 3 段（1–120 / 121–240 / 241–260），无需用户重复点击。
- 重试：暂时性错误（超时、EBUSY/EIO、spawn、繁忙）最多自动重试 3 次，指数退避 + 抖动；永久错误不重试；超限转 `manual_attention`，保留每次 attempt。
- 资源：默认 OCR 并发 1（逐页渲染、逐页释放），启动前检查磁盘余量（不足 512 MB 直接暂停并给中文原因），临时文件由渲染层自行清理。
- 守卫：同一知识库相同范围/引擎的活动任务只允许一个；重复请求返回 409 + 现有任务。
- 控制：`pause` / `resume` / `cancel`；任务文件里 `pause_requested` / `cancel_requested` 被逐页检查。
- 完成状态由页账本判定（见 19.4），**不是**“接口返回成功”。

### 19.4 页数账本与完成判定

全库账本（互斥桶，同一快照中每页只属于一个）：

```
total_pdf_pages = text_layer_available + noise_excluded + ocr_succeeded
                + ocr_low_quality + ocr_failed + ocr_pending + ocr_running + manual_attention
```

目标页账本（独立分母，不能用 `eligible_pages` 冒充总页数）：

```
ocr_target_pages = succeeded + low_quality + failed + pending + running
                 + manual_attention + skipped_reclassified
```

任务终态：

| 状态 | 条件 |
|---|---|
| `completed` | 目标页全部成功或合法跳过，且必要的正文写回都成功 |
| `completed_with_issues` | 目标页都到终态，但存在失败/低质量/需人工/正文写回失败/索引异常（分阶段列出） |
| `interrupted` / `paused` | 仍有待处理页（可继续） |
| `coverage_incomplete` | 等式不成立或扫描快照不完整（**禁止显示全部完成**） |

报告写入 `reports/ocr/ocr-all-<ocr_job_id>.md`，只从持久化页数据计算。

### 19.5 学习与 OCR 同资源：来源版本与旧结果拒绝

- 章节正文以 `sources/<book>/text/<chapter_id>.txt` 为准，文件本身是章节写锁的 key（进程内 `withFileLock`；跨进程由整库单写者保证）。
- `chapter.source_version` = 正文 SHA-256（旧库缺字段时按当前正文计算），OCR 写回时更新，并写 `chapter.page_text_map`。
- 学习 Worker 在 `prepareChapter` 记录 `source_hash`；**提交时在同一临界区内**重新读取正文并比较，不一致则丢弃结果、标记章节可安全重试（`source_changed_during_learning`），绝不把旧文本的结论写进知识库。
- 锁只覆盖检查与写入，不跨越模型调用或 OCR 推理；不同章节可并行，同一章节的冲突写入串行。

### 19.6 派发：默认不内嵌 OCR，且每一步有时间戳

- 学习任务默认 `ocr=false`：不再在 Worker 池启动前同步跑 OCR（历史行为会先渲染/识别最多 2 本 × 24 页）。
- Worker 池先启动，writer 后启动（避免 writer 在 Worker 起来前就退出）。
- 里程碑（写入 job 文件 `timeline`）：`learn_submit_received → chapter_plan_started → chapter_plan_completed → job_persisted → runner_started → worker_pool_ready → first_claim_attempt → first_lease_acquired → first_model_request_started → first_result_staged → first_batch_committed`（另可显式开启 `text_prepare_started/completed`）。
- 每章在本轮**最多领取一次**；崩溃留下的租约，若持有进程已退出会被立即回收（不必等 60 秒 TTL）；`needs_review` 章节不会被重新学习/降级。
- 取消：同进程 `abort`；跨进程通过轮询 `cancel_requested` 生效，并正确落到 `cancelled`。
- 面板同时显示「设置的工作单元数」和「实际运行数」，并把「等待领取章节」与「等待模型可用」分开描述。

### 19.7 分页契约（所有长列表）

- 统一解析：`page` 必须 ≥1 的整数；`page_size` 只允许 12/24/50；`sort_by` 必须在该接口白名单内；`sort_order` 只允许 asc/desc；`offset` 上限 100000。
- 稳定排序：先按白名单键，再按唯一 id 兜底，保证翻页不重复不遗漏。
- 响应带 `pagination`：`page / page_size / total_items / total_pages / has_previous / has_next / total_is_estimate`。
- 覆盖：性能每章明细、OCR 任务列表、OCR 任务详情未完成页、噪音回收站、知识卡/主张/书籍（原浏览器端分页保留，交互不变）。
- 非法参数**显式 400**，不再静默 clamp；`/api/learning/perf` 兼容旧 `limit/offset` 但上限 50。

### 19.8 性能监控的自然语言层

默认视图回答四个问题：在做什么、进展如何、为什么等待、还要多久。规则：

- 内部字段名（`claim_latency`、`provider_limiter`、`outbox_staged`、`embedding_ms` 等）只出现在「技术详情」折叠区；
- 样本 <3 时显示「样本不足，暂不估算」，不伪造平均值或剩余时间；剩余时间只给区间；
- 等待不等于失败：`waiting`/`retry` 单独说明；`failed` 不会说成“稍后完成”；
- 每个失败给出「中文原因 + 下一步」（如 `source_changed_during_learning` → 旧结果已丢弃、下一轮按最新正文重学）；
- 隐私不变：只记录 ID、计时、计数、模型路由，不记录 Prompt/正文/密钥。

### 19.9 新增运行态目录（可删可重建）

| 路径 | 内容 | 可删除？ |
|---|---|---|
| `learning-state/ocr-jobs/` | OCR 任务记录、页级 manifest、活动任务标记 | 可以（会丢任务进度，不丢工件） |
| `learning-state/derived/` | 派生学习视图缓存（含分类版本） | 可以（自动重建） |
| `sources/<book>/page-state/` | **用户分类决定与审计** | **不建议**（删了会丢用户决定） |

### 19.10 已知限制

1. 混合文字层 + 扫描页的章节，在没有可靠页映射时**拒绝覆盖原正文**（标记写回失败），OCR 文本保留在工件中，需人工合并。
2. 学习任务没有「暂停」，只有「停止 + 续跑」；OCR 任务有暂停/继续。
3. 性能明细接口仍会整份解析该 job 的 JSONL（响应已分页）；超长任务需改流式。
4. OCR 并发固定 1，尚未暴露面板配置。
5. 日志类列表是 offset 分页 + 硬上限，尚未改 cursor。
6. 真实扫描书整库 OCR 需在本机 PDF 可用时复测（本机原 PDF 路径已失效）。

### 19.11 证据

- 根因：`reports/phase1-followup-diagnosis.md`
- 验收：`reports/phase1-followup-acceptance.md`、`reports/phase1-followup-acceptance.json`
- OCR 报告样例：`reports/ocr/ocr-all-acceptance-sample.md`
- 迁移预览：`reports/noise-page-migration-preview.md`
- 测试：`test/page-state-check.mjs`、`ocr-job-check.mjs`、`dispatch-check.mjs`、`pagination-check.mjs`、`noise-page-check.mjs`、`panel-api-check.mjs`

*本节记录的是当前代码行为；与代码冲突时以代码与测试输出为准。*
