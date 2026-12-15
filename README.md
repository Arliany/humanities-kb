# humanities-kb — 人文社科深度阅读与知识库

给 DeepSeek Harness 用的人文社科研究型阅读模块：把书读成**可追溯、可复核、可搬走**的知识，而不是一堆摘要。

| 项目 | 说明 |
| --- | --- |
| 版本 | 2.0.4（2026-12-05） |
| 形态 | DeepSeek Harness 插件；Node ≥ 22.19，无运行时依赖 |
| 许可 | MIT，见 [LICENSE](LICENSE) |
| 数据 | 全部留在本机；只有你配置的模型端点会收到文本 |

**做什么**

- **读**：导入 PDF，自动分章；影印本先本地 OCR 解锁，再逐章精读。
- **存**：五类卡片（概念 / 论证 / 细读 / 章节笔记 / 全书概览），每张带出处与页状态。
- **核**：证据与主张分开存，认识论状态显式记录（已确证 / 未定 / 不可评估）；质量门只推进章节，不替你下结论。
- **问**：`hkb_ask` 在任何会话里向知识库提问。默认 `combined` 模式让知识库材料与模型推理协同分析，并严格区分 `[E#]` 证据、`[C#]` 主张、`[S#]` AI 工作性综合、`[INF#]` 推断与未核验的模型背景知识；需要严格只依据本库回答时用 `mode: "grounded"`，只查材料时用 `mode: "evidence"`。
- **迁**：导出 zip，换机器合并导入；冲突有报告，不静默覆盖。

**安装（别人拿到这个仓库后怎么装）**

> 目前仅支持 **Windows**：OCR 用系统自带识别引擎，向量扩展是 win-x64。

1. 已装 DeepSeek Harness（0.2.x）与 Node ≥ 22.19；
2. 把本仓库放到一个**用户目录**（不要放 `C:\Program Files`，插件要写索引）：
   `git clone https://github.com/Arliany/humanities-kb.git`
   —— 没有 Git 就在仓库页点 `Code → Download ZIP` 解压到同处；
3. 在 DSH profile 的 `package.json` 依赖里加一行
   `"humanities-kb": "link:C:/Users/<你的用户名>/humanities-kb"`，重启 DSH；
4. 刷新 DSH 页面，屏幕右缘出现「知识库」侧栏；或直接打开 `http://127.0.0.1:7860`。

不需要 `npm install`（没有运行时依赖）。逐步说明、常见失败与卸载见
[docs/安装与分享.md](docs/安装与分享.md)。

**安全**

面板没有登录，默认只监听 `127.0.0.1`——**不要把它暴露到公网**（frp、内网穿透、端口转发都不行）。
安全模型、凭据存放方式与已知边界见 [SECURITY.md](SECURITY.md)。

**参与**

读书方法上的意见和代码一样重要，见 [CONTRIBUTING.md](CONTRIBUTING.md)；版本变化见 [CHANGELOG.md](CHANGELOG.md)。

---

> 想先看全景：六阶段交付、当前状态、已知边界与证据索引见 [docs/DELIVERY-MANUAL.md](docs/DELIVERY-MANUAL.md)。本文是工具级用法手册。
>
> 工程交付/交接：完整的架构、接口、数据、运维与验收手册见 [docs/DELIVERY-MANUAL.md](docs/DELIVERY-MANUAL.md)（**v2.0 · 2026-11-28**，含 Phase 1 Follow-up：页状态五维、OCR 任务与页账本、来源版本、派发时间线、分页契约、噪音回收站）。
>
> **插件 2.0.4（2026-12-05）**：在原有阅读与知识卡能力之上新增 MLF 元学习基础认知操作系统（能力 / 方法 / 任务级策略 / 分级治理）、NLCF/TLCM 三层语言理解、总阅读协议、人类审批面板与 TLCM 观察台；自动学习现在按「一次 NLCF 调用 + 一次学科阅读调用」执行，NLCF 失败会明确标记降级而不是假装完整。2.0.2 修复长章节恢复与综合材料真实性；2.0.3 增加 NLCF 格式重试与方法注入审计；2.0.4 修复控制面板的卡片编辑丢字段、索引句柄泄漏、空 id 500 与状态轮询堆积（见 [docs/V2.0.2-REPAIR-NOTES.md](docs/V2.0.2-REPAIR-NOTES.md)、[docs/V2.0.3-REPAIR-NOTES.md](docs/V2.0.3-REPAIR-NOTES.md)、[docs/V2.0.4-PANEL-REPAIR-NOTES.md](docs/V2.0.4-PANEL-REPAIR-NOTES.md)）。2.0 设计与运维见 [docs/V2.0-ARCHITECTURE.md](docs/V2.0-ARCHITECTURE.md)、[docs/V2.0-MLF-GUIDE.md](docs/V2.0-MLF-GUIDE.md)、[docs/V2.0-NLCF-TLCM-GUIDE.md](docs/V2.0-NLCF-TLCM-GUIDE.md)、[docs/V2.0-READING-PROTOCOLS.md](docs/V2.0-READING-PROTOCOLS.md)、[docs/V2.0-APPROVAL-GOVERNANCE.md](docs/V2.0-APPROVAL-GOVERNANCE.md)、[docs/V2.0-MIGRATION-AND-ROLLBACK.md](docs/V2.0-MIGRATION-AND-ROLLBACK.md)。旧 `hkb_meta_learning` 的五字段治理与原有卡片模板保持不变。

## 0. 入口：DSH 设置页 + 自动启动的面板

**在 DSH 里（两个入口）**：插件加载时自动启动管理面板，默认 `127.0.0.1:7860`（可用 `panelPort` 改；端口被占或另一个进程持有写锁时明确报错，不静默失败）。界面注册了两处：

- **右侧常驻侧栏**：折叠时是屏幕右缘的「知识库」竖条，点开是 430px 宽的停靠面板，可边读边查（`shell.overlay`）；
- **设置 → 人文社科知识库**：整页管理界面（`settings.section`）。

两处都是同一面板；面板会跟随宿主主题（深/浅色）而不是操作系统设置。首次装好后需要刷新一次 DSH 页面才会出现；页面里连不到面板时会显示原因和「重试」，不会白屏。

**单独使用**：双击 `start-panel.cmd`（或 `node panel/server.mjs --kb <路径>`），浏览器打开同一地址。

面板里能做的事：

| 区块 | 内容 |
|---|---|
| 上传书籍 | 选 PDF、学科、版次 → 导入并分章 |
| 学习模型 | 本地 Ollama（自动区分可聊 / 嵌入）或云端 OpenAI 兼容端点（DeepSeek 官方 `https://api.deepseek.com/v1` + `deepseek-chat`） |
| 自动学习 | 按学科协议逐章精读，产出待复核草稿；可看进度与来源模型 |
| **导出与迁移** | 「导出知识库」生成 zip 并给下载链接；选 zip 可**预览**（不写入）或**合并导入**到当前库（冲突报告，不静默覆盖） |
| **知识库内容与纠错** | 卡片列表（按类型/复核状态/标题筛选，每页 12 条，翻页不丢勾选）→「编辑」在**弹窗**里改正文与标题、改复核状态、**重新核对来源**、看原文、删除；主张表可改认识论状态、模态与不确定原因（改状态会记入评估历史），同样每页 12 条 |
| **批量复核** | 卡片列表勾选（跨页保留，可「全选当前筛选结果」）→「批量通过」逐张跑质量核对后置为 passed（未通过的报告原因、不静默放行）或「批量退回待复核」 |
| **主张紧凑视图** | 主张以 `#1 #2` 编号展示（编号是全局序，翻页继续），点编号才展开全文与状态/模态编辑，不再一条占满屏 |
| **元学习与人类审批（2.0）** | 查看 Active 方法/能力版本、候选提案详情（来源、差异、测试、风险、内容哈希）、批准 / 驳回 / 暂缓 / 要求补充研究、版本历史与回滚、总协议与学科协议迁移差异。审批只在此页由人点击完成；内容变化后原批准自动失效 |
| **TLCM 语言理解观察台（2.0）** | 三层执行状态、完整/部分/降级/不可用数量、引文核对与拒收、版本标识、按需诊断样本；不保存逐句分析，不为显示调用模型 |
| **学习进度** | 学习中显示「正在学习：《书名》· 章节」，OCR 阶段显示解锁到哪一章；日志保留每章结果 |
| **书籍与进度** | 每本书：章节总数、**无效章节**（封面/版权页/空白页/无文字层扫描页/无法解析）、已学、未学、已通过、完成度；每页 12 本 |
| **有效 / 无效章节** | 「未学章节」只算还有正文、尚未产卡的章节（学习队列也只从这些里取）；封面、版权页、空白页、无文字层的扫描页与无法解析的页单列为「无效章节」，不计入完成度、不进入队列。判据是正文长度（≥200 字）加解析状态，标题只用来标注原因 |
| **完成度** | 按章节状态加权（待阅读 0、阅读中 0.25、需复核 0.5、已分析 0.75、复核通过 1），分母只含可学习章节，所以它随学习与复核一起变化 |
| **噪音页面回收站** | 把「已检查过、不需要系统性理论学习」的页（封面、版权页、空白页、装帧页等）统一归档：按书筛选、分页、看判定理由与来源、**恢复**或**移除分类**；原始 PDF 与 OCR 产物永不删除。待确认候选与正式回收站分开 |
| **OCR 任务与页账本** | 「全部待解锁」是一个**持久化任务**：逐页处理并写检查点，可暂停/继续/停止；每 120 页自动续做；完成后按**页数账本**（八类互斥桶）证明覆盖，不再用“接口返回成功”当完成 |
| **学习派发与性能** | 默认中文自然语言：现在在做什么、进度、为什么等待、还要多久；「技术详情」里才是工程字段。每次任务记录派发里程碑（提交→保存→启动→池就绪→首次领取→模型开始→首批落库），可以定位慢在哪一段 |
| **长列表分页** | 所有可能增长的列表（性能明细、OCR 任务、回收站、知识卡、主张、书籍）统一分页：默认 12 条，可选 12/24/50；服务端校验参数与白名单排序，不把全部数据先塞进页面 |

## 0.2 任意会话直接问知识库：`hkb_ask`

这个工具**不受 preset 限制**：任何会话都能调用（其余 `hkb_*` 仍只在「人文社科研究」preset 内可见）。

```
hkb_ask { question: "王充如何解释命与幸偶的关系？" }                         # 默认 combined：知识库—模型协同推理
hkb_ask { question: "…", mode: "grounded" }                                # 严格只依据本库证据回答
hkb_ask { question: "…", mode: "evidence" }                                # 只检索证据/主张/整体观念，不调用模型
hkb_ask { question: "…", synthesize: false }                               # 兼容旧用法：映射为 evidence
hkb_ask { question: "…", synthesize: true }                                # 兼容旧用法：映射为 grounded
```

`mode` 三种取值与兼容规则：

| 模式 | 行为 | 模型调用 |
|---|---|---|
| `combined`（默认） | 模型先理解问题并生成受限检索计划（问题类型、子问题、关键概念、最多 4 条扩展查询、分析重点）→ 原问题与扩展查询走同一套混合检索并去重融合 → 匹配主张与 HCE 观念 → 模型分层综合回答 | 规划 + 最终合成，含一次格式修复重试最多 3 次 |
| `grounded` | 保留原有严格证据回答：只依据检索到的证据，无证据不调用模型；仍限制约 300 字 | 有证据时 1 次 |
| `evidence` | 只执行检索、主张与观念匹配，`answer` 为 `null` | 0 次 |

参数规则：显式 `mode` 优先级最高；旧参数 `synthesize:false` 映射为 `evidence`，`synthesize:true` 映射为 `grounded`；两者都不传时默认 `combined`。非法 `mode` 返回参数错误，不静默回退。

`combined` 回答的来源标记协议：

- `[E#]`：本地知识库原始证据（知识卡或章节原文），只能引用本次 `evidence[]` 中真实存在的编号；
- `[C#]`：认识论主张记录，保留 `epistemic_status`、`modality`、`uncertainty_reason` 与 `claim_type`，`undetermined_*` / `not_assessable_*` / `disputed` 不得升格为已确证事实；
- `[S#]`：HCE 整体观念（AI 工作性综合），不得写成作者原话或独立原文证据；只纳入主题相关的观念，泛词（如何/解释/关系/影响等）不再触发误召回；
- `[INF#]`：模型基于现有材料或明确前提形成的推断，必须给出依据或前提；
- **模型背景知识（本库未核验）**：模型自身知识，不得伪装成 `[E#]` / `[C#]` / `[S#]`，不得编造书目、页码或 DOI。

返回包保留原有 `evidence`、`claims`、`conceptions`、`vector`、`fusion`、`weights`、`rerank`、`gap` 等字段，并增加 `answer_mode`、`planning_status`、`question_plan`、`retrieval_summary`、`reasoning_summary`、`model_knowledge_notice`、`model_calls` 等可追溯字段。模型输出中不存在的 `[E#]` / `[C#]` / `[S#]` 编号会被引用审计移除并记录在 `citation_audit` 中。

- `combined` 即使本库无直接证据也可给出有条件的分析，但会明确标注“本库未提供直接证据”，且 `coverage` 为 `none`；`grounded` 在无证据时仍只报缺口、不调用模型；
- 模型路由仍统一走 `resolveLearningRoute()`：面板选择优先，路由不可用时报错并保留检索结果，不静默换模型；
- 没有可用模型路由时退回「只返回证据与主张」；
- `hkb_ask` 始终只读：问题规划、推断与新概念只出现在回答里，不写入知识卡、主张、HCE 或 MLF 正式结构。

## 0.3 跨设备迁移

- **导出**：面板「导出与迁移 → 导出知识库」（或 `hkb_export`）。迁移包含卡片、图式、谱系、实践案例、学习进度、策略版本/提案/审批/审计、认识论主张与不确定登记；不含原始 PDF，不含凭据。
- **恢复**：目标设备上 `hkb_import { action: "restore", archive: "…zip", root: "<新目录>" }` 新建独立知识库；或面板「合并导入」并到现有库，冲突会报告并另存归档副本。
- **判定**：导出后自动回读校验（SHA-256 + 文件数）；面板显示 `verification.ok`。

## 0.4 扫描影印本：先 OCR 解锁，再学习

书库里大量核心书是扫描影印本（整本 0 文字层）。模块不会让它们「永远学不了」：

- **自动**：`hkb_auto_learn` 开始前会先对无正文的章节做章节级 OCR（每本最多 24 页、每次最多 2 本，可用 `ocrPagesPerBook` / `ocrBooks` 调），解锁后当轮就能学；
- **单本/批量**：`hkb_ocr_book { book_id: "…", max_pages: 200 }`；省略 `book_id` 则自动挑还有无正文章节的前 2 本；`all: true` 一次连续跑完全部待解锁章节，不再按「每本 40 页」分批；
- **视觉 OCR 分支**：本机装了 `dsh-vision-router` 时，可让会话智能体用它的 `vision_ocr` 逐页转写——`hkb_ocr_book { action: "plan_vision" }` 把页面渲染成 PNG 并给出转写计划，转写完成后 `{ action: "write_pages", pages: [{ book_id, chapter_id, page, text }] }` 写回并重建索引；插件不存在时自动按本地 Windows OCR；
- **面板**：第 3 节「扫描待解锁」显示章节数**与归属书目**，可选「全部待解锁章节（一次连续跑完）」或「每本 40 页」分批，以及「本地 OCR / 视觉 OCR」引擎，进度见状态接口 `ocr` 字段；
- **默认 300 dpi**：实测 200 dpi 在中文影印本上错字明显（`ocr.unlockDpi` 可改）；
- **质量有记录**：每页的可疑度汇总成 `suspect_ratio`；OCR 出来仍不足 200 字的章节标为 `low_quality`，**不会**被当成好正文送去学习；
- **引文仍要逐字核对**：OCR 文本上的引文同样过一遍逐字比对，对不上的丢弃。

实测（《林中路》修订本，dpi 300）：4 页正文 → 3,471 字，可疑页 0；随后自动学习产出章节笔记卡并把章节推进到 `analyzed`。

## 0.6 删除与重置（数据管理 · 危险区）

面板第 8 节，五类可独立勾选：**已上传书籍 / 知识卡 / 认识论主张 / 已学习知识 / 知识库内容（图式·谱系·实践·关系）**。

| 规则 | 说明 |
|---|---|
| 回收站 | 删除 = 移入 `<知识库>/.trash/<时间>/` + manifest；可逐条恢复；清空回收站才真正删除 |
| 原始 PDF | **永不删除**；删书只删库内记录与派生文本，PDF 留在原处 |
| 级联 | 删书先列影响（章节/卡片/关系）；引用该书的主张与图式标「源已删除」，不自动删 |
| 已学习知识 | 只清自动学习产出的卡 + 章节状态 + 学习进度/复习/日志；手工卡不受影响 |
| 治理保护 | 策略版本、提案、审批、审计日志**不在可删范围**；治理只能走发布/回滚 |
| 确认 | 执行删除与清空回收站都要输入**知识库标识**（`kb.json` 里的 `kb_id`） |
| 忙碌保护 | 学习/OCR 任务运行中拒绝删除 |
| 留痕 | 每次删除写 `deletion-log.jsonl`（时间/模块/对象数/回收站条目/悬空引用数） |
| 恢复 | 只重建被恢复对象（实测 46 ms），不做全库重建 |

## 0.7 双击就能用（独立窗口）
不用进 DSH，双击 `start-panel.cmd`（或在任意终端跑 `node panel/server.mjs --kb <知识库路径>`），浏览器会打开 `http://127.0.0.1:7860`：

1. **上传书籍**：选 PDF（可多选）、选学科与版次 → 「上传并导入」，自动解析章节。
2. **选择学习模型**：本地 Ollama 模型（自动列出，嵌入模型会标注「不能学习」并禁用）或云端 OpenAI 兼容端点（DeepSeek 官方填 `https://api.deepseek.com/v1` + `deepseek-chat` + 自己的 key）。选择保存在 `config/panel.json`。
3. **自动学习**：填本轮章节数 → 「开始自动学习」；运行中可「停止学习」（当前章读完后停下，已产出的章节保留，可续跑）。第 3 节同时显示整库学习完成度（总/已学/待学加权）、正在学习的书与章、本轮排队章节、等待学习的书目。引擎按学科协议精读，逐章产出草稿卡，页面上标注每张卡的**来源模型**。
4. **看进度**：统计卡、书籍进度表、最近知识卡（含来源模型）与运行日志，每 2 秒自动刷新。上传完成后用高亮条只报「成功上传 N 本」，不逐本列书名。

也可以用 DSH 工具跑同一件事（成果同库）：

```
hkb_auto_learn { count: 1, provider: "dsh" }        # 用账号里的 DeepSeek 路由，无需 key
hkb_auto_learn { count: 2, provider: "ollama", model: "qwen3:8b" }
```

> `bge-m3` / `nomic-embed-text` 是**嵌入模型**，只产向量不产文本，用于语义检索，不能承担章节学习——面板会列出但禁用。

自动学习的三条硬规则（不是建议，是代码强制）：

- 产出卡一律 `review_status=needs_review`，章节最多推进到 `analyzed`，**不会被自动判为通过**；
- 模型给的每条引文都要在章节正文里**逐字**命中，否则丢弃；没有一条通过就整章不入库；
- 封面/扫描页等无正文页面直接跳过，**不占用**本轮配额，并记入日志。

> 面板是独立的本地服务窗口，不是 DSH 右侧栏内嵌页；关闭控制台窗口即停止服务，知识库数据不受影响。

- **不移动、不改写你的原书**。PDF 只读打开，所有产出写到独立知识库目录。
- **来源可回查**。每张知识卡都要带 `书 → 章 → 印刷页 / PDF 页 → 原文片段`，质量检查会真的去正文里找那句话。
- **诚实的不知道**。抽不出的元数据写 `null` 并进 `unconfirmed`；页码不可用写 `不可用`，不编。
- **可整体搬走**。知识库是可读的 Markdown / JSON / JSONL，换台机器指过去就能继续用。

---

## 0.8 学习引擎：并发、去重与性能（Phase 1）

- **并发**：`learning.maxWorkers`（默认 4，范围 1–6）。单次任务可 `hkb_auto_learn { max_workers: 4 }` 覆盖；`count` 仍是「本批章节数」，不是并发度。
- **去重**：章节先领取租约、再发起模型请求；同一章同一时刻只有一个有效租约。已提交或已暂存的章节不会再次调用模型。
- **写入**：卡片、索引与进度仍由单一写入通道提交；一批结果用一个 SQLite 事务；向量在提交后计算，失败可补算（不影响已保存的卡片）。
- **性能**：面板第 8 节「学习性能监控」；只读接口 `GET /api/learning/perf?job_id=`；明细在 `reports/performance/learning-<job_id>.jsonl`。「任务」卡用自然语言显示状态与进度（如「自动学习 · 进行中（已处理 2/5 章）」），任务编号单独小字标注；每章耗时表用书名/章名与可读结果，不再直接摆内部 ID。Provider 不返回 Token 时显示「—」，不做估算。
- **变更与回滚**：[docs/PHASE1-LEARNING-ENGINE-CHANGELOG.md](docs/PHASE1-LEARNING-ENGINE-CHANGELOG.md)；同条件基准脚本 `scripts/10-phase1-benchmark.mjs`。

## 0.9 学习用哪个模型（模型路由）

**面板里选的模型，就是会话里学习用的模型。** 这条以前不成立：面板把选择写进 `<知识库>/config/panel.json`，而 `hkb_auto_learn` 只读部署配置 `correction.model`，默认 `deepseek-flash`——于是面板显示 `gpt-5.6-sol`、学习却跑 `deepseek-flash`，而且没有任何提示。2026-12-08 已修复，单一入口是 `lib/learn/model-route.js`。

优先级（第一个**可用**的胜出）：

| 顺序 | 来源 | 什么时候用 |
|---|---|---|
| 1 | 工具参数 `provider` / `model` | 你显式指定；优先级最高，覆盖面板 |
| 2 | 面板选择（`config/panel.json`） | 默认路径：面板选了什么就用什么 |
| 3 | 部署配置 `learning.provider` / `learning.model` | 面板还没选过模型时 |
| 4 | 部署配置 `correction.provider` / `correction.model` | 老配置的兼容路径（默认 `deepseek-flash`） |
| 5 | 内置默认 `deepseek-account` / `deepseek-flash` | 全都没配 |

三种路由：

| provider | 走哪 | 需要什么 |
|---|---|---|
| `openai` | 面板里的 OpenAI 兼容端点（`https://…/v1`） | baseURL + 模型名 + 云端 key（存系统凭据库，DPAPI） |
| `ollama` | 本机 Ollama | 本机已安装该模型 |
| `dsh` | DSH 账号里的 DeepSeek 路由 | 宿主提供 `ctx.llm`（独立面板进程没有） |

**用户选择不会被静默替换。** 面板选了云端模型但 key 读不出来、端点没填、或者会话里没有 `ctx.llm`，学习会直接失败并说清原因（`MODEL_ROUTE_NO_CREDENTIAL` / `MODEL_ROUTE_NOT_CONFIGURED` / `MODEL_ROUTE_NO_LLM`），而不是退回 `deepseek-flash` 假装成功。

**怎么确认当前用的是哪个模型：**

- `hkb_status` → `learning.model_route`（`{provider, model, label, source, ready}`，`source` 说明它是从面板还是部署配置来的）；
- `hkb_auto_learn` 的返回值和任务记录都带 `model_route` / `request.modelLabel`，例如 `openai:gpt-5.6-sol`；
- 面板顶部与「学习」卡显示已选模型。

**续跑与原模型绑定**：`hkb_learning { action: "job_resume" }` 按任务记录的 `modelLabel` 重建路由，云端任务不会被当成 DSH 任务发出去（旧实现会，属于同一个 bug 的另一半）。

**同类工具也走同一入口**：`hkb_ask`、`hce_think`、`hce_synthesize_all` / `hce_rebuild_book_dossier` / `hce_synthesis_feedback` 都在工具边界解析同一条路由。只有 OCR 文本校正仍读 `correction.*`（那是校正，不是学习）。

顺带修掉一个只有「问答也走云端」之后才会暴露的问题：`chatOpenAI` 以前给**每次**请求都带 `response_format: json_object`，而本机这个端点（apaiai + `gpt-5.6-sol`）对「不带 JSON 意图的提示 + json_object」一律回 502。现在 `hkb_ask` 声明散文输出（`jsonMode:false`），学习/HCE/综合保持 JSON。实测：修复前问答稳定 502，修复后正常作答并带 `[E1]` 引用。

改动生效需要重启 DSH：插件代码跑在宿主进程里，面板也由它启动。

## 一、装了什么

| 组成 | 说明 |
|---|---|
| Host 插件 `humanities-kb` | 注册 35 个 `hkb_*` 工具 |
| Agent preset `humanities`（人文社科研究） | 只有选了这个 preset 的会话才看得见这些工具，不污染其他会话 |
| 阅读协议 | 哲学、文学、政治学、经济学、社会科学、跨学科 + **语言学（linguistics）**，放在知识库 `config/protocols/` |
| 本地 OCR 链路 | Windows 渲染 + Windows 识别 | 
| 向量检索 | Ollama `bge-m3`，探测不到就自动降级为全文检索 |

## 二、第一次使用

```
hkb_init                                   # 建库、写协议、探测能力
hkb_book_import { path: "D:\\books\\哲学" }  # 导入一本或一整个目录
hkb_learn_next                              # 取第一个阅读单元
```

`hkb_init` 会打印能力探测结果。看到：

- `index.backend = sqlite` → 正常；`json` 表示宿主没有 `node:sqlite`，仍可用但慢。
- `ollama.available = true` → 有向量检索；`false` 时不影响使用，只是少了语义召回。
- `ocr.available` → Windows 上通常为 true（需要 `zh-Hans-CN` 或 `en-US` 语言包）。
- `llm.available` → 决定 OCR 后校正能不能用。

### 语言学协议（可选，2026-11 接入）

```
hkb_learn_next { protocol_id: "linguistics" }
hkb_auto_learn { protocol_id: "linguistics", count: 1 }
```

- 不传 `protocol_id` 时，每章仍然沿用书籍的 `primary_discipline`，旧行为不变。
- 任务创建时固定协议快照（`id` + 规范化内容哈希）；断点 resume 沿用同一快照，不会出现前后章用不同规则。
- 产出的仍是五种原生知识卡；语言学分析写在卡片正文 `## 语言学分析` 下的 `<!-- hkb-linguistics:begin -->` 版本化 JSON 区块，不进入 frontmatter。
- 隐喻必须给源域、目标域、至少一组映射和逐字证据；证据不足只能标 `hypothesized` / `undetermined`。注释结构错误会把卡片降为 `needs_review`，原文不改写。
- 按类型查注释：`hkb_linguistic_search`；上下文包用 `hkb_context_packet task_type=metaphor_metonymy_analysis`（或 `sense_disambiguation` / `frame_analysis` / `pragmatic_analysis` / `discourse_analysis` / `linguistic_analysis`）。

## 三、日常操作

| 想做什么 | 工具 | 说明 |
|---|---|---|
| 导入书 | `hkb_book_import` | 同一文件重复导入会跳过（按哈希去重） |
| 看有什么书 | `hkb_book_list` | |
| 看一本书的结构 | `hkb_book_inspect` | 章节、页映射、警告、待 OCR 页 |
| 开始 / 继续读 | `hkb_learn_next` | 自动从检查点续上；返回协议 + 正文 + 作业要求 |
| 读某章原文 | `hkb_chapter_read` | 带页锚点，可分段读 |
| 存知识卡 | `hkb_note_save` | 概念 / 论证 / 细读 / 章节笔记，带版本 |
| 查知识卡 | `hkb_knowledge_get` | 可看历史版本 |
| 检索 | `hkb_knowledge_search` | 全文 + 向量 + 结构化 |
| 按语言学注释检索 | `hkb_linguistic_search` | 复用混合检索找候选卡，再按 `unit_type` / `mechanism` / `knowledge_kind` 过滤；相似度只作候选，不生成关系 |
| 记录概念关系 | `hkb_relation_save` | 阶段一只允许区分/构成/支持/可比较 |
| 回查来源 | `hkb_source_trace` | 逐条核对页码与引文 |
| 质量审查 | `hkb_quality_check` | 不通过的进待复核队列 |
| 待复核队列 | `hkb_review_queue` | list / next / resolve |
| 看总进度 | `hkb_status` | 完成度按章节状态加权，分母只含可学习章节（无效章节单列） |
| OCR 一页 | `hkb_ocr_page` | 有文字层就用文字层；扫描页才 OCR |
| 导出 / 校验 / 列包 | `hkb_export` | ZIP + manifest + SHA-256，写后自动回读校验 |
| 导入迁移包 | `hkb_import` | `preview` 预览 / `restore` 新建恢复 / `merge` 合并；冲突只报告、不覆盖 |
| 跨书概念对比 | `hkb_concept_compare` | 同名术语逐书并排呈现定义与原文片段，不做同一性判定 |
| 建/改整体图式 | `hkb_schema_build` | 10 层结构 + 关键关系 + 竞争观点；保存前跑十项校验，引文逐字核对 |
| 看图式 | `hkb_schema_get` | 列清单或读全文 + 版本历史 |
| 复查图式 | `hkb_schema_validate` | 只重新校验，不改文件 |
| 记思想谱系 | `hkb_genealogy` | E1–E5 证据等级；E5 只能建比较边；可上下游追溯 |
| 按问题取上下文 | `hkb_context_packet` | 只取所需切片 + 选取理由 + 截断记录 |
| 辨析主张类型 | `hkb_epistemic` | 观察与主张分开记录；按学科判断证据够不够格、模态、认识论状态 |
| 做实践迁移 | `hkb_practice` | frame → fit → design → log → review，跳步会被拒 |
| 治理学习策略 | `hkb_meta_learning` | 观察 → 提案 → 沙盒 → 审批 → 发布；**没有你的批准不会生效** |
| **MLF 元学习（2.0）** | `hkb_mlf` | 状态 / 提交候选方法与能力 / 推进状态 / 开设或取消限定范围实验 / 能力自评 / Comprehensive 综合 / 审批记录 / 协议迁移差异。**没有审批动作**：批准与回滚只能在面板中由人点击 |
| **TLCM 观察台（2.0）** | `hkb_observatory` | 三层执行汇总、最近运行、按需诊断样本；只读，不调用模型 |
| 复习到期知识卡 | `hkb_review` | sync / due / grade（again·hard·good·easy）/ stats |
| 学习队列 | `hkb_learning` | queue 重建待学清单 · pause/resume · status |
| 读与复核概念关系 | `hkb_relation` | list / get / review（写入仍用 `hkb_relation_save`） |
| 对比两个图式版本 | `hkb_schema_compare` | 层级条目、关键关系、竞争解释的增删改 |
| **任意会话提问** | `hkb_ask` | 检索 + 主张状态 + 协同推理（默认 `combined`）/ 严格证据（`grounded`）/ 只检索（`evidence`）；全局可用，不受 preset 限制 |
| **扫描本解锁** | `hkb_ocr_book` | 章节级 OCR：无文字层 → 正文 → 重建该章索引与向量，让扫描书可学习 |
| 迁移后维护 | `hkb_maintenance` | relink 重关联原书 · reindex 重建索引 · dashboard 生成状态面板 |

## 四、为什么要写这些小节

`hkb_note_save` 会拒绝"没有实际内容"的卡。不同类型的必填小节：

- `concept`：语境定义 / 概念边界 / 理论功能 / 适用范围
- `argument`：中心命题 / 前提 / 推理步骤 / 证据 / 未解决问题
- `close_reading`：文本定位 / 形式观察 / 解释主张 / 其他可能解释
- `chapter_note`：核心问题 / 本章功能 / 关键论点 / 概念与用法 / 与前后的关系 / 待复核

这不是形式主义：这些小节是"你到底有没有在做分析"的分界线。填占位符（"待补充"、空行）会被识别并判为不合格。

## 五、OCR 与模型校正的边界（实测结论，务必知道）

本机 OCR 是纯 Windows 自建链路（`Windows.Data.Pdf` + `Windows.Media.Ocr`），**图像不出本机**。实测能力与限制：

**能用**：单栏、字号不小于小五的纯文字页，中英文均可。单页约 1.2 秒（含每次新起 PowerShell 的开销）。

**不好用**（不要拿 OCR 结果当引文）：
- 表格会被按列打散；双栏正文可能串行；
- `——` 会变成 `一 一`，`①` 变成 `0`，德文变音符会错（`Erzählung` → `Erzåhlung`）；
- 低 DPI 下页眉页脚小字会整行丢失；
- 行序不是阅读序（表格页尤其明显）。

模块的处理：

1. 行按 bbox 重新排序；
2. 中文汉字之间的空格会被去掉（OCR 每字带空格），但拉丁词之间的空格保留；
3. 本地规则判定"可疑页"，只有可疑页才可能送去校正；
4. 送校**只发 OCR 文本**，不发图像，且受每批页数（默认 20）与每日 token（默认 12 万）双重限制；
5. 校正结果单独存，**默认不当引文用**，除非人工确认；
6. 页面有文字层时优先用文字层，不 OCR。

**首次做模型校正需要你明确同意**：工具会返回 `GRANT_REQUIRED`，确认后带 `grant: true` 再调用一次，模块记账。作用域（知识库 + 模型路由）变了会重新要求确认。撤销：`hkb_init { revoke_grant: "ocr_correction" }`。

## 5.1 整体图式、思想谱系与按问题取上下文（阶段三）

这三件事解决的分别是「知识怎么组织成一个整体」「思想怎么在历史里流动」「面对具体问题该调哪一块」。

### 建图式

```
hkb_schema_build {
  title, scope: { question, materials: [book_id…], coverage_note },
  retrieval_keywords: ["…"],           // 少了它，路由只能靠标题硬匹配
  layers: { problematic, concepts, application_boundary, … },   // 10 层，按内容选填，三层必填
  key_relations: [{ from, to, type, why, evidence }],           // why 是硬要求：关系图不是解释
  competing_views: [{ view, held_by, why_incompatible }],       // 多本书却无分歧会被拒绝
  counterexamples, open_questions
}
```

保存前会做十项检查（覆盖度/结构性/解释力/历史准确/语境准确/多元性/边界/可追溯/可修订/可调用），
并且**把每条引文拿回正文逐字核对**——对不上就不让存。修订要带 `change_reason`，版本只增不减。

### 记谱系

```
hkb_genealogy { action: "add", from, to, type, evidence_grade, note, evidence, secondary_source? }
hkb_genealogy { action: "trace", node: "author:本雅明", direction: "downstream", depth: 2 }
```

等级与允许的关系类型绑定：**E5「仅相似」只能建 `comparable_with` / `analogous_to` / `parallel_development`**，
想写 `influenced_by` 必须有 E1–E4 证据。追溯结果会给出 `weakest_grade`：两步路径里最弱的一环是 E5，
整条链就不能当影响关系用。

### 按问题取上下文

```
hkb_context_packet { question: "…", max_chars: 9000 }
```

流程：识别问题类型 → 路由到图式（附得分与选取理由）→ 抽取相关层级 → 扩展谱系路径 →
扫描竞争观点与低置信节点 → 按预算组装。超出预算会按优先级裁剪，并逐条记录在 `dropped_for_budget` 里。
找不到合适图式时返回 `NO_SCHEMA_MATCH` 并列出可选图式，而不是硬答。

## 5.2 认识论辨析与实践迁移（阶段四）

### 为什么要把「看到的」和「主张的」分开存

```
hkb_epistemic { action: "observation_add", observation_type: "textual_passage", description, source_ref }
hkb_epistemic { action: "claim_add", claim_text, claim_type, epistemic_status, modality, … }
```

- **观察**：直接观察 / 当事人报告 / 测量结果 / 档案记载 / 文本呈现 / 模型输出 / 重建事件 —— 只记「看到了什么」；
- **主张**：13 类之一（经验描述、统计、因果、理论机制、概念分析、形式、历史、诠释、规范、模型、方法论、形而上学、预测），每条要带主张类型、模态、适用范围、评估依据。

会被**直接拒绝**的写法（实测）：

| 你写的 | 系统为什么拒 |
|---|---|
| 因果主张标「已支持」却没有任何识别策略 | 因果类需要「因果识别策略、机制说明、混杂因素」 |
| 「叙事必然以共同体为前提」标 necessary 又不给依据 | 强模态必须论证为什么是必然 |
| 用词频统计推出「谁更有解释力」 | 统计相关不能自动升格为因果（配置里的禁用规则） |
| 说「区分不清」却不写缺什么 | 不可判定必须写 `uncertainty_reason`，并自动进不确定性登记簿 |

学科配置可用 `action: "profile"` 查看、`action: "override"` 覆盖（必须写理由，且只影响之后的评估）。

### 实践迁移五阶段

```
hkb_practice { action: "frame",  frame: { problem, phenomena, mechanism_hypothesis, normative_concerns, context, user_goal } }
hkb_practice { action: "fit",    case_id, fit: { candidates:[≥2，其中一个 role:"alternative"], selected, mismatch } }
hkb_practice { action: "design", case_id, design: { concept_mapping, mechanism_map, methods, assumptions, ethics, verification } }
hkb_practice { action: "log",    case_id, log: { observed, counterexamples, feedback, ethics_notes } }
hkb_practice { action: "review", case_id }
```

顺序是依赖链，跳步会被拒。另有学科机械套用守卫，例如「文学学科 + 只有样本/数据而无文本」的方法会被拦下。
**没有真实实施反馈时，复核最多给 `ready_with_caveats`**，不会因为设计写得完整就判成功。

### 章节 id 变了怎么办

重解析（改 `max_chapter_pages`、合并双语标题页、切分超长章节）会让章节 id 变化，旧的引用会失效。
映射会自动写进 `sources/<book>/chapter-map.json` 的 `id_migrations`；用 `hkb_source_trace` 查一张卡：

```
"status": "snippet_missing",
"remap_candidates": [{ "new_ids": ["…ch0007","…ch0008"], "title": "原章节标题" }],
"how_to": "重挂锚点：把 evidence.chapter_id 改成候选之一并重新核对引文，再保存该卡"
```

**不会自动改你的卡**——改错等于把引文挪到别的页。

## 5.3 学习策略治理：只有你能让它生效（阶段五）

「自我学习」在这里指**插件层可检查、可回滚的学习策略**，不是改模型权重，也不是改 `Agent.md`。

```
hkb_meta_learning { action: "status" }                       # 当前生效版本、批准人、可调范围
hkb_meta_learning { action: "observe", observation: "…" }         # 方法层观察：只记录
hkb_meta_learning { action: "propose", summary, change, rationale, risks }
hkb_meta_learning { action: "simulate", proposal_id }        # 纯函数沙盒回放
hkb_meta_learning { action: "request_approval", proposal_id }# 拿到确认串，等你决定
hkb_meta_learning { action: "approve", proposal_id, candidate_hash, confirmation }  # 需你本人
hkb_meta_learning { action: "release", proposal_id }         # 发布已批准提案
hkb_meta_learning { action: "rollback", version, reason }    # 回滚到旧批准版本
```

**门控规则（实测均会拒绝）**：

- 批准必须逐字传 `confirmation: "approve:<proposal_id>:<hash12>"`；宽泛同意不算批准，代理不得替你构造；
- 未批准不能发布；候选内容与批准时不一致，批准自动失效；
- 提案不能触及 `Agent.md`、系统提示词、模型权重、权限与凭据；
- 回滚目标必须有可验证的批准记录；
- 生效指针指向的版本若哈希不符或缺批准记录，加载器拒绝加载并回退到最近可验证版本。

**策略改什么**：知识卡必填小节与最小长度、质量审查通过阈值、图式校验阈值、混合检索权重 —— 改了就真的改行为。

**基线说明**：出厂策略 `1.0.0` 的批准记录标为 `bootstrap`（批准人 `shipped-baseline`），不是你的批准；审计里单列。

**审计**：`meta-learning/audit-log.jsonl` 只增不改，连被拒绝的批准尝试也记录。

## 5.4 复习、迁移维护与状态面板（阶段六）

### 复习计划

```
hkb_review { action: "sync" }                                  # 把现有知识卡排进队列
hkb_review { action: "due", limit: 20 }                         # 取到期卡（带摘要）
hkb_review { action: "grade", item_id, grade: "good", note: "…" }  # again / hard / good / easy
hkb_review { action: "stats" }                                  # 到期分布 + 薄弱卡
```

间隔规则（SM-2 简化）：`again` 归 1 天、ease−0.2；`hard` ×1.2、ease−0.15；`good` ×ease；`easy` ×ease×1.3、ease+0.15。
计划存在 `learning-state/review-plan.json`，是派生数据，删了会按卡片重建（历史评分丢失）。
**范围限于知识卡**：图式节点、主张记录、章节本身不在复习队列里。

### 迁移后的两件事

```
hkb_maintenance { action: "link_status" }                      # 哪些书找不到原文件
hkb_maintenance { action: "relink", roots: ["D:\\books"] }       # 按哈希重新关联（book_id 不变）
hkb_maintenance { action: "reindex", embed: false }            # 从磁盘文件重建索引（不需要原 PDF）
```

- `relink` **只认哈希**：同名但内容不同的候选会进 `near_misses`，只报告不采用——把锚点指到另一版本上比找不到更糟。
- `reindex` 不依赖原始 PDF（向量除外），所以迁移后可以立刻恢复检索。

### 状态面板

```
hkb_maintenance { action: "dashboard" }   # 生成 reports/dashboard.html
```

自包含 HTML 快照：书籍/章节/卡片/图式/主张/待复习/待批提案/不确定性一屏看完，无外部引用，可直接用浏览器打开或用 diff 核对。
**它不是嵌入 GUI 的实时面板**：嵌入式面板需要客户端半 + Remote 通道 + 浏览器验收，当前不交付（原因见验收报告 §四）。

### 主张 → 图式 → 上下文包 → 实践（链路口令）

四处是通的，写法如下：

```
# 1. 先记一条主张（带类型、状态、模态、范围）
hkb_epistemic { action: "claim_add", claim_type: "causal", epistemic_status: "provisionally_supported", … }
# 2. 图式节点引用它（层条目里加 claim_ids）
hkb_schema_build { layers: { concepts: [{ text: "…", claim_ids: ["clm_…"] }] }, … }
# 3. 取上下文包——条目自带 claims 摘要，包级有 epistemic.by_status / unresolved
hkb_context_packet { question: "…" }
# 4. 实践案例引用同一批主张（frame 或 design 里加 claim_ids）
hkb_practice { action: "frame", frame: { …, claim_ids: ["clm_…"] } }
```

- 引用不存在的 `claim_id`：图式校验报 error，实践案例直接 `VALIDATION_FAILED`；
- 引用「尚不能判定」的主张：校验给警告，图式必须保留该不确定性；
- 案例完全没引用主张：复核时给「应用与认识论脱钩」警告。

## 六、迁移到另一台机器

```
hkb_export { profile: "knowledge_only" }     # 默认：知识 + 元数据 + 状态，不含原书
hkb_export { profile: "full_archive", include_originals: true, grant: true }  # 含原书，需明确同意
hkb_export { action: "verify", archive: "<包路径>" }   # 只校验，不改动
```

### 在新设备恢复 / 与已有知识库合并

```
hkb_import { action: "preview", archive: "<包路径>", root: "<目标目录>" }   # 先看会写什么、有没有冲突
hkb_import { action: "restore", archive: "<包路径>", root: "<空目录>" }     # 新建恢复，保留包内 kb_id
hkb_import { action: "merge",   archive: "<包路径>", root: "<已有知识库>" } # 合并进现有库
hkb_import { action: "list" }                                              # 历史导入报告
```

合并规则（不会静默覆盖）：

- 内容完全相同的文件跳过；
- 知识卡（`knowledge/**`）内容不同 → **保留目标版本**，归档版本另存到 `reports/ingestion/conflicts/<时间戳>/`，并生成 `conflicts-<时间戳>.md` 报告；
- 其他文件（配置、进度等）内容不同 → 保留目标并计数；
- 恢复后索引从文件重建，**不需要原 PDF 也能检索已导出的正文**；回查原文仍需用 `hkb_book_import` 重新关联同一文件（`book_id` 由哈希派生，会命中原记录）。

包里有什么、没什么：

- **有**：`config/`（授权台账已剥离）、`catalog/`、`sources/`（元数据/目录/页映射/解析报告/派生正文/OCR）、`knowledge/`、`learning-state/`、`reports/`、`manifest.json`、`README_IMPORT.md`。
- **没有**：`indexes/`（派生数据，导入后重建）、`backups/`、`exports/`、授权记录。
- 导出会扫描凭据模式（`api_key`、`token`、`private key`、`sk-...`），命中即剔除并写进报告。

新设备恢复：解压 → `hkb_init` 指向该目录 → `hkb_status` 核对数量 → 原书不在包内时用 `hkb_book_import` 重新关联（`book_id` 由文件哈希派生，会命中原记录，来源锚点不改写）。

## 七、明确没做的（阶段一）

- **UI 面板**：没有。用工具 + 生成的 Markdown 报告。
- **按书名/ISBN 一键重关联原书**：没有。恢复后需按路径重新导入。
- **嵌入式 GUI 面板**：没有。状态面板是生成的自包含 HTML；嵌入版需要客户端半 + 浏览器验收。
- **按学科分区生效的策略**：提案可以声明 scope，但目前生效策略是全局的。
- **批量重挂章节锚点**：只给候选，需逐条人工改。
- **自动续跑**：阶段一手动按批推进，避免无人值守烧 token。
- **非 Windows 平台 OCR**：不可用；迁移后只能复用已缓存的 OCR 文本。

## 八、排错

| 现象 | 原因 / 处理 |
|---|---|
| `NOT_INITIALIZED` | 先跑 `hkb_init`，或检查 `root` 是否指对 |
| `ROOT_UNWRITABLE` | 知识库根目录不可写。换目录，不要指望它悄悄写到别处 |
| 章节数=页数分块 | 没识别出结构。看 `chapter-map.json`，可手工修正后再读 |
| `snippet_missing` | 引文和正文对不上：可能页码/章节错位，或该页是 OCR 出来的 |
| 检索没有语义结果 | Ollama 没起或没有 `bge-m3`；全文检索仍然可用（结果里会写 `vector.available=false`） |
| OCR 报 `OCR_UNAVAILABLE` | 非 Windows，或缺少 `zh-Hans-CN`/`en-US` 语言包 |
| 面板能打开，但数字全是 `—`、按钮没反应 | 面板内联脚本编译失败（通常是一次改 HTML 时漏了转义）。跑 `node scripts/run-tests.mjs --only panel-ui-check`，它会编译服务端返回的整段脚本并指出语法错误 |
| 改了面板代码但页面没变 | 面板随宿主进程加载；ESM 不会热更新，重启 DSH 后才生效 |

### 8.0 自检

```powershell
node scripts/run-tests.mjs                 # 全量，54 个测试文件
node scripts/run-tests.mjs --only self-check,panel-ui-check,panel-api-check,ocr-job-check
```

`panel-ui-check` 会像浏览器一样编译面板脚本（挡住“整页静默失效”）；`panel-api-check` 覆盖 OCR 任务的启动、暂停、取消与终态；`ocr-job-check` 覆盖重启恢复与取消竞态。最近一次自检结论与修复记录见 `reports/self-check-2026-11-28-module-audit.md`。

## 8.1 实测验收结果（2026-11-26 专项修复后）

> 本节已按当前实现重写；旧文「迁移包只能导出不能导入」「L/M/N/O/Q 未实现」等说法已失效。

**自动化测试：21 套、321 项断言全部通过**（其中真实云端模型 7 项、真实 bge-m3 嵌入 1 项；其余为模拟/确定性断言），另有 58 个模块导入检查与 1 次真实 OCR 的 `unlockDpi` 工件检查。逐项命令与环境见 [全量测试报告](reports/special-fix-test-report.md)，缺陷对照见 [验收表](reports/special-fix-acceptance.md)。

| 能力 | 当前行为 | 证据 |
|---|---|---|
| 根目录 | 唯一解析 + 绑定；工具根目录不一致返回 `ROOT_MISMATCH` | [root 报告](reports/root-cause-report.md) |
| 自动学习 | 后台任务（job_id）、超时/取消/崩溃恢复、剩余配额续跑、指纹幂等 | [任务报告](reports/auto-learn-jobs-report.md)、`test/job-check.mjs` |
| 嵌入模型 | 权威探测（tag/digest/维度/真实向量）、状态机、profile 指纹隔离 | [嵌入报告](reports/embedding-profile-report.md) |
| 检索 | 单一融合实现（weighted/RRF）、权重可配、可选 Reranker、无材料报缺口 | [基准报告](reports/retrieval-benchmark-report.md) |
| 密钥 | Windows DPAPI 存储；知识库只留 `has_key`；导出结构化拦截 | [安全报告](reports/security-and-lock-report.md) |
| 多进程 | `.hkb-writer.lock`；第二个进程被拒；死进程安全恢复；异主机/PID 复用拒绝 | 同上 |
| 迁移 | 导出→无 Ollama 恢复：数据完整、全文可用、语义如实不可用；同指纹复用索引 | [迁移报告](reports/migration-no-ollama-report.md) |
| SQLite/JSON | 同一操作两后端结果一致 | `test/index-parity-check.mjs` 8/8 |

**未执行（不标 PASS）**：DSH 账号 `ctx.llm` 工具级 E2E（独立进程无 humanities preset 上下文）；第二台真实设备迁移；真实 Reranker；整章真实 OCR 全流程。

**仍然存在的边界**：只支持 PDF 导入；扫描书结构识别不可靠；OCR 结果不能直接当引文；非 Windows 无 OCR；BGE-M3 仅用 dense 向量（无 sparse/multi-vector）。

## 8.2 专项修复新增的配置与运维入口

| 配置 / 文件 | 作用 |
|---|---|
| `panelPort`（默认 7860） | 面板端口；非法值回落并给 `warnings` |
| `ocr.unlockDpi`（默认 300） | 章节 OCR 渲染 DPI；72–600 |
| `retrieval.fusion` / `weights` / `rrfK` | 检索融合模式与权重（显式配置优先于策略） |
| `retrieval.minVectorSimilarity` / `minFtsMatches` | 证据门槛：无材料时如实报缺口 |
| `rerank.enabled/baseURL/model` | 可选二阶段重排；失败安全退回 |
| `%APPDATA%\humanities-kb\credentials\` | DPAPI 保护的云端密钥（不在知识库内） |
| `<知识库>/.hkb-writer.lock` | 跨进程写锁（含 pid/host/心跳） |
| `config/embedding-profile.json` | 嵌入模型身份与索引指纹 |
| `learning-state/jobs/*.json` | 后台学习任务与章节检查点 |
| `learning.provider` / `learning.model` | 部署级学习路由（空 = 跟随面板选择；见 0.9） |

迁移、schema 变更与回滚步骤见 [`docs/MIGRATION-AND-ROLLBACK.md`](docs/MIGRATION-AND-ROLLBACK.md)。

## 8.2 本机书库（E:\KnowledgeHub）实测到的版式问题

用 3 本真实书跑完后新增的注意事项：

1. **文字层编码错乱**：个别 PDF 把拉丁/俄文字母映射成汉字，空格映射成「摇」。例如马丁《当代叙事学》里
   `枣葬遭怎造葬`＝фабула、`泽赠怎扎澡藻贼`＝сюжет、`目摇摇录`＝目录。
   **模块不会自动改写这类文本**（改写会让「可能的错」变成「确定的错」）。这类书的关键术语必须回原书核对，概念卡里要写明该限制。
2. **中德/中英双语排版**：中文标题页 + 原文标题页会被自动合并成一个小节（标题保留两种语言），否则 52 页的书会切出 24 章。
3. **目录页会干扰结构识别**：出现「目摇摇录」这类标题时，说明 TOC 页被当成章节了——检查 `chapter-map.json` 再开始精读。
4. **超长章节会被切块**：单章跨度超过 40 页时按页均分并标记 low confidence；那是分块，不是原书章节。

## 九、全库整体观念（ACE V1.0）

在原有知识卡/HCE 之上新增一条**派生**流水线：全库清点 → 知识卡分批分析 → 单书档案 → 学科地图 → 跨学科综合 → 整体观念 → 版本化工作区。它不修改原始知识卡，不发布正式 HCE Theory/Lens/Framework。

五个工具（`humanities` preset 内可见）：

| 工具 | 作用 |
|---|---|
| `hce_synthesize_all` | 无需 locator，启动全库/增量综合，立即返回 `job_id` |
| `hce_rebuild_book_dossier` | 按历史 run 只修复一本超大型著作的书级档案：先只读预检，再复用历史批次做分段 + 递归合并 |
| `hce_synthesis_status` | list / get / pause / resume / cancel；重启后 running 标记 interrupted |
| `hce_synthesis_get` | overview / concept / discipline / book / search |
| `hce_synthesis_feedback` | suggest / apply / merge / archive / restore，保留版本历史 |

单书档案默认走一次模型调用；当**渲染后的 prompt** 超过 `dossier_max_input_chars`（默认 20,000 字符）时自动切换为分层档案：章节片段 → 章节组 → 卷 → 根合并，每个节点单独测量、单独持久化（`book-dossier-parts.jsonl`），可断点续跑。判定依据是实测 prompt 长度，不是卡片数量。

工作区位于 `<kb>/hce/corpus-synthesis/workspace/`（`current.json` + `versions/` + `feedback.jsonl`），运行报告位于 `<kb>/reports/hce/corpus-synthesis/runs/<run_id>/`。`hkb_ask` 会额外检索最多 3–5 条**主题相关**的整体观念（泛词过滤 + 标题/关键词加权 + 最低命中与主题阈值；不相关观念只进检索诊断，不进入回答上下文），并在回答中区分 `[E#]` 原文证据、`[C#]` 主张与 `[S#]` AI 工作性综合观念。

完整用法、边界与回滚见 [`docs/ace-usage.md`](docs/ace-usage.md)；实施记录为内部工程报告，未随仓库发布。

## 十、许可与来源

- 插件本体：MIT。
- `vendor/pdfjs/`：Mozilla `pdfjs-dist`（Apache-2.0），从本机已安装副本复制，来源与版本见 `vendor/pdfjs/PROVENANCE.md`。
- OCR / PDF 渲染：Windows 系统组件，不随本插件分发任何二进制。
