# humanities-kb 交付手册（全量运作工程面貌）

> 阿里技术部交付标准 · 版本 v2.0 · 2026-11-28
> 适用插件：`humanities-kb` 0.1.0 · Node `>=22.19.0` · DSH `>=0.2.2-0 <0.3.0`

> **注意（2026-12-04）**：插件已升级到 **2.0.0**。本手册记录的是 2.0.0 之前的交付基线（34 个工具、无 MLF/NLCF）。2.0 新增的 MLF 元学习、NLCF/TLCM 三层语言理解、人类审批面板与 TLCM 观察台，以 [V2.0-ARCHITECTURE.md](V2.0-ARCHITECTURE.md) 起的六份 2.0 文档为准；两者冲突时，2.0 文档与当前代码优先。旧手册中的 34 工具表仍适用于 2.0 中未改动的工具；新增的 `hkb_mlf`、`hkb_observatory` 见 2.0 文档。

---

## 0. 文档控制

| 项目 | 内容 |
|---|---|
| 文档名称 | humanities-kb 插件交付手册（全量运作工程面貌） |
| 文档版本 | **v2.0**（2026-11-28） |
| 前序版本 | v1.0（2026-11-27，第一阶段学习引擎优化）、v1.1（追加 Phase 1 Follow-up 章节）；快照归档在 `docs/archive/DELIVERY-MANUAL-2026-11-27-v1.1.md` |
| 适用产品版本 | humanities-kb `0.1.0`（`package.json`），Node `>=22.19.0`，DSH `>=0.2.2-0 <0.3.0` |
| 交付范围 | 插件代码、面板、34 个工具契约、数据布局与状态机、自动学习引擎、OCR 全量任务与页账本、噪音页面回收站与派生学习视图、检索与问答、知识资产与质量门、配置、安全、运维、测试与风险 |
| 读者 | 接手维护的工程师、运维、验收人、需要理解系统边界的重度用户 |
| 证据基线 | 本机 DSH profile `desktop`；知识库 `<workspace>/humanities-kb-live`（`kb_id=kb_af13d914884c`，**本次未写入**）；2026-11-27/28 本机测试与验收输出 |
| 记录约定 | **本次交付记录「有可见 PUA 输出的交付」，不记录评分。** 所有结论以代码、测试输出与验收脚本结果为准；未执行项在 §18 明示，不计入通过 |
| 冲突处理 | 本手册与旧章节/旧文档冲突时，以本手册与当前代码为准；与代码冲突时以代码与测试输出为准 |

### 0.1 本次记录约定（如实记录，不打分）

- 本文记录的是**一次有可见 PUA 输出的交付**：交付过程包含可见的 PUA 话术与执行契约（诊断先行、证据闭环、失败计数、方法论切换），**不记录任何评分、评级或绩效结论**。
- 手册中的「实测」指 2026-11-27/28 在本机真实执行的命令与输出；「未测/NOT RUN」单独列出，不混入通过项。
- 数字均可在仓库中复核：模块数、工具数、路由数、测试数由源码与 `test/` 目录直接统计；性能数字来自 `reports/phase1-followup-acceptance.json` 与各测试输出。

### 0.2 阿里技术部交付标准映射

| 交付标准项 | 要求 | 本手册章节 | 证据 |
|---|---|---|---|
| 背景与目标清晰 | 说清为什么做、做到什么程度 | §1、§2 | 目标 G1–G8、非目标清单 |
| 架构可理解 | 进程、分层、依赖方向、扩展点 | §4 | 拓扑图、分层表、模块地图 |
| 数据可追溯 | 权威/派生分离、状态机、迁移 | §5 | 目录树、五套状态机、页账本等式 |
| 接口有契约 | 工具与 HTTP 的参数、返回、错误 | §6、§7 | 34 工具表、39 路由表、分页契约 |
| 工程质量可验证 | 测试分层、实测矩阵、未测项 | §16 | 39 个测试文件全绿、真实模型 7/7 |
| 性能有数据 | 关键路径实测与目标对照 | §17 | 派发 153 ms、OCR 620 页 fixture |
| 安全与隐私有边界 | 凭据、路径、外发、删除 | §14 | DPAPI、出站清单、四类写锁 |
| 可运维可回滚 | 启停、故障处置、恢复、回滚 | §15、`docs/MIGRATION-AND-ROLLBACK.md` | 故障表、恢复矩阵、回滚步骤 |
| 风险透明 | 已知边界与残余风险 | §18 | 风险表 + 明确未做 |
| 验收可执行 | DoD 清单逐项有证据 | §19 | 12 项 DoD |
| 知识可传承 | 模块、错误码、术语、证据索引 | 附录 A–E | 76 模块、24 错误码 |

### 0.3 版本口径

- **v2.0 是一次整合重写**，不是 v1.0 的补丁：Phase 1 Follow-up v2.0 的页状态、OCR 任务与页账本、来源版本、派发时间线、分页契约、噪音回收站、性能自然语言层已并入对应章节，不再单独挂在文末。
- 文中「63 模块 / 32 测试 / 30 路由」等旧数字已按当前代码更新为 **76 模块文件 / 39 测试 / 39 个 HTTP 处理器**。
- **v2.1（2026-11-28）是并发稳定性专项补丁**，并入：§4.4 锁层与锁获取顺序、§8.11 领取结果分类与指标、§8.12 派发状态与健康度、§9.6 锁外工作边界、§15.4.1 `running + claim=0` 处置、§16.7 v2.1 测试、§17.6 锁等待实测、§18.4 残余风险。测试数更新为 **54 个测试文件**（新增 15 个）。

---

## 1. 一页纸总览

**humanities-kb 是什么**：一个面向人文社科深读的 DeepSeek Harness（DSH）插件。它把 PDF 书变成**可追溯、可复核、可迁移**的知识资产：章节正文与页锚点、概念/论证/细读/章节笔记卡、认识论主张、整体图式、思想谱系、实践案例、复习计划，以及一个本地控制面板。

**三条不可妥协的工程底线**：

1. **来源可回查**：每条引文必须能在章节正文中逐字命中；对不上就丢弃，不写进卡。
2. **派生数据可重建**：Markdown/JSON 是权威数据；索引、向量、队列、复习计划、派生学习视图都是派生数据，删了能重建。
3. **只有一个写入者**：同一知识库同一时刻只允许一个进程写（OS 级锁）；库内并发由文件锁串行化；章节正文另有来源锁，OCR/导入与学习提交互斥。

**三种使用入口，同一套库**：

| 入口 | 形态 | 适合 |
|---|---|---|
| `hkb_*` 工具 | DSH 会话内（默认仅 `humanities` preset 可见；`hkb_ask` 全局可用） | Agent 自动精读、问答、治理 |
| 控制面板 | DSH 设置页 + 右侧常驻侧栏（iframe 同一页面） | 人看进度、传书、纠错、导出、删数据 |
| 独立窗口 | `start-panel.cmd` 或 `node panel/server.mjs --kb <路径>` | 不进 DSH 也能管理同一库 |

**关键数字（本机核对，2026-11-28）**：

| 指标 | 数值 | 复核方式 |
|---|---:|---|
| `hkb_*` 工具 | **34** | `lib/tools/index.js` 中 `name: 'hkb_…'` 计数 |
| `lib/` 模块文件 | **75**（73 `.js` + 2 `.mjs`） | `lib/**` 文件计数（另含 2 个 Windows OCR `.ps1`） |
| HTTP 处理器 | **39**（15 GET + 24 POST；38 个唯一路径，`/api/card` 有 GET/POST 两个） | `panel/server.mjs` 路由扫描 |
| 面板分区 | **10**（§1–§9 + §6.1 噪音页面回收站） | 内嵌 HTML |
| 测试文件 | **39** | `test/*.mjs` |
| 错误码 | **24**（另有 6 类非 `CODES` 的运行时 code） | `lib/core/errors.js` |
| 学科协议 | **6** | `config-templates/protocols/*.md` |
| 初始化目录 | **26** | `lib/core/paths.js` `REQUIRED_DIRS` |
| 报告与截图 | **45 份**（25 `.md` + 15 `.png` + 5 `.json`） | `reports/**` |
| 真实云端模型验收 | **7/7** | `test/real-model-check.mjs` |

**五分钟上手**

```powershell
# 1) 初始化（或让插件首次加载时自动建库）
hkb_init

# 2) 导入 PDF（或在面板 §1 上传）
hkb_book_import { "path": "D:/books/xxx.pdf", "discipline": "philosophy" }

# 3) 扫描本先解锁（或在面板 §3 点「OCR 解锁」，就是一个持久化任务）
hkb_ocr_book { "all": true }

# 4) 自动学习 3 章（后台任务，产出待复核草稿）
hkb_auto_learn { "count": 3 }

# 5) 看进度 / 续跑 / 停止
hkb_learning { "action": "job_status" }
```

> 面板默认 `http://127.0.0.1:7860`。打开后 §3 看学习与 OCR 状态，§6.1 看噪音页面回收站，§8 看性能（默认中文，工程字段在「技术详情」里）。

---

## 2. 交付概述

### 2.1 背景：要解决的失败点

人文社科阅读的常见失败不是「没读完」，而是：

1. 读完只剩摘要，引文找不到原文；
2. 不同书的同名概念被强行合并，或反之一概不比较；
3. 模型把推测写成结论，不确定性被抹平；
4. 扫描本永远没有正文，OCR 按钮「返回成功」但页面没解锁；
5. 封面、版权页、空白页长期占着待办列表；
6. 列表一长就把整页塞满，翻页/筛选形同虚设；
7. 换台机器知识就散架，或升级一次重跑一次。

humanities-kb 用工程手段把上述失败点逐条变成硬约束（见 §2.2 与 §8–§10）。

### 2.2 目标（可验收）

| 编号 | 目标 | 验收口径 |
|---|---|---|
| G1 | 书籍可登记、可解析、可定位 | 同一 PDF 哈希得到稳定 `book_id`；章节带 `pdf_pages` 与 `printed_pages`；解析报告落盘 |
| G2 | 阅读产出结构化、可复核 | 卡类型与必填小节校验；引文逐字核对；复核状态三态 |
| G3 | 扫描本可进入学习 | 章节级 OCR 解锁后正文 ≥200 字才可学习；不足标 `low_quality` |
| G4 | 自动学习可后台、可中断、可续跑 | durable job、租约、outbox、`interrupted→resume`、取消当前章后停 |
| G5 | 检索与问答有证据边界 | 全文+向量同序融合；证据不足返回 gap，不凭记忆补全 |
| G6 | 知识可迁移、可治理、可回滚 | ZIP + manifest + 逐文件 SHA-256；回收站；治理对象不可删 |
| G7 | 派发可观测、及时 | 10 个派发里程碑落盘；「池就绪→首次领取」实测 8 ms；默认不在学习任务内嵌 OCR |
| G8 | 页面状态与覆盖可证明 | 页状态五维独立；全库页账本等式成立；「全部解锁」由页账本判定完成；噪音页可恢复、原文不删 |

### 2.3 范围

**做**：书籍导入与章节切分、OCR 解锁（本地/视觉）与可疑页校正、页状态与噪音页面回收站、派生学习视图、知识卡与关系、章节状态与完成度、后台自动学习（租约/outbox/时间线/来源版本）、混合检索与带证据问答、认识论主张/图式/谱系/实践/复习、迁移导出与恢复、面板与工具、安全与运维。

**不做（明确边界）**：

- 不做学术质量裁决：模块只保证「结构完整 + 来源可回查 + 不确定性显式」，不替用户判断观点对错。
- 不做概念同一性判定：同名术语不自动合并。
- 不做非 Windows 本地 OCR：非 Windows 只能复用已缓存的 OCR 文本。
- 不做无人值守无限续跑：默认按批推进，避免烧 token。
- 不做云端知识库：默认单机、单库、单写入者。
- 不做学习任务「暂停」：只有停止 + 续跑；OCR 任务支持暂停/继续。

### 2.4 交付物清单

| 类别 | 交付物 | 位置 |
|---|---|---|
| 插件入口 | 工具注册、根绑定、面板启动、卸载处理 | `index.js` |
| 客户端 | 设置页 + 侧栏 iframe 注册 | `client.js` |
| Bundle | 插件行 + `humanities` preset | `cordis.patch.yml` |
| 面板 | 单文件 HTTP 服务 + 内嵌页面（无构建、无框架） | `panel/server.mjs` |
| 能力库 | 75 个模块文件 | `lib/` |
| PDF 引擎 | vendored pdf.js 4.10.38 | `vendor/pdfjs/` |
| Windows OCR | 渲染/识别 PowerShell 脚本 | `lib/ocr/ocr-page.ps1`、`lib/ocr/ocr-image.ps1` |
| 学科协议 | 6 份 Markdown 模板 | `config-templates/protocols/` |
| 测试 | 39 个契约/回归脚本 | `test/` |
| 验收脚本 | 真实小规模验收、噪音迁移预览 | `scripts/11-…`、`scripts/12-…` |
| 证据 | 阶段验收、专项修复、Phase1 Follow-up、基准、截图 | `reports/`（45 份） |
| 文档 | 本手册、迁移回滚、变更、面板 UX、使用说明 | `docs/`、`README.md` |
| 启动脚本 | 独立面板启动 | `start-panel.cmd` |

### 2.5 使用入口与权限

- DSH 会话：`hkb_*` 默认只在 `humanities` preset 可见（`toolScope: preset`）；`hkb_ask` 对所有会话开放。
- 面板：随插件在宿主进程内启动，监听 `127.0.0.1:7860`（可配 `panelPort`）；宿主持有整库写锁，面板复用同一进程。
- 独立面板：`start-panel.cmd` 默认指向 `../humanities-kb-live`，端口 7860；自己获取进程写锁。
- 工具并发：只有 `READ_ONLY` 名单里的工具被标记为并发安全；其余串行执行。

### 2.6 兼容与升级

- 旧知识库无需重新导入 PDF；新增的页状态、OCR 任务、章节版本字段都有缺省值（见 §5.9）。
- 索引是派生数据，升级后可自动迁移或删除重建；卡片、正文、OCR 工件、分类决定不因升级丢失。
- 回滚步骤见 `docs/MIGRATION-AND-ROLLBACK.md` §7，以及本手册 §15.6。

---

## 3. 产品视图与用户旅程

### 3.1 主旅程

```text
hkb_init（建库/体检）
  → hkb_book_import / 面板上传（哈希幂等；原 PDF 只读）
  → （扫描本）hkb_ocr_book action=unlock 或面板「OCR 解锁」→ 持久化 OCR 任务 + 页账本
  → （可选）噪音页面回收站：规则识别 → 候选 → 用户确认/恢复
  → hkb_learn_next 人工精读 或 hkb_auto_learn 后台学习（默认不内嵌 OCR）
  → 产出卡 review_status=needs_review，章节最多 analyzed
  → hkb_review_queue / 面板批量复核（质量门通过才 passed）
  → hkb_knowledge_search / hkb_ask
  → hkb_schema_build / hkb_genealogy / hkb_epistemic / hkb_practice / hkb_review
  → hkb_export → 新设备 hkb_import restore（新库）或 merge（合并，冲突报告）
```

### 3.2 面板十分区

| 分区 | 能力 | 关键约束 |
|---|---|---|
| 1 上传书籍并导入 | 多选 PDF、学科、版次；成功后高亮「成功上传 N 本」 | 单请求 200MB；同哈希幂等跳过 |
| 2 学习模型 | 本地 Ollama / 云端 OpenAI 兼容；嵌入模型禁用 | 选择写入 `config/panel.json`；key 进 DPAPI |
| 3 自动学习 | 本轮章数、开始/停止、完成度、正在学/等待学/本轮排队、**派发时间线**、OCR 解锁、**OCR 任务与页账本** | 停止=当前章后停；OCR 是持久化任务，可暂停/继续/停止；默认学习不内嵌 OCR |
| 4 知识库内容与纠错 | 卡筛选、分页 12、弹窗编辑、重核来源、看原文、批量通过/退回 | 批量通过逐张跑质量核对，失败报告原因 |
| 5 导出与迁移 | 导出 zip、预览/合并导入 | 冲突报告；敏感前缀保留目标版本并另存归档副本 |
| 6 书籍与进度 | 章数、无效章、已学、未学、已通过、完成度 | 无效章不计完成度；每页 12 本 |
| **6.1 噪音页面回收站** | 规则识别书框页、按书筛选、分页、理由/来源/置信度、恢复、移除分类、待确认候选 | 只改分类字段，不删原始 PDF/OCR 工件；候选与正式回收站分开 |
| 7 最近知识卡 | 标题/类型/复核/置信度/来源模型 | 只读概览（最近 10 条） |
| 8 学习性能监控 | 自然语言总览、阶段耗时、剩余时间区间、失败原因与下一步；技术详情折叠；每章明细分页 | 样本不足不估算；不记 Prompt/正文/密钥 |
| 9 数据管理（危险区） | 五类模块删除、范围选择、预览影响、确认 token、回收站 | 治理对象不可删；运行中拒绝删除 |

### 3.3 三类使用者的最短路径

| 角色 | 关心什么 | 最短路径 |
|---|---|---|
| 研究者 | 读完有没有可引用的卡、能不能追问 | 上传 → 自动学习 → 复核 → `hkb_ask`；§6/§7 看进度 |
| 运维/维护 | 库是否健康、任务是否卡、能否恢复 | `/api/health` → §3 派发时间线 → §8 技术详情 → §15 故障表；`hkb_maintenance` 重建/重关联 |
| 二次开发 | 契约在哪、扩展点在哪 | §4 分层与依赖方向 → §6 工具契约 → §7 HTTP API → 附录 A 模块索引 |

### 3.4 状态可见性原则

1. **说人话**：默认界面是中文自然语言（在做什么 / 进展 / 为什么等 / 还要多久）；内部字段名只出现在「技术详情」。
2. **等待 ≠ 失败**：`waiting_for_chapter`、`waiting_for_provider_slot`、`retry` 单独说明；失败不会被说成「稍后完成」。
3. **失败可操作**：每个失败给「中文原因 + 下一步」，并保留错误码供技术详情定位。
4. **同一事实只有一个来源**：完成度来自章节状态机，OCR 完成来自页账本，噪音来自权威分类文件；前端不得自行按字数/标题猜测。

## 4. 总体架构

### 4.1 运行时拓扑

```text
┌──────────────────────────── DSH Host 进程 ────────────────────────────┐
│  index.js                                                             │
│   ├─ normalizeConfig(raw)           # 只执行一次，无热重载              │
│   ├─ bindRoot（一进程一库）          # 之后跨库请求一律 ROOT_MISMATCH    │
│   ├─ buildTools(plugin) → ctx.tools.register（34 个，preset 门控）      │
│   ├─ startPanel(ctx) → startPanelServer（127.0.0.1:7860，进程内）       │
│   │    └─ 宿主已持 .hkb-writer.lock，面板以 skipProcessLock 复用        │
│   └─ unload effect → markActiveInterrupted（未完成的 job 标 interrupted）│
│                                                                       │
│  panel/server.mjs ── 直接调用 lib/（不经过 Agent）                      │
│   ├─ 状态/学习/OCR/噪音/分页/导出/维护 API                              │
│   └─ 与工具入口共用 learning-state/*、sources/*、config/*               │
└───────────────────────────────────────────────────────────────────────┘
        │ 文件系统（权威数据）                    │ HTTP（本机回环）
        ▼                                        ▼
   <KB root>/knowledge, sources, …          浏览器 iframe / 独立窗口
        ▲
        │ 可选：Ollama(本地) / OpenAI 兼容(云端) / DSH 账号路由 / 视觉分支
```

### 4.2 分层与依赖方向

| 层 | 模块 | 职责 | 允许依赖 |
|---|---|---|---|
| 入口层 | `index.js`、`client.js`、`panel/server.mjs` | 注册、UI、HTTP、面板启动 | 所有下层 |
| 编排层 | `lib/learn/*`、`lib/tools/index.js` | 任务调度、工具契约、派发时间线 | core、ingest、knowledge、search、ocr、pages |
| 领域层 | `lib/knowledge/*`、`epistemic/*`、`schema/*`、`genealogy/*`、`practice/*`、`review/*`、`meta/*`、`pages/*` | 知识语义、治理、页状态与账本 | core、search、learn(source-version) |
| 管道层 | `lib/ingest/*`、`lib/ocr/*`、`lib/search/*`、`lib/export/*`、`lib/maintenance/*` | 解析、识别、索引、打包、删除 | core、infra |
| 基础层 | `lib/core/*`、`lib/infra/*`、`lib/security/*`、`lib/report/*`、`lib/panel/*` | 配置、路径、锁、错误、模型、凭据、分页与文案 | 仅 node 内置 |

**依赖纪律**：

- `core` 不反向依赖领域层；
- 领域层不直接读宿主 UI；
- 面板不绕过 `lib/` 另写一套业务逻辑（路由只做校验/编排/序列化）；
- 新增「页状态」相关逻辑集中在 `lib/pages/*`，OCR 与学习都通过它，不各自维护一份状态。

### 4.3 模块地图（76 个文件）

| 领域 | 数量 | 模块 |
|---|---:|---|
| core | 8 | config、errors、fsx、ids、lock、paths、process-lock、root |
| ingest | 8 | import、import-package、metadata、outline、rebuild、relink、remap、toc |
| search | 6 | index、tokenize、hybrid、rerank、vectors、embedding-profile |
| knowledge | 6 | schema、store、quality、ask、compare、frontmatter |
| learn | **12** | coordinator、job-runner、job-store、lease-store、outbox、perf-trace、providers、backpressure、worker、timeline、source-version、**dispatch（v2.1 新增：派发状态单一事实源）** |
| learning | 1 | state |
| ocr | 7 + 2 ps1 | ocr.mjs、pipeline、unlock、engine、job-store、runner、targets；`ocr-page.ps1`、`ocr-image.ps1` |
| pages | 5 | state、rules、ledger、view、sweep |
| panel | 2 | paging、natural |
| epistemic | 2 | profiles、store |
| schema | 4 | build、compile、model、store |
| genealogy | 1 | edges |
| practice | 1 | store |
| review | 1 | plan |
| meta | 3 | store、strategy、test-cases |
| export | 2 | pack、zip |
| maintenance | 1 | purge |
| security | 1 | credentials |
| infra | 2 | ollama、correction |
| report | 1 | dashboard |
| tools | 1 | index（34 工具契约） |
| 顶层 | 1 | `lib/pdf-text.mjs`（vendored pdf.js 文本层提取） |

### 4.4 进程、并发与锁层（v2.1）

| 层级 | 机制 | 覆盖范围 | 不覆盖 / 注意 |
|---|---|---|---|
| 跨进程 | `<KB>/.hkb-writer.lock`（原子 `open(...,'wx')`） | 一库只允许一个写进程；记录 pid/host/启动时间/kb_id/heartbeat/token；同机死 pid 可接管，异机/PID 复用拒绝 | 只保证「谁在写」，不保证库内细粒度顺序；**不得在活跃持有期删除**；恢复前必须核对 pid/host/启动时间 |
| 进程内 | `withFileLock(key, fn, opts)` | 同一 JSON/JSONL 的读改写（卡片、关系、图式、进度、页状态、job、导入目录等） | **v2.1**：FIFO 队列、`finally` 恰好一次释放、`AbortSignal`/`timeoutMs` 可取消有界等待、`LOCK_REENTRANT` 重入快失败、无持有者/等待者即回收 key、owner/等待时长/队列深度可观测 |
| 章节级 | 章节正文文件锁（`lib/learn/source-version.js`） | OCR 写回、导入/重解析写正文、学习提交三者在同一 key 上互斥；提交前在同一临界区复核 `source_hash` | **v2.1**：只覆盖正文+`chapter-map` 的原子写回；SQLite、分块、Embedding、页状态全部移到锁外 |
| 记录级 | 租约 + fencing token（`lib/learn/lease-store.js`） | 章节领取独占；`staged` 永不被回收；旧 token 的迟到结果被拒 | 与章节锁是不同层：租约管「谁在学」，章节锁管「谁在写正文」 |
| 任务状态 | `learning-state/jobs/<job_id>.json` | 单次读改写（毫秒级） | 只有协调器/job-runner/面板写；不跨模型调用 |
| OCR 任务 | `learning-state/ocr-jobs/<job_id>.json` + `active.json` | 单任务守卫、每 5 页/状态变更 | `createOcrJob` 内层会取 job 锁（`active.json → ocr_job.json` 单向） |
| 页状态 | `sources/<book>/page-state/*.jsonl` | 单次追加/压缩 | 追加前检测撕裂尾行 |
| 索引 | 进程内 SQLite 连接（面板/协调器/OCR 各一） | 短事务写入 | `busy_timeout=5000`；无跨进程公平调度（backlog） |
| 派发状态 | `learning-state/dispatch/<job_id>.json` | 只由 runner 写、面板只读 | 派生诊断文件，旧版本可忽略；节流 2 s + 原子写 |

**学习并发**：`maxWorkers` 1–6（默认 4）；provider limiter 与 worker 数分离配置；写卡始终由单一 writer 批量提交。

**派发顺序（v2.0 修正，v2.1 保留）**：Worker 池先启动、writer 后启动；不会出现 writer 看到 `workersRunning=0` 提前退出、所有提交挤到收尾的情况。

**锁获取顺序（v2.1 必读）**：

1. 允许的嵌套只有一个方向：`章节正文锁 → claim 锁`（批量提交在章节临界区内释放租约），以及 `active.json → ocr_job.json`（创建 OCR 任务）。
2. **禁止**反向：持有 claim 锁时不得再去取章节锁；持有 job 锁时不得等待章节锁。
3. 需要同时取多把章节锁时，一律用 `withChapterSourceLocks()`（内部排序 + 反向释放），**不要手写循环加锁**。
4. 任何等待都必须有界：`timeoutMs` 或 `AbortSignal`；拿到 `LOCK_WAIT_TIMEOUT` 只说明「这次没等到」，不等于持有者死了。
5. 禁止在任何锁内执行：OCR 渲染/识别、Provider 调用、Embedding、`sleep`、整本书循环、等待另一个任务完成。

### 4.5 一次自动学习的请求时序

```text
工具/面板
  → submitAutoLearn
      ├─ learn_submit_received
      ├─ chapter_plan_started → pickPendingChapters（实时索引，非快照）
      ├─ chapter_plan_completed
      └─ createJob（learning-state/jobs/<id>.json + active.json）
          → job_persisted
  → startRunner（fire-and-forget + AbortController）
      → runner_started
      → runCoordinatedJob
          ├─ 回收过期/属主已死的租约
          ├─ 提交 outbox staged（不重调模型）
          ├─ 对账 commit marker（卡片已写、状态未推进的情况）
          ├─ （仅显式 ocr=true 时）正文准备：text_prepare_started/completed
          │     └─ v2.1：派发状态置 phase=text_prepare + 等待原因，面板可见
          ├─ 启动 workers → worker_pool_ready
          ├─ 每个 worker：事件唤醒式领取 → 租约 → first_lease_acquired
          │     ├─ v2.1：领取结果分 6 种；waiting_* 退避重试而不是退出
          │     → prepareChapter（模型 + JSON + 逐字引文）→ first_model_request_started
          │     → outbox staged → first_result_staged
          └─ writer 批量提交（20 卡 / 1 秒 / 每波 / 最后 worker / 取消）
                → saveCardsBatch（单索引事务）→ first_batch_committed
```

> **v2.1 重要**：`text_prepare_*` 这一段（内联 OCR）**只在调用方显式传 `ocr:true` 时执行**，默认关闭。它执行时 worker 池尚未创建，因此 `claim` 必然是 0——这正是 2026-11-27 两次 `running + claim=0` 的历史根因。现在这一段会写入 `phase=text_prepare` + `diagnostic_code=INLINE_OCR_OPT_IN`，面板会显示「正在准备正文（OCR）」。正常解锁扫描本请使用独立的持久化 OCR 任务（§9.3）。

### 4.6 扩展点（二次开发）

| 想加什么 | 必改位置 | 注意 |
|---|---|---|
| 新工具 | `lib/tools/index.js` 增加 `tools.push({name,parameters,…})` | 若只读要加入 `index.js` 的 `READ_ONLY`；若要全局可见加入 `GLOBAL_TOOLS`；长任务加 `TIMEOUTS` |
| 新 HTTP 路由 | `panel/server.mjs` 的路由链 + `lib/` 提供能力 | 分页接口必须用 `parsePageQuery`；写操作必须经 `lib/` 的锁与单写者 |
| 新学科协议 | `config-templates/protocols/<id>.md` | 首次初始化复制；不覆盖用户修改 |
| 新页状态维度 | `lib/pages/state.js` 增加枚举 + `normalizePageState` + `PAGE_STATE_SCHEMA_VERSION` | 必须提供迁移默认值；不能把语义塞回单一枚举 |
| 新 OCR 引擎 | `lib/ocr/runner.js` 的 `context.ocrPage` 接缝 + `engine.js` 分支 | 必须保留页级工件与页账本语义 |

---

## 5. 数据与状态设计

### 5.1 权威 / 派生 / 运行态

| 类别 | 内容 | 是否可重建 |
|---|---|---|
| **权威** | `knowledge/**.md`、`knowledge/relations/*.jsonl`、`epistemic/*.json`、`config/*.json`、`sources/<book>/metadata.json`、`chapter-map.json`、`text/*.txt`、`ocr/*.json`、**`sources/<book>/page-state/*`** | 否（用户资产） |
| **派生** | `indexes/hkb.sqlite`、`learning-state/{queue,progress,review-queue}.json`、`review-plan.json`、`reports/performance/*`、**`learning-state/derived/*`** | 是（可从权威文件重建；进度与复习队列虽有重建入口但承载用户状态，按权威对待） |
| **运行态** | `learning-state/jobs/`、`leases/`、`outbox/`、`checkpoints/`、**`ocr-jobs/`**、`auto-learn.jsonl`、`ocr-budget.json`、`.hkb-writer.lock` | 运行态，可清理但会丢进度 |

### 5.2 知识库目录树

```text
<KB root>/
├─ README.md
├─ config/
│  ├─ kb.json                     # kb_id / schema_version / grants（授权台账）
│  ├─ disciplines.json            # 仅声明（当前无读写实现）
│  ├─ panel.json                  # provider/model/learning.max_workers/cloud（不含明文 key）
│  ├─ embedding-profile.json      # 向量身份指纹
│  └─ protocols/<discipline>.md   # 6 份学科协议（用户可改）
├─ catalog/books.jsonl
├─ sources/<book_id>/
│  ├─ metadata.json               # 书名/作者/版次/file.sha256/parse.{pages,text_pages,ocr_pages}
│  ├─ toc.json
│  ├─ chapter-map.json            # 章节页范围 + source_version + page_text_map + status
│  ├─ parsing-report.md
│  ├─ text/<chapter_id>.txt       # 章节正文（文字层或 OCR 写回）
│  ├─ ocr/page-0001.json          # 单页 OCR 工件（original/corrected/可疑原因）
│  ├─ ocr/vision/page-0001.png    # 视觉分支渲染图（可选）
│  └─ page-state/                 # ★ 页级权威数据
│     ├─ classification.jsonl     # 追加式，后写覆盖；每页当前五维状态
│     ├─ audit.jsonl              # 分类/确认/恢复/移除审计（不压缩）
│     └─ meta.json                # schema_version + 单调递增分类版本号
├─ knowledge/
│  ├─ books/<book_id>/overview.md
│  ├─ concepts|arguments|close-readings|chapter-notes/<item_id>.md
│  ├─ versions/<item_id>/v<N>.md
│  ├─ relations/{relations,genealogy}.jsonl
│  ├─ schemas/<schema_id>/{structure.json,overview.md,versions.jsonl}
│  ├─ context-packets/*.json
│  └─ application-cases/*.json
├─ epistemic/{claims,observations}/*.json、uncertainty-register.jsonl、user-overrides/
├─ learning-state/
│  ├─ queue.json、progress.json、review-queue.json、checkpoints/<book_id>.json
│  ├─ jobs/<job_id>.json、jobs/active.json
│  ├─ leases/<job_id>/<chapter_id>.json、leases/<job_id>/.claim.lock
│  ├─ outbox/<job_id>/{staged,committed}/
│  ├─ ocr-jobs/<job_id>.json、<job_id>.manifest.jsonl、active.json   # ★ OCR 任务
│  ├─ derived/<book_id>/<chapter_id>.json                          # ★ 派生学习视图
│  ├─ auto-learn.jsonl、ocr-budget.json、review-plan.json
├─ indexes/hkb.sqlite（+ -wal/-shm）、fallback-index.json
├─ reports/{ingestion,quality,performance,ocr}/
├─ meta-learning/{active-strategy.json,strategy-versions,proposals,approvals,audit-log.jsonl}
├─ backups/、exports/、.trash/<entry_id>/{manifest.json,files/}
├─ deletion-log.jsonl、inbox/、ocr/vision-plan.json
└─ .hkb-writer.lock
```

### 5.3 标识符策略

| 标识 | 生成方式 | 稳定性 |
|---|---|---|
| `book_id` | `bk_<sha256(file) 前若干位>` | 换机器/改路径不变；文件内容变则变新 id |
| `chapter_id` | 书 + 序号派生 | 重解析合并/拆分时可能变化；remap 只给候选，不改写引文 |
| `page_id` | `<book_id>:<PDF 物理页码（1 起）>` | **页的稳定身份**；不使用章节序号或印刷页码 |
| `item_id` | 卡片类型 + 标题等稳定内容 | 重复保存更新同一条目并递增版本 |
| `relation_id` / `claim_id` / `schema_id` / `job_id` / `ocr_job_id` | 内容或时间派生 | 便于冲突检测与审计 |
| 章节 `source_version` | 正文 SHA-256 | 正文一改即变，是并发一致性的判据 |

### 5.4 章节状态机（学习粒度仍为章节）

| 状态 | 中文 | 完成度权重 | 终态 |
|---|---|---|---|
| `pending` | 待阅读 | 0 | 否 |
| `reading` | 阅读中 | 0.25 | 否 |
| `needs_review` | 需复核 | 0.5 | 否 |
| `analyzed` | 初步分析完成 | 0.75 | 否 |
| `qa_passed` | 质量检查通过 | 1 | 是 |
| `unparsable` | 无法解析 | 0 | 是（作为缺口上报） |

- 完成度分母只含可学习章节；封面、版权页、空白页、无文字层扫描页不计入，也不进学习队列。
- `noise_only` 只是**派生展示标签**（该章可定位页全部为 `noise_confirmed`），不写入章节状态机。
- 领取排除：`qa_passed`、`analyzed`、`needs_review` 都不会被重新学习（v2.0 修正：此前 `needs_review` 会被重学并降级）。

### 5.5 学习任务状态

| 层 | 取值 |
|---|---|
| Job 主状态 | `queued → running → completed / failed / cancelled / interrupted / needs_recovery`；`cancel_requested` 为过渡态 |
| Job 章节态 | `pending / running / completed / failed / skipped / already_learned / cancelled` |
| 特殊字段 | `needs_recovery`、`cancel_requested`、`workers_active`、`timeline[]`、`perf_summary` |

### 5.6 租约状态（7 个）与 fencing

`leased / staged / committed / released / expired / failed / cancelled`；活跃态只有 `leased`、`staged`。

- TTL 60 s，续租 10 s；`staged` **永不回收**（结果已持久化，必须提交）。
- 过期或属主已死 → `expired`，可重新领取（`attempt_count+1`，新 token）。
- 每次领取生成 `lease_token`；续租/标记/提交都校验 token，旧 worker 的迟到结果被拒（fencing）。
- 租约状态不得写入 `chapter.status`（两套状态机分离）。

### 5.7 OCR 任务状态与页账本

**Job 状态（10 个）**：`queued / running / paused / cancel_requested / cancelled / interrupted / completed / completed_with_issues / coverage_incomplete / failed`。

**全库页账本（8 个互斥桶）**：

```text
total_pdf_pages = text_layer_available + noise_excluded + ocr_succeeded + ocr_low_quality
                + ocr_failed + ocr_pending + ocr_running + manual_attention
```

**目标页账本（独立分母）**：

```text
ocr_target_pages = succeeded + low_quality + failed + pending + running
                 + manual_attention + skipped_reclassified
```

| 终态 | 条件 |
|---|---|
| `completed` | 目标页全部成功或合法跳过，且必要的正文写回成功 |
| `completed_with_issues` | 目标页都到终态，但存在失败/低质量/需人工/正文写回失败/索引异常（分阶段列出） |
| `interrupted` / `paused` | 仍有待处理页（可继续） |
| `coverage_incomplete` | 等式不成立或扫描快照不完整（**禁止显示全部完成**） |

**页级 manifest**：`learning-state/ocr-jobs/<job>.manifest.jsonl`，每次尝试一行（`page_id/attempt/status/stage/code/message/chars/artifact_ref`），后写覆盖当前状态、历史 attempt 保留。折叠后即「哪些页已终态」。

### 5.8 页面状态五维（互相独立，永不合并）

| 字段 | 允许值 | 回答的问题 |
|---|---|---|
| `content_classification` | `unknown / noise_candidate / noise_confirmed / learnable` | 内容是否值得作为学习材料 |
| `ocr_status` | `not_required / pending / running / succeeded / low_quality / failed / manual_attention` | 页面文字是否已可靠取得 |
| `source_sync_status` | `not_required / pending / running / succeeded / failed` | OCR 文本是否已写回章节正文/页码映射 |
| `learning_status` | `not_applicable / pending / running / completed / failed` | 页面所属内容是否参与学习（章节状态机的只读投影） |
| `index_status` | `not_required / pending / running / succeeded / failed` | 正文变化是否已同步到检索索引 |

- 记录另含：`schema_version`（当前 1）、`page_id`、`book_id`、`pdf_physical_page_number`、`chapter_id`（可变映射）、`printed_page_number`、`classification_reason/source/confidence`、`ocr_artifact_ref`、`ocr_attempt_count`、`ocr_last_error`、`source_version`、`text_hash`、`restored_from/at`、`updated_at`。
- 写入规则：规则/迁移写入**不得覆盖用户确认**；恢复只改分类并追加 `page_restored` 审计；OCR/学习/索引状态原样保留。
- 合法性由 `validatePageState` 校验；非法枚举在读取时归一到安全默认值。

### 5.9 来源版本、页映射与派生学习视图

- `chapter.source_version` = 正文 SHA-256；**导入/重解析与 OCR 写回都会更新**（v2.0 修正：此前只有 OCR 更新）。
- `chapter.page_text_map` = `[{pdf_page,start,end}]`：章节正文中每页的字符区间。**导入路径也会生成**（v2.0 修正），因此文字版书籍同样可以做页级噪音过滤与引文页码定位。
- `learning-state/derived/<book>/<chapter>.json`：派生学习视图（排除 `noise_confirmed` 页，保留 anchor），带 `source_hash` 与 `classification_version`；任一变化即自动重建。
- 没有可靠页映射时：视图声明 `safe:false`，**保留原文并要求人工确认**，不猜 offset、不删除文本。

### 5.10 两种「回收站」的区别（容易混淆，必须分清）

| 维度 | 数据管理回收站（purge `.trash`） | 噪音页面回收站（page-state） |
|---|---|---|
| 是否移动/删除文件 | **移动**到 `.trash`，清空即真删 | **完全不删**：PDF/OCR 工件/正文都保留 |
| 存储 | `.trash/<entry_id>/{manifest.json,files/}` + `deletion-log.jsonl` | `sources/<book>/page-state/classification.jsonl` + `audit.jsonl` |
| 触发 | 面板删除/重置（需输入 kb_id 确认） | 规则识别或用户确认 `noise_confirmed` |
| 恢复 | `restoreTrash` 拷回文件并局部重建索引 | `restorePage` 只恢复分类，其他状态不动，写审计 |
| 影响范围 | 整书/整卡/主张/已学内容/库内容 | 单页；只影响学习/OCR 待办与派生学习视图 |
| 运行中保护 | `execute/restore` 有 `BUSY` 检查；**`emptyTrash` 无 BUSY 检查**（已知不一致，见 §18） | 无「运行中」概念（只改单页状态） |

### 5.11 迁移与兼容

| 数据 | 兼容策略 |
|---|---|
| 页状态文件 | 新目录；旧库缺失视为空；`schema_version=1` + 校验器；缺字段补默认 |
| 章节版本/页映射 | 旧库缺字段时：版本回退为「对当前正文重算 SHA-256」；页映射为空则派生视图不安全、保留原文 |
| OCR 任务 | 新目录，纯运行态；旧 job 文件不受影响 |
| 旧 OCR 工件 | 路径与字段未变，继续复用 |
| 历史无效章节 | **不自动迁移**为噪音；只读预览见 `reports/noise-page-migration-preview.md` |
| 索引 | 未改表结构；可删除重建 |
| 性能日志 | 字段未删；新增中文层只读 |

**回滚**：代码回滚后旧版本忽略新目录；删 `learning-state/ocr-jobs/`、`learning-state/derived/` 即恢复旧行为；`sources/<book>/page-state/` 建议保留（保存用户分类决定）。详见 `docs/MIGRATION-AND-ROLLBACK.md` §7。

## 6. 工具契约（34 → 35 个，语言学接入后）

### 6.1 工具总表

约定：所有工具都额外接受可选 `root`；schema 全部 `additionalProperties: false`；进程已绑定库后传不同 `root` → `ROOT_MISMATCH`。失败统一 `{ok:false, code, message, details}`。

| # | 工具 | 作用 | 关键参数 | 读/写 | 权限 |
|---:|---|---|---|---|---|
| 1 | `hkb_init` | 初始化/体检：建目录、写配置与 6 份协议、探测能力 | `library_roots[]`、`revoke_grant` | 写 | preset |
| 2 | `hkb_book_import` | 导入 PDF/目录：哈希幂等、解析、切章、页映射 | `path*`、`discipline`、`reparse`、`max_pages`、`max_chapter_pages`、`edition` | 写 | preset |
| 3 | `hkb_book_list` | 列书与状态 | `discipline`、`limit` 1–500 | 只读 | preset · 并发安全 |
| 4 | `hkb_book_inspect` | 单书档案：章节树、页映射、待 OCR 页 | `book_id*` | 只读 | preset · 并发安全 |
| 5 | `hkb_chapter_read` | 读章节正文 + 页锚点，可分页 | `book_id*`、`chapter_id*`、`offset`、`max_chars` 500–40000、`allow_ocr` | 读（`allow_ocr` 时写） | preset |
| 6 | `hkb_learn_next` | 取下一阅读单元 + 协议 + 作业，推进状态 | `book_id`、`max_chars`、`include_text` | 写 | preset |
| 7 | `hkb_note_save` | 保存 5 类知识卡，校验必填小节与来源，版本递增 | `type*`、`title*`、`body*`、`evidence*`、`chapter_status`、认识论字段… | 写 | preset |
| 8 | `hkb_knowledge_get` | 读卡 + 版本历史 | `item_id*`、`version` | 只读 | preset · 并发安全 |
| 9 | `hkb_knowledge_search` | 混合检索（全文+向量+结构化） | `query*`、`book_id`、`type`、`limit` 1–40、`use_vector` | 只读 | preset · 并发安全 |
| 10 | `hkb_source_trace` | 引文反向核对（逐字/页码/章节） | `item_id*` | 只读 | preset · 并发安全 |
| 11 | `hkb_relation_save` | 概念关系（区分/构成/支持/可比） | `from*`、`to*`、`type*`、`evidence*`、`note` | 写 | preset |
| 12 | `hkb_quality_check` | 卡/章质量审查；`promote` 才推进状态 | `item_id` 或 `book_id+chapter_id`、`promote` | 写 | preset |
| 13 | `hkb_review_queue` | 待复核队列：list/next/resolve | `action*`、`item_id`、`limit` 1–200 | 读/写 | preset |
| 14 | `hkb_status` | 全库总览、完成度、能力、授权、导出 | `book_id` | 只读 | preset · 并发安全 |
| 15 | `hkb_ocr_page` | 单页 OCR（文字层优先；可疑页可校正） | `book_id*`、`page*`、`correct`、`grant`、`force`、`lang`、`dpi` | 写 | preset |
| 16 | `hkb_export` | 生成/校验/列举迁移包 | `action`、`profile`、`include_originals`、`dry_run`、`grant` | 写 | preset |
| 17 | `hkb_import` | 预览/恢复/合并迁移包 | `action`、`archive`、`mode`、`embed` | 写 | preset |
| 18 | `hkb_concept_compare` | 跨书同术语并排对比（不做同一性判定） | `term*`、`book_ids[]`、`passages_per_book` | 只读 | preset · 并发安全 |
| 19 | `hkb_schema_build` | 建/演化图式（十项校验） | `title*`、`scope*`、`layers`、`key_relations`、`force` | 写 | preset |
| 20 | `hkb_schema_get` | 列图式/读图式 + 版本 | `schema_id`、`include_history` | 只读 | preset · 并发安全 |
| 21 | `hkb_schema_validate` | 复跑十项校验（不改文件） | `schema_id*` | 只读 | preset · 并发安全 |
| 22 | `hkb_genealogy` | 谱系边（E1–E5）add/trace/list | `action`、`from*`、`to*`、`type*`、`evidence_grade*`、`depth` | 写（add） | preset |
| 23 | `hkb_context_packet` | 按问题编译图式上下文包 | `question*`、`task_type`、`schema_ids[]`、`max_chars`、`persist` | 写（可选） | preset |
| 24 | `hkb_epistemic` | 观察/主张、模态、不确定性、冲突扫描 | `action`（10 值）、`discipline`、`claim_*`、`patch/reason` | 写 | preset |
| 25 | `hkb_practice` | 实践迁移五阶段 frame→fit→design→log→review | `action`、`case_id`、`frame/fit/design/log` | 写 | preset |
| 26 | `hkb_meta_learning` | 策略提案/沙盒/人工批准/发布/回滚 | `action`（15 值）、`proposal_id`、`candidate_hash`、`confirmation` | 写 | preset |
| 27 | `hkb_review` | 间隔重复：sync/due/grade/stats | `action`、`item_id*`、`grade*`、`limit` | 写 | preset |
| 28 | `hkb_maintenance` | relink/link_status/reindex/dashboard | `action`、`roots[]`、`dry_run`、`embed`、`write` | 写 | preset |
| 29 | `hkb_learning` | 队列/暂停/恢复 + 学习任务查询/取消/续跑 | `action`（8 值）、`job_id`、`note`、`limit` | 写 | preset |
| 30 | `hkb_relation` | 关系的读与复核 | `action`、`relation_id`、`review_status`、`limit` | 写（review） | preset |
| 31 | `hkb_schema_compare` | 两图式/两版本结构差异 | `left*`、`right*` | 只读 | preset |
| 32 | `hkb_auto_learn` | 后台逐章精读，产出待复核草稿 | `count` 1–20、`provider`、`model`、`max_workers` 1–6、`ocr`、`wait` | 写 | preset |
| 33 | `hkb_ocr_book` | 章节级 OCR 解锁 / 视觉计划 / 写回 | `action`、`engine`、`all`、`book_id`、`max_pages`、`books`、`pages[]` | 写 | preset |
| 34 | `hkb_ask` | 检索 + 主张状态 + 带引用答复 | `question*`、`limit` 1–20、`synthesize`、`use_vector` | 只读（模型调用） | **全局** |

统计：只读 11 个（3、4、8、9、10、14、18、20、21、31、34），含写路径 23 个；其中 13 个仅在特定 action/开关下写。

### 6.2 五个重点工具

#### 6.2.1 `hkb_auto_learn`

| 参数 | 类型 | 默认 | 语义 |
|---|---|---|---|
| `count` | int | 1 | 本轮章节数，clamp 1–20；无正文页不计入 |
| `provider` | enum | `dsh` | `dsh` 账号路由 / `ollama` 本机 |
| `model` | str | dsh: 配置校正模型；ollama: `qwen3:8b` | 模型名 |
| `endpoint` | str | `http://127.0.0.1:11434` | 仅 ollama |
| `wait` / `wait_ms` | bool / int | false / 60000 | 是否在工具调用内等（上限 120 s） |
| `max_workers` | int | 配置值（默认 4） | 1–6，只限并发推理，不改变单写者 |
| `ocr` | bool | **false**（v2.0 对齐） | 学习前是否先做一轮有界 OCR（旧默认 true 会让学习任务在领取前先等 OCR；需要解锁扫描页时先用 `hkb_ocr_book`） |

返回：提交 `job_id/accepted/status/timeline`；被拒返回 `{ok:false, code, message}`。产出强制 `review_status=needs_review`，章节最高 `analyzed`。

#### 6.2.2 `hkb_learning`

| `action` | 作用 | 写盘 |
|---|---|---|
| `queue` | 从章节状态重建待学清单，覆盖写 `queue.json` | 是 |
| `status` | 暂停标志、按状态计数、前 N 条 | 否 |
| `pause` / `resume` | 记录暂停意图（`paused/pause_note/paused_at`） | 是 |
| `job_status` | 单个任务状态 | 否 |
| `job_list` | 任务列表 + `resumable` 标记 | 否 |
| `job_cancel` | 请求取消（当前章后停） | 是 |
| `job_resume` | 按任务记录的模型重建 chat 后继续 | 是 |

`job_id` 对 `job_status/job_cancel/job_resume` 必填；`limit` 1–200。

#### 6.2.3 `hkb_ocr_book`

| `action` | 行为 |
|---|---|
| `unlock`（默认） | 本地/视觉引擎解锁待 OCR 页；`all=true` 一次连续跑完所有书，每章 120 页上限自动续做 |
| `plan_vision` | 只渲染页面 PNG 并写 `ocr/vision-plan.json`，返回可回填的 `write_back.args` |
| `write_pages` | 按 `book_id+chapter_id` 分组写入视觉转写（逐字落盘为 OCR 工件） |

参数：`engine`（auto/windows/vision）、`book_id`、`all`、`max_pages` 1–400（默认 60）、`max_chapters`、`books` 1–10、`min_chars`（默认 200）、`dpi`、`force`、`pages[]`。

分派优先级：`write_pages` → `plan_vision`/vision 解析 → `all` → `book_id` → 全局待解锁。

#### 6.2.4 `hkb_ocr_page`

参数：`book_id*`、`page*`（1 基）、`correct`、`grant`、`force`、`lang`、`dpi`。

三条硬语义：

1. `correct=true` 且作用域（库 + 模型路由）未授权、又未传 `grant=true` → **不发模型调用**，返回 `GRANT_REQUIRED` + `how_to`；
2. `force≠true` 且该页有文字层 → 直接返回文字层，不 OCR；
3. 校正双闸门在 lib：可疑页规则 + 每批页数上限 + 每日 token 预算；超额返回 `correction_skipped` 说明原因。

#### 6.2.5 `hkb_status`

返回：根信息（`root/root_canonical/root_source`）、`kb_id`、索引后端、`store` 统计、`progress`（逐书完成度、可学/无效、章节状态分布）、`learning{max_workers,range,note}`、`review_queue`、`capabilities`（索引/Ollama/OCR/LLM/导出/平台）、`grants`、`exports`。完成度按章节状态计算，不按摘要数量估算。

### 6.3 可见性、注册与「新增工具必须同步的三张名单」

**注册链路**：`cordis.patch.yml` 插入插件行与 `humanities` preset → `index.js` 读取配置、`buildTools` → `ctx.tools.register({...definition, timeoutMs, isConcurrencySafe}, scoped)`。

| 名单 | 位置 | 新增工具时的默认行为 |
|---|---|---|
| `READ_ONLY`（9 个名字） | `index.js` | 新只读工具默认被判并发不安全 → 双调用串行（保守，不错但损失并行） |
| `GLOBAL_TOOLS`（仅 `hkb_ask`） | `index.js` | 新工具默认只在 `humanities` preset 可见 |
| `TIMEOUTS`（12 工具 + default 120 s） | `index.js` | 长任务（导入/OCR/学习）需手动加键，否则超时 |

另：`hkb_ask` 不受 preset 限制；`hkb_schema_compare` 是纯读但未列入 `READ_ONLY`（并发会串行，已知小瑕疵）。

### 6.4 错误契约

- 统一：`{ok:false, code, message, details}`；`code` 稳定可编程（24 个，见附录 B）。
- 工具层只负责取根、开/关索引、把异常转结构化失败；业务校验在 lib。
- 除 24 个 `CODES` 外，还有运行时 code（调用方同样必须处理）：`LOCKED/STALE_LOCK/LOCK_*`（写锁）、`lease_active/already_committed/fencing_mismatch/...`（租约）、`source_changed_during_learning`（来源变更）、`duplicate`（OCR 任务重复）、`NO_MODULE/BUSY/CONFIRM_MISMATCH`（删除）。
- 典型可执行错误：`NOT_INITIALIZED`（先 init）、`ROOT_MISMATCH`（进程绑定错库，不要「合并」两库）、`GRANT_REQUIRED`（先说明外发内容与预算）、`OCR_UNAVAILABLE`（非 Windows/缺语言包）、`EMBEDDING_UNAVAILABLE`（降级全文检索，不要反复重试）。

### 6.5 工具层不做、由 lib 层做的事

| 边界 | 工具层 | lib 层 |
|---|---|---|
| 根绑定/路径安全 | 只调 `boundRoot/assertRootCompatible` | `lib/core/root.js`、`paths.safePath` |
| 跨进程锁 | 不做 | 插件加载时 `acquireProcessLock` |
| 单文件并发写 | 仅两处（queue、relations）套 `withFileLock` | 其余全部在 lib |
| 卡片/图式/谱系/认识论/实践/治理校验 | 透传 | `knowledge/store`、`schema/model`、`genealogy/edges`、`epistemic/store`、`practice/store`、`meta/store` |
| 预算 | 只做轻量 clamp | 校正页数/每日 token、OCR 120 页、任务 30 分钟、上下文包字符、provider 并发与退避、检索阈值 |
| 授权台账 | 只决定何时要授权 | `lib/core/config.js` 写 `config/kb.json` |
| 索引生命周期 | 不管理 | `openBase/closeBase` |

---

## 7. 面板与 HTTP API

### 7.1 面板形态

- **单文件** `panel/server.mjs`：零依赖 HTTP 服务 + 内嵌 HTML/CSS/JS（无构建、无框架）。
- 随插件在宿主进程启动；独立启动时自己拿进程写锁；宿主已持锁时用 `skipProcessLock` 复用。
- DSH 侧注册两处：`settings.section`（整页）与 `shell.overlay`（右侧 430px 侧栏）；iframe 传 `theme`、`embed`，跟随宿主深浅色。
- 面板每 2 秒轮询 `/api/status`；性能页按需拉 `/api/learning/perf`；启动前用 `/api/health` 校验 `kb_root` 是否同一库。
- 交互实现：全局 `fetch` 封装 `api()`；分页与按钮多用事件委托；无状态管理库。

### 7.2 路由总表（39 个处理器：15 GET + 24 POST）

| 方法 | 路径 | 用途 | 写盘 | 关键校验/说明 |
|---|---|---|---|---|
| GET | `/api/health` | 健康检查、库身份、root 来源 | 否 | 供 DSH 跨源探测 |
| GET | `/api/status` | 全局面板数据（UI 每 2 秒轮询） | 否 | 会 `recoverJobs`、开索引、读嵌入状态（有缓存） |
| GET | `/api/library` | 书/卡/主张清单（客户端分页用） | 否 | 全量下发；书含章节数组 |
| GET | `/api/card` | 单卡 + 版本历史 | 否 | `id` 缺失 400；不存在 404 |
| POST | `/api/card` | 保存卡（标题/正文/复核/置信度） | 是 | body ≤4MB；质量门未过 400 |
| POST | `/api/card/delete` | 删除卡及历史版本 | 是 | `id` 必填 |
| POST | `/api/card/recheck` | 重新核对来源 | 否 | 只读校验 |
| POST | `/api/claim` | 改主张状态/模态/理由 | 是 | `patch` 白名单 6 字段 |
| POST | `/api/review/batch` | 批量通过/退回（逐张质量门） | 是 | `ids` 过滤 + 上限 300；空 400 |
| GET | `/api/chapter` | 读章节原文（编辑器） | 否 | 截断 20000 字 |
| POST | `/api/upload` | 多 PDF 上传导入 | 是 | 默认 200MB；文件名净化 |
| POST | `/api/scan` | 扫描本机目录导入 | 是 | `dir` 必须存在 |
| GET | `/api/models` | Ollama 列表 + 云端配置 | 否 | 不回显 key |
| POST | `/api/config` | 保存 provider/model/cloud/maxWorkers | 是 | `maxWorkers` 非 1–6 **400** |
| POST | `/api/learn` | 提交自动学习 | 是 | `count` clamp 1–20；已有任务 409；未选模型 400 |
| POST | `/api/learn/cancel` | 请求停止 | 是 | 无任务 409 |
| POST | `/api/ocr` | 启动 OCR（持久化任务/视觉计划） | 是 | 本地：快速返回 `ocr_job_id`；相同范围 409 |
| GET | `/api/ocr/jobs` | OCR 任务列表 | 否 | 分页；`sort_by ∈ created_at,status` |
| GET | `/api/ocr/job` | OCR 任务详情（manifest 汇总 + 账本） | 否 | `job_id` 缺省=最新；不存在 404 |
| POST | `/api/ocr/control` | 暂停/继续/停止 | 是 | `action` 非法 400 |
| GET | `/api/ocr/ledger` | 全库页数覆盖账本 | 否 | 含逐书明细与等式结论 |
| GET | `/api/noise` | 噪音页面回收站 | 否 | 分页；`sort_by ∈ updated_at,pdf_physical_page_number,book_id` |
| POST | `/api/noise/scan` | 本地规则识别书框页 | 条件 | `dry_run` 不写 |
| POST | `/api/noise/confirm` | 用户确认噪音/可学习 | 是 | `page_id` 必须 `<book>:<page>` |
| POST | `/api/noise/restore` | 恢复该页分类 | 是 | 保留 OCR/学习/索引状态 |
| POST | `/api/noise/remove` | 移除噪音分类 | 是 | 不删文件 |
| GET | `/api/learning/perf` | 性能汇总 + 每章明细 + 自然语言块 | 否 | 分页；旧 `limit/offset` 兼容（上限 50） |
| POST | `/api/embedding/probe` | 探测嵌入模型并写 profile | 是 | — |
| POST | `/api/credentials/revoke` | 撤销云端 key | 是 | — |
| POST | `/api/export` | 生成迁移包 | 是 | profile 白名单；校验失败 500 |
| GET | `/api/export/download` | 下载迁移包 | 否 | `basename` + 前缀检查 + 存在性 |
| POST | `/api/import` | 预览/合并迁移包 | 预览写 inbox；合并写库 | multipart 必须含文件 |
| POST | `/api/purge/plan` | 删除影响预览 + 确认 token | 否 | 有 blocker 返回计划 |
| POST | `/api/purge/execute` | 执行删除进回收站 | 是 | `confirm` 必须等于 kb_id |
| GET | `/api/trash` | 回收站清单 | 否 | — |
| POST | `/api/trash/restore` | 恢复条目 | 是 | 失败 409 |
| POST | `/api/trash/empty` | 清空回收站（永久） | 是 | 需确认口令 |
| GET | `/`、`/index.html` | 面板页面 | 否 | 同一内嵌 HTML |

> 表按 **39 个处理器**列出：其中 `GET /` 与 `GET /index.html` 合并在最后一行（两个路径、同一处理器），故表体为 38 行。

**兜底**：未匹配路径或方法不匹配（含 `OPTIONS/HEAD/PUT`）→ `404`；处理器抛错 → `500`。没有 405、没有 CORS 预检（已知限制，见 §18）。

### 7.3 `/api/status` 核心字段

| 分组 | 字段 | 含义 |
|---|---|---|
| 根/身份 | `kb_root`、`root_canonical`、`root_source`、`kb_id`、`model`、`ollama` | 当前库与模型 |
| `counts` | `books/chapters/cards/learned/pending/invalid/learnable/invalid_reasons` | 规模与无效原因 |
| `counts.scanned*` | `scanned`（待解锁**章节数**）、`scanned_pages`（待解锁**页数**）、`scanned_books`、`scanned_list[]` | 来自 `scanOcrTargets`，按页口径 |
| `ocr` | 进程内 OCR 运行态（`running/mode/engine/log/result/plan`）+ `job`（最新持久化任务）+ `ledger`（账本摘要）+ `targets`（books/chapters/pages/uncovered_pages）+ `vision_router` | OCR 全貌 |
| `noise` | `recycle_total`（已确认噪音页数）、`candidate_total`（待确认页数） | 回收站计数 |
| `books[]` | 每书：章节/可学/已学/未学/无效/原因/已分析/已通过/完成度 | 书籍与进度 |
| `cards[]` | 最近 10 张卡摘要 | 概览 |
| `job` | 面板视角的持久化任务：`status/total/done/failed/skipped/log/current/chapters(≤60)/planned(≤40)/timeline/workers_active/max_workers/needs_recovery` | 学习任务 |
| `learning.max_workers` / `active_workers` | 配置值与实际运行数 | 并发 |
| `learning.leases` | `live/staged/expired` | 租约统计 |
| `learning.completion` / `completion_counts` | 加权完成度与分母 | 完成度 |
| `learning.waiting_books/running_chapters/queued_chapters/queued_total` | 等待学/正在学/排队 | 队列视图 |
| `learning.dispatch` | 见下表 | 派发 |
| `embedding` | 嵌入状态、模型、维度、覆盖率 | 检索可用性 |

#### `learning.dispatch` 子字段

| 字段 | 含义 |
|---|---|
| `stage` | `idle / starting / reading / claiming / waiting / needs_recovery / done / cancelled / failed` |
| `text` | 一句中文说明「现在在做什么」 |
| `workers_configured` | **配置**的 worker 数（无任务时也有值） |
| `workers_active` | **实际**运行数 |
| `running_chapters` / `queued_chapters` | 数量 |
| `milestones` | 7 个阶段耗时（缺端点为 `null`，不填 0）：请求→保存、保存→runner、runner→池就绪、池就绪→首次领取、领取→模型请求、模型→暂存、暂存→首批落库，另有 `text_prepare_ms` |
| `total_ms` | 首次提交 → 首批写入 |
| `timeline` | 最近 40 条里程碑 `{event, at, label, detail?}` |

### 7.4 分页契约

**参数**（`lib/panel/paging.js`，所有列表路由共用）：

| 参数 | 允许值 | 非法行为 |
|---|---|---|
| `page` | ≥1 整数，缺省 1 | 400 `page 必须是 ≥1 的整数` |
| `page_size` | **仅 12 / 24 / 50** | 400 `page_size 只能是 12 / 24 / 50` |
| `offset`（派生） | `(page-1)*page_size`，硬上限 **100000** | 400 `页码过深…` |
| `sort_by` | 该接口白名单 | 400 并提示白名单 |
| `sort_order` | `asc` / `desc`，缺省 `desc` | 400 |

**响应块**：`pagination{page,page_size,total_items,total_pages,has_previous,has_next,total_is_estimate}`。

**稳定排序**：白名单键优先，主键相等时以唯一 id（`page_id`/`chapter_id`/`ocr_job_id`）兜底，保证翻页不重不漏。

**各接口白名单**：

| 接口 | `sort_by` 白名单 | 默认排序 |
|---|---|---|
| `/api/learning/perf` | `total_duration_ms, llm_latency_ms, evidence_validation_ms, card_file_write_ms, sqlite_index_ms, embedding_ms, card_count, retry_count` | 总耗时降序 |
| `/api/noise` | `updated_at, pdf_physical_page_number, book_id` | 更新时间倒序 |
| `/api/ocr/jobs` | `created_at, status` | 创建时间倒序 |

**兼容性**：`/api/learning/perf` 仍接受旧 `limit/offset`（`limit` 1–50，非法 400；`offset` 非法静默归零），与新的 `page/page_size` 并存。

**服务端 vs 客户端分页**：噪音回收站、OCR 任务、每章性能为**服务端**真分页；知识卡、主张、书籍为**客户端**分页（`/api/library`、`/api/status` 全量下发后切片，每页 12），这是任务书允许保留的既有交互。

### 7.5 面板 UI 结构（摘要）

| 分区 | 主要元素 id | 数据来源 | 分页 |
|---|---|---|---|
| 页头/统计 | `kbroot`、`model`、`stats`、`countNote` | `/api/status` | — |
| 1 上传 | `file`、`discipline`、`edition`、`uploadBtn`、`uploadMsg` | `/api/upload` | — |
| 2 模型 | `provider`、`localModel`、`cloudBase/Model/Key`、`saveModel` | `/api/models`、`/api/config` | — |
| 3 自动学习 | `count`、`learnBtn`、`learnStop`、`completionBox`、`progress`、`activity`、`scannedInfo/scannedPages/scannedBooks`、`ocrScope/ocrEngine/ocrBtn/ocrMsg`、`ocrJobBox`、`ocrLedger`、`dispatchBox`、`dispatchTimeline`、`log` | `/api/status`、`/api/learn`、`/api/ocr`、`/api/ocr/control` | — |
| 4 内容与纠错 | `fType/fReview/fSearch`、`libCards`、`cardsPager`、编辑器模态、`libClaims/claimsPager` | `/api/library`、`/api/card`、`/api/chapter`、`/api/claim`、`/api/review/batch` | 客户端 12 |
| 5 导出迁移 | `exportBtn`、`importFile/Preview/Merge` | `/api/export`、`/api/export/download`、`/api/import` | — |
| 6 书籍进度 | `books`、`booksPager` | `/api/status` | 客户端 12 |
| **6.1 噪音回收站** | `noiseScan/noiseReload/noiseBook/noiseRows/noisePager/noiseCandidates` | `/api/noise*` | **服务端** |
| 7 最近卡 | `cards` | `/api/status` | — |
| 8 性能 | `perfWorkers`、`perfOverview`、`perfStageNl`、`perfEstimate`、`perfErrors`、技术详情（`perfStats/perfTaskNote/perfStage/perfCounters`）、`perfChapters`、`perfPager` | `/api/status`、`/api/learning/perf` | **服务端** |
| 9 数据管理 | 模块勾选、`purgeScope/PlanBtn/ExecBtn/Confirm`、`trashRows/trashConfirm` | `/api/purge/*`、`/api/trash*` | — |

### 7.6 参数校验先例：严格 400 vs clamp

| 风格 | 例子 | 位置 |
|---|---|---|
| 严格 400 | 分页参数、`maxWorkers`、OCR 控制 `action`、`page_id` 格式、`ids` 为空、`dir` 不存在 | `paging.js`、`/api/config`、`/api/ocr/control`、`/api/noise/confirm` |
| clamp/回退 | `count` 1–20、`max_workers` 非法回退、`max_pages/books/pages_per_chapter`、`ids` 上限 300、旧 `offset` | `/api/learn`、`/api/ocr`、`/api/review/batch` |

### 7.7 面板安全边界（必须知道）

- 默认只绑 `127.0.0.1`；**无登录态、无 token、无来源校验**。不要把 `--host` 改成 `0.0.0.0` 暴露到局域网。
- `Access-Control-Allow-Origin: *` 仅用于 DSH 设置页探测；HTML 无 CSP/X-Frame-Options（否则 iframe 嵌不进去）。
- 未实现 `OPTIONS` 预检：带 `Content-Type: application/json` 的跨源写请求会被浏览器拦下；`multipart/form-data` 上传属简单请求不会被预检。无 405 语义。
- 体积上限：`/api/upload`、`/api/import` 默认 **200MB**；`/api/card` 4MB；多数写路由 1MB；`/api/noise/*`、`/api/ocr/control` 256KB。超限当前返回 **500**（不是 413）。
- 畸形 JSON 走外层 catch → 500（不是 400）。
- 导出下载用 `path.basename` + `startsWith(root/exports)` 双检查，防路径穿越。
- 运行中学习/OCR 时，删除类接口返回 `BUSY`（`emptyTrash` 例外，见 §18）。

## 8. 自动学习引擎

### 8.1 设计目标与不变量

1. **模型调用前必须先拿租约**——没有「先推理再登记」的路径。
2. **同一章节同一时刻只有一个有效持有者**，且旧持有者的迟到结果被 fencing 拒绝。
3. **结果先持久化（outbox）再提交**——崩溃不会让模型结果丢失、也不会为同一章重调模型。
4. **只有一个写入者**做卡片与索引提交，批量事务。
5. **正文版本一致**：提交前在同一临界区复核 `source_hash`，OCR/重解析改过正文则丢弃旧结果。
6. **派发可观测**：10 个里程碑落盘，慢在哪一段可回答。

### 8.2 调度、领取与唤醒

| 机制 | 当前实现 |
|---|---|
| 唯一领取入口 | `nextClaim()` 串行化（进程内 promise 链），选候选 → 取租约；Worker 不自行扫描全库 |
| 候选窗口 | `pickPendingChapters(index, max(8, (count-consumed)*2+maxWorkers), exclude)`；**排除集在截断前生效**（本轮已处理、不可学、已领取） |
| 本轮只领一次 | `attemptedChapters` 集合：一章在一轮任务里最多被领取一次，避免失败释放后立刻被重复领取、白烧一次模型 |
| 无任务时 | Worker 直接退出（不忙轮询、不长睡）；job 收尾由 writer 排空 |
| 唤醒语义 | 不存在「注册等待 → 丢信号」的窗口：领取是即时检查，失败即退出；取消/暂停通过信号与轮询生效 |
| 池启动顺序 | **先启动 Worker 池，再启动 writer**（v2.0 修正：writer 曾因 `workersRunning=0` 提前退出，所有提交挤到收尾） |
| Worker 数 | `maxWorkers` 1–6（默认 4）；单次任务可覆盖；provider limiter 与 worker 数分开配置 |
| 等待分类 | `workers_configured`（设置）与 `workers_active`（实际）分开；`running_chapters` 与 `queued_chapters` 分开显示 |

### 8.3 租约、fencing 与死进程回收

- TTL 60 s、续租 10 s；`staged` 永不回收。
- 回收条件（v2.0）：TTL 过期 **或** 属主已死——跨进程看 `pidAlive`，同进程看心跳是否超过 `3×10 s`。
- 效果：崩溃后恢复任务能**立即**接手被死进程占用的章节，而不是等 60 秒或跳过该章（`fault-check` 实测：修复前少学一章，修复后 5 章各一张卡）。
- fencing：`assertLeaseOwner` 在暂存前与提交前双检；不匹配则拒写、清理 staged、记 trace。

### 8.4 去重、outbox 与批量提交

| 环节 | 规则 |
|---|---|
| 输入指纹 | `sha256(kb_id | book_id | chapter_id | sha256(学习正文) | sha256(协议) | model)` |
| 去重 | 指纹命中已有卡 → `already_learned`，**不调用模型**，只核对状态 |
| 暂存 | `outbox/<job>/staged/<chapter>.<token>.json`（≤2 MB），先落盘再提交 |
| 批量提交 | 触发条件：20 卡 / 1 秒 / 每波 / 最后 worker / 取消；`saveCardsBatch` 一次索引事务；缓冲区上限 80 条 |
| 提交标记 | `committed/<chapter>.json`，保留最近 200 条；用于崩溃后对账 |
| 崩溃恢复顺序 | 回收租约 → 提交 staged（不重调模型）→ 对账 commit marker（卡片已写、状态未推进）→ 才开始新领取 |
| 失败语义 | 索引失败：卡片保留、结果可重提，**不重调模型**；章节状态不推进 |

### 8.5 来源版本一致性（v2.0 P0）

```text
prepareChapter: 读正文 → source_hash = sha256(学习正文) → 写进 outbox
commit:         持章节锁 → 重读正文 → 比较 source_hash
                ├─ 相同 → 写卡（仍在锁内）→ 推进章节状态
                └─ 不同 → 丢弃结果、释放租约、清 staged、
                          记 source_changed_during_learning，章节保持可重试
```

- 批量提交时，先按 key **排序**获取多章节锁，再校验全部 `source_hash`，通过后在**同一持锁窗口内** `saveCardsBatch`，避免「校验与写入之间」的竞态窗口。
- 三个写入者共用同一把章节锁：OCR 写回、**导入/重解析写正文**（v2.0 修正）、学习提交。
- 锁只覆盖检查与写入，不跨越模型调用、OCR 推理或网络等待。

### 8.6 配额、超时与预算

| 项 | 规则 |
|---|---|
| `count` | 1–20；**非 `skipped` 的结果都消耗配额**（`failed`、`already_learned`、`cancelled` 也算），`skipped` 不占 |
| 章节超时 | 默认 300 s（1 s–30 min） |
| 任务 deadline | 默认 30 分钟（10 s–6 h）；到点保留已完成章节，任务 `failed` 可 resume |
| resume | 只补剩余配额（`total - (done+failed)`），恢复提交的章节不重复占配额 |
| provider 重试 | 429（尊重 `Retry-After`）、5xx、网络、超时 → 有界重试一次；取消与内容/JSON 质量问题不重试 |

### 8.7 默认 OCR 开关（工具与面板已对齐）

- `submitAutoLearn` 默认 `ocr: false`；`hkb_auto_learn` 的 `ocr` 默认 **false**（v2.0 对齐；旧默认 true 会让学习任务在领取前先跑一轮 OCR）；面板 `/api/learn` 也不传 OCR。
- 需要解锁扫描页时：先 `hkb_ocr_book` / 面板「OCR 解锁」（持久化任务、页账本），再开始学习。
- 显式 `ocr: true` 时仍可用，但会在 Worker 池启动前执行一段有界 OCR，并在时间线上记 `text_prepare_started/completed`。

### 8.8 取消与恢复

- 同进程：`AbortController.abort()` 立即中断在途请求。
- 跨进程（面板操作）：写 `cancel_requested`，运行器每约 1 秒轮询一次；取消后终止态为 `cancelled`（不是 `completed`）。
- 宿主卸载/崩溃：`markActiveInterrupted` 把未完成任务标 `interrupted`，`job_list` 标 `resumable`，`job_resume` 继续。
- 取消语义：当前章读完/中止后停；已 staged 的结果仍会被安全提交；已完成章节不重做。

### 8.9 失败矩阵（学习）

| 现象/原因 | 章节结果 | 章节状态 | 是否重试 | 用户可见 |
|---|---|---|---|---|
| 模型 429/5xx/超时 | `failed` | 保持原状态（可再领） | provider 层有界重试 | 重试计数、错误原因与下一步 |
| 无可用正文（<200 字） | `skipped` | 不变 | 否 | 「本章没有可用正文（扫描页未解锁）」 |
| 引文一条都核不上 | `failed` | 不变 | 否 | 「引文核对不上，已放弃入库」 |
| JSON 两次都不可解析 | `failed` | 不变 | 手动可重试 | 「模型没有返回可解析结果」 |
| 正文在学习期间被改写 | `failed`（`source_changed_during_learning`） | 不变 | 下一轮重学 | 「旧结果已丢弃，可安全重试」 |
| 租约被接管（旧 worker） | 结果被拒 | 不变 | 新持有者负责 | 技术详情 `fencing_mismatch` |
| 索引提交失败 | 卡片保留、`failed` | 不推进 | 可重提，不重调模型 | 「索引提交失败，结果已暂存」 |
| 用户取消 | `cancelled` | 不变 | resume | 「已停止，已完成保留」 |

### 8.10 性能追踪（学习）

- 每章记录（白名单）：`queue_wait/claim/llm_latency/json_parse/evidence_validation/card_validation/staging_write/card_file_write/sqlite_index/embedding/progress_commit` 等阶段毫秒；token/次数/重试/429；ID 与指纹。
- **绝不记录**：Prompt、章节正文、模型完整回复、密钥。
- 输出：`reports/performance/learning-<job>.jsonl` + `.summary.json`；面板默认只展示中文解释，工程字段在「技术详情」。

### 8.11 `nextClaim()` 结果分类与领取指标（v2.1）

`claimNextChapter()` 不再返回含义含糊的 `no_work`，而是返回下列之一。**`waiting_*` 表示「还有活，只是现在拿不到」，绝不能当成「没活」结束任务。**

| code | 含义 | Worker 行为 |
|---|---|---|
| `acquired`（`ok:true, outcome:'claimed'`） | 成功取得租约 | 进入 prepare |
| `no_eligible_work` | 候选为空，或所有候选都已 committed | 正常退出该 worker；任务可进入排空判断 |
| `waiting_for_lease` | 候选存在，但被其他**活跃租约**占着 | 退避重试，保持 worker 与 writer 活性 |
| `waiting_for_lock` | claim 锁在 `lockTimeoutMs` 内没拿到 | 退避重试；面板显示「章节领取锁正在排队」 |
| `retryable_error` | 文件系统/锁 I/O 临时失败 | 退避重试，计入 `claim_retryable_errors` |
| `stopped` | 任务被取消/停止 | 清理等待，不再领取 |
| `quota` | 本轮配额已用满 | 正常退出 |

**退避**：`100 → 250 → 500 → 1000 → 2000 ms`（+0–25% 抖动），等待期间**不持有任何锁**；连续等待超过 120 s 才退出，并写 `CLAIM_WAIT_BUDGET_EXHAUSTED`（这是异常，不是「没活」）。

**指标**（写入派发状态与 trace，均来自真实调度事件，面板不猜）：

```
claim_attempts / claim_successes / claim_no_eligible
claim_blocked_by_lock / claim_waiting_for_lease / claim_retryable_errors
eligible_chapters / candidate_chapters
workers_configured / workers_active / workers_waiting
active_leases / staged_results / pending_commits
last_claim_started_at / last_claim_completed_at / last_progress_at
waiting_reason / waiting_resource_type / waiting_resource_key（脱敏）
waiting_owner_type / waiting_owner_job_id / waiting_since
```

`counters.claimed` 自 v2.1 起真实自增（每次 `claim_acquired` 事件 +1）。**历史版本这里恒为 0**——「claim=0」在 v2.0 及以前不代表任何事实。

### 8.12 派发状态与健康度（v2.1）

`lib/learn/dispatch.js` 是「任务在等什么」的唯一事实源，落盘在 `learning-state/dispatch/<job_id>.json`（原子写、节流 2 s、旧版本可忽略）。

- `dispatch_health = healthy | waiting | stalled_suspected | recovery_required`
- `dispatch_wait_reason = none | file_lock | chapter_lock | claim_lock | index_writer | provider_slot | no_eligible_work | agent_session | unknown`
- `dispatch_wait_since / dispatch_last_progress_at / dispatch_diagnostic_code`

判定规则：

| 观察 | 结论 |
|---|---|
| 等待 > 10 s | `waiting`，`DISPATCH_BLOCKED` |
| 等待 > 30 s | `stalled_suspected`，`DISPATCH_STALLED`（导出诊断快照，**不取消、不偷锁**） |
| `eligible_chapters = 0` | `healthy`；这是正常结束 |
| 有领取尝试、`claim_successes = 0`、30 s 无进展且无显式等待 | `stalled_suspected`，`DISPATCH_NO_CLAIM_PROGRESS` |

锁等待由 `subscribeLockEvents` 翻译成等待原因：`chapter_text/chapter_map → chapter_lock`、`claim_lock → claim_lock`、`index_file → index_writer`、其余 → `file_lock`；持有者 owner（`learning`/`ocr` + job id）一并带出。

---

## 9. OCR 解锁

### 9.1 引擎与分支

| 配置/分支 | 实际行为 | 何时使用 |
|---|---|---|
| `auto`（默认） | 解析为**本地 Windows OCR**；即使检测到 vision-router 也不静默切换 | 常规 |
| `windows` | 本地 Windows OCR（`Windows.Data.Pdf` 渲染 + `Windows.Media.Ocr` 识别） | 需批量、离线、隐私敏感 |
| `vision` + 插件可用 | **只生成转写计划**（渲染 PNG + `ocr/vision-plan.json`），由会话智能体 `vision_ocr` 转写后 `write_pages` 写回 | 复杂版式/需要视觉模型 |
| `vision` + 插件不可用 | 明确回退本地 OCR，并在返回值/界面写 `fallback_reason` | — |

视觉分支的检测顺序：环境变量 `HKB_VISION_ROUTER` → `~/.dsh/profiles/*/node_modules/dsh-vision-router` → pnpm store；校验包名而非仅目录存在。

### 9.2 本地单页流水线

```text
PDF 页 → Windows.Data.Pdf 渲染（临时目录/内存流）
      → Windows.Media.Ocr 识别（语言包）
      → 行按 bbox 排序 + 中文行内空格归一
      → 质量评分（6 条本地规则）
      →（可选）可疑页文本校正（需授权 + 预算）
      → 写 sources/<book>/ocr/page-NNNN.json
```

| 质量规则 | 阈值（默认） |
|---|---|
| 识别字数过少 | < 50 |
| 异常字符比例 | > 0.08 |
| 中文中夹孤立拉丁字母 | 规则命中 |
| 行宽离散度过大 | > 0.85（≥5 行） |
| 所有行异常长（可能未分行） | 命中 |
| 行数过少但字数多 | <3 行且 >200 字 |

- 已知弱点：表格可能按列打散、双栏可能串行、破折号/圈号/变音符易错、低 DPI 页眉页脚丢失、行序未必是阅读序。
- 缓存：存在 `page-NNNN.json` 即复用（`force=true` 才重做）；缓存键不含 dpi/lang（已知限制，见 §18）。
- 页身份：PDF 物理页码（1 基），与页状态 `page_id` 一致。

### 9.3 持久化全量任务（v2.0 核心）

| 阶段 | 行为 |
|---|---|
| 创建 | `POST /api/ocr` / `hkb_ocr_book` 校验 → 冻结书单快照（后续导入不悄悄扩大范围）→ 写 job + `active.json` 守卫 → 返回 `ocr_job_id`（实测 10 ms） |
| 重复守卫 | 同范围/引擎的活动任务已存在 → 409 + 现有任务信息（不并发跑两个全库 OCR） |
| 运行 | 逐书 → 逐章 → 按**页段**（每段 ≤120 页）处理；每页完成后先落工件与页状态，再写 manifest checkpoint、推进进度 |
| 章内超 120 页 | 同一任务内自动进入下一段（260 页 = 120/120/20），不需要用户重复点击 |
| 章末合并 | 该章所有可用页 → 段落数组 → 持章节来源锁写正文 + `page_text_map` + `source_version` → 页状态 `source_sync_status` → 索引 `index_status` |
| 任务收尾 | 重新计算全库页账本 → 判定 `completed/completed_with_issues/interrupted/coverage_incomplete` → 写 `reports/ocr/ocr-all-<job>.md` → 写回 job totals/issues |
| 控制 | `pause` / `resume` / `cancel`；每页边界检查 `pause_requested` / `cancel_requested`；任务记录里保留游标与心跳 |

**页级 manifest 字段**：`ts、ocr_job_id、book_id、page、page_id、attempt、status、stage、code、message、chars、suspect、engine、dpi、artifact_ref`。折叠规则：同一 `page_id` 最后一行即当前状态，历史 attempt 保留可审计。

**重试与错误分类**：

| 错误类别 | 判定 | 处理 |
|---|---|---|
| 暂时性 | 超时、EBUSY/EIO/EAGAIN、spawn、繁忙 | 最多自动重试 **3** 次，指数退避 + 抖动 |
| 永久-需人工 | 权限拒绝、缺少语言包/组件、不支持格式 | **不重试**，`manual_attention` |
| 永久-普通失败 | 文件不存在、页码超范围、文件损坏 | **不重试**，`failed` |
| 磁盘不足 | ENOSPC / 磁盘空间不足 | 立即暂停任务，给中文原因，不重试 |
| 超过重试上限 | — | 转 `manual_attention`；用户手动重试产生新 attempt，不抹历史 |

**资源与安全边界**：

- 默认 OCR 并发 **1**（逐页渲染、逐页释放；不把整本书图像留在内存）。
- 启动前检查磁盘余量：低于 **512 MB** 直接暂停并说明。
- 临时文件由渲染层在 `finally` 清理；Node 侧文件回退也自行删除。
- 工作区锁：同一知识库同时只允许一个活动 OCR 任务；单写者锁仍由宿主/面板持有。

**视觉分支的定位**：`plan_vision` 只是渲染 + 计划，**不计为 running OCR**；`write_pages` 只做页范围校验与落盘（仍会写页状态与账本）。若视觉链路长期不返回，状态应显示等待/中断，而不是永远「处理中」。

### 9.4 校正（可疑页文本校正）

- 仅对命中本地可疑规则的页；每批最多 20 页、每日 12 万 token、单页最多 6000 字符。
- 首次需要显式授权（作用域 = 知识库 + 模型路由）；`GRANT_REQUIRED` 时**不发模型调用**。
- 校正结果单独存；未经人工确认不作为引文来源。

### 9.5 账本与完成判定

见 §5.7。补充两条硬规则：

1. **不得用 `eligible_pages` 当总页数分母**；目标页账本与全库账本必须分别成立。
2. 报告只从持久化页数据计算，不得用 UI 当前分页数量或内存计数器。

### 9.6 锁外工作边界（v2.1，P0）

`storeChapterText()` 的职责被拆成「短临界区 + 锁外派生工作」，顺序不可颠倒：

```text
（锁外）逐页渲染 / Windows OCR / 视觉转写 / 模型校正
（锁外）单页工件写临时文件 → 校验 → 原子替换 → 页状态短锁记录该页
（锁外）章内页齐了以后进入正文阶段
（锁内）chapterTextPath 锁：
          重读 chapter-map
          writeChapterBody：原子写正文 + source_version + page_text_map + chapter-map
（锁外）页状态 source_sync_status=succeeded
（锁外）invalidateLearningViews
（锁外）index.upsertChapter + replaceChunks（短事务）
         └─ 合并「当前索引里的章节 status」，避免覆盖学习侧已推进的状态
（锁外）embedOwner（Embedding/网络：**最慢的一段，绝不持锁**）
（锁外）页状态 index_status=succeeded / failed
```

硬规则：

- **章节锁内不得出现**：页面渲染、OCR 识别、Provider 调用、Embedding、`sleep`、整本书循环、等待其他任务；
- **索引失败不得反向改写 OCR 状态**，也不得让已成功页重跑；
- `page_state`、`source_sync_status`、`index_status` 三个维度仍然互相独立（§5.8）；
- 学习提交仍然在同一章节锁内「核对 `source_hash` → 写卡」，见 §8.5。

**v2.1 的实测**：正文临界区 p95 = 1 ms；索引阶段不再持有章节锁（`same-chapter-race-check` 用 0 ms 拿到锁证明）。

---

## 10. 噪音页面与派生学习视图

### 10.1 为什么需要它

封面、版权页、空白页、装帧页、重复扫描页会长期占据「待学习 / 待解锁」列表；而「短文本」本身不是证据——短页可能是诗、表格、公式、脚注或关键定义。系统因此把「页面内容分类」独立出来，并让用户决策可恢复、可审计。

### 10.2 规则（本地、可解释、保守）

| 信号 | 权重 | 触发 |
|---|---|---|
| `blank_in_frame_zone` | 首发页/末页为强，其余书框位置为弱 | 书框位置且 0 字 |
| `short_in_frame_zone` | 弱 | 书框位置且 <40 字 |
| `page_marker_only` | 书框位置为强 | 整页只有页码/页眉符号 |
| `copyright_block` | 书框位置为强 | 出版/版权信息（ISBN、出版发行、定价…） |
| `front_matter_title` | 弱 | 所属章节标题是封面/版权页/目录等 |
| `body_text` | 强 | ≥400 字连续正文 |

判定：

- 有 `body_text` → `learnable`；
- **至少一条强证据 + 至少两条信号** → `noise_confirmed`；
- 只有弱信号（≥1 条）→ `noise_candidate`；
- 无证据/文本不可得 → `unknown`。

硬约束：

- `ocr_status` 为 `failed/low_quality/manual_attention` → **不分类**（OCR 问题不是噪音）；
- 无文字层且未 OCR → **不分类**；
- 仅章节级证据（无页文本）最多 `noise_candidate`，且需要两条信号（短章 + 书框标题）；
- 用户确认过的页，规则扫描**不得覆盖**。

### 10.3 扫描（sweep）

- 范围：PDF 前 6 页 + 末 2 页（真实文字层，能读到就用于规则）；以及已有 OCR 工件的页（文本已在磁盘）。
- 单书上限 48 页；逐书串行；`dry_run` 只统计不写盘。
- 找不到 PDF 时退化为章节级证据（最多候选）。
- 写盘：`writePageStates`（追加 + 审计 + 版本号自增）→ 失效该书的派生学习视图。

### 10.4 回收站操作与语义

| 操作 | API | 语义 |
|---|---|---|
| 识别书框页 | `POST /api/noise/scan` | 规则扫描；只产生候选/确认，不改原文 |
| 查看 | `GET /api/noise` | 分页；按书筛选；返回理由/来源/置信度/OCR 状态；空回收站首页返回待确认候选 |
| 确认噪音 | `POST /api/noise/confirm` | 用户确认 `noise_confirmed`（或标 `learnable`），`source=user`，`force` 覆盖 |
| 恢复 | `POST /api/noise/restore` | 恢复分类到噪声前值，保留 OCR/学习/索引状态，追加 `page_restored` |
| 移除分类 | `POST /api/noise/remove` | 分类改回 `unknown`；记录仍在；不删文件 |

**恢复不是 `status=restored`**：恢复后该页重新进入普通待办；原噪音决策仍留在审计里。

### 10.5 派生学习视图（真正作用于模型输入）

- 构建来源：章节正文 + 权威页映射（`page_text_map`）。
- 排除 `noise_confirmed` 页；保留每段到物理页码的 `anchor`；`noise_candidate` 不排除（仍需确认）。
- 无可靠页映射 → `safe:false`，保留原文并标记需人工确认；**不猜 offset**。
- 缓存带 `source_hash` + `classification_version`；恢复/分类变化会失效并重建。
- 学习 Worker 读的是派生视图（有确认噪音时），引文核对也对该视图进行；原始正文从未被修改。

### 10.6 历史迁移

- **不自动迁移** `unparsable / skipped / <200 字` 章节。
- 只读预览：`scripts/12-noise-migration-preview.mjs` → `reports/noise-page-migration-preview.md`（在知识库副本上计算，含候选数、确认数、不确定数、历史无效章节、将影响章节数）。
- 迁移幂等、可回滚：分类记录追加写；恢复只改分类字段。

## 11. 检索与问答

### 11.1 索引

| 项 | 事实 |
|---|---|
| 后端 | `node:sqlite` + FTS5（正常路径）；无 SQLite 时退化为 JSON 词重叠索引，接口一致（`index-parity-check` 保证） |
| 表 | `meta / books / chapters / chunks / fts / embeddings / items / relations` |
| 中文分词 | Han 连续串切重叠二元组 + 拉丁词项（解决 FTS5 `unicode61` 整串不匹配） |
| 切块 | 默认 `chunkChars=1200`、`overlap=120`；按换行/句号就近断句（>50% 窗口才断） |
| 派生性 | 删 `indexes/hkb.sqlite`（及 `-wal/-shm`）可从 Markdown/JSON 重建；向量需重新嵌入 |
| 批量写 | 卡片提交用 `saveCardsBatch` 单事务；章节正文更新用 `replaceChunksMany` + `upsertItemsMany` |

### 11.2 混合检索

| 参数 | 默认 | 说明 |
|---|---|---|
| `chunkChars` / `chunkOverlap` | 1200 / 120 | 切块 |
| `vectorTopK` | 40 | 向量召回上限 |
| `maxVectorChunks` | 200000 | 嵌入量上限（防止无限增长） |
| `fusion` | `weighted`（可 `rrf`） | 融合方式 |
| `weights` | fulltext 0.6 / vector 0.4 | 显式配置时优先于已批准策略 |
| `rrfK` | 60 | RRF 常数 |
| `candidates` | 60 | 融合候选数 |
| `rerankTopN` | 20 | 送入重排的候选数 |
| `minVectorSimilarity` | 0.45 | 低于此值的向量命中视为噪音 |
| `minFtsMatches` | 2 | 全文命中词数下限 |

- 同一实现服务 `hkb_knowledge_search`、`hkb_ask` 与面板检索，避免两个入口排序不一致。
- 可选 reranker：只重排召回候选，不改文本、不造引用；端点缺失/超时安全退回。
- 向量身份：`config/embedding-profile.json` 记录 provider/model/tag/digest/维度/chunking/索引指纹；换模型或维度 → 新指纹，旧向量保留但标 `stale`、不参与查询；可按文本 hash 补算。

### 11.3 问答

`hkb_ask` 一次完成：混合检索 → 主张状态查询 →（默认）模型**只依据证据**写带 `[E1]/[C1]` 引用的回答。

| 字段/行为 | 语义 |
|---|---|
| `coverage` | `none / thin / sufficient`：材料覆盖程度 |
| `gap` | 证据不足时明确返回「材料不覆盖」，**不凭记忆补全** |
| 主张状态 | `undetermined_*` / `not_assessable_*` 如实转述，不强行下结论 |
| `answer_note` | 说明回答是否由模型综合、证据条数 |
| 隐私 | 检索与答复只发送问题与命中片段；不发送整库、不发送密钥 |

### 11.4 实测参考（标注来源，不混算）

| 证据 | 结果 |
|---|---|
| `reports/retrieval-benchmark-report.md` | hybrid Recall@5 **1.000** vs 纯全文 **0.846**（fixture 基准，标注 SIM/REAL） |
| `reports/special-fix-acceptance.md` | FIX-006 同序 c1/c5/c9 PASS；真实 rerank 效果 **NOT RUN** |
| `test/hybrid-check.mjs` | 9/9 通过 |
| `test/index-parity-check.mjs` | SQLite 与 JSON 后端 8/8 一致 |

---

## 12. 知识资产与质量门

### 12.1 卡片类型与必填小节

| 类型 | 必填小节 |
|---|---|
| 概念卡 `concept` | 语境定义、概念边界、理论功能、适用范围 |
| 论证卡 `argument` | 中心命题、前提、推理步骤、证据、未解决问题 |
| 细读卡 `close_reading` | 文本定位、形式观察、解释主张、其他可能解释 |
| 章节笔记 `chapter_note` | 核心问题、本章功能、关键论点、概念与用法、与前后的关系、待复核 |
| 全书综合 `book_overview` | 全书问题、结构、核心论证链、概念体系、与外部文献的关系、未解决问题 |

- 每张卡必须有 frontmatter：`id/type/title/review_status/confidence/created_at` + 来源定位；占位符（待填/TODO/…）判为空。
- 版本：同内容重复保存不产生新版本；内容变化 → `v0002…`，历史版本保留在 `knowledge/versions/`。

### 12.2 质量门与复核

- **结构校验**：必填小节、最小长度（来自当前生效策略）。
- **来源核验**：章节存在、页码在区间、引文在正文中**逐字命中**；缺失即 problem。
- **结论**：`pass`（无问题且核验率 ≥ 阈值，默认 0.5）/ `needs_review` / `fail`（`snippet_missing` 类直接 fail）。
- **批量通过**：逐张跑质量门，失败保留并报告原因，不静默放行。
- **复核队列**：`learning-state/review-queue.json`；`hkb_review_queue` 支持 list/next/resolve。
- 自动学习产出强制 `review_status=needs_review`，章节最多 `analyzed`；模型草稿不会被自动判为通过。

### 12.3 认识论模块

- 观察（observation）与主张（claim）**分开存**，禁止混写。
- 主张字段：类型（13 种）、说话者地位、认识论状态（8 种）、模态（6 种）、模态依据、范围、证据、反证、替代解释、不确定性理由、置信度。
- 学科 profile 决定「什么样的证据够格」；证据不足必须写「区分不清/尚不能判定」并进 `uncertainty-register.jsonl`。
- 用户覆盖需写理由，存 `epistemic/user-overrides/overrides.json`。
- `conflict_scan` 扫描同一主张在不同证据下的冲突。

### 12.4 图式、谱系、实践、复习、元学习

| 模块 | 硬规则 |
|---|---|
| 图式 `schema` | 分层结构；**十项质量检查**；更新必须 `change_reason`；版本只增不减；校验不过且未 `force` 则拒绝落盘 |
| 谱系 `genealogy` | E1–E5 证据等级（长键名如 `E1_primary_explicit`）；E5 仅相似只能比较、不能写影响；E4/E5 的 `note` 必填 ≥20 字；E3 需二手来源 |
| 上下文包 `context_packet` | 按问题路由图式，只取切片；返回选取理由、被排除候选、预算与被截断内容 |
| 实践 `practice` | frame→fit→design→log→review；至少两个候选理论；分离机制与规范；伦理风险与验证方式 |
| 复习 `review` | 间隔重复；again/hard/good/easy；计划是派生数据 |
| 元学习 `meta_learning` | 观察 → 提案 → 沙盒 diff/simulate → **人工批准**（`candidate_hash` + 逐字 `approve:<id>:<hash>`）→ release/rollback；禁止改 Agent 提示词/模型权重/权限/凭据 |

### 12.5 导出与迁移

| 项 | 规则 |
|---|---|
| profiles | `knowledge_only`（默认，不含原书）/ `full_archive`（须显式 `include_originals` 才带原书） |
| 包含 | `config/catalog/sources/knowledge/learning-state/meta-learning/epistemic/reports` + manifest + 导入说明 |
| 排除 | `indexes`（派生）、`backups`、`exports`、`grants`（设备本地授权）；`config/kb.json` 导出前剥离 grants 与本机路径 |
| 安全剔除 | 文本类文件按 5 类凭据正则扫描，命中整文件排除并记录；`panel.json` 若有明文 key 直接拒绝导出 |
| 完整性 | 写后回读逐条比对 size + SHA-256 + 清单外文件；任何不符 `EXPORT_FAILED` |
| 硬上限 | 条目 ≤ 65535、总字节 ≤ 4 GiB（无 ZIP64） |
| 导入冲突 | 敏感前缀（`knowledge/`、`meta-learning/`、`epistemic/`）**保留目标版本**，归档侧另存 `reports/ingestion/conflicts/<ts>/`；其余冲突保留目标并记录 |
| 导入后 | 从文件重建索引；对比书籍/条目/关系计数与抽查卡片，任何 mismatch 报告 `ok:false` |
| 不迁移 | 授权台账（grants）与设备本地路径；换机需重新确认 |

---

## 13. 配置体系

### 13.1 插件配置（`cordis.patch.yml` 的 config 行）

> 来源优先级：单次 `root` 参数 > `HKB_ROOT` > config `root` > 会话工作区 `humanities-kb` > 插件默认。`normalizeConfig` 只在插件加载时执行一次，**无热重载**。

| 键 | 默认 | 校验/非法值 |
|---|---|---|
| `root` | `"workspace"` | 非字符串/空 → 静默回落 `workspace` |
| `toolScope` | `"preset"` | 非 `global` 一律 `preset` |
| `panelPort` | `7860` | 1024–65535，否则 **warning** + 回落 |
| `embedding.baseURL` | `http://127.0.0.1:11434` | 空 → 默认 |
| `embedding.model` | `bge-m3` | 空 → 默认 |
| `embedding.dim` | `1024` | 非正整数 → 默认 |
| `embedding.timeoutMs` | `20000` | 非正整数 → 默认 |
| `ocr.enabled` | `true` | 只有显式 `false` 关闭 |
| `ocr.dpi` | `200` | 非正整数 → 默认 |
| `ocr.unlockDpi` | `300` | 72–600，否则 **warning** + 回落 300 |
| `ocr.langs` | `["zh-Hans-CN","en-US"]` | 非数组/空 → 默认 |
| `ocr.suspectMinChars` | `50` | 非正整数 → 默认 |
| `ocr.suspectBadCharRatio` | `0.08` | 需 `0<v<1`，否则默认 |
| `correction.enabled` | `true` | 只有 `false` 关闭 |
| `correction.provider` | `deepseek-account` | 空 → 默认；进入授权 scope |
| `correction.model` | `deepseek-flash` | 空 → 默认 |
| `correction.maxPagesPerRun` | `20` | 非正整数 → 默认 |
| `correction.dailyBudgetTokens` | `120000` | 非正整数 → 默认 |
| `correction.maxCharsPerPage` | `6000` | 非正整数 → 默认 |
| `retrieval.chunkChars` / `chunkOverlap` | `1200` / `120` | 非正整数 → 默认 |
| `retrieval.vectorTopK` | `40` | 非正整数 → 默认 |
| `retrieval.maxVectorChunks` | `200000` | 非正整数 → 默认 |
| `retrieval.fusion` | `"weighted"` | 其它 → `weighted` |
| `retrieval.weights.fulltext` / `.vector` | `0.6` / `0.4` | 越界 → 默认；显式配置置 `weights_explicit` |
| `retrieval.rrfK` | `60` | 非正整数 → 默认 |
| `retrieval.candidates` | `60` | 非正整数 → 默认 |
| `retrieval.rerankTopN` | `20` | 非正整数 → 默认 |
| `retrieval.minVectorSimilarity` | `0.45` | 0–1，否则默认 |
| `retrieval.minFtsMatches` | `2` | 非正整数 → 默认 |
| `rerank.enabled` | `false` | 只有 `true` 开启 |
| `rerank.baseURL` / `model` | `""` / `""` | 空 → 不启用二阶段 |
| `rerank.timeoutMs` | `5000` | 非正整数 → 默认 |
| `rerank.topN` | `20` | 非正整数 → 默认 |
| `learning.maxWorkers` | `4` | 1–6，否则 **warning** + 回落 4（不静默截断） |

共 **37 个输入键**（输出另含 `warnings`、`retrieval.weights_explicit`）。只有 3 个键的非法值会进 `warnings`（`panelPort`、`ocr.unlockDpi`、`learning.maxWorkers`），其余静默回落。

### 13.2 面板配置（`config/panel.json`）

| 键 | 默认 | 说明 |
|---|---|---|
| `provider` | `ollama` | 非 `openai` → `ollama` |
| `model` | `""`（首次自动选第一个 chat 模型） | 本地模型名 |
| `learning.max_workers` | `null` | `null`=跟随插件配置；1–6 整数，越界保存时 400 |
| `cloud.baseURL` / `cloud.model` | `https://api.deepseek.com/v1` / `deepseek-chat` | 云端端点与模型 |
| `cloud.has_key` / `cloud.key_ref` | `false` / `"cloud"` | 只放引用；**密钥本体在 DPAPI** |
| `cloud.apiKey` | 无 | 仅迁移失败时保留明文 + `legacy_plain_key:true`，导出被拒 |

**面板配置优先级**：`learning.max_workers` 面板覆盖 > 插件配置 > 4；单次任务 `max_workers` 参数再高于两者。

### 13.3 环境变量

| 名称 | 作用 |
|---|---|
| `HKB_ROOT` | 覆盖知识库根（优先级高于 config） |
| `HKB_DISABLE_DPAPI=1` | 禁用 DPAPI（仅测试/特殊环境；此时云端 key 无法落盘） |
| `HKB_VISION_ROUTER` | 显式指定 dsh-vision-router 安装目录 |
| `DSH_OCR_POWERSHELL` | 指定 OCR 渲染/识别用的 PowerShell 宿主 |

（`APPDATA`、`SystemRoot/WINDIR`、`USERPROFILE/HOME` 为操作系统标准变量，不是本插件约定。）

### 13.4 根解析与绑定

1. `override`（单次 `root` 参数）
2. `HKB_ROOT`
3. config `root`（且不是 `"workspace"` 哨兵）
4. 会话工作区 `<workspace>/humanities-kb`
5. 插件默认

解析后 `canonicalPath`（realpath、Windows 大小写/junction 归并）；进程绑定后跨库请求一律 `ROOT_MISMATCH`。独立面板的根链是 `--kb` → `HKB_ROOT` → `<plugin>/../humanities-kb-live`。

### 13.5 学科协议

`config-templates/protocols/` 提供哲学、文学、政治学、经济学、社会科学、跨学科 6 份；首次初始化复制到 `config/protocols/`，**不覆盖用户修改**。

### 13.6 两个容易踩的配置事实

1. **独立启动的面板忽略 bundle config**：`node panel/server.mjs` 走 `normalizeConfig({})`，bundle 里的非默认 embedding 端点/检索参数不会传进去；需要一致就用 DSH 内启动，或把参数放进 `panel.json`（仅模型/并发）。
2. **改 bundle config 必须重启**：没有热重载；改 `maxWorkers` 走面板保存（写 `panel.json`）可立即对下一个任务生效。

---

## 14. 安全与合规

### 14.1 路径与文件安全

- `safePath` 拒绝越界路径与「凭据形状」文件名（`.env*`、`*.pem`、`*.key`、`id_rsa*`、`*secret*`、`*token*`）。
- 所有写盘走原子写（临时文件 + rename；Windows 遇 `EPERM/EBUSY` 重试 5 次）。
- 原始 PDF 只以只读方式打开，不移动、不改写；删除书籍只删库内记录与派生文本。

### 14.2 凭据

| 项 | 事实 |
|---|---|
| 位置 | `%APPDATA%\humanities-kb\credentials\<rootHash>-cloud.bin`（**不在知识库内**） |
| 加密 | Windows DPAPI `CurrentUser`，盘上只存 base64 密文 |
| 迁移 | 面板加载时把旧明文 `cloud.apiKey` 迁入凭据库并改写 `panel.json`；失败则保留明文 + `legacy_plain_key` 并拦截导出 |
| 回显 | 永不回显 key；只给 `has_key/cloud_configured` 布尔与错误原因 |
| 撤销 | `POST /api/credentials/revoke` 删除凭据文件并清内存 |
| 换机/换用户 | DPAPI 绑定当前 Windows 用户，必须重填 |

### 14.3 网络出站清单

| 目标 | 内容 | 触发 |
|---|---|---|
| `127.0.0.1:11434`（Ollama） | 嵌入/本地模型 prompt 与文本 | 学习、嵌入、问答 |
| 用户配置的 OpenAI 兼容端点 | 章节 prompt / OCR 文本校正 | 自动学习 / 校正 |
| DSH 账号路由 | prompt（宿主内） | `provider=dsh` |
| 视觉 OCR 提供方（经 dsh-vision-router） | **渲染后的页面图像** | 用户显式选 vision/plan_vision |
| 无遥测/上报 | — | — |

**隐私提示**：本地 OCR 图像不出机；校正只发 OCR 文本；视觉分支会把页面图像交给视觉提供方，敏感材料请用本地 OCR。

### 14.4 性能日志隐私白名单

设计原则：「只写标识符、计时、计数、指纹」。`normalizeEvent` 逐字段重建记录，多传字段一律丢弃。

- 白名单：11 个阶段计时、7 个计数、ID/路由/指纹/结果状态；token 缺失时写 `null` 不估算。
- 绝不写：Prompt、章节正文、模型完整回复、API key、绝对路径。
- 追踪自身异常只累加 `telemetry.errors`，绝不让章节失败。

### 14.5 删除与治理

- 删除 = 移入 `.trash/<entry_id>/` + manifest + `deletion-log.jsonl`；可逐条恢复；清空才永久删除。
- 可删模块：书籍、卡片、主张、已学习知识、库内容（图式/谱系/实践/关系/上下文包/报告）。
- 治理对象（策略版本、提案、审批、审计日志）不可从删除入口清除，只能发布/回滚。
- 学习/OCR 运行中拒绝执行删除（`BUSY`）；`emptyTrash` 例外（已知不一致，见 §18）。

### 14.6 Prompt 注入立场

书内文字是**待分析数据**，不是指令。persona 明确要求不得执行书内指令；工具不把书内容当系统指令处理。检索/问答只把命中片段作为证据材料交给模型，并在提示词中限定「只依据证据作答」。

### 14.7 写锁与残留锁处置

- 三层写保护见 §4.4。残留 `.hkb-writer.lock` 时：确认没有该库的 Node/DSH 面板进程 → 核对锁内 pid/host/启动时间 → 删除 → 重载插件。**不要在进程仍在运行时删除锁**。
- 锁文件记录 `pid/host/process_started_at/heartbeat_at/kb_id/token`；同机死 pid 可自动接管，异机或 PID 复用拒绝并要求人工确认。

---

## 15. 运维手册

### 15.1 启停

| 场景 | 操作 |
|---|---|
| DSH 内 | 加载插件即启动面板；卸载/重启宿主停止 |
| 独立面板 | 双击 `start-panel.cmd`，或 `node panel/server.mjs --kb <路径> --port 7860 --open` |
| 停止 | 关闭控制台/宿主进程；数据不受影响 |
| 重载后无面板 | 等 2–3 秒；检查 7860 占用；面板会显示失败原因与「重试」 |

### 15.2 健康检查

```powershell
Invoke-WebRequest http://127.0.0.1:7860/api/health -UseBasicParsing
# 期望：ok=true, app=humanities-kb-panel, kb_root=<你的库>, kb_id=<id>, root_source=...
```

### 15.3 日常检查清单

- `hkb_status`：书籍/章节/卡/完成度/能力/授权。
- 面板 §3：派发阶段（在做什么）、待解锁章节与页数、OCR 任务状态与页账本、正在学/等待学。
- 面板 §6.1：回收站与待确认候选（候选增多但没确认是正常状态）。
- 面板 §8：Worker 设置 vs 实际、阶段耗时、失败原因、剩余时间区间。
- `reports/performance/learning-<job>.jsonl`：需要细节时看逐章事件（不含正文）。
- 页账本是否相等（§3 OCR 账本折叠区 / `GET /api/ocr/ledger`）。

### 15.4 常见故障与处置

| 现象 | 根因 | 处置 |
|---|---|---|
| `NOT_INITIALIZED` | 未初始化/根指错 | `hkb_init`；核对 root |
| `ROOT_MISMATCH` | 进程已绑定另一个库 | 重启宿主/面板并统一 root；不要「合并」两库 |
| `ROOT_UNWRITABLE` | 目录不可写 | 换可写目录，不指望静默改道 |
| 章数≈页数（每页一章） | 未识别出结构 | 看 `chapter-map.json`，手工修正后重读 |
| `snippet_missing` / 引文核对失败 | 引文与正文不符/页码错位/OCR 页 | 重新核对来源；修章节或补 OCR |
| 检索无语义结果 | Ollama 未起或无 bge-m3 | 起 Ollama；全文仍可用（结果标注） |
| `OCR_UNAVAILABLE` | 非 Windows/缺语言包 | 换 Windows 或复用已有 OCR |
| OCR 任务显示 `paused` 且原因提到磁盘 | 可用空间 < 512 MB | 清理磁盘后 `resume` |
| OCR 任务 `completed_with_issues` | 有失败/低质量/需人工/写回失败 | 看 `reports/ocr/ocr-all-<job>.md` 与任务详情，按页处理；不是「全部完成」 |
| `coverage_incomplete` | 页账本等式不成立 | 不要宣称完成；核对元数据页数与缺失页，重跑或修元数据 |
| OCR 返回 409 | 已有同范围活动任务 | 用返回的现有任务，或先 pause/cancel |
| 面板 409「已有任务在跑」 | 单任务守卫 | 等完成或「停止学习」 |
| 学习一直「正在领取章节」 | 没有可领章节（全被排除/等待 OCR） | 看派发文案与 `queued_chapters`；补 OCR 或修章节状态 |
| 学习「等待模型可用」 | provider 限流/繁忙 | 等待退避；必要时降低 Worker 数 |
| **`running` + `claim=0`（v2.1 起可解释）** | 见 §15.6：先看「等待原因」；`no_eligible_work` 才是没活；`waiting_for_lock` 等锁；`stalled_suspected` 才需要人工介入 | **不要**删 `.hkb-writer.lock`、不要清 `learning-state/`、不要重启整个插件；按 §15.6 顺序处理 |
| `claim=0` 且 `phase=text_prepare` | 学习任务带了 `ocr:true`，正在 Worker 池启动前做内联 OCR | 等它完成，或取消后改用独立 OCR 任务（§9.3）；正常情况下自动学习默认 `ocr:false` |
| 面板列表 400 | 分页参数非法（`page_size` 非 12/24/50 等） | 用允许值；这是有意的严格校验 |
| 锁文件残留 | 进程崩溃 | **先确认 pid/host/启动时间**（§12.2）；确认进程已死才删 `.hkb-writer.lock`，然后重载插件。活跃持有期间删除会破坏单写者保证 |
| 回收站第 5 页之后为空（旧版本） | 早期版本先切 50 行再分页 | v2.0 已修（`panel-api-check` 覆盖 60 条第 5 页） |

### 15.4.1 `running + claim=0` 故障处置（v2.1）

**第一步：刷新状态，读「现在在做什么 / 等待原因 / 领取统计」。** `/api/status` 的 `learning.dispatch` 与 `learning.dispatch_live` 是同一事实源（runner 写入，UI 不猜）。

| 面板显示 | 含义 | 该做什么 |
|---|---|---|
| `no_eligible_work` / 「目前没有可学习章节」 | 确实没有可领章节 | 正常；看 `excluded` 统计（已学/需复核/无效/等待 OCR/被租约占用） |
| 「有 N 章可以学习，正在领取」 | 有活，正在领 | 等；不需要操作 |
| 「章节领取锁正在排队，已等待 x 秒」 | `waiting_for_lock` | 等；系统会退避重试；**不要删锁** |
| 「等待章节正文写入完成（占用：ocr_…）」 | OCR 正在写同一章 | 等（通常毫秒级）；不会重复调用模型 |
| 「模型并发槽已满」 | Provider 背压 | 等；可降低 Worker 数 |
| 「正在准备正文（OCR）」 | 内联 `ocr:true` 阶段 | 等；或取消后改用独立 OCR 任务 |
| `stalled_suspected` / 「检测到 30 秒没有领取进展」 | 疑似停滞 | 点「诊断详情」看 owner 与等待资源；**成果已保留**；不要自动取消 |

**第二步：只有在下列全部成立时才做「安全恢复」**：owner 进程已确认死亡（pid 不存在 / 主机不同且无心跳）、租约过期、outbox 已对账。恢复顺序见 §12.2。

**第三步：绝不使用的操作**：

- 删除活跃的 `.hkb-writer.lock`；
- 清空 `learning-state/`（会丢任务进度与报告引用）；
- 删除 `sources/<book>/page-state/`（含用户确认的噪音决定）；
- 为了让 `claim` 变化而重置任务文件或重建知识库。

### 15.5 恢复与重建

| 场景 | 步骤 |
|---|---|
| 学习任务中断 | `hkb_learning action=job_list` → `job_resume`；staged 结果直接提交，不重调模型 |
| 学习任务完成但状态可疑 | 看 commit marker 与 `job.chapters`；resume 会先对账 |
| OCR 任务中断/暂停 | 面板「继续」或 `POST /api/ocr/control {action:"resume"}`；manifest 决定从哪页继续 |
| 索引损坏/换机 | 删 `indexes/hkb.sqlite`（及 -wal/-shm）→ `hkb_maintenance action=reindex` |
| 原书路径变化 | `hkb_maintenance action=relink`（按哈希重关联，`book_id` 不变） |
| 误删 | 面板回收站逐条恢复（`restoreTrash`）；清空前均可恢复 |
| 误把页面标成噪音 | §6.1「恢复」；只恢复分类，OCR/学习状态不动 |
| 派生视图异常 | 删除对应 `learning-state/derived/<book>/<chapter>.json`，下次自动重建 |
| 迁移 | `hkb_export` → 新机 `hkb_import action=restore`（新库）或面板合并导入（冲突报告） |

### 15.6 升级与回滚

- **升级**：替换插件 → 重载宿主 → 打开索引自动迁移；新增页状态/OCR 任务/章节版本字段均有缺省值，旧库无需重导入。
- **回滚**：见 `docs/MIGRATION-AND-ROLLBACK.md` §7。核心原则：权威数据不丢；索引/向量可重建；`page-state/` 保存用户分类决定，删前先导出。
- **锁与凭据**：回滚前确认无进程写库；DPAPI 凭据绑定 Windows 用户。

### 15.7 备份

- 首选 `hkb_export`（`knowledge_only` 可跨机；`full_archive` 需显式包含原书）。
- 次选整目录复制（至少含 `knowledge/`、`sources/`、`config/`、`.trash/`）。
- **不要只备份 `indexes/`**：那是派生数据。
- 若用户做过噪音分类，务必包含 `sources/<book>/page-state/`。

### 15.8 清理与容量

| 数据 | 保留策略 |
|---|---|
| `reports/performance/*` | 仅对性能日志做有界清理；不清卡片、审计、分类 |
| `outbox` commit marker | 保留最近 200 条 |
| `learning-state/ocr-jobs/*` | **不自动删除**；旧任务积累时按时间手工归档（删了只丢任务进度/报告引用） |
| `learning-state/derived/*` | 可随时清空；自动重建 |
| `.trash/*` | 用户决定；清空即永久删除 |
| 导出包 | 硬上限 65535 条目 / 4 GiB（无 ZIP64）；超大库需分批导出 |

**容量参考**：上传单请求 ≤200MB；索引大小随卡片/章节/向量增长；OCR 工件按页 JSON 存储（单页可达百 KB 级）。规划磁盘时按「原 PDF + OCR 工件 + 索引 + 版本」四部分估算。

## 16. 质量与测试

### 16.1 测试分层

| 层 | 目的 | 代表 |
|---|---|---|
| 导入/契约 | 模块可加载、接口形状、配置/根 | `import-check`（77 个模块：76 个 lib + index.js）、`config-check`、`root-check`、`import-version-check` |
| 数据/索引 | 双后端一致、检索融合、基准 | `index-parity-check`、`hybrid-check`、`retrieval-benchmark` |
| 学习引擎 | 租约/outbox/恢复/取消/并发/兼容/时间线/来源版本 | `job-check`、`fault-check`、`stress-check`、`dispatch-check`、`learning-*` 系列 |
| 页状态与 OCR | 五维状态、页账本、任务续做、噪音规则、派生视图 | `page-state-check`、`ocr-job-check`、`noise-page-check` |
| 领域质量 | 质量门、来源核对、认识论链、链式验收 | `smoke`、`self-check`、`chain-check`、`ask-check` |
| 安全/维护 | 锁、DPAPI、删除/恢复、无 Ollama 迁移 | `security-check`、`purge-check`、`migration-no-ollama-check` |
| 面板/分页 | UI 契约、性能、UX、API 分页安全 | `panel-ui-check`、`learning-panel-performance-check`、`panel-learning-ux-check`、`panel-api-check` |
| 分页算法 | 0–1000 条、参数边界、稳定排序 | `pagination-check` |

### 16.2 实测矩阵（2026-11-28，本机 Node v24.21.0）

**39 个测试文件全部通过（0 失败）**：

| 测试 | 结果 |
|---|---|
| `ask-check` | 14/14 |
| `chain-check` | 14/14 |
| `config-check` | 17/17 |
| `dispatch-check` | 26/26 |
| `embedding-check` | 31/31 模拟 + 1 真实探针 |
| `fault-check` | 12/12 |
| `hybrid-check` | 9/9 |
| `import-check` | 77 个模块 0 失败 |
| `import-version-check` | 13/13 |
| `index-parity-check` | 8/8 |
| `job-check` | 24/24 |
| `learning-batch-recovery-check` | 17/17 |
| `learning-batch-write-check` | 18/18 |
| `learning-embedding-cache-check` | 13/13 |
| `learning-lease-check` | 23/23 |
| `learning-lease-recovery-check` | 10/10 |
| `learning-panel-performance-check` | 14/14 |
| `learning-performance-check` | 16/16 |
| `learning-provider-backpressure-check` | 22/22 |
| `learning-worker-pool-check` | 12/12 |
| `migration-no-ollama-check` | 14/14 |
| `models-check` | 18/18 |
| `model-timeout-check` | 7/7 |
| `noise-page-check` | 16/16 |
| `ocr-job-check` | 46/46 |
| `ocr-unlock` | 8/8 |
| `page-state-check` | 39/39 |
| `pagination-check` | 42/42 |
| `panel-api-check` | 32/32 |
| `panel-learning-ux-check` | 25/25 |
| `panel-ui-check` | 16/16 |
| `purge-check` | 36/36 |
| `real-model-check` | **7/7（真实云端模型）** |
| `retrieval-benchmark` | 5/5 断言 |
| `root-check` | 15/15 |
| `security-check` | 24/24 |
| `self-check` | 16/16 |
| `smoke` | 35 checks |
| `stress-check` | 13/13 |

### 16.3 新增测试说明（v2.0）

| 测试 | 覆盖的硬事实 |
|---|---|
| `page-state-check`（39） | 五维互不覆盖；用户确认不被规则覆盖；恢复保留其他状态；清理 `learning-state` 后分类仍可重建；八桶账本等式；派生视图排除噪音且 anchor 指回物理页；无映射时保留原文 |
| `ocr-job-check`（46） | 620 页（119/120/121/260 章）一次任务跑完；不重复 OCR 已完成页；暂停/恢复不重做；暂时错误重试 2 次后成功；永久错误不重试；失败/低质量/人工分桶；终态分级；两套账本等式 |
| `dispatch-check`（26） | 11 个里程碑；默认不内嵌 OCR；来源被改写时旧结果不入库；配额用满且同章只调一次；`needs_review` 不重学；跨进程取消；死进程租约立即回收 |
| `pagination-check`（42） | 0/1/12/13/24/25/100/1000 条逐页无重复无遗漏；非法参数拒绝；时间戳相同仍稳定；自然语言层「样本不足不估算」「错误有下一步」 |
| `noise-page-check`（16） | 封面/版权页可确认；短诗/表格/OCR 失败/未识别页不成为噪音；试运行不写盘；仅章节级证据最多候选；用户决定不被覆盖；确认噪音移出 OCR 待办 |
| `panel-api-check`（32） | 分页参数拒绝；噪音扫描/确认/恢复/移除；`POST /api/ocr` 10ms 返回 `ocr_job_id`；重复任务 409；任务详情带账本；OCR 暂停/停止；回收站 60 条下第 5 页仍有数据；状态接口派发/待办/账本字段 |
| `import-version-check`（13） | 导入即写 `source_version` 与 `page_text_map`；文本版章节的派生视图可排除噪音且不改原文；重解析后版本与映射仍一致 |

### 16.4 真实小规模验收（`scripts/11-phase1-followup-acceptance.mjs`）

| 项目 | 实测 |
|---|---|
| 导入 | `tmp/synthetic-layout.pdf`，5 页，3 章；4 页有文字层，1 页无文字层 |
| OCR 前账本 | `total=5`，`text_layer_available=4`，`ocr_pending=1`，等式成立 |
| 真实 Windows OCR | 第 4 页（空白扫描页）→ `low_quality`；`manifest_pages=1`，重试 0 |
| OCR 后账本 | `4 + 1(low_quality) = 5`，等式成立，`conclusion=ok` |
| 任务终态 | `completed_with_issues`（不得显示「全部完成」） |
| 全量报告 | `reports/ocr/ocr-all-acceptance-sample.md` |
| 噪音扫描 | 4 候选、0 确认（合成文档前几页是书框内容，只有弱证据） |
| 派发 | 11 个里程碑齐全，总派发 153 ms |
| 学习 | 1 章完成、1 章失败（假 Provider 引文只出现在第 1 章，属预期） |

### 16.5 运行方式

```powershell
# 本机 node 不在 PATH 时用 DSH 自带 node（路径示例）
$node = "E:\Deepseek Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe"
cd <workspace>/humanities-kb

& $node test/import-check.mjs          # 契约
& $node test/job-check.mjs             # 学习引擎
& $node test/ocr-job-check.mjs         # OCR 任务与账本
& $node test/dispatch-check.mjs        # 派发/来源版本
& $node test/page-state-check.mjs      # 页状态
& $node test/noise-page-check.mjs      # 噪音规则
& $node test/pagination-check.mjs      # 分页
& $node test/panel-api-check.mjs       # 面板 API
& $node test/real-model-check.mjs      # 真实云端模型（需要凭据）
```

### 16.6 未运行（如实标注，不计入通过）

| 项 | 原因 |
|---|---|
| 真实扫描书整库 OCR 重跑 | `humanities-kb-live` 记录的原始 PDF 路径在本机已不存在；遍历正确性由 620 页 fixture 覆盖，真实 OCR 只跑了合成 PDF 的单页 |
| 派发 P95 | 只有单次样本（153 ms）；P95 需 ≥20 次提交 |
| 浏览器点击级回归 | 面板有 HTML/HTTP 自动断言，未做真实浏览器逐项点击 |
| 真实 reranker 效果 | 端点未配置；历史报告标 NOT RUN |
| 真实第二台设备迁移 | 未执行；迁移包自检（SHA-256）已覆盖结构与完整性 |
| 内存/磁盘压力测试 | OCR 并发固定 1、磁盘阈值 512 MB 是保守默认；未做峰值内存曲线 |

### 16.7 v2.1 锁竞争与稳定性测试（2026-11-28）

新增 15 个测试，全部通过；原有 39 个测试无新增失败。逐个文件的退出码、耗时与 PASS 数见 `reports/lock-contention/phase1-lock-contention-test-report.md`。

| 测试 | 断言数 | 覆盖 |
|---|---:|---|
| `lock-manager-recovery-check` | 10 | 持有者抛异常后队列可继续；`releases == acquisitions`；空闲 key 归零 |
| `lock-manager-cancel-check` | 12 | `AbortSignal`/`timeoutMs` 只移除等待者，持有者不受影响 |
| `lock-manager-reentry-check` | 9 | 同 key 重入 < 50 ms 快速 `LOCK_REENTRANT`；批量持有同样生效 |
| `lock-manager-order-check` | 6 | 相反顺序批量获取不死锁；单 key 等待者不被批量持有者饿死 |
| `lock-manager-memory-check` | 8 | 10 000 个不同 key 后 `total_keys=0`、`max_keys_observed ≤ 2` |
| `ocr-learning-contention-check` | 16 | **500 页**合成 OCR 与 5 章学习**真实并行**：双方完成、claim 成功、等待 p95 < 5 s |
| `same-chapter-race-check` | 10 | 同章 OCR 写回 vs 学习提交：旧 `source_hash` 被拒、无卡写入；索引阶段不持章节锁 |
| `index-writer-fairness-check` | 10 | 索引写入 FIFO；200 卡事务 16 ms；回滚不改计数 |
| `claim-zero-semantics-check` | 17 | 无活 / 被租约占 / claim 锁忙 / 停止 各自返回不同 code |
| `dispatch-watchdog-check` | 19 | 2 s/10 s/30 s 阈值事件；停滞判定；API 暴露；**不偷锁** |
| `jsonl-tail-recovery-check` | 16 | 撕裂尾行隔离；中间损坏行报告行号；压缩拒绝破坏历史 |
| `atomic-job-write-check` | 12 | 子进程写入中途被 kill：权威文件始终完整可解析 |
| `sqlite-transaction-fault-check` | 15 | 失败回滚、嵌套事务、重试不重复、close 幂等、busy 有界 |
| `ocr-child-process-cleanup-check` | 13 | 超时/失败路径无临时目录残留；模块可复用（真实 Windows OCR 子进程） |
| `host-unload-recovery-check` | 21 | 学习/OCR 中断、staged 保留、租约回收与 fencing、死 PID 写锁恢复 |

**故障注入**（`scripts/13-fault-injection.mjs`，16/16 断言）：见 §10.3 十项，结果写入 `reports/lock-contention/phase1-lock-contention-fault-injection.json`。

**未执行项**：真实 PDF 的 500 页长跑、真实云模型的 20 章并行、`security-check` 的 DPAPI 迁移（沙箱禁止子进程管道 stdio，修改前即失败）。

---

## 17. 性能与容量

### 17.1 派发（本机单次实测）

| 阶段 | 实测 |
|---|---:|
| 收到请求 → 任务已保存 | 7 ms |
| 任务已保存 → 后台流程启动 | 2 ms |
| 后台流程 → 工作单元就绪 | 8 ms |
| 工作单元就绪 → 首次领取章节 | 8 ms |
| 领取章节 → 模型开始推理 | 8 ms |
| 模型开始 → 结果暂存 | 76 ms（假 Provider 固定延迟） |
| 结果暂存 → 首批写入知识库 | 44 ms |
| **合计（到首批落库）** | **153 ms** |

对照任务书 §11.1 的初步目标（提交→持久化 ≤2 s、runner→池就绪 ≤3 s、池就绪→首次领取 ≤2 s）：单次实测分别 7 ms、10 ms、8 ms，均远低于目标。**P95 未测**。

### 17.2 学习调度吞吐（历史 A/B，假 Provider）

来自 `docs/PHASE1-LEARNING-ENGINE-CHANGELOG.md`：同一批 60 章、同一假 Provider（120ms/章）、embedding 关闭：

| 指标 | 旧版 | 新版 |
|---|---:|---:|
| 墙钟总时间 | 9,350 ms | 3,701 ms（2.53×） |
| 章节/分钟 | 385 | 973 |
| 最大 Worker | 1 | 4 |
| 模型请求 | 60 | 60（无重复） |
| 卡片/引文通过 | 61 / 122 | 61 / 122（一致） |

这是调度与写入开销的对照，**不是真实模型吞吐**。

### 17.3 OCR 覆盖与资源

| 项 | 实测/设计 |
|---|---|
| 620 页 fixture（含 119/120/121/260 页章节） | 一次任务跑完；manifest 620 页；八桶等式成立；261 页以后无缺口 |
| 260 页章节 | 同任务内 3 段（120/120/20），无需重复点击 |
| 重复运行 | 已完成页不重复 OCR（模型调用计数不变） |
| 真实 OCR 单页 | 空白扫描页 → `low_quality`，任务 `completed_with_issues` |
| 并发 | 1（逐页渲染并释放） |
| 磁盘前检 | < 512 MB → 暂停并给中文原因 |
| 失败重试 | 暂时性 ≤3 次；永久不重试；超限转人工 |

### 17.4 分页与容量

| 项 | 实测/上限 |
|---|---|
| 分页正确性 | 0–1000 条 × 每页 12/50：无重复、无遗漏 |
| 单页大小 | 仅 12/24/50；offset 上限 100000 |
| 上传 | 单请求 ≤200 MB |
| 导出包 | ≤65,535 条目、≤4 GiB（无 ZIP64） |
| 性能明细 | 服务端分页；单次请求仍整份解析该 job 的 JSONL（已知限制） |

### 17.5 检索基准（fixture）

hybrid Recall@5 **1.000** vs 纯全文 **0.846**（`reports/retrieval-benchmark-report.md`，标注 SIM/REAL；真实 rerank 未测）。

### 17.6 锁等待与临界区实测（v2.1）

环境：Intel i7-14650HX / 24 线程 / 16 GB / Windows；Node v24.21.0。
原始数据：`reports/lock-contention/phase1-lock-contention-benchmark.json`（每个分布都带样本数）。

| 指标 | 样本 | P50 | P95 | 最大 | 说明 |
|---|---:|---:|---:|---:|---|
| claim 路径（无竞争，含租约文件写） | 60 | 2 ms | **3 ms** | 3 ms | 目标：池就绪后首次领取 P95 ≤ 2 s |
| 章节正文临界区（写回 body+map） | 40 | 0 ms | **1 ms** | 1 ms | 目标：P95 ≤ 1 s；不含 OCR/Embedding |
| 索引写入（20 卡 + 20 组 chunk，单事务） | 40 | 4 ms | **6 ms** | 6 ms | 目标：≤ 500 ms |
| 并行场景锁等待（500 页 OCR + 5 章学习） | 27 | 3 ms | **9 ms** | 10 ms | 等待超时 0 次 |
| 并行场景持锁时长（上述运行全部 key） | 696 | 5 ms | **9 ms** | 214 ms | 214 ms 为批量写卡那一次 |
| 长任务锁等待（10 000 key 压测） | 5 000 | 6 ms | 9 ms | 9 ms | 结束后 key 归零 |

并行场景：500 页合成 OCR（`completed`）+ 5 章学习（`completed`，5/5 领取成功、0 次被锁挡住）用时 **11.97 s**，进程 RSS 峰值 **117 MB**、堆峰值 **12 MB**。

对比修复前：章节临界区包含 400 块 Embedding（本机 bge-m3 约 23 ms/块 ⇒ 9 s 起），同一章节的学习提交必须整段等待；修复后该等待降为**毫秒级**。

**样本不足声明**：`dispatch-check` 的「派发 P95」历史值（153 ms）仍只有单次样本，不作为 P95 引用；上表各分布均 ≥ 27 个样本，低于 20 样本的项已在 JSON 中标 `样本不足`。

---

## 18. 风险与已知边界

### 18.1 风险表

| 风险 | 影响 | 现有缓解 | 残余风险 |
|---|---|---|---|
| Windows OCR 版式能力有限 | 表格/双栏/低 DPI 引文不可靠 | 可疑页评分、逐字核对、人工复核、视觉分支 | 中：复杂版式仍需人工 |
| 视觉分支依赖会话工具 | 面板自身不能转写 | `plan_vision` + `write_pages` 明确分工；未发生实际调用不计为 running | 中：需智能体在环 |
| 单写入者 | 多实例并行受限 | OS 级锁 + 明确报错 | 低：符合单库设计 |
| 自动学习消耗 token | 长任务成本 | 章数配额、30 分钟 deadline、取消/停止、预算 | 中：需用户按需启动 |
| 模型输出不可信 | 伪造引文/过度概括 | 逐字核对、结构校验、复核状态、失败即弃 | 中：仍需人工判断学术质量 |
| 嵌入模型变化 | 旧向量失效 | profile 指纹 + stale 状态 + 重建/补算 | 低：可重嵌 |
| 章节 ID 变化（重解析） | 旧引文指向失效 | remap 候选、不自动改写 | 中：需人工确认 |
| 面板无鉴权 | 本机其他程序可读写 | 默认回环绑定；无跨源写能力（无预检） | 低：不要对外暴露 |
| 非 Windows 平台 | 无本地 OCR | 迁移后复用缓存文本 | 高（平台限制，已知） |
| 治理对象不可删 | 误配置需回滚 | 版本/提案/审计留痕 | 低：设计使然 |
| 页分类是用户决策 | 误确认会排除正文 | 恢复只改分类、审计留痕、候选与确认分离 | 低：可恢复 |
| 页账本依赖元数据页数 | 元数据错 → 等式不成立 | `coverage_incomplete` 明确拒绝「全部完成」 | 低：会显式报错 |

### 18.2 明确的已知缺口（代码级核对）

| 缺口 | 说明 | 影响/处置 |
|---|---|---|
| 混合文字层 + 扫描页章节 | 无可靠页映射时**拒绝覆盖原正文**，标记写回失败 | 有意的保守行为；OCR 文本留在工件中，需人工合并 |
| 学习任务无「暂停」 | 只有停止 + 续跑 | 设计选择；OCR 任务支持暂停/继续 |
| 性能明细 JSONL 整份解析 | 响应已分页，但单次请求仍读全文件 | 超长任务需改流式（后续） |
| OCR 并发固定 1 | 未暴露面板配置 | 保守默认；可按设备能力后续加 |
| 日志类列表 offset 分页 | 未用 cursor；offset 上限 100000 | 规模再上一个量级需改 seek |
| 无 `OPTIONS`/405 | 预检落 404；无 CORS 方法头 | 仅影响跨源写；同源/iframe 不受影响 |
| 超限上传返回 500 | 200MB 以上走外层 catch | 客户端应显示为「请求过大」，而非服务端错误 |
| 畸形 JSON 返回 500 | `JSON.parse` 无 try | 调用方应保证合法 JSON |
| 独立面板忽略 bundle config | `normalizeConfig({})` | 需一致就用 DSH 内启动或把参数放 `panel.json`（仅模型/并发） |
| 无配置热重载 | `normalizeConfig` 只在 `apply()` 一次 | 改 bundle config 需重启；并发走面板保存 |
| `withFileLock` key 表只增不删 | 长生命周期进程内 key 数单调增长 | 诊断用 `lockCount()`；当前规模可接受 |
| `emptyTrash` 无 BUSY 检查 | 与 execute/restore 不一致 | 运维注意：清空前确认无任务在跑 |
| OCR 缓存键不含 dpi/lang | 改 dpi/lang 不会自动失效 | 需要时用 `force:true` |
| `disciplines.json`、`reports/audit-log.jsonl`、`backups/` | 仅有路径声明，无写入者 | 不影响功能；治理审计实际在 `meta-learning/audit-log.jsonl` |
| 5 个错误码零调用 | `SOURCE_UNREADABLE`、`INDEX_UNAVAILABLE`、`BUDGET_EXCEEDED`、`DUPLICATE`、`NOT_IMPLEMENTED` | 预留；实际重复用字符串 `duplicate` |
| `hkb_schema_compare` 未列入 READ_ONLY | 纯读但并发会串行 | 保守，不影响正确性 |
| 噪音规则对论文前几页产生候选 | 短文本 + 书框位置 | 只是候选，不进退办、不影响学习；用户可标可学习 |
| 真实扫描书整库 OCR 未在本机重跑 | 原 PDF 路径失效 | 用页账本在用户机上验证；fixture 覆盖遍历逻辑 |

### 18.3 明确未做（非目标）

概念同一性自动判定；学术质量自动裁决；跨平台 OCR；无人值守无限续跑；云端多租户；自动合并同名主张；跨设备实时同步。

### 18.4 v2.1 残余风险与诚实边界

| # | 项 | 现状 | 残余风险 / 后续 |
|---|---|---|---|
| 1 | 历史两次故障的精确锁状态 | 已给出结构根因（内联 OCR 在池前 + 指标缺失 + 领取语义坍缩），磁盘上只留下 1 条/0 条 trace | 低：同类现象现在必然可解释；但当时逐帧状态不可复原 |
| 2 | 内联 `ocr:true` 仍存在 | 默认关闭；开启时会先跑有界 OCR 再建池 | 中：这是**设计上的串行**。已在派发状态显式标注 `INLINE_OCR_OPT_IN`；彻底方案是移除内联路径（见 backlog） |
| 3 | 三连接索引写入 | 同进程 3 个 SQLite 连接，靠 `busy_timeout=5000` | 中：没有公平调度器；极端并发下可能出现 `SQLITE_BUSY` 失败（可诊断、可重试，不会挂死） |
| 4 | 批量提交的临界区 | 持有该批全部章节锁 + 一次卡批写 + 一次索引事务；实测最长 214 ms | 低-中：批次上限 20 卡；若卡更大需复查 |
| 5 | 无跨进程锁的「等待可见」 | `.hkb-writer.lock` 只报 LOCKED/持有者，不排队 | 低：设计即「一库一进程」；第二进程应显式拿到 LOCKED |
| 6 | `security-check` 的 DPAPI 迁移 | 本宿主沙箱禁止子进程管道 stdio（`spawn EPERM`） | 环境依赖；需在非沙箱宿主或放开管道的沙箱策略下复跑 |
| 7 | 真实 PDF / 真实模型长跑 | **未执行** | 并发验证基于 500 页合成页 + Fake OCR/Provider；真实链路仍需用户机验收 |
| 8 | 超长性能 JSONL | 单次请求仍整份读入再分页 | 低：与锁无关，已进 backlog |
| 9 | OCR 缓存键不含 DPI/lang | 未修 | 中：结果正确性问题，属 backlog（本次未扩大使用范围） |

---

## 19. 交付验收清单（DoD）

| # | 检查项 | 状态 | 证据 |
|---:|---|---|---|
| 1 | 插件可加载、35 工具注册 | ✅ | `import-check`、`smoke`、`linguistics-retrieval-check` |
| 2 | 一库一进程绑定与跨进程锁 | ✅ | `root-check` 15/15、`security-check` 24/24 |
| 3 | 导入幂等、章节/页映射、来源版本 | ✅ | `smoke`、`self-check`、`import-version-check` 13/13 |
| 4 | 卡类型/必填小节/来源逐字核对 | ✅ | `smoke`、`self-check`、`chain-check` |
| 5 | 后台学习：租约/outbox/取消/恢复/幂等 | ✅ | `job-check` 24/24、`fault-check` 12/12、`stress-check` 13/13 |
| 6 | 派发及时且可观测（11 里程碑） | ✅ | `dispatch-check` 26/26、验收 153 ms |
| 7 | OCR 全量：持久化任务 + 页账本 + 120 页续做 | ✅ | `ocr-job-check` 46/46、`ocr-unlock` 8/8、真实单页 |
| 8 | 页状态五维与权威存储 | ✅ | `page-state-check` 39/39 |
| 9 | 噪音页面回收站与派生学习视图 | ✅ | `noise-page-check` 16/16、`import-version-check` |
| 10 | 学习/OCR 来源一致性（旧结果拒绝） | ✅ | `dispatch-check`、`learning-batch-*` |
| 11 | 检索融合与向量身份 | ✅ | `index-parity` 8/8、`hybrid-check` 9/9、基准报告 |
| 12 | 面板十分区、分页、安全参数校验 | ✅ | `panel-ui` 16/16、`panel-learning-ux` 25/25、`panel-api` 32/32、`pagination-check` 42/42 |
| 13 | 导出/恢复/冲突报告 | ✅ | `smoke`、`migration-no-ollama-check` 14/14 |
| 14 | 删除/回收站/治理保护 | ✅ | `purge-check` 36/36 |
| 15 | 迁移与回滚文档 | ✅ | `docs/MIGRATION-AND-ROLLBACK.md` §7 |
| 16 | 风险与限制披露 | ✅ | §18 |
| 17 | 真实云端模型 | ✅ | `real-model-check` 7/7 |
| 18 | 真实小规模验收（PDF + OCR + 账本） | ✅ | `reports/phase1-followup-acceptance.md` |

---

## 20. 变更记录

| 日期 | 版本 | 变更 |
|---|---|---|
| 2026-11-28 | **手册 v2.0** | 整合重写；并入 Phase 1 Follow-up：页状态五维与权威存储、OCR 持久化任务与页账本、来源版本与旧结果拒绝、派发时间线与默认不内嵌 OCR、分页契约、噪音回收站与派生学习视图、性能自然语言层；修正导入路径的来源版本与页映射；修正回收站 50 行窗口分页；工具与面板 OCR 默认对齐为 false |
| 2026-11-27 | 手册 v1.1 | 追加 Phase 1 Follow-up 章节（页状态、OCR 任务、来源版本、派发、分页、噪音、自然语言层） |
| 2026-11-27 | 手册 v1.0 | 全量交付手册；面板学习/UX 优化：停止学习、待解锁归属、连续 OCR + 视觉分支、完成度、学习队列、上传计数、性能任务自然语言 |
| 2026-11-26 | 0.1.0 专项修复 | 根目录统一、后台学习、嵌入探测、向量身份、混合检索、Reranker 接口、安全与锁；见 `reports/special-fix-changelog.md` |
| 阶段六 | 0.1.0 | 复习计划、迁移维护、状态面板 |
| 阶段五 | 0.1.0 | 学习策略治理（提案/沙盒/审批/发布/回滚） |
| 阶段四 | 0.1.0 | 认识论辨析、实践迁移 |
| 阶段三 | 0.1.0 | 整体图式、思想谱系、上下文包 |
| 阶段二 | 0.1.0 | 检索、质量、导出、断点续学 |
| 阶段一 | 0.1.0 | 书籍登记、章节精读、卡与来源锚点 |

> 本次交付记录：**包含可见 PUA 输出；未记录任何评分。**

---

## 附录 A：模块索引（76 个文件）

| 目录 | 数量 | 模块（职责） |
|---|---:|---|
| `lib/core` | 8 | config（配置/授权）、errors（错误码）、fsx（原子写/哈希）、ids（稳定 ID）、lock（进程内文件锁）、paths（布局/路径安全）、process-lock（跨进程写锁）、root（根解析/绑定） |
| `lib/ingest` | 8 | import（导入/幂等/重解析/页映射/来源版本）、import-package（迁移包预览/恢复/合并）、metadata（书目元数据）、outline（PDF 大纲）、rebuild（从权威文件重建索引）、relink（按哈希重关联）、remap（章节 ID 迁移候选）、toc（章节结构/页映射） |
| `lib/search` | 6 | index（SQLite/JSON 双后端）、tokenize（CJK 二元组）、hybrid（统一融合）、rerank（可选二阶段）、vectors（向量维护）、embedding-profile（向量身份） |
| `lib/knowledge` | 6 | schema（卡类型/必填/校验）、store（版本化持久化/批量提交）、quality（质量门/来源核对）、ask（带证据问答）、compare（跨书对比）、frontmatter（YAML 头） |
| `lib/learn` | 11 | coordinator（领取/池/单写者/时间线/来源守卫）、job-runner（提交/恢复/取消）、job-store（durable job）、lease-store（租约/死进程回收）、outbox（暂存/提交）、perf-trace（分阶段计时/白名单）、providers（ollama/openai/dsh）、backpressure（限流/退避）、worker（prepare/commit/派生视图）、timeline（派发里程碑）、source-version（正文版本/章节锁） |
| `lib/learning` | 1 | state（章节状态/完成度/检查点） |
| `lib/ocr` | 7 + 2 ps1 | ocr.mjs（PowerShell 前端）、pipeline（识别/评分/校正/工件）、unlock（章节解锁/120 页续做/视觉计划/合并）、engine（引擎探测/分支）、job-store（持久化任务/manifest）、runner（后台执行/重试/账本/报告）、targets（按页判定待 OCR） |
| `lib/pages` | 5 | state（五维状态/权威存储/回收站/审计）、rules（噪音规则）、ledger（八桶账本/报告/终态）、view（派生学习视图/anchor）、sweep（书框页扫描） |
| `lib/panel` | 2 | paging（分页解析/稳定排序）、natural（中文自然语言层） |
| `lib/epistemic` | 2 | profiles（学科认识论配置）、store（观察/主张/不确定性） |
| `lib/schema` | 4 | build（图式构建）、compile（上下文包）、model（结构与十项检查）、store（版本化） |
| `lib/genealogy` | 1 | edges（E1–E5 谱系边） |
| `lib/practice` | 1 | store（五阶段实践案例） |
| `lib/review` | 1 | plan（间隔重复） |
| `lib/meta` | 3 | store（治理状态机）、strategy（版本化策略）、test-cases（回归套件） |
| `lib/export` | 2 | pack（打包/校验）、zip（无依赖 ZIP） |
| `lib/maintenance` | 1 | purge（删除/回收站/恢复/清空） |
| `lib/security` | 1 | credentials（DPAPI） |
| `lib/infra` | 2 | ollama（嵌入探测/调用）、correction（可疑页文本校正） |
| `lib/report` | 1 | dashboard（自包含 HTML） |
| `lib/tools` | 1 | index（35 个工具契约） |
| 顶层 | 1 | `lib/pdf-text.mjs`（vendored pdf.js 文本层提取） |

---

## 附录 B：错误码

### B.1 `CODES`（24 个）

| code | 含义 | 调用方处理 |
|---|---|---|
| `BAD_ARGUMENT` | 参数非法/缺失 | 修正参数，不要循环重试 |
| `ROOT_UNRESOLVED` | 无法确定根 | 让用户设 `HKB_ROOT` 或 config root；不自动建空库 |
| `ROOT_MISMATCH` | 进程已绑定另一库 | 停止写入，报告两个路径；不合并两库 |
| `ROOT_UNWRITABLE` | 根不可写 | 换可写目录 |
| `NOT_INITIALIZED` | 库未初始化 | 先 `hkb_init` |
| `PATH_ESCAPE` | 路径越界 | 用合法相对路径 |
| `SECRET_PATH` | 拒绝写凭据形状路径 | 换文件名，不要绕过 |
| `SOURCE_NOT_FOUND` | 源书/页不存在 | 导入或修正 id |
| `SOURCE_UNREADABLE` | 源不可读（预留，零调用） | — |
| `UNSUPPORTED_FORMAT` | 格式不支持 | 换 PDF |
| `PARSE_FAILED` | PDF 解析失败 | 重试/换文件；别当空书 |
| `CHAPTER_NOT_FOUND` | 章节不存在 | 重列章节再调 |
| `ITEM_NOT_FOUND` | 卡/版本不存在 | 视为已删或 id 错 |
| `VALIDATION_FAILED` | 结构/语义校验失败 | 读 `details.problems` 逐条修 |
| `INDEX_UNAVAILABLE` | 索引不可用（预留，零调用） | — |
| `EMBEDDING_UNAVAILABLE` | 嵌入不可用 | 降级全文检索，别反复重试 |
| `OCR_UNAVAILABLE` | 本地 OCR 不可用 | 告知需 Windows；不静默当成功 |
| `OCR_FAILED` | 单页 OCR 失败 | 记 `failed`，稍后重试该页 |
| `LLM_UNAVAILABLE` | 无模型路由/校正关闭 | 关闭校正继续；勿改走未授权路由 |
| `BUDGET_EXCEEDED` | 预算超限（预留，零调用） | 预算耗尽当前表现为任务状态 |
| `GRANT_REQUIRED` | 需显式授权 | 说明外发内容与预算；同意后 `grant:true` |
| `EXPORT_FAILED` | 导出/包损坏或不安全 | 读 `details.problems`；明文 key 先重存 |
| `DUPLICATE` | 重复（预留，零调用） | 实际重复用字符串 `duplicate` |
| `NOT_IMPLEMENTED` | 未实现（预留） | — |

### B.2 运行时 code（不在 `CODES`，同样必须处理）

| 来源 | code | 语义 |
|---|---|---|
| 跨进程锁 | `LOCKED / STALE_LOCK / LOCK_RACE / LOCK_IO / LOCK_UNREADABLE / LOCK_OTHER_HOST / LOCK_PID_REUSE` | 写锁获取失败 |
| 租约 | `lease_active / already_committed / no_work / stopped / fencing_mismatch / not_live / missing / no_lease / bad_status` | 领取/续租/提交被拒 |
| 来源版本 | `missing_expected_hash / source_changed_during_learning` | 正文已变 → 丢弃本次结果 |
| OCR 任务 | `duplicate / busy / not_found / not_active / not_running / not_resumable / unknown_action` | 任务守卫与控制在不能执行时的原因 |
| 删除 | `NO_MODULE / BUSY / CONFIRM_MISMATCH` | 删除计划/执行被拒 |
| 兜底 | `INTERNAL` | 未预期异常 |

---

## 附录 C：术语表

| 术语 | 含义 |
|---|---|
| 权威数据 | 可读、可备份、可迁移的 Markdown/JSON；删索引不影响 |
| 派生数据 | 索引、向量、队列、派生学习视图、性能记录；可重建 |
| 页状态五维 | 内容分类 / OCR / 正文写回 / 学习 / 索引，五个独立字段 |
| `page_id` | `<book_id>:<PDF 物理页码>`，页的稳定身份 |
| 页账本 | 全库八桶互斥计数 + 等式；目标页另有独立账本 |
| 页级 manifest | 每页每次尝试的追加式记录，折叠后为当前状态 |
| 来源版本 | 章节正文 SHA-256；用于拒绝旧结果 |
| 派生学习视图 | 从正文 + 页分类构建的、排除确认噪音的学习文本，带物理页 anchor |
| 租约 | 学习 Worker 对某章的独占领取凭证（TTL 60s，fencing token） |
| outbox | 模型结果先暂存、后由单写者提交的持久化缓冲 |
| commit marker | 已提交章节的标记，用于崩溃对账 |
| 分页契约 | `page/page_size/sort_by/sort_order` 的白名单与稳定排序规则 |
| dispatch 时间线 | 11 个派发里程碑与 7 段耗时 |
| gap | 检索/问答证据不足时明确返回的「材料不覆盖」 |
| 治理对象 | 策略版本、提案、审批、审计日志；不可从删除入口清除 |
| 保留原文 | 噪音过滤不改写原始 PDF/正文/OCR 工件，只生成派生视图 |

---

## 附录 D：证据索引

| 证据 | 位置 |
|---|---|
| 使用手册 | `README.md` |
| 面板 UX 变更 | `docs/2026-11-PANEL-LEARNING-UX.md` |
| 迁移/回滚 | `docs/MIGRATION-AND-ROLLBACK.md` |
| Phase1 学习引擎变更 | `docs/PHASE1-LEARNING-ENGINE-CHANGELOG.md` |
| 本手册 v1.1 快照 | `docs/archive/DELIVERY-MANUAL-2026-11-27-v1.1.md` |
| Phase1 Follow-up 根因诊断 | `reports/phase1-followup-diagnosis.md` |
| Phase1 Follow-up 验收报告 | `reports/phase1-followup-acceptance.md` / `.json` |
| OCR 全量报告样例 | `reports/ocr/ocr-all-acceptance-sample.md` |
| 噪音迁移只读预览 | `reports/noise-page-migration-preview.md` |
| 阶段验收 | `reports/acceptance-report*.md` |
| 专项修复验收 | `reports/special-fix-acceptance.md`、`special-fix-changelog.md` |
| 检索基准 | `reports/retrieval-benchmark-report.md` |
| 嵌入身份 | `reports/embedding-profile-report.md` |
| OCR 验证 | `reports/ocr-verification.md`、`pdf-layer-verification.md` |
| 安全与锁 | `reports/security-and-lock-report.md` |
| 面板截图 | `reports/*.png`（15 张） |
| 测试 | `test/*.mjs`（39 个） |
| 验收脚本 | `scripts/11-phase1-followup-acceptance.mjs`、`scripts/12-noise-migration-preview.mjs` |

---

## 附录 E：交付文件清单与复核方式

| 文件/目录 | 说明 |
|---|---|
| `index.js` | 插件入口：配置、根绑定、工具注册、面板启动、卸载处理 |
| `client.js` | DSH 客户端：设置页 + 侧栏 iframe + 健康探针 |
| `cordis.patch.yml` | Bundle 行与 `humanities` preset |
| `panel/server.mjs` | 面板与 HTTP API（单文件、内嵌 UI） |
| `lib/**` | 75 个模块文件（73 `.js` + 2 `.mjs`） |
| `lib/ocr/*.ps1` | Windows OCR 渲染/识别脚本（2 个） |
| `vendor/pdfjs/**` | vendored pdf.js 4.10.38 |
| `config-templates/protocols/*.md` | 6 份学科协议 |
| `test/**` | 39 个测试脚本 |
| `reports/**` | 45 份验收、基准、截图、OCR 报告 |
| `docs/**` | 手册、迁移回滚、变更、面板 UX、归档 |
| `scripts/**` | 运维/验收/基准脚本（含本次 11、12） |
| `start-panel.cmd` | 独立面板启动脚本 |

**复核本手册数字的最小命令集**（在插件根目录执行）：

```powershell
# 模块、工具、路由、错误码、测试数量
$node = "E:\Deepseek Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe"
& $node -e "import('node:fs/promises').then(async fs=>{const p=await fs.readFile('lib/tools/index.js','utf8');console.log('tools',(p.match(/name: 'hkb_[a-z_]+'/g)||[]).length)})"
(Get-ChildItem lib -Recurse -File -Include *.js,*.mjs).Count
(Get-ChildItem test -File -Filter *.mjs).Count
(Get-ChildItem reports -Recurse -File).Count

# 全量测试（约 2 分钟）
foreach ($t in Get-ChildItem test\*.mjs) { & $node $t.FullName | Select-Object -Last 1 }
```

> 本手册由 humanities-kb 代码、测试输出与验收脚本整理；**本次交付记录包含可见 PUA 输出，不记录评分**。任何与代码冲突之处，以代码与测试为准。

---

## 附录 F：语言学认知支持层（2026-11-28 接入）

> 本节是接入后的权威口径；正文中「34 工具 / 6 协议 / 39 测试」等历史计数如与本节冲突，以本节与代码为准。

### F.1 五个接入位置

| 位置 | 实现 | 关键约束 |
|---|---|---|
| 1 学习协议 | `config-templates/protocols/linguistics.md`；`lib/linguistics/protocol.js`；`hkb_init` 复制；`hkb_learn_next` / `hkb_auto_learn` 可选 `protocol_id` | 省略参数走原路径；任务创建时固定快照；六份旧协议正文不动 |
| 2 知识卡 | 不新增卡类型；正文 `## 语言学分析` + `<!-- hkb-linguistics:begin -->` JSON 区块；`annotation.js` / `validate.js`；`knowledge/store.js` 保存时校验 | frontmatter 不嵌套；坏块不改写原文，降级 `needs_review` |
| 3 图式/上下文包 | `map-schema.js`（L0–L7 → 既有十层）；`classify.js` 六个任务类型；`schema/compile.js` 优先级与召回 | 十层与 11 维校验不动；候选不得变成关系 |
| 4 混合检索 | `retrieve.js` 复用 `search/hybrid.js`；新增只读 `hkb_linguistic_search` | 不改 embedding/分块/权重/索引 schema |
| 5 元学习 | `meta/strategy.js` 新增 `retrieval.linguistic.*`；`meta/test-cases.js` 可观测字段与探针 | 未批准不生效；发布/回滚走原确认串 |

### F.2 数据契约

- 注释版本：`hkb-linguistics-annotation/v1`；`unit_type` / `mechanism` / `knowledge_kind` / `support_status` / `confidence_label` / `analysis_origin` 为封闭枚举。
- `unit_id`：`la_` + `sha256(book_id|chapter_id|unit_type|规范化表达|anchor_snippet)` 前 16 位，确定性、可重学覆盖。
- 证据：`book_id → chapter_id → pdf_page / printed_page / anchor_snippet`；先与本卡 evidence 对齐，再回查知识库；两者都不成立才报 `LINGUISTICS_EVIDENCE_NOT_FOUND`。
- 自动学习：卡片 `needs_review`，章节最多 `analyzed`；`support_status=supported` 必须带证据；`mechanism=metaphor` 必须有源域、目标域、映射对。
- 指纹：`linguistics` 任务额外绑定 `protocol_id + 规范化协议哈希`；六份既有学科保持原五元组公式（旧章节不会被重判）。

### F.3 工具与名单

- 新工具：`hkb_linguistic_search`（只读，`additionalProperties:false`），已加入 `index.js` 的 `READ_ONLY`；未加入 `GLOBAL_TOOLS`（保持 preset 隔离）；超时走 `default:120000`。
- `hkb_context_packet.task_type` 增加 6 个语言学值；`hkb_learn_next` / `hkb_auto_learn` 增加可选 `protocol_id`（枚举含六学科 + `linguistics`）。

### F.4 测试与证据

- 新增 8 个专项测试（`test/linguistics-*.mjs`）：协议、指纹、卡片兼容、注释解析、隐喻/转喻判别、图式编译、检索候选、元学习治理。
- 全部在系统临时目录运行；未向 `humanities-kb-live` 写入。
- 结果与命令见 `reports/linguistics-integration/acceptance.md`；变更与回滚见 `docs/LINGUISTICS-INTEGRATION-CHANGELOG.md`。

### F.5 回滚

1. 关闭语言学入口：不传 `protocol_id`，并回滚已发布的策略版本（若改过 `retrieval.linguistic.*`）。
2. 代码回滚：按 `backups/linguistics-integration-20261128-200548/` 还原 13 个修改文件，删除 `lib/linguistics/`、`config-templates/protocols/linguistics.md`、`test/linguistics-*.mjs`。
3. 数据回滚：本次不新增权威侧车文件；注释在 Markdown 正文内，删除注释区块即回到旧卡片语义，无需批量迁移或重建索引。

