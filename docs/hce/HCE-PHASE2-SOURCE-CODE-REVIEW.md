# HCE Phase 2 源码审阅报告

> 审阅对象：`humanities-kb-源码全量导出.md`  
> 插件：`humanities-kb 0.1.0`  
> 审阅范围：Phase 1 HCE 数据模型、Phase 2 RCA 实现、相关适配器与测试  
> 审阅日期：2026-11-29  
> 审阅性质：静态源码审阅；未在本审阅环境中复原完整工作树并运行 Node 测试，也未访问 `humanities-kb-live`。

---

## 1. 总体结论

### 1.1 结论摘要

**Phase 2 的总体模块划分和核心安全思路是合理的，但当前源码不宜直接视为已经完成生产级质量验收。建议定为：核心实现有条件通过；修复本报告中的 P1 项后，再允许 ETSD 对真实 HCE 关系进行结构发现。**

Phase 2 的优点：

1. RCA 采用 `scope → evidence context → candidate extraction → normalization → validation → explicit commit` 的分层流程，模型输出不会直接落盘。
2. 候选关系只能引用上下文提供的 `snippet_key`，来源定位由插件回查，模型不能自行编造页码和锚点。
3. 原文明确陈述、文本语境推断、跨来源综合和探索性假设区分保存，并映射到既有认识论 Claim，不另造 Claim 枚举。
4. RCA 有独立 Run、checkpoint、取消、超时、失败报告和恢复机制，不直接改变章节/OCR/学习任务状态机。
5. 提交前重新验证关系与来源版本；默认 dry-run，正式写入需要显式选择。
6. 现有测试覆盖关系方向、对称关系、多元关系、因果门禁、来源变化、反证、重复提交、取消和恢复等关键情形。

### 1.2 尚不能证明的事情

源码导出收录了 240 个文件，并为导出文件提供 SHA-256 元数据；但本次静态审阅没有将全部源码复原到独立工作树，因此没有重新执行导出校验器，也没有执行 `npm test` 或所有 `node test/*.mjs`。报告中已有的测试代码只能证明测试设计覆盖了哪些场景，不能替代本次环境中的真实运行记录。

此外，RCA 的 30 个 benchmark case 是人工编写的候选输入，用于测试规范化器、校验器及自动发布门禁；它不是模型从原文抽取关系的准确率测试。因此，不能把该 benchmark 的正确率解释为 LLM 关系抽取准确率。

---

## 2. 已确认的良好设计

### 2.1 证据上下文与模型输出隔离

`lib/hce/rca/context-builder.js` 将搜索命中用于决定优先读取顺序，再从知识卡、章节或 Claim 的权威存储中重新读取材料；每个片段生成稳定 `snippet_key`，后续候选只能引用这些 key。该设计显著降低模型捏造来源定位的风险。

### 2.2 关系生成与关系写入分离

`proposeHceRelations()` 是 dry-run；`runRca()` 只有在显式设置 `dry_run: false` 时才提交；`commitHceRelationCandidates()` 会再次读取候选并执行验证。该“提议—复核—提交”结构适合后续 ETSD 沿用。

### 2.3 认识论 Claim 复用

`claim-linker.js` 复用现有 `CLAIM_TYPES`、`EPISTEMIC_STATUSES`、`SPEAKER_STATUSES`、`validateClaim()` 与 `saveClaim()`。它明确区分作者陈述与 Agent 推论，且将置信度解释为模型把握程度，而不是事实真实性。

### 2.4 不把关系相似度当成证据

`relation-normalizer.js` 拒绝 `similarity_score`、`vector_score`、`retrieval_score` 作为关系依据，也禁止泛化关系类型和将思想谱系关系错误写入 HCE Relation。

### 2.5 运行记录独立于认知对象

RCA Run 使用独立报告目录和 append-only checkpoint/candidate/validation 日志。运行报告损坏不会被当作空知识对象，符合将执行审计与正式认知内容分离的原则。

---

## 3. 必须修复的 P1 问题

### P1-01：`generation_mode` 当前没有实际生效

**涉及文件：**

- `lib/hce/rca/scope.js`
- `lib/hce/rca/context-builder.js`

**源码表现：**

`resolveRcaScope()` 接受 `within_scope`、`within_book`、`within_chapter` 三种模式，并把模式返回；但源码中没有把模式转换成不同的材料选择规则。`buildRcaContext()` 仍只按已解析的 refs 和 query 构建上下文，没有根据 `generation_mode` 限制实际来源。

**风险：**

调用者以为 `within_book` 或 `within_chapter` 已经收窄检索范围，实际运行却可能沿用相同的检索行为。模式参数成为“看起来有效、实际上不约束”的接口。

**修复要求：**

1. 定义三种模式的严格语义：
   - `within_scope`：只在显式授权的所有范围内运行；
   - `within_book`：只允许指定的一本书及其所属章节/知识卡；如果范围解析出多本书，应拒绝或要求显式转换为 `within_scope` 并开启跨书授权；
   - `within_chapter`：仅允许指定章节及明确关联到该章节的材料，不得自动扩展到同书其他章节。
2. 在上下文构建和反证检索两处同时执行限制，而不是只在 prompt 中说明。
3. 将最终实际纳入的 book/chapter/card IDs 写入 Run coverage，供审计。
4. 增加针对三种模式的“同一查询、不同允许范围、结果集合不同”的测试。

**验收条件：** 三种模式不仅被接受/拒绝，而且会产生可验证的来源集合差异。

### P1-02：授权 query 检索可能绕过跨书综合限制

**涉及文件：**

- `lib/hce/rca/scope.js`
- `lib/hce/rca/context-builder.js`
- `lib/hce/rca/counterevidence.js`

**源码表现：**

`resolveRcaScope()` 在 `query_authorized=true` 时允许没有显式 locator 的查询范围；但 `addSearchSnippets()` 将 query 直接交给 `searchKnowledge()`，结果没有按 `resolved.scope.books` 或明确授权的 book IDs 过滤。反证检索也对索引执行查询，没有复用 RCA 的书籍范围过滤器。

**风险：**

默认策略 `allow_cross_book_synthesis=false` 不能保证 query-only 搜索结果只来自一本书。可能发生“用户只授权一本文献范围，但检索返回其他书籍结果”的情况。它会影响跨来源推断的来源边界和结果可解释性。

**修复要求：**

1. 将 `allow_cross_book` 从配置标志升级为实际的检索约束。
2. 每条 search hit 都必须解析到 book lineage；无法确定来源书籍的 hit 不得进入 synthesis context。
3. 若跨书未授权，过滤掉所有不在已授权 book set 内的 hit；若来源书籍无法识别，记录 `scope_unresolved` 并排除。
4. `counterevidence` 检索使用同一个 scope filter；反证检索若有意扩大到全库，必须作为单独的显式策略，并将其标记为“全库挑战检索”，不能混入原范围证据。
5. 增加 query-only、book+query、多个来源书籍、无来源 lineage 四类测试。

**验收条件：** 在 `allow_cross_book=false` 时，无论 query 检索或反证检索，实际命中的来源都不得越过授权书籍范围。

### P1-03：book-only scope 可以通过，但没有加载该书材料

**涉及文件：**

- `lib/hce/rca/scope.js`
- `lib/hce/rca/context-builder.js`

**源码表现：**

`resolveRcaScope()` 的 locator count 包含 `book_ids`，因此只提供 `book_ids` 可以通过 scope 检查；但 `buildRcaContext()` 的材料装载循环处理 concept/card/claim/chapter/schema/lens refs，没有根据 `book_ids` 展开书籍章节或知识卡。

**风险：**

任务表面上成功解析了书籍范围，实际给模型的 snippets 却可能为空，或者只含全库 concept 列表。该行为会让“按整本书生成关系”成为一个空上下文任务。

**修复要求：**

1. book-only scope 必须通过书籍目录/章节映射获得明确的章节集合。
2. 必须遵守 `max_sources`、`max_context_chars` 和分页/分批预算；禁止将整本书正文一次性塞入 prompt。
3. 书籍范围过大时，返回可操作的 `SCOPE_TOO_LARGE` 或分批计划，不得静默截断。
4. 每批都应记录章节覆盖率、遗漏章节和续跑游标。

**验收条件：** 仅传 `book_ids` 的测试必须能在 bounded batch 内拿到该书正文片段，且不能出现其他书籍的片段。

### P1-04：Phase 1 的 Structure / Mechanism 校验不足以直接承载 ETSD 结果

**涉及文件：** `lib/hce/validate.js` 与 `lib/hce/model.js`。

已确认以下具体缺口：

1. `validateStructure()` 校验 `component_refs`，但没有完整校验 `ordered_stages` 内的 `relation_refs`、`participant_refs`、`claim_id`、`evidence_refs`。
2. `validateStructure()` 没有检查 `alternative_structure_refs` 是否可解析，也没有核验 `participant_roles` 中的 ref。
3. `validateMechanism()` 会检查 stage 是否“有 claim、relation 或 evidence 之一”，但 `stage.claim_id` 本身没有被 resolve；`stage.evidence_refs` 也没有交给 `validateEvidenceRefs()`。存在“非空就算链接、但实际链接无效”的可能。
4. Structure 的 pattern-specific 校验目前主要检查类型、stage 数量和组件数量，尚未验证 branching、convergence、feedback_loop、multi_level、network、contradictory_structure 的拓扑不变量。

**修复要求：**

Phase 3 必须增加 ETSD 专项 validator；同时对通用 HCE validator 作向后兼容的最小补强。所有引用都要进行类型和存在性校验。不要仅凭数组非空就认为结构完整。

**验收条件：** 对每种 pattern type 都有正向、缺字段、错类型、悬空引用、错误拓扑的测试；机制 stage 的 Claim / Relation / Evidence 必须分别验证。

---

## 4. P2 风险与质量改进

### P2-01：Structure ID 的身份粒度偏粗

`structureId()` 当前主要以 `structural_question + pattern_type` 生成 ID。相同研究问题、相同模式，但组件关系完全不同的两个结构，可能得到同一个对象 ID。Phase 3 会生成大量候选结构，因此必须在进入 ETSD 前定义结构身份策略。

**建议：** 支持显式 `structure_key`，其稳定输入至少包含：pattern type、规范化 component relation refs、关键 participant refs、scope key、lens/theoretical context key。证据版本变化不应自动改变结构身份；组件成员、范围或理论视角发生实质变化时，应能区分为不同结构或有原因地 revise。

### P2-02：Mechanism 必须使用确定性的 `mechanism_key`

`mechanismId()` 已支持 `mechanism_key`，但未提供时会退化为 explanandum + mechanism_type。不同机制解释同一现象时可能冲突。ETSD 生成 Mechanism 必须始终提供稳定 `mechanism_key`。

### P2-03：reciprocal group 的底层校验不够强

RCA 的 `pairReciprocalCandidates()` 会要求两条反向候选、证据独立、Claim 独立；但通用 `validateReciprocalGroup()` 只检查数量、directionality 与 object_id 唯一性，没有再次确认 A→B 与 B→A 的端点确为反向配对。

**建议：** ETSD 识别反馈环时必须自行验证实际拓扑和每条边的独立证据，不能仅凭相同 `reciprocal_group_id` 判断为反馈环。通用函数也应补强为严格反向端点校验。

### P2-04：现有概念端点列表范围过宽

`buildRcaContext()` 将最近更新的若干概念作为 endpoints，候选归一化阶段主要检查引用是否存在，没有要求每个 endpoint 必须来自明确范围或可追溯的已授权关联。

**风险：** 模型可能把范围外的已存在概念带入关系候选。对于 ETSD，类似问题会导致图结构跨出请求范围。

**建议：** RCA context 暴露 `eligible_endpoint_refs` 并在 normalizer 和 validator 双重检查；ETSD 只接受已被 scope 明确授权、或由 scoped relations 明确连接进来的节点。

### P2-05：全库 `listHceObjects()` 读取没有分页/预算

`buildRcaContext()` 会读取概念和关系对象列表；`listHceObjects()` 当前逐目录读取全部对象。知识库增大后可能带来 I/O、内存和响应时间增长。

**建议：** Phase 3 图构建使用按类型、生命周期、scope、更新时间和数量上限过滤的读取接口；不得直接扫描整个 HCE 存储目录后在内存中无限构图。

### P2-06：提交阶段的反证查询上下文较弱

提交时 `minimalRcaContext()` 仅用 ref IDs 作为 endpoint labels，没有重建原始的概念标签与上下文片段。这样提交阶段重跑的 counterevidence 查询质量可能低于初次 dry-run 检验。

**建议：** 从保存的 Run 快照恢复 endpoint labels 和范围元数据，或在 commit 时重建 bounded context；不能只用内部 ID 构造反证查询。

### P2-07：30-case benchmark 不是模型质量基准

`benchmark-cases.mjs` 文件头明确说明 gold case 测量的是 normalization/validation pipeline，不测量 LLM extraction quality。

**建议：** Phase 3 前补充一个小型人工标注真实文本集，至少测量：

- Relation extraction precision / recall；
- direction accuracy；
- relation type macro-F1；
- evidence locator precision；
- unsupported relation rate；
- cross-scope leakage rate；
- human adjudication overturn rate。

未达到人工标注门槛的候选只能 dry-run / under_review。

---

## 5. Phase 2 的阶段边界评价

现有源码遵循了 Phase 2 原定边界：不自动生成 Structure Model 或 Integrative Framework，不自动产生正式 Research Gap，不替换旧知识卡关系、Genealogy、Linguistics 或十层 Schema 的权威数据。

这一边界应当继续保留：

- **Phase 2 / RCA：** 负责局部 Relation 对象及其 Claim、Evidence、Mechanism Explanation、Conditions、Counterevidence。
- **Phase 3 / ETSD：** 负责把已验证的 Relation 组织成更高阶的 Pattern、Structure 和必要的 Mechanism 模型。
- **Phase 4：** 负责认知视角体系的扩展与跨学科框架综合，不应在 Phase 3 偷渡完整 Framework 自动生成。
- **Phase 5：** 负责 PCD 主动研究缺口及用户审批后的学习方向变更。

---

## 6. Phase 3 开工前阻断清单

以下项目必须在 ETSD 对真实知识库运行前完成：

- [ ] 修复 `generation_mode` 实际约束失效。
- [ ] 修复 query search 和 counterevidence 的跨书范围过滤。
- [ ] 修复 book-only scope 的材料装载。
- [ ] 给 Structure / Mechanism 子级引用增加完整校验。
- [ ] 确立并测试 `structure_key` / `mechanism_key` 身份规则。
- [ ] reciprocal feedback group 做反向端点与独立证据二次校验。
- [ ] 为 ETSD 定义范围受限、分页、有数量上限的图数据读取接口。
- [ ] 完成导出校验与 Phase 1 / Phase 2 / 插件全量回归。
- [ ] 测试 root 使用临时目录，不接触 `humanities-kb-live`。

---

## 7. 审阅范围与限制

本报告依据的是源码导出中的实际文本，不是对当前 Harness 机器工作树的直接访问。它没有执行代码、检查运行时环境变量、验证模型服务行为，也没有读取 `humanities-kb-live` 内部知识卡。因此：

- 本报告可以指出源码逻辑缺口和测试设计缺口；
- 不能声称已复现所有运行时故障；
- 不能推断真实知识库中已有多少重复关系、无效关系或跨书污染；
- Phase 3 的验收必须以 Harness 本机实际执行报告和临时 root 测试结果为准。

