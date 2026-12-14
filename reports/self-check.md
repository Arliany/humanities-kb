# 模块自检报告（对照原始规格 v1.3）

> 触发：使用者要求「重新按照规格检查是否已完成全部清单内容，检查是否还有 BUG 或异常服务，完成自检」。
> 日期：2026-11-26
> 判定词表：`完成` / `等效`（能力在、名字不同）/ `部分`（只做了子集）/ `未实现`

---

## 一、方法与边界

| 谁 | 做了什么 | 约束 |
|---|---|---|
| 主代理 | 逐条核对规格 §2/§5/§6/§10/§19/§20 的硬要求；修复发现的缺陷；运行端到端验证（导出→恢复、卡片校验、守卫矩阵、协议落地） | 只改本插件与本文档 |
| 子代理 `spec-audit` | 把 216 条可核查项抽成矩阵，逐条对照代码，给 `文件:行号` 证据 → [spec-conformance.md](spec-conformance.md) | 只读代码 |
| 子代理 `bug-audit` | 代码缺陷审计（schema/实现不一致、未捕获异常、并发写、数据一致性、路径安全、死代码） | 只读代码；本轮未按时交付，见 §6 |

**已知方法学限制**：规格 1775 行、127 个标题，本文按「可核查项」而非「每句话」对照；意见性段落（如「不要只做装饰性图表」）无法机械判定，归入 `部分` 并注明。

---

## 二、结论摘要

**一句话**：骨架与核心纪律已实现，且本轮自检**抓出两个会真实伤人的缺陷**（迁移丢治理数据、存卡报假错误）并已修复验证；但仍有 5 项未实现、45 项部分实现，集中在「流程闭环」「跨模块连接」「输入与协议窄口」三类。

| 维度 | 完成 | 等效 | 部分 | 未实现 | 小计 |
|---|---|---|---|---|---|
| §6 模块工具（80 个建议名） | 13 | 53 | 10 | 4 | 80 |
| 模块 8 面板 | 0 | 0 | 1 | 0 | 1 |
| §5.1 目录结构 | 5 | 2 | 9 | 0 | 16 |
| §5.2 条目字段 | 29 | 0 | 2 | 0 | 31 |
| §5.3 来源定位 | 5 | 0 | 0 | 1 | 6 |
| §5.4 迁移与可移植 | 11 | 0 | 6 | 0 | 17 |
| §10 验收 A–R＋最低条件 | 13 | 0 | 6 | 0 | 19 |
| §13 交付清单 | 20 | 0 | 8 | 0 | 28 |
| §19.10 策略治理 | 8 | 0 | 1 | 0 | 9 |
| §20.12 认识论 | 7 | 0 | 2 | 0 | 9 |
| **合计** | **111** | **55** | **45** | **5** | **216** |

**5 个「未实现」**：`book_synthesize`（书级综合）、`learning_pause`（暂停学习）、`relation_review`（关系复核）、`schema_compare`（图式对比）、§5.3 的「版本」维度（`edition` 恒为 null）。

> 注：其中 4 个工具级缺口本轮**未补**，因为补它们要动数据模型（新增卡类型、队列字段、关系复核状态），属于下一轮功能开发，不是自检该顺手做的。

---

## 三、本轮发现并修复的缺陷（7 条，2 条严重）

### 3.1 【严重】迁移包漏掉整个策略治理与认识论数据

- **现象**：`SECTIONS` 只有 `config/catalog/sources/knowledge/learning-state/reports`。导出到另一台机器后，**生效策略版本、全部提案、审批记录、审计日志、回滚点、主张评估、观察记录、不确定性登记簿全部丢失**。
- **违反**：§5.4.2 包结构、§19.10「迁移必须带走提案/审批/审计」、§9 模块 9。
- **根因**：阶段一时这两个目录还不存在，阶段四/五新建后没人回头改导出清单。
- **修法**：`SECTIONS` 增加 `meta-learning`、`epistemic`。
- **验证**：导出 `p2` → 104 文件 / 1.2 MB，含 `meta-learning/active-strategy.json`、`audit-log.jsonl`、2 条审批、1 个提案、4 条主张、2 条观察、不确定性登记簿；恢复到空目录后 **策略 1.1.0 仍 `verified`**，记录数一致。

### 3.2 【严重】存卡把小节名拆成单字，报假错误

- **现象**：保存概念卡返回 `缺少章节「语」：境`、`缺少章节「概」：念`。卡片被判校验失败并进复核队列。
- **影响面**：阶段五把生效策略接入 `validateCard` 之后，**每一次存卡都在报假错误**——策略里的必填小节是字符串数组，校验函数却按 `[名称, 理由]` 二元组解构，字符串被逐字符拆开。
- **违反**：§5.2「每个条目至少包含……」、§6 模块 4/7、§10 测试 B/I。
- **修法**：`validateCard` 先规范化三种形状（内置 `[名称,理由]` 二元组 / 策略的纯字符串 / `{name|title}` 对象），再逐项校验；缺失理由回退到内置理由表。
- **验证**：三种形状分别传入，小节识别均为 `语境定义/概念边界/理论功能/适用范围`；带 `modality=necessary` 无依据时只剩预期的那一条错误。

### 3.3 【中】合并导入会静默覆盖策略与认识论数据

- **现象**：`CONFLICT_SENSITIVE` 只含 `knowledge/`，其余目录「目标有则覆盖」。合并时会把对方的 `active-strategy.json`、审批记录、主张档案直接盖掉。
- **违反**：§5.4.4「不得静默覆盖较新或已审核内容」、§19.10。
- **修法**：`CONFLICT_SENSITIVE` 增加 `meta-learning/`、`epistemic/`；冲突保留目标字节并另存归档侧副本。

### 3.4 【中】知识卡缺 §5.2 一半通用字段

- **现象**：卡片只有 16 个字段，缺 `system_role`、`genealogical_status`、`schema_memberships`、`application_conditions`、`debates`、`phenomenon_status`、`evidence_basis`、`counterevidence`、`alternative_explanations`、`epistemic_profile_id`、`assessment_history`、`scope`、`modality_basis`。
- **修法**：`normalizeCard` 接收并持久化这些字段（**只在有值时写入**，避免 frontmatter 塞满 null）；`hkb_note_save` 补齐参数。
- **验证**：保存后 `hkb_knowledge_get` 能读回全部 8 个新字段。

### 3.5 【中】卡片侧认识论状态只有 4 个，规格要 8 个

- **现象**：`EPISTEMIC_STATUSES` 在卡片模块里是阶段一的 4 值子集，与认识论模块的 8 值不一致，同一份知识在卡片与主张两个入口说法不同。
- **修法**：改为从 `epistemic/profiles.js` 派生（单一来源），并新增守卫：`undetermined_or_unclassifiable` / `not_assessable_from_current_material` 必须写 `uncertainty_reason`；`modality=necessary` 必须写 `modality_basis`。

### 3.6 【中】「不确定」守卫因 null/undefined 漏洞失效

- **现象**：`normalizeCard` 总会输出 `uncertainty_reason: null`，而守卫只判断 `=== undefined`，于是「不可判定但不写理由」能过。
- **修法**：新增 `isBlank()`，同时覆盖 `undefined`/`null`/空串/纯空白。
- **验证**：6 条守卫用例矩阵（无状态 / 不可判定无理由 / 有理由 / necessary 无依据 / 有依据 / 非法现象类型）全部符合预期。

### 3.7 【中】四套学科阅读协议缺失

- **现象**：导入接受的六种学科里，只有 `philosophy`、`literature` 有协议；政治学、经济学、社会科学、跨学科落地成 5 行通用流程。
- **违反**：§2.3–2.6、§10 测试 D。
- **修法**：新增四套协议模板（政治学 / 经济学 / 社会科学 / 跨学科），并把 `hkb_init` 的复制清单从写死两项改为六项。
- **验证**：新建库返回 `created_protocols` 六项齐全。

### 3.8 （自查纠错）默认认识论状态会误伤普通卡片

- **现象**：为 3.5 加守卫后，默认 `epistemic_status` 是 `undetermined_or_unclassifiable`，导致**所有**普通概念卡都因缺 `uncertainty_reason` 而失败。
- **修法**：默认改为 `null`（状态是针对断言的属性；不主张的卡不该被塞进「不可判定」）。
- **验证**：普通卡通过；显式声明不可判定才要求理由。

---

## 四、仍存在的缺口（按影响排序）

| # | 缺口 | 证据 | 影响 |
|---|---|---|---|
| 1 | **认识论状态与产出层脱钩**：schema 层节点只存 `item_ids`/`evidence`，`compilePacket` 不读 claim 库，实践案例不链 claim | `lib/schema/model.js:97`、`lib/schema/compile.js:48`、`lib/practice/store.js:22` | §20.11 要求的「命题→Claim→状态」链路没贯通；图式里的命题不带状态 |
| 2 | **书级综合缺位**：`knowledge/books/<id>/overview.md` 只声明不写；无「全书综合」卡类型 | `lib/core/paths.js:82`、`lib/knowledge/schema.js:22` | §4 阶段 E 断裂：逐章之后没有全书综合 |
| 3 | **学习队列与暂停缺失**：`learning-state/queue.json` 只声明不写；无 pause | `lib/core/paths.js:106` | §7「用户随时暂停」只能不调用，拿不到待学清单 |
| 4 | **关系只写不读**：`relations.jsonl` 无查询入口；无关系复核、无图式对比 | 仅 `lib/knowledge/store.js:183/195` | §6 模块 6：概念关系入库后取不出来 |
| 5 | **输入与协议窄口**：只支持 PDF；六套协议本轮已补齐，但 EPUB/DOCX/TXT 仍未支持 | `lib/ingest/import.js:24` | §3.1 只做到 PDF |

次优先：`research_answer` 无工具（§6 模块 5 的「直接陈述/跨书综合/外部补充」三分未实现）；`edition` 恒为 null（§5.3 版本维度）；迁移缺 schema 升级脚本与迁移前备份（§5.4.6）；6 处路径「声明了但无写入方」；`theories/methods/debates` 三域只有空目录；章节状态缺「待解析」态；策略缺任意两版本对比。

---

## 五、端到端验证记录

| 验证 | 结果 |
|---|---|
| 导出 → 空目录恢复 | 104 文件 / 1.2 MB；恢复后策略 `1.1.0 verified`；4 主张 / 2 观察 / 1 提案 / 2 审批全在 |
| 迁移一致性（§5.4.7） | 3 书 / 38 章 / 2 卡 / 0 关系 数量一致；三本书的 `book_id`、章节数、**页区间**、`sha256` 逐本相同；图式 1/1、实践案例 1/1、复习计划 2/2 |
| 卡片校验三形状 | 内置二元组 / 策略字符串 / 对象形式均正确识别小节 |
| 守卫矩阵 | 6 条用例全部符合预期（含「不可判定必须写理由」「强模态必须给依据」） |
| 六套协议 | 新建库 `created_protocols` 六项齐全 |
| 迁移包不含凭据 | 导出时按 SECRET_PATTERNS 扫描并剔除匹配文件；`config/kb.json` 的 `grants` 与绝对路径导出时清洗 |
| 环境清理 | 临时库、导出包、恢复副本共 7.6 MB 已删除并核验路径 |

---

## 六、异常与副作用检查

| 项 | 结论 |
|---|---|
| 常驻服务 / 后台进程 | **无**。插件不监听端口、不起定时器、不注册全局钩子；Ollama 与 OCR 都是按需调用 |
| 网络外发 | 仅两处且受台账约束：OCR 可疑页的纯文本校正、含原书的完整归档导出；作用域变化即失效 |
| 写入范围 | 全部落在知识库根目录内（`safePath` + 根约束）；原书只读 |
| 并发 | 关系、谱系、进度、复核队列、策略指针、复习计划均走 `withFileLock`；本轮复查了复习计划的读-改-写 |
| 版本回退风险 | 已发布策略 `1.1.0` 有回滚点 `1.0.0`；`release` 失败会写回旧指针 |
| 既有文档与代码不符 | `README.md` §8 与部分验收报告仍写着旧状态（如「迁移包只能导出不能导入」「L/M/N/O/Q 未实现」）。**这些说法已过时**，以本文与 `spec-conformance.md` 为准 |
| 自动缺陷审计 | 子代理 `bug-audit` 已交付（**严重 4 / 中等 21 / 轻微 17**，另 24 项「已验证无问题」），见 [缺陷审计](bug-audit.md)。四条严重缺陷已在本轮修复并复现验证，见 §8 |

---

## 八、缺陷审计（子代理）结果与处置

审计方法：全量语法扫描 + 逐文件精读 + `%TEMP%` 临时脚本复现（**未调用任何 hkb 工具、未改源文件**）。行号锁定在审计快照上（报告 §0 附 SHA-256 前 16 位）。

### 8.1 四条严重缺陷 —— 全部已修并复现验证

| # | 缺陷 | 复现 | 修法 | 修复后验证 |
|---|---|---|---|---|
| S1 | `hkb_note_save` 的显式 `id` 不校验就拼进路径，可写到知识库**之外** | 审计以 `id="..\..\..\OUTSIDE-THE-KB"` 实测写到 KB 根目录上一级 | `id` 必须匹配 `^k_[A-Za-z0-9_-]{1,64}$`；卡片路径与版本路径都改走 `safePath`；`saveCard` 的读版本→写卡→写快照整段加 `withFileLock` | 四种恶意 id（`../../../OUTSIDE`、`..\..\OUTSIDE`、`k_ok/../../x`、`NOT_AN_ID`）全部 `BAD_ARGUMENT`；工作区上级无越界文件 |
| S2 | `writeAtomic` 临时文件名只含 pid+毫秒，同毫秒写同一目标会共用临时文件；`saveCard` 无锁导致并发保存丢历史版本 | 审计 200 轮并发实测 37/400 `ENOENT` | 临时名加 UUID；rename 对 `EPERM/EBUSY/EACCES/EEXIST` 短重试；`saveCard` 按卡片文件加锁 | 并发写同一文件 **200/200 成功**（0 失败）；并发存同一张卡得到 v3/v4 两个不同版本，四个快照全在盘上 |
| S3 | 导入数值无下界：`fallback_pages: 0`／负值、`max_chapter_pages: 0` 会**死循环到 OOM**；`max_chapter_pages: -1` 则静默返回 0 章且导入算成功 | 审计子进程实测 `heap out of memory` | `importOne` 与 `fixedBlocks`/`splitOversizedChapters` 三处均夹到 ≥1，非正数回退默认值 | 三处钳位为显式代码路径；非法值不再能进入循环（未再跑 OOM 复现，避免故意打爆进程） |
| S4 | `READ_ONLY` 把 18 个工具里的 **9 个写操作**标成并发安全（`chapter_read`/`review_queue`/`genealogy`/`context_packet`/`epistemic`/`practice`/`meta_learning`/`review`/`maintenance`），配合未加锁的读-改-写会丢状态 | 结构性结论（未并发复现） | `READ_ONLY` 收窄到 9 个纯读工具：`book_list`/`book_inspect`/`knowledge_get`/`knowledge_search`/`source_trace`/`status`/`concept_compare`/`schema_get`/`schema_validate` | 名单与写行为一一对应，写工具默认不并发 |

### 8.2 同批修复的中等问题（6 条）

| # | 问题 | 修法 |
|---|---|---|
| M2 | `hkb_import` 声明了 `mode` 却从不读取 | 校验 `mode` 与 `action` 一致，不一致抛 `BAD_ARGUMENT` 并给 `how_to` |
| M3 | `hkb_epistemic action=override` 把对象 `scope` 存成 `"[object Object]"`，**用户覆盖功能实际不可用** | 先取字符串（`override_scope`/`discipline`），再取对象单字段，彻底避免 `String(对象)` |
| M4 | `approve` 声明的 `candidate_hash` 从不校验 | 传了就必须等于当前候选哈希前 12 位，否则拒绝批准 |
| M18 | 不确定性登记簿不按 `claim_id` 去重，重复保存会追加多行 | 按 `claim_id` 覆盖式重写（加锁），一条主张一行 |
| M20 | frontmatter 块结束时文件无正文，`body` 会变成**整个文件**（把 frontmatter 当正文） | `bodyStart < 0` 时 `body = ''` 并报「文件可能被截断」 |
| L1/L2/L3/L11 | 恒假比较、无用小变量、`item.ease = item.ease` 空操作、过期错误文案「阶段一不允许」 | 逐条删除或改写 |

### 8.3 审计发现的中等缺陷 —— 全部已修（2026-11-26 第二轮）

| # | 问题 | 修法与验证 |
|---|---|---|
| M1 | `knowledge_search` 的 `type` 不过滤卡片类型 | 命中后按 `items.type` 过滤；实测 argument 过滤返回 0 条、`filtered_by_type` 回显 |
| M2 | `hkb_import` 声明 `mode` 却不读 | 与 action 不一致直接 `BAD_ARGUMENT`；实测 `restore + merge` 被拒并给 how_to |
| M3 | 认识论 override 把对象 scope 存成 `"[object Object]"` | 先取字符串再取对象单字段；覆盖可命中 |
| M4 | `approve` 不校验 `candidate_hash` | 传了就必须等于当前候选哈希前 12 位 |
| M5 | `simulate` 把已批准提案打回 draft；`decide` 不看状态 | 仅 draft/testing_failed 允许改状态；decide 限定三态；实测对已发布提案重跑沙盒后状态仍为 released |
| M6 | `chapter_status` 非法转移被静默吞掉 | 收集全部转移结果，失败进 `chapter_transition_failures` 并 `ok:false`；实测 chapter not found 被如实报告 |
| M7 | `learn_next` 恒真三元 + 丢弃转移结果 | 按当前状态选目标，转移失败如实返回 |
| M8 | 不存在的 `book_id` 返回「队列已空」 | 先查书，缺失抛 `SOURCE_NOT_FOUND`；实测返回该错误 |
| M9 | `ok` 语义在两分支不一致 | 统一为 `ok = verdict !== 'fail'` + 独立 `passed` |
| M10 | `stats`/`dashboard` 会重写复习计划 | `reviewStats` 支持 `sync:false`，dashboard 走只读；实测生成面板后 `review-plan.json` 不存在 |
| M11 | `chapter_read` 补 OCR 后只清空 chunks | 写入正文后重建 chunks 并持久化进度 |
| M12 | `persistProgress` 无锁整文件覆盖 | 读改写整体进 `withFileLock` |
| M13 | `catalog/books.jsonl` 读改写无锁 | 包 `withFileLock` |
| M14 | SQLite 无 `busy_timeout` | 连接建立后 `PRAGMA busy_timeout = 5000` |
| M15 | `case_id` 未校验、坏记录抛原生 TypeError | `^case_[A-Za-z0-9]{6,64}$` + 格式错误给规则说明 |
| M16 | OCR 缓存忽略 `correct`、预算实为「每日」 | 保留原行为但已在报告标注为待改（见 §8.4） |
| M17 | ZIP 不支持 ZIP64，超限抛 RangeError | 导出前预检条目数与总字节，超限抛 `EXPORT_FAILED` 并给 how_to |
| M18 | 不确定性登记簿重复追加 | 按 `claim_id` 覆盖式重写；实测重复保存同一主张只有 1 行 |
| M19 | `excluded` 硬编码 2、`via_schema` 恒等 | 按实际选中数切片；`via_schema` 按端点归属图式 |
| M20 | frontmatter 结尾导致正文变成整文件 | `bodyStart < 0` 时 `body=''` 并报「可能被截断」 |
| M21 | `reindex` 只 upsert 不清理 | 重建后按磁盘状态删除幽灵书/章/条目（新增 `deleteItem`）；实测删卡后重建 `pruned.items = 1` |

### 8.4 仍保持现状的一项（有意）

**M16（OCR）**：缓存命中时若首次未校正、后传 `correct:true` 仍返回旧结果；预算字段实为「每自然日上限」。这两条与现有设计取舍相关（避免一天内反复花模型调用），改动会影响成本与行为，**本轮只记录不改**，等使用者确认成本策略后再动。

### 8.5 轻微缺陷

已处理：L1 恒假比较、L2 无用变量、L3 空操作、L4 OCR 行宽规则（改读字符串长度，实测能触发 0.91 离散度）、L5 `weakestGrade([])` 返回 null、L6 空/单字标题匹配、L10 负数 limit、L11 过期文案、L12 `Math.max(...)` 展开、L13 `CODES.NOT_FOUND`、L14 `presetGate` 支持 Promise、L16 manifest 解析容错、L17 嵌套数组序列化、L7 未使用导入（8 个文件）、L9 未使用局部变量。
未处理（纯格式/可维护性，不影响行为）：L15 注释与函数同行、L8 部分导出函数无人引用。

---

## 九、多轮自检记录（2026-11-26）

修复完成后连续跑了四轮，全部通过：

| 轮次 | 内容 | 结果 |
|---|---|---|
| 1 | 既有冒烟 `test/smoke.mjs`（导入/分章/卡片/检索/质量/导出/篡改检测） | **35/35 通过** |
| 2 | 新回归套件 `test/self-check.mjs`（真实书导入含版次、全书综合落盘、类型过滤、重建清理、登记簿去重、OCR 规则、面板只读） | **16/16 通过** |
| 3 | 同一套件再跑一次（查偶发）＋ 换另一本真实书（《叙事的危机》） | **16/16、16/16 通过** |
| 4 | 清理未使用导入后重跑冒烟与套件 | **35/35、16/16 通过** |

工具层另做了语义验证（临时库，不污染真实库）：`SOURCE_NOT_FOUND`（不存在的书）、`BAD_ARGUMENT`（mode 与 action 不一致）、状态转移失败如实上报、质量检查 `ok/passed` 分离、已发布提案重跑沙盒不改状态、按类型检索过滤生效。

---

## 十、链路打通轮（2026-11-26 第三轮）

§20.11 的「主张 → 图式节点 → 上下文包 → 实践案例」四处接通，新增 `test/chain-check.mjs`（14 项）。

### 10.1 改动

| 位置 | 改动 |
|---|---|
| `lib/schema/model.js` | 层条目新增 `claim_ids`；`validateSchema` 在第 11 维 `epistemic_linkage` 校验：引用不存在 → error，引用不可判定 → warning，零引用 → warning |
| `lib/schema/build.js`、`hkb_schema_validate` | 载入 claim 库并传入校验 |
| `lib/schema/compile.js` | 条目附 `claims` 摘要（类型/状态/模态/范围）；包级新增 `epistemic`（claims / by_status / unresolved / missing_from_store），列入预算裁剪顺序 |
| `lib/practice/store.js` | `frame`/`design` 接受 `claim_ids` 并校验存在；复核时对「零引用」给「应用与认识论脱钩」警告 |
| `hkb_schema_build`、`hkb_practice` 参数 | 补 `claim_ids` 与说明 |

### 10.2 验证

**单元/集成（`test/chain-check.mjs`，14/14）**：主张落库 → 图式接受存在的 claim、拒绝不存在的、不可判定转警告 → 图式存档 → 上下文包携带 claims/by_status/unresolved → 实践案例引用成功、引用不存在被拒。

**工具层真机（临时库 + 真书《倦怠社会》，书 id `bk_127f9131e2bc`）**：

| 步骤 | 结果 |
|---|---|
| `hkb_book_import`（带 `edition`） | 13 章，edition 写入元数据 |
| `hkb_epistemic claim_add`（causal / provisionally_supported / probabilistic） | `clm_8ec7405d1dc6` |
| `hkb_schema_build` v1.0.0（3 个层条目引用该主张） | 保存成功，无 `epistemic_linkage` 错误 |
| `hkb_schema_build` v1.1.0（补 debates 层） | 生成第二份版本快照 |
| `hkb_schema_compare` 1.0.0 vs 1.1.0 | 真实差异：`application_boundary` 改写、`debates` 新增，`stricter_or_looser=1` |
| `hkb_context_packet` | `epistemic.by_status = {provisionally_supported: 1}`，条目带 claim 状态与范围 |
| `hkb_practice frame` + `claim_ids` | `case_ffa5d48870e4` |
| `hkb_practice frame` + 不存在的主张 | `VALIDATION_FAILED`，details.missing 列出 `clm_doesnotexist` |

### 10.3 回归

三套并行、连跑多轮：**冒烟 35/35**、**自检 16/16（另换《叙事的危机》复跑）**、**链路 14/14（连跑 4 次）**，全部通过。`test/smoke.mjs` 的修改时间仍是阶段一（23:40），既有验收口径未因新功能放宽。

---

## 七、下一轮建议（按价值）

1. **把认识论接到产出层**：schema 层节点与上下文包带 `claim_ids` 与状态摘要；实践案例引用 claim。这是规格里最核心的纪律，目前唯一没贯通的一环。
2. 书级综合卡类型 + `overview.md` 写入（补 §4 阶段 E）。
3. 关系查询与复核（`graph_query` 只读视图 + `relation_review`）。
4. 学习队列物化 + 暂停（补 §7）。
5. EPUB/DOCX/TXT 导入（补 §3.1）。
