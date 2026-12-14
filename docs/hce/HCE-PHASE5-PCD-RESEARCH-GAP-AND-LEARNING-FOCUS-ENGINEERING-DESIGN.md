# HCE Phase 5 工程设计与开发任务书

## Proactive Cognitive Development (PCD) · Research Gap Governance · User-approved Learning Focus Evolution

**任务性质：** HCE 后续阶段工程任务书  
**状态：** 可开始设计与隔离预检；正式消费 Phase 4 产物须通过 Phase 4 放行门槛。  
**核心边界：** 本阶段提出、解释、排序和治理研究缺口；只有用户明确批准后，才可提出并执行学习侧重档案的变更。模型没有替用户决定研究方向的权限。

---

## 0. 项目定位与不可逾越的原则

### 0.1 目标

Phase 5 将知识库从“等待用户提问的知识存储/分析系统”，推进为“能够依据已学习、已验证的知识发现值得继续研究的问题，并向用户提出可审查研究计划”的系统。

PCD 不等于让模型自由生成研究题目。一个正式 Research Gap 必须回答：

1. 缺口是什么，属于何种缺口；
2. 它由哪些已存在的知识、Claim、Evidence、Relation、Structure、Theory、Lens 或 Framework 暴露；
3. 为什么这不是检索遗漏、材料范围不足或模型误读；
4. 它为何值得研究，可能影响哪些解释；
5. 还缺什么证据、方法或学科视角；
6. 用户可选择批准、拒绝、暂缓或保留探索状态。

### 0.2 绝对原则

- **模型提出，用户决定。** Agent 不得自动批准 Research Gap。
- **Gap 批准与 Focus 变更是两次不同决定。** 用户批准研究缺口，不代表同意修改长期研究目标。
- **禁止自动修改长期、书籍、任务 Learning Focus。** 所有 Focus 创建/修改必须经过用户单独审阅批准。
- **认识论状态不可被方向规划改写。** 不能因为某主题被列为高优先级，就提高 Claim 可信度或把假设变成事实。
- **来源先于新颖性。** 不允许只凭模型“感觉有空白”创建 Research Gap。
- **不得把资料缺失伪装成理论缺口。** 必须区分真实反证/概念分歧、当前语料未覆盖、检索失败、来源不可用和研究空白。
- **不创建平行数据存储。** 复用现有 HCE `research_gap`、`learning_focus`、`learning_snapshot`、对象 store、Focus API、Epistemic Claim/Evidence。
- **所有变更可追踪、可撤销、可解释。** 不允许静默覆盖用户原有目标。

### 0.3 Phase 4 上游硬门禁

本阶段可先执行：代码结构设计、schema/API 兼容性测试、只读预检、RCA/ETSD 来源读取。

只有 Phase 4 独立审阅报告中的 P1 修复门槛全部通过后，才能把 Phase 4 输出纳入正式 Gap 检测。上游对象最低要求：

- HCE 对象能够被引用解析；
- Evidence / Claim 可追溯到有效来源和 locator；
- Phase 4 Theory/Lens/Application/Bridge/Framework 的 validation 通过；
- 对需要 adversarial review 的对象，审查状态必须是严格通过；
- Framework 必须保留其开放问题、覆盖缺口、未决分歧与解释边界，不能只读取“综合结论”字段。

在门禁未通过期间，Phase 5 的 PCD 运行若仅消费 RCA / ETSD，可通过显式 `source_policy` 限制在已验证的对象类型和状态内；Phase 4 输入必须默认排除或仅作为 `unverified_context`，不得被用于形成正式 Gap 候选。

---

## 1. 现有数据模型和模块必须复用

### 1.1 Research Gap

复用 `lib/hce/model.js` 的 `research_gap` normalizer、`lib/hce/constants.js` 中的 `GAP_TYPES` / `PROPOSAL_STATUSES`、`lib/hce/validate.js` 的 `validateGap()`、`lib/hce/store.js` 的 HCE 对象存储。

允许的 Gap 类型：

- `conceptual_gap`
- `explanatory_gap`
- `evidence_gap`
- `theory_conflict`
- `counterexample_gap`
- `cross_disciplinary_opportunity`
- `methodological_gap`
- `knowledge_transfer_gap`

允许的提案状态：`detected`、`proposed`、`approved`、`rejected`、`deferred`、`exploratory`。

现有字段必须保留并正确使用：
`gap_type`、`description`、`detected_in_refs`、`why_it_matters`、`supporting_evidence_refs`、`candidate_questions`、`candidate_lens_refs`、`candidate_learning_focus`、`risk_and_uncertainty`、`proposal_status`、`user_decision`、`decision_reason`。

不允许另造 `pcd_gap.json`、`research_question.db` 等第二套权威存储。

### 1.2 Learning Focus

复用 `lib/hce/focus.js`：

- `createLearningFocusProfile(context, input)`
- `getLearningFocusProfile(root, focusId)`
- `listLearningFocusProfiles(root)`
- `reviseLearningFocusProfile(context, focusId, patch, changeReason)`
- `resolveLearningFocus(request)`
- 现有的 Learning Snapshot / Focus resolution。

保持三层焦点：`long_term`、`book`、`task`。保留 `parent_focus_refs`、`source_gap_refs`、`theoretical_lens_refs`、`epistemic_constraints`、`excluded_focus` 和版本历史。

### 1.3 复用原则

HCE Object Store 继续负责 Research Gap；Focus API 继续负责 Learning Focus；`learning_snapshot` 继续负责任务启动时的不可变意图快照。Phase 5 只新增 PCD 运行、建议、审查和审计编排，不另建事实层。

---

## 2. PCD 输入与研究缺口候选来源

### 2.1 可用来源

优先从以下已验证对象中提取候选线索：

1. HCE Relation / Claim / Evidence / Counterevidence；
2. ETSD Pattern / Structure / Mechanism 及其验证结果；
3. Theory 的 `internal_debates`、`external_criticisms`、`known_limits`、`scope_conditions`；
4. Lens Application 的 `unresolved_questions`、`excluded_or_unexplained_material` 和已识别盲点；
5. Comparative Lens Analysis 的 incompatibility、not-comparable、evidence gaps、interpretive disagreement；
6. Bridge 的 `additional_assumptions`、`non_equivalences`、证据要求；
7. Framework 的 `open_questions`、`coverage_gaps`、`unresolved_disagreements`、`explanatory_limits`、`competing_framework_refs`；
8. 用户主动提出但尚未形成正式研究任务的问题。

### 2.2 缺口来源分类必须区分

每个候选必须标注其观察来源，至少分为：

- `explicit_source_gap`：原始文献/作者明确指出；
- `cross_source_conflict`：多个来源存在可引用的矛盾或分歧；
- `scope_boundary`：某理论/结构的适用范围明确止于某处；
- `counterevidence`：反例或反证引出的问题；
- `method_limit`：研究方法或证据标准造成的限制；
- `coverage_unknown`：当前知识库没有足够材料，尚不能判断是真正研究缺口。

`coverage_unknown` 不能被直接升级为正式的理论缺口。它只能产生“需要补充材料/验证检索覆盖”的建议。

### 2.3 防止误把未检索到当成不存在

每次 PCD 运行必须保存：检索范围、纳入/排除来源、检索方法、已覆盖章节、未覆盖章节、版本快照、Evidence 数量和来源版本。对 `evidence_gap` 必须描述当前证据覆盖边界，不能声称“没有证据”而没有检索清单。

---

## 3. Research Gap 生成协议

### 3.1 双阶段生成

**Stage A — Candidate Mining：** 只提取线索与来源，不写正式结论。输出候选线索、原始引用、相关 Claim/Evidence、适用范围、冲突类型和未确定事项。

**Stage B — Gap Adjudication：** 对每个候选进行归类与审查，输出可供用户决策的 Gap 草案。不得自动变更 proposal_status 为 `approved`。

### 3.2 最低字段质量

每个 Gap 草案必须包含：

- 明确、可审查的 `description`；
- `gap_type`；
- `detected_in_refs`（至少一条真实、可解析的来源引用）；
- `supporting_evidence_refs`（有实质性主张时必须引用；对于“缺失证据”类型，则必须引用覆盖报告并说明缺失判断边界）；
- `why_it_matters`；
- 2 个或以上可研究的 `candidate_questions`，若只有一个则需解释原因；
- `risk_and_uncertainty`；
- `candidate_lens_refs`（如有，须验证类型与生命周期）；
- 可信度与不确定性说明；
- 建议后续需要哪些原始文献、学科方法或反例。

### 3.3 不允许的候选

以下情况不得成为正式 Gap：

- 仅因关键词未检索到；
- 仅因一位作者没有讨论某问题，便推断整个学科存在空白；
- 两个概念词面相似/不同，却无论证便断言冲突；
- 将模型推测、常识补全或未验证的 Framework 结论作为来源；
- 没有范围限定的宏大问题；
- 与已有 Research Gap 重复，且没有新增证据或范围变化。

---

## 4. 去重、身份与优先级

### 4.1 Gap Identity

新增稳定身份键 `gap_key`（若现有 schema 已有等效扩展字段则复用），身份至少考虑：

- gap_type；
- 核心问题/解释对象；
- 涉及学科与范围；
- 来源对象及来源版本；
- 适用时间或历史区间。

不能只按标题或一句话相似度去重。相同主题在不同时间段/对象/学科范围内可能是不同缺口；同一缺口也可能因表述变化而重复。

### 4.2 优先级不等于事实可信度

如需排序，使用可解释的候选优先级维度：

- 用户长期研究目标匹配度；
- 对核心解释结构的影响；
- 证据强度和可追溯程度；
- 是否存在关键反例或理论冲突；
- 是否可通过现有材料继续推进；
- 预期研究成本；
- 未确定因素与风险。

每一个排序结果必须展示分项理由。禁止把单一数字包装成客观“研究价值”；禁止以 priority 改写 epistemic confidence。

---

## 5. 用户审查和决策状态机

### 5.1 Gap 状态

建议生命周期：

`detected → proposed → (approved | rejected | deferred | exploratory)`

状态迁移必须由明确事件驱动，保存旧值、新值、用户决定、时间、理由和候选版本。模型可以建议状态，不能自行写入用户决定。

### 5.2 决策记录

用户批准必须至少写入：

- `approved: true`；
- decision actor / source；
- timestamp；
- `decision_reason`；
- 决定所对应的 Gap 版本/内容哈希；
- 用户确认的研究边界和排除项。

拒绝、暂缓也必须记录理由；不得直接删除提案。

### 5.3 再审与新证据

当新增 Evidence 使 Gap 失效或改变范围时，必须建立新版本或新候选，并显示与已批准版本的差异。禁止静默篡改已经批准的 Gap；需要撤回或 supersede 时，应保留历史决定。

---

## 6. Learning Focus 变更：双重审批门禁

### 6.1 两层独立审批

- **审批 A：** 用户决定是否把候选 Research Gap 作为正式研究问题（`proposal_status=approved`）。
- **审批 B：** 用户决定是否根据该 Gap 新建/修订某一个 Learning Focus Profile。

必须同时满足 A 和 B，才能执行对应 Focus 创建/修改。Gap 被批准但 Focus 未批准时，原有 Focus 完全不变。

### 6.2 Focus 变更提案

输出变更前后字段 diff，说明影响级别：

- 长期研究目标是否改变；
- 当前书籍范围是否改变；
- 任务目标是否改变；
- 是否新增或移除理论 Lens；
- 是否改变注意重点、研究问题、输出要求；
- 是否改变 epistemic_constraints 或 excluded_focus。

优先选择最小化的 Focus 变更。例如新 Gap 只影响某本书，不应要求用户修改 long_term profile。

### 6.3 不可自动执行事项

- 不得自动升级 long_term Focus；
- 不得从多个 Gap 自动拼成一个用户未确认的新使命；
- 不得删除用户现有关注重点；
- 不得移除 epistemic constraints；
- 不得自动选定唯一理论立场；
- 不得把 Lens 当成用户已认可的理论立场。

### 6.4 执行路径

1. 读取现有 Focus profiles 与当前 snapshot；
2. 生成 minimal patch；
3. 校验所有 `source_gap_refs` 指向已批准 Gap；
4. 展示字段 diff、影响范围与潜在冲突；
5. 等待用户单独审批；
6. 使用现有 `createLearningFocusProfile` 或 `reviseLearningFocusProfile`；
7. 写入变更理由与版本历史；
8. 后续 Job 必须生成新的 Learning Snapshot；已经运行的 Job 不得被新 Focus 回写。

---

## 7. 模块建议与 API

建议新增 `lib/hce/pcd/`，但不得建立第二套 Gap / Focus store。

建议模块：

- `constants.js`：协议版本、限制、状态码、来源类型；
- `scope.js`：来源和时间/书籍/章节范围解析；
- `source-collector.js`：从 HCE/RCA/ETSD/Phase4 合法对象收集候选线索；
- `gap-miner.js`：Candidate Mining；
- `gap-adjudicator.js`：Gap 分类与风险分析；
- `gap-identity.js` / `deduplicator.js`：身份和去重；
- `prioritizer.js`：透明优先级分项；
- `focus-proposal.js`：基于已批准 Gap 生成最小 Focus patch；
- `approval.js`：用户决策事件与状态迁移；
- `validator.js`：对象、来源、Evidence、审批和范围校验；
- `run-store.js`：运行记录、checkpoint、输入快照和决策审计；
- `orchestrator.js`：全流程编排；
- `prompts/`：mine-gap、adjudicate-gap、focus-change-proposal。

建议 API（具体命名可按现有模块风格调整）：

```js
proposeResearchGaps(context, request)
listResearchGapProposals(root, filters)
getResearchGapProposal(root, gapId)
decideResearchGap(context, gapId, decision)
proposeLearningFocusChange(context, request)
approveLearningFocusChange(context, proposalId, decision)
executeApprovedFocusChange(context, proposalId)
getPcdRun(root, runId)
resumePcdRun(context, runId)
cancelPcdRun(context, runId)
```

`decideResearchGap()` 只能由明确用户交互调用；模型工具上下文不得得到伪造 user-approval 参数。

---

## 8. 范围、安全与运行限制

- 明确书籍/章节/来源版本/对象类型/生命周期范围；默认不跨书，跨书必须显式授权。
- 所有模型返回的 refs、evidence refs、Gap ID、Lens refs 通过白名单核验。
- Evidence 通过标准化 source + version + locator 比对，不能只看模型给出的 ID 字符串。
- 对已删除、过期、版本变化的来源记录 stale 状态，不可继续当作当前证据。
- 为单次运行设置 max candidates、max Evidence、max model calls、max context chars、timeout 和 cancellation。
- 使用单写者/锁和原子写；审批决策与 Focus 变更需要幂等键。
- 失败、超时、解析错误不能产生已批准状态。
- PCD 默认 dry-run；不得 auto-publish 或自动改变 Focus。

---

## 9. 测试与基准

### 9.1 必须新增的单元/集成测试

1. 只检索不到材料但没有 coverage manifest：不得创建 evidence_gap。
2. 真实冲突 Claim + 独立 Evidence：可以提出 theory_conflict，并保留两端观点。
3. 相同 Gap 不因措辞改变重复创建。
4. 同主题但时间/范围不同可并存，且 ID 不冲突。
5. 未批准 Gap 不能成为已发布 Focus 的 source_gap_ref。
6. 已批准 Gap 但 Focus 审批未通过时，所有原 Focus 数据和版本保持不变。
7. Focus long_term / book / task 变更遵守分层和冲突解析规则。
8. 模型不能通过任何参数伪造 user_decision / approval。
9. 拒绝、暂缓、探索状态可恢复；重复批准请求幂等。
10. 新 Evidence 到来后旧 Gap 可被标记复核，不得静默重写历史。
11. Ref 伪造、版本过期、跨书越界均阻断。
12. 中途崩溃后恢复不重复写入候选、用户决定或 Focus 版本。

### 9.2 人工评测

至少 20 个真实文本/真实研究案例，包含概念缺口、理论冲突、反例缺口、方法限制和跨学科机会。至少两位审阅者独立标注 Gap 类型、来源是否足够、问题是否真实可研究、是否误判检索缺失、Focus 变更是否必要。报告分歧，不得用单模型自评代替。

### 9.3 核心硬门槛

- 自动批准 Gap：0。
- 未批准 Gap 引发 Focus 修改：0。
- 未批准 Focus patch 被执行：0。
- 伪造 Ref/Evidence 进入正式 Gap：0。
- 现有 Focus 被静默删除/覆盖：0。
- 版本历史/审批审计缺失：0。

---

## 10. 实施阶段

### Phase 5.0 — Preflight / Contract Verification

复核 Research Gap、Focus、Snapshot、Epistemic Claim/Evidence 的 schema、validator、store、版本历史；生成现有数据快照和兼容报告；不可写入真实用户库。

### Phase 5.1 — PCD Source Collector

只读收集已验证来源，输出带引用与范围的候选线索；测试跨书边界、来源版本和覆盖记录。

### Phase 5.2 — Gap Mining & Adjudication

生成 Gap 草案、分类、去重、不确定性和优先级理由；默认只保存在候选运行记录。

### Phase 5.3 — User Decision Workflow

完成 Gap 批准/拒绝/暂缓/探索操作与审计；确认模型不能模拟审批。

### Phase 5.4 — Focus Change Proposal

生成三层 Focus 的最小字段 diff；Gap 批准和 Focus 批准分别执行；接入现有 Focus API。

### Phase 5.5 — Integration & Acceptance

在用户沙盒库先运行；覆盖人工评测、回滚、幂等、恢复、版本变化、真实 Harness UI/Tool 操作；通过后再考虑开放对真实学习流程的默认接入。

---

## 11. Phase 5 验收交付物

- [ ] Phase 5 preflight / schema compatibility report。
- [ ] PCD source manifest 和 coverage manifest 示例。
- [ ] Research Gap candidate / approval 状态机图。
- [ ] Focus diff / double approval / version history 示例。
- [ ] 单元、集成、故障注入与回归原始 JSON。
- [ ] 真实文本人工评测结果与审阅者分歧报告。
- [ ] 变更影响、数据兼容、回滚说明。
- [ ] 目标 Node / Windows / DeepSeek Harness 环境验收记录。

## 12. 给 DeepSeek Harness Agent 的执行指令

先执行 Phase 5.0，并提交 preflight 与 schema/API 兼容报告。不得直接开始真实用户库写入。Phase 5.0 通过后，按 5.1→5.5 顺序开发；每一阶段先新增失败测试，再实现修复。Phase 4 的 P1 门禁尚未通过时，不得将 Phase 4 结果用于正式 PCD 决策。不得创建第二套 Research Gap 或 Learning Focus 数据存储，不得跳过 Gap 审批或 Focus 单独审批，不得自动发布，不得把模型置信度写成认识论事实。完成每一小阶段后输出变更文件清单、测试原始 JSON 和回滚点。
