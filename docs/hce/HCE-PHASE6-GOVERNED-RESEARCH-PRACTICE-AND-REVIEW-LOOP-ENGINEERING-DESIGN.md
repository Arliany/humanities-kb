# HCE Phase 6 工程设计与开发任务书

## Governed Research Execution · Practice Transfer · Evidence-based Review & Learning Loop

**任务性质：** HCE 后续阶段建议性工程任务书  
**状态：** 先做设计与接口预检；Phase 6 正式实现必须以 Phase 5 的 Gap 决策、Focus 变更和 Snapshot 契约稳定为前提。  
**定位说明：** 当前 HCE Phase 1–5 文档明确了 Phase 5 的 PCD / Research Gap / 用户审批后 Focus 变更，但没有定义完整的 HCE Phase 6 规格。本任务书将其定义为“受治理的研究—实践迁移—复核—知识更新闭环”，属于在现有 `practice`、`review`、`focus`、`epistemic` 和 `meta` 模块基础上的阶段建议，不应被误认为仓库中已有的 Phase 6 详细设计。

---

## 0. 与现有项目阶段编号的关系

`docs/DELIVERY-MANUAL.md` 的全插件路线图把“阶段五”定义为通用学习策略治理，把“阶段六”定义为复习计划、迁移维护和状态面板；HCE 子项目路线又把 Phase 5 定义为 PCD 和 Focus 变更。因此存在**全插件阶段编号与 HCE 阶段编号重叠**。

本任务书明确采用 **HCE Phase 6** 命名，范围仅为 HCE 研究闭环。不得重复开发现有 `lib/meta/strategy.js` 通用策略治理或重造 `lib/review/plan.js` 复习计划。实现前应在项目路线图中标记 `Plugin Track` 和 `HCE Track`，避免同名阶段被 Agent 混为一个开发范围。

---

## 1. 核心目标

Phase 6 把“研究缺口被批准、学习焦点被调整”继续连接到真实的学习和验证活动，并把实践结果/反例/复核结果重新带回知识库：

1. 依据已批准的 Research Gap 和当前 Focus/Snapshot，提出有限范围的研究执行任务；
2. 在实践迁移中强制区分理论、案例、语境、价值判断和验证方法；
3. 记录观察结果、失败、反例、伦理问题与适用边界；
4. 将结果转成可追溯的 Epistemic Observation / Claim / Evidence 候选，而不是直接改写知识真值；
5. 将知识卡和 HCE 对象连接到复习计划，支持长期回访；
6. 根据新证据提出理论、Lens、Framework、Gap 或 Focus 的复核建议；
7. 所有知识发布、撤回、替换和 Focus 变化保留用户审批和版本历史。

## 2. 现有模块复用边界

### 2.1 实践迁移

复用 `lib/practice/store.js` 已有五阶段：

`frame → fit → design → log → review`

现有工作流已经要求研究问题、现象、机制假设、规范性问题、场景/用户目标、至少两个理论候选（含替代解释）、理论选择理由、错配/不适用分析、概念图/机制图、方法、假设、伦理和验证；之后记录观察结果、反例、反馈和伦理备注。

Phase 6 的工作是把它连接到 HCE Research Gap、批准的 Learning Focus、Theory/Lens/Framework、Evidence 和 Review Plan，而不是另建 Practice Case Store。

### 2.2 间隔复习

复用 `lib/review/plan.js`：`syncPlan`、`dueItems`、`gradeItem`、`reviewStats`。目前模块以知识卡为主。Phase 6 可新增一个 HCE 引用适配层，但不得复制一套与现有 `review-plan.json` 竞争的间隔计划系统。

对于 HCE Concept / Relation / Theory / Lens / Framework / Gap 等对象，必须先设计稳定的 review item identity 与 source version 策略：

- HCE 对象本身仍由 HCE Store 管理；
- 复习计划保存的是“待复核引用 + 版本/哈希 + 复习状态”，不是对象全文副本；
- 对象变更后，旧复习记录必须指向历史版本，最新版本生成新的复核项或进入 `version_changed` 状态；
- 不可把学习者记忆评分 `again/hard/good/easy` 解释为理论为真/为假。

### 2.3 认识论层

复用现有 Epistemic Observation / Claim / Evidence 体系。实践结果首先是观察记录和证据候选，不得直接覆盖既有 Claim，也不得因为单一成功案例就确认理论。

### 2.4 Focus 与 Snapshot

复用 HCE Focus 三层优先级和不可变 Snapshot。已经启动的任务必须继续使用原 Snapshot；Focus 更新只影响之后的新任务。

### 2.5 治理

复用 `lib/meta/strategy.js` 的通用提案/审批/发布/回滚能力（如确实需要策略层变更），不要把普通研究观察误当作程序策略发布，也不要由 Phase 6 自行修改全局学习策略。

---

## 3. 端到端闭环

建议流程：

1. **Research Selection**：选择一个已批准 Research Gap；无 Gap 时必须允许用户手动指定研究问题，不得为了运行流程而自动制造 Gap。
2. **Task Snapshot**：解析 long_term / book / task Focus，生成不可变 Learning Snapshot，记录 Focus 版本、来源 Gap 版本、范围和排除项。
3. **Research Plan**：列出材料、理论候选、替代解释、方法、验证目标、Evidence 需求和风险；用户确认任务计划。
4. **Practice Fit**：确认理论与实际场景是否适配，明确哪些条件不同、哪些概念不能机械套用。
5. **Practice Design**：设计小范围、可撤回、可观察、伦理可接受的实践/案例分析；记录先验假设与反证条件。
6. **Log Observations**：记录实际结果、反例、异常、未观察到的内容、数据限制和伦理问题。
7. **Epistemic Adjudication**：将原始结果转成 Observation / Evidence / Claim 候选；由验证规则与用户审阅决定是否进入正式知识层。
8. **Theory/Lens/Framework Review**：若新证据影响适用范围或关键主张，创建修订候选或争议记录，不原地覆盖已发布对象。
9. **Spaced Review**：对关联知识卡和 HCE 引用生成/更新复核项。
10. **PCD Feedback**：把新确认的反例、方法限制、未决问题重新送回 Phase 5 作为新 Gap 线索；仍需 Phase 5 的 Gap 用户审批。
11. **Close & Audit**：关闭本轮研究任务，保存结论边界、未解决问题、下一步建议、用户决定和全部版本链接。

---

## 4. 研究执行对象与状态

优先以现有 Practice Case、HCE Gap、Learning Snapshot、Epistemic Observation/Claim、Review Plan 组合表达状态。若确需新增 `research_execution` 运行对象，应只作为流程/审计记录，不能变成第二套知识事实数据库。

建议执行记录包含：

- execution_id / idempotency_key；
- approved_gap_ref + version/hash（可为空，但需用户手动问题来源）；
- focus_snapshot_ref + hash；
- practice_case_id；
- source_scope / included_books / included_chapters / source_versions；
- plan_version / plan approval；
- related theory/lens/framework refs + versions；
- expected observations / falsification conditions；
- Evidence/Observation candidates；
- review outcomes；
- candidate updates and user decisions；
- status / checkpoints / audit events。

建议状态：

`draft → plan_review → approved_to_execute → executing → awaiting_adjudication → review_pending → closed`

终止或旁路状态：`cancelled`、`blocked`、`failed`、`superseded`。模型无权把任务直接置为 `approved_to_execute` 或将其结论置为 `closed`。

---

## 5. 实践迁移的学科防误用规则

实践迁移不等于把理论直接贴到现实案例。每个案例必须保留：

- 理论原本解释的对象与原始语境；
- 当前案例的具体条件；
- 二者适配与不适配的差异；
- 至少一个竞争理论/替代解释；
- 研究者选择理论的理由；
- 关键机制是否有证据支持；
- 反例、否定条件与可能的反向因果；
- 方法限制、样本限制和伦理边界；
- 哪些结果属于规范性判断，而非经验事实。

必须沿用 `lib/practice/store.js` 现有 `MECHANICAL_MISUSE` 规则；如新增规则，应由学科协议驱动并经过版本化审核。禁止引入“所有理论都可直接套用”的通用迁移模板。

---

## 6. 观察、Evidence 与理论更新的严格区分

### 6.1 原始观察

记录发生了什么、由谁观察、何时、在哪个场景、使用什么方法、原始材料在哪里。分开标记 `not_observed`、`not_recorded`、`not_applicable` 和 `negative_result`；不能把“没有记录”写成“没有发生”。

### 6.2 Claim 形成

从观察形成 Claim 时必须注明：

- Claim 类型、论证结构和限定范围；
- 支持与反对 Evidence；
- 推论步骤；
- 观察和解释之间的差距；
- 不确定性和可反驳条件；
- 是否存在竞争解释。

### 6.3 理论 / Lens / Framework 变更

新 Evidence 不自动改写 Theory/Lens/Framework。系统只能提出：

- `scope_restriction`（收窄适用范围）；
- `claim_revision`（修订主张）；
- `new_counterexample`（新增反例）；
- `lens_limit_update`（更新盲点/局限）；
- `framework_disagreement_update`（保留新增分歧）；
- `supersede_candidate` / `withdraw_candidate`。

每项变更必须显示对比 diff、证据来源、可能影响对象及回滚方式，并等待用户批准后发布。

---

## 7. HCE Review Adapter 设计

建议新增 `lib/hce/review-adapter/`，适配现有卡片复习系统。

### 7.1 Review Item 身份

使用不可变组合键：

`review_ref_type + review_ref_id + object_version + content_hash`

避免只用对象 ID，使旧版本与新版本的复习记录混淆。

### 7.2 复习策略

- 对知识卡：继续使用原有 `review/plan.js`。
- 对 HCE 概念/理论/Lens/Framework/Gap：只添加引用型条目，不复制全文。
- 复习优先级可考虑：学习目标相关性、最近变更、近期出现反例、长期未复核、用户手动标记。
- 学习者熟悉度与知识有效性是两套状态，不得混合。
- `again/hard/good/easy` 只能更新复习间隔和个人回忆表现，不能改变 Claim epistemic status、Theory validation 或 Framework publish 状态。

### 7.3 到期复核任务

复核页面要显示：当前版本、来源摘要、关键 Claim、反证、适用范围、上次复核记录。用户可以选择：记忆复习等级、来源重新核对、概念重新解释、需要补充 Evidence、提出反例、要求理论复核。不同动作不能共用一个模糊的“评分”字段。

---

## 8. PCD 回流与知识演化

Practice/Review 产生的新问题可以进入 Phase 5 候选线索：

- 新反例 → `counterexample_gap`；
- 原机制无法解释 → `explanatory_gap`；
- 两理论出现实质冲突 → `theory_conflict`；
- 证据覆盖不足 → `evidence_gap`；
- 实践迁移失败 → `knowledge_transfer_gap` 或方法限制。

但 Phase 6 只能生成“Gap 候选事件”，正式 Research Gap 创建、审批和 Focus 变更仍由 Phase 5 处理。Phase 6 不得绕过 Phase 5 的用户决定状态机。

---

## 9. UI / 可观测性要求

必须让非程序使用者看清：

- 当前研究问题和批准状态；
- 当前任务使用的 Focus Snapshot（含版本）；
- 使用了哪些理论、Lens、Framework、材料范围；
- 当前阶段、checkpoint、模型调用、失败原因；
- 实践设计和伦理确认状态；
- 新增 Observation/Claim/Evidence 候选；
- 哪些知识对象需要复核；
- 哪些修改待用户审批；
- 是否存在过期来源、未解决反例或范围冲突。

面板只能显示已保存的状态；读取仪表盘不得触发写入、Focus 修改、复习计划同步或新模型调用。

---

## 10. 模块架构建议

新增模块可按以下分工组织：

- `lib/hce/phase6/constants.js`：状态、事件、错误码、限制；
- `execution-orchestrator.js`：研究执行流程；
- `plan-builder.js`：研究计划候选；
- `practice-adapter.js`：复用 Practice Case 五阶段工作流；
- `observation-adjudicator.js`：观察与 Claim 候选审查；
- `epistemic-feedback.js`：生成 Observation / Evidence / Claim 候选；
- `object-review.js`：Theory/Lens/Framework/Gap 复核候选；
- `review-adapter.js`：HCE 引用接入 `lib/review/plan.js`；
- `pcd-feedback.js`：向 Phase 5 写入候选线索；
- `run-store.js`：执行状态、快照、审计、checkpoint；
- `validator.js`：证据、版本、生命周期、权限校验；
- `prompts/`：plan、fit、adjudicate、review-object。

所有模块必须复用已有 HCE object store、epistemic store、Focus API、Practice Store、Review Plan、Lock 和路径安全工具。

---

## 11. 安全、隐私与副作用控制

- Phase 6 默认只在 sandbox / selected scope 运行，不批量分析用户全部知识库。
- 用户确认研究计划后才能执行需要模型调用或创建实践设计的阶段。
- 真实世界的行动建议须显式标记风险、适用条件和伦理限制；不允许 Agent 自主执行现实世界行为。
- 禁止把研究案例中的个人敏感信息无必要写入普通知识卡或共享报告。
- 不得自动发布、覆盖、删除 HCE 对象或改变 Focus。
- 所有写入使用锁、幂等键、版本历史、审计事件；关键变更支持撤回/回滚。
- 被撤回、过期、越界的 Gap / Lens / Theory 不得继续作为有效研究依据。

---

## 12. 测试与验收

### 12.1 自动化测试

1. 运行任务 Snapshot 与执行中 Focus 变更隔离；旧 Job Snapshot 不变。
2. 未批准 Gap 阻断正式研究任务启动（用户明确手动研究问题可例外并标记来源）。
3. 未确认计划不能进入 `approved_to_execute`。
4. Practice Fit 没有替代理论、适用范围或伦理约束时阻断设计。
5. Practice Design 必须包含可观察指标、反证条件和方法边界。
6. `not_recorded` 不等于 `negative_result`。
7. 新结果先进入 Observation/Evidence 候选，不自动更改 Claim/Theory/Lens/Framework。
8. 更新候选必须保留旧版本和 diff。
9. HCE Review Item 区分对象版本和 content hash。
10. 复习等级不改变 epistemic status。
11. 复核发现可以创建 PCD 候选，但不能直接批准 Gap/Focus。
12. 崩溃恢复不重复提交 Observation、Claim、Review Event 或 Focus 版本。
13. UI 读取无写入副作用。

### 12.2 人工基准

至少 20 个研究执行/实践迁移案例，至少两名领域审阅者检查理论适配、替代理论、机制证据、反证边界、伦理与结果解释。不得用“模型生成后模型自我评价”代替审阅。

### 12.3 核心硬门槛

- 未经用户确认启动正式研究计划：0。
- 无反证条件的实践设计：0。
- 把无记录解释为不存在：0。
- 自动修改已发布 Theory/Lens/Framework/Focus：0。
- 将复习评分当成知识真实性判断：0。
- 绕过 Phase 5 创建或批准正式 Research Gap：0。
- UI 读操作产生副作用：0。

---

## 13. 实施顺序与阶段门禁

### Phase 6.0 — Contract & Preflight

复核 Phase 5 状态机、Gap 决策、Focus 版本、Snapshot、Practice Case、Epistemic 和 Review API。Phase 5 未通过验收时，只能设计，不得启用端到端运行。

### Phase 6.1 — Research Execution Snapshot

连接批准 Gap、Focus Snapshot、来源版本与研究计划；先只读，验证范围和版本一致。

### Phase 6.2 — Practice Workflow Integration

将 HCE 引用和理论候选接入现有 Practice 五阶段；不重写 Practice Store。

### Phase 6.3 — Evidence/Observation Feedback

把实践日志转换成 Observation/Evidence/Claim 候选并进行认识论审查；不自动发布。

### Phase 6.4 — HCE Review Adapter

接入复习计划；保证对象版本、复习记录、熟悉度和有效性完全分离。

### Phase 6.5 — PCD Feedback & Object Review

反馈新反例和问题到 Phase 5 候选队列；提供理论/Lens/Framework 复核差异与审批操作。

### Phase 6.6 — Panel / Recovery / Acceptance

完成状态面板、恢复测试、人工评测、Windows/Harness 真机验收和迁移/回滚测试。

---

## 14. 最终交付物

- [ ] Phase 6 preflight 与 Phase 5 合同兼容报告。
- [ ] HCE Research Execution 与 Snapshot 流程图。
- [ ] Practice 五阶段集成报告。
- [ ] Observation/Evidence/Claim 候选处理协议。
- [ ] HCE Review Adapter schema 与版本策略。
- [ ] PCD 回流与对象复核流程图。
- [ ] 自动化、故障注入、人工基准原始结果。
- [ ] UI 状态/权限/副作用验收报告。
- [ ] Windows / Node >=22.19 / DeepSeek Harness 实际运行记录。
- [ ] 迁移、兼容、审计与回滚说明。

## 15. 给 DeepSeek Harness Agent 的执行指令

当前只允许 Phase 6.0 设计与只读预检。Phase 5 的 Gap/Focus 合同尚未通过验收前，不得实现或运行正式的闭环研究任务。开发时只扩展现有模块，不创建平行 Practice、Review、Focus、Evidence 或 Research Gap 数据库。不要将复习等级等同于知识真实性；不要自动修改知识对象或用户长期目标。每一阶段必须先定义失败测试，再实现并提交可复跑的测试原始 JSON、变更清单、风险分析和回滚步骤。
