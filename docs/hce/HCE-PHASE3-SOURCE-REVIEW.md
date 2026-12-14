# HCE Phase 3（ETSD）源码审阅报告

- 审阅日期：2026-11-29
- 审阅对象：`humanities-kb` 源码全量导出（287 个文件）与 `phase3-etsd-benchmark.zip`
- 审阅方式：源码导出完整性校验、静态源码审阅、隔离测试复跑、临时 root 定向复现
- 结论：**ETSD 核心实现已形成，但当前版本仍存在必须修复的范围控制、反馈独立性与模型复核门禁问题；不建议将 Phase 3 标记为无条件完成，也不建议在修复前对真实知识库提交 ETSD 对象。Phase 4 可启动设计与 Phase 4.0 预检，不应立即启动正式框架生成与写入。**

---

## 1. 执行摘要

### 1.1 已确认的正面结果

1. 源码导出记录 287 个文件。本次逐文件抽取 `HKB-SRC-BEGIN/END` 块并核对文件哈希：**287/287 提取成功，SHA-256 不匹配 0**。
2. 在当前隔离副本中独立复跑 13 个 ETSD 专项测试和 1 个 Phase 2 P1 修复测试：**14/14 测试套件通过，132/132 断言通过**。
   - ETSD：13 套，106 项断言；
   - Phase 2 P1：1 套，26 项断言。
3. Phase 3 已实现八类拓扑 detector、范围内图构建、Structure / Mechanism 候选、九层校验、独立 Run Store、显式提交、取消与恢复。
4. 正式对象仍使用 Phase 1 HCE envelope、现有 Store、Claim、Evidence 和版本系统；默认不自动发布。
5. Agent 报告明确承认：20 个 benchmark 是合成拓扑样例，不是 20 个真实文本的人工标注集；没有证明模型解释质量、真实理论发现准确率或 live 数据上的性能。

### 1.2 当前审阅结论

| 领域 | 审阅判断 | 是否可继续 |
|---|---|---|
| ETSD 模块完整性 | 核心模块和 API 已存在 | 可以继续完善 |
| 八类 detector 的基础拓扑测试 | 当前合成 fixture 通过 | 可以作为开发基线 |
| 关系图 scope 边界 | 存在可复现越界 | **阻断真实库使用** |
| Feedback 独立性 | 部分重叠证据会误判独立 | **阻断反馈机制认证** |
| 节点/上下文资源硬限制 | `max_nodes` 未在图构建中执行 | **阻断大规模运行** |
| LLM 解释与 adversarial review | 证据引用白名单和失败状态存在缺陷 | **阻断自动化复核结论** |
| 语义检测 | Network / Contradiction / Multi-level 尚需收紧 | 仅允许候选，不可作为理论结论 |
| 全量回归 | Agent 报告称通过；本次无法独立完整复现 | 需在受支持 Windows / Node 环境补验 |
| 真实文本人工 benchmark | 未完成 | Phase 3 学术质量验收未完成 |

---

## 2. 独立验证的范围与限制

### 2.1 源码完整性

导出文件元信息记载 287 个文本源码资产、约 3.12 MB。逐块提取后核对每个源块元数据中的 SHA-256，全部一致。这证明本次审阅针对的源码块与导出文件内声明的字节内容一致；**不证明导出文件与 Harness 当前运行工作树完全同步**，因为没有直接访问用户机器上的工作区。

### 2.2 ETSD 和 Phase 2 P1 定向复跑

执行范围：

- `hce-etsd-benchmark-check`
- `hce-etsd-conditional-multilevel-check`
- `hce-etsd-feedback-check`
- `hce-etsd-graph-check`
- `hce-etsd-idempotency-check`
- `hce-etsd-mechanism-validation-check`
- `hce-etsd-network-contradiction-check`
- `hce-etsd-pattern-check`
- `hce-etsd-performance-check`
- `hce-etsd-run-recovery-check`
- `hce-etsd-scope-check`
- `hce-etsd-structure-validation-check`
- `hce-etsd-version-check`
- `hce-phase2-p1-check`

本次实际运行环境：Node.js `v22.16.0`、`linux-x64`。上述 14 套均通过。独立运行 JSON 见 `etsd-independent-rerun.json`。

### 2.3 全量回归限制

Agent 报告声称插件全量回归 `89/89` 通过，但 ZIP 中没有包含其报告引用的 `phase3-etsd-regression-run.json` 原始结果文件，也没有包含 `phase3-preflight.md`、`phase3-change-impact.md`、`phase3-rollback.md` 和 `phase3-etsd-test-results.json`。

本次尝试在当前容器重跑全量测试时未能完成：执行在 OCR 测试阶段超出当前运行时限，并出现若干旧模块环境相关失败（如缺少 PowerShell / Windows 专用路径与临时 PDF）。此外，源码包 `package.json` 声明 Node.js `>=22.19.0`，当前容器只有 `v22.16.0`。因此：

- 不能据此否定 Agent 在 Windows / Node 22.19+ 下的 `89/89` 结果；
- 也不能将 Agent 报告的全量回归视为本次已独立验证；
- Phase 3 合并前必须在插件支持的 Windows / Node 22.19+ 环境重新执行并提交原始 JSON。

---

## 3. 必须修复的 P1 阻断问题

### P3-01：ETSD 对显式概念范围没有真正实施端点约束

**级别：P1 — 范围完整性 / 数据隔离**

涉及：

- `lib/hce/etsd/scope.js`
- `lib/hce/etsd/eligibility.js`
- `lib/hce/etsd/graph-builder.js`
- `lib/hce/rca/scope-filter.js`

问题：ETSD scope resolver 接受 `concept_refs` 作为显式 locator，但共享 scope filter 的主要约束是 `allowedBooks` / `chapterIds`。当任务只指定一个 concept 且没有解析出 `scope.books` 时，`allowsBook()` 对空 `allowedBooks` 返回允许；`checkRelationEligibility()` 也没有检查关系端点是否与本次指定的概念范围相交。因此，概念范围没有约束图端点。

**独立复现：** 在临时 root 中创建 A→B 和 C→D 两条关系，仅在 ETSD 请求中指定 concept A，`resolveEtsdScope()` 返回 `ok=true`，但 `buildEtsdGraph()` 同时将 A→B 与 C→D 加入图；C→D 与请求概念无关，仍被包含。该复现还设置 `max_nodes=1`，最终图返回 4 个 node，见 P3-03。

风险：Agent 请求分析某个概念时可能把同书其他概念关系一并扫描，令局部结构发现变成范围更大的库内分析；若后续 Phase 4 以此图综合理论，会进一步扩大错误范围。

修复要求：

1. 对不同 locator 定义明确的包含规则，而非仅依赖书籍 lineage：
   - concept scope：至少限制为涉及指定概念的关系；若要扩展邻域，必须显式声明 `neighborhood_depth` / `max_hops`，并记录扩展路径；
   - claim/card/schema scope：关系必须与指定 Claim / source / evidence / schema 具有可验证的引用交集，或通过可审计的 lineage 规则进入；
   - book/chapter scope：严格使用材料 lineage。
2. 对多来源对象，不得因为某一章节落在范围内就自动允许所有其他章节材料进入：`within_chapter` 必须逐 evidence/locator 过滤，或要求所有引用章节均在许可范围；不能只用 `some(overlap)`。
3. graph manifest 记录 locator scope、命中规则、扩展层数和被排除原因。
4. 新增负向测试：只选 A，C→D 必须排除；选章节 X，带有 X+Y 混合 evidence 的关系不得把 Y 的材料未经筛选带入上下文。

验收：概念/Claim/卡片/图式/书籍/章节各自的范围测试全部通过；越界关系数为 0。

### P3-02：Feedback 的独立性判定错误

**级别：P1 — 机制语义门禁**

涉及：`lib/hce/etsd/topology/common.js` 的 `isIndependent()`。

当前逻辑检查每一组 Claim/Evidence 是否相对每一组“至少有一个独有 ID”，而不是两组集合完全不重叠。因此，两条反馈边即使共享一个 Claim 和一份 Evidence，只要各自还拥有一个不同 ID，就可能被视为独立。

**独立复现：**

- 边 1 Claims：`{c1, shared}`；边 2 Claims：`{shared, c2}`；
- 边 1 Evidence：`{e1, shared_e}`；边 2 Evidence：`{shared_e, e2}`。

当前 `isIndependent()` 返回 `true`，但两个方向存在共有 Claim/Evidence，不能据此认定具有独立支撑。

修复要求：

1. Claim independence 至少要求参与反馈的各方向不存在重复的 Claim ID；
2. Evidence independence 应按规范化后的真实来源、版本、定位锚点计算，而不只是引用 ID；两个不同 evidence_ref_id 若实际指向同一文本片段，应视为同源；
3. 对“独立”采用保守定义：不能证明独立时返回 false / unknown，不得默认 true；
4. 为共享全部、完全独立、部分重叠 Claim、部分重叠 Evidence、不同 ID 同一 source+locator、同一 Claim 不同包装等情况增加测试。

验收：部分重叠用例必须无法取得 `feedback_interpretation_supported=true`；只有通过独立 Claim 和证据的双重校验，才可进入 supported-for-scope。

### P3-03：`max_nodes` 与模型上下文预算未真正限制实际对象

**级别：P1 — 资源与稳定性**

涉及：`lib/hce/etsd/scope.js`、`graph-builder.js`、`orchestrator.js`、`interpretation.js`。

问题：ETSD resolver 接收并保存 `max_nodes`，但 `buildEtsdGraph()` 只在 `max_relations` 上停止扫描，没有在新增节点时执行 `max_nodes` 限制。定向复现中，`max_nodes=1` 最终返回 4 个节点，且没有将图标记为 truncated。`max_context_chars` 虽存在于 Limits，但解释 prompt 将整段 pattern / edges 直接 JSON 序列化，没有按字符预算裁剪、分批或拒绝超限。

此外，图达到关系扫描上限时，即使正好已经到达最后一页，也可能按“达到 max_relations”直接设置 `truncated=true`；应区分“确实还有下一页”和“恰好读完”。

修复要求：

1. 在 graph builder 对新增 node、edge、hyperedge 和 evidence payload 实施独立硬上限；达到节点上限时不得继续无界增长；
2. n-ary hyperedge 参与者数量也必须计入 node budget；
3. 在 model call 前对实际序列化 prompt 计算字符/Token 近似预算，超限则切分或拒绝，并写入报告；
4. graph truncation 仅在数据确实被截断时标记；保存真实 `next_offset`；
5. 加入大量 n-ary 参与者、长 evidence、极长解释文本和精确达到最后一页的测试。

验收：任何运行返回的 `node_count <= max_nodes`、上下文 payload 不超过 configured cap；若不满足则显式失败或分批，不得静默超限。

### P3-04：Adversarial review 的失败状态可能被误当作已完成审查

**级别：P1 — 校验门禁失效**

涉及：`lib/hce/etsd/orchestrator.js`、`interpretation.js`、`validator.js`、`prompts/adversarial-review.md`。

已观察到的风险：

1. prompt 输出字段为 `counterexample_snippet_keys`，代码检查 `parsed.counterexample_refs`；
2. prompt 字段是 snippet key 字符串，但 `checkUsedRefs()` 预期 `{ref_type, ref_id}` 对象；
3. orchestrator 在 review 未通过时仍将 `{verdict:'unavailable'}` 写入 `extensions.etsd.adversarial_review`；
4. validator 只检查这个字段“是否存在”来决定 `adversarialChecked`，因此 unavailable 也可能被算作已执行审查；
5. orchestrator 降级 Lifecycle 只检查 `review.review.issues` 中 severity=error，忽略 `review.ok === false` / `review.errors`。

风险：模型输出格式错误、引用越界、超时或 reviewer 失败时，系统可能仍把对象视为“已审查”，从而抑制 `COUNTERMODEL_MISSING` 警告。

修复要求：

- 统一 prompt / parser / validator 的 schema；反例 snippet key 必须映射到本次授权 evidence whitelist；
- 审查状态必须采用显式枚举：`not_run / passed / passed_with_warnings / rejected / failed`；
- 只有 `passed` 才能满足“审查已完成”；failed / malformed / timeout 一律保留 `under_review` 并记录原因；
- 对抗性审查必须验证其反例引用在当前固定子图或授权材料内，而不是只验证 ref 形状；
- 新增 malformed JSON、缺失字段、字符串/对象类型不符、越界引用、超时、模型返回 reject / revise / warning 的测试。

验收：失败审查绝不被记录为通过；没有审查或审查失败的候选不能因为占位字段存在而解除 review gate。

### P3-05：解释器不允许模型引用有效 Evidence

**级别：P1 — 模型解释证据链不完整**

涉及：`lib/hce/etsd/interpretation.js`。

`allowedRefs()` 从 pattern edge 添加 relation refs、from/to concept refs、Claim refs，但没有添加 edge 的 `evidence_refs`。同一文件的 `interpret-pattern.md` 明确要求模型输出 `used_evidence_refs`。结果是合法证据引用无法进入允许列表，模型按提示词引用真实证据也可能被拒绝。

修复要求：

1. 建立规范化 `allowedEvidenceRefs`，明确支持 evidence_ref_id、来源 typed ref、source revision 与 locator 的组合；
2. prompt 发送精确的可引用 evidence 列表；
3. parser 校验模型使用的每条证据都来自允许列表，并把 evidence 引用映射回原始 HCE Evidence Ref；
4. 测试合法证据引用通过、越权证据拒绝、模型不能自造页码/anchor/version。

验收：一条结构解释可以逐条追溯到关系、Claim 和原始 Evidence；不允许“模型说用了证据”但实际没有关联可回查的证据对象。

---

## 4. 重要 P2：语义质量与完整性风险

### P3-06：Contradictory Structure 的“相同解释对象”判据过弱

涉及：`lib/hce/etsd/topology/contradiction.js`。

当前 detector 以 `supports` / `challenges` / `contradicts` 的 target ref 相同作为基础，直接设置 `same_explanandum: true`。相同 target concept 不等于双方提出的是同一命题、同一谓词、同一条件或同一模态。两个 Claim 可能谈论概念的不同方面，不构成逻辑矛盾。

修复要求：把 detector 降级为 `opposing_arguments_candidate` / unresolved comparison，直到比较双方 Claim 的命题对象、谓词、范围、模态、时间/群体条件与证据；仅“指向同一个概念”不得断言 `same_explanandum=true`。

### P3-07：Network Detector 不按 Scope Key 分区

涉及：`lib/hce/etsd/topology/network.js`。

当前 network detector 基于全图无向 adjacency 形成 connected component，没有按 `scope_key` 隔离不同学科、条件或对象范围。输出会收集多种 scope key，但这不等于跨 scope 组合有理论依据。

修复要求：默认按 scope key 分区检测；需要跨 scope 组合时必须存在显式 Bridge 或用户授权，且在 Pattern Trace 中记录跨域规则。不得因共享一个概念节点就将两个不同理论范围合并为一个统一网络。

### P3-08：Multi-level 注释未充分落实“可追溯”要求

涉及：`lib/hce/etsd/topology/multi-level.js`、`constants.js`。

`LEVEL_BASES` 允许 `agent_inference`，`validLevel()` 不要求 annotation 一定具有可解析 Claim/Evidence；detector 可以把没有来源支撑的层次标签纳入多层模式。注释虽声称只接受 source-traceable level annotation，但判据并没有完整落实。

修复要求：`source_explicit` 必须能回到原始来源定位；`user_supplied` 必须有用户决策来源；`agent_inference` 必须有独立 Claim / Evidence，并且只能形成待审候选；不可直接把推断标签当成已经确立的分析层次。

### P3-09：Mechanism Prompt 存在但实际没有接入生成流水线

涉及：`lib/hce/etsd/prompts/propose-mechanism.md`、`candidate-builder.js`、`orchestrator.js`。

当前 `buildMechanismCandidate()` 主要按关系类型和拓扑生成机制对象骨架；`explanandum` 为模板句，`trigger_conditions` 为空，`moderators` / `mediators` 只由关系类型机械映射；`propose-mechanism.md` 没有被加载或调用。

因此目前更准确的描述是“由路径关系装配出的机制候选骨架”，而不是完成了完整的机制解释提案。

修复方向：要么在 Phase 3 范围内接入一个受限机制草拟器，要么在交付报告和 Lifecycle 中明确把该能力降级为“mechanism scaffold”，待 Phase 4/后续阶段再进行模型解释。无论如何，不能让模板化 explanandum 被误认作已解释现象。

### P3-10：Structure / Mechanism 多对象提交缺少依赖约束

涉及：`candidate-builder.js`、`orchestrator.js`、`validator.js`。

Mechanism 在 `extensions.etsd.structure_ref` 存入关联 Structure，但该关联不是当前机制校验器明确验证的 typed dependency。提交时若 Structure 创建失败，后续 Mechanism 仍有可能继续提交，而自身并不因 Structure 缺失而失败。多对象跨文件事务虽已在报告中声明不支持，但还需显式依赖处理。

修复要求：

- Mechanism 必须声明其 `structure_ref` 是 required / optional；若 required，提交前确认 Structure 已存在且成功提交；
- Structure 失败时阻止依赖它的 Mechanism 提交；
- 对部分提交记录 `partial_commit`、失败对象、成功对象和恢复建议；
- 不删除已有 Relation/Claim。

### P3-11：Framework 现有 ID 无法自然区分同一问题范围内的竞争框架

涉及：`lib/hce/ids.js` 的 `frameworkId()`。

现有 Framework ID 仅依据 `central_problem + framework_scope.disciplines` 生成。若同一问题、同一学科范围存在两套不同理论组合/桥接规则，默认会得到相同对象 ID；但 Framework schema 又允许 `competing_framework_refs`，说明同范围内的竞争框架是合理场景。

Phase 4 开始前应定义向后兼容的 `framework_key`，并评估 Theory / Lens 是否也需要稳定用户可识别的 identity key。不得只通过扩充 `central_problem` 文本来绕过 ID 冲突。

---

## 5. 评估 Agent 报告中的 20-case Benchmark

Agent 报告的 20-case benchmark 显示：检测准确率、正例召回、负例特异度、feedback/conditional 支持性判定均为 1.0，假阳性 0。

这些结果可以支持：

- 当前 detector 在已编写的合成图样例上符合预期；
- 若干基本负例能被拒绝；
- feedback / conditional 的部分支持性规则有测试覆盖。

这些结果不能支持：

- 真实文本中的理论结构发现准确率为 100%；
- 模型对社会学/哲学/历史解释的判断正确率为 100%；
- 结构是理论上真实的、充分的或具有跨文化普遍性；
- 所有复杂图都能在真实书籍规模上正确处理。

另外，20 个样例中部分负例会出现其他模式 detector 的命中（例如期望“没有 branching”但仍检测出 convergence）。当前 benchmark 主要按“指定目标类型是否出现”判断，而不是对全部 detector 的多标签混淆矩阵。因此 `detection_accuracy=1.0` 应严格解释为该测试定义下的目标模式判定结果，不应泛化为 8 类模式之间整体无混淆。

建议 Phase 3 最终学术质量验收补充：至少 20 个真实文本片段，由相关学科审阅者预先标注关系和结构；记录 detector precision / recall、结构边界判定、unsupported mechanism rate、scope leakage、LLM interpretation overturn rate。未达到门槛的功能保持 dry-run / under_review。

---

## 6. Phase 4 开工条件

**当前允许：** Phase 4 架构设计、接口契约、数据模型复核、测试夹具准备、Phase 4.0 修复任务。

**当前不允许：** 在真实知识库上批量生成 Theory / Lens / Framework；把 ETSD 输出自动综合成跨学科 Framework；将 Phase 3 当前 validation 结果当作最终理论背书。

Phase 4 正式实现前必须完成：

- [ ] P3-01 Scope locator / chapter lineage 过滤修复；
- [ ] P3-02 Feedback Claim/Evidence 独立性修复；
- [ ] P3-03 max_nodes / context budget / truncation 修复；
- [ ] P3-04 adversarial review schema 和失败门禁修复；
- [ ] P3-05 Evidence whitelist 修复；
- [ ] P3-06 至 P3-11 至少形成明确的修复结论和测试；
- [ ] Phase 1 / Phase 2 / ETSD 专项回归通过；
- [ ] 在 Node >=22.19.0 的受支持 Windows 环境完成全量回归并提交机器可读原始结果；
- [ ] 提交 Agent 报告引用但本次未包含的 `phase3-preflight.md`、`phase3-change-impact.md`、`phase3-rollback.md`、`phase3-etsd-test-results.json`、`phase3-etsd-regression-run.json`。

---

## 7. 安全边界

- 本次审阅没有访问、读取或修改 `humanities-kb-live`。
- 不得在 Phase 4.0 之前针对 live root 提交任何 HCE 对象。
- Phase 4 开发测试必须继续使用临时 root。
- 本报告是源码与隔离测试审阅，不是对 Harness 当前安装实例、真实模型服务或 live 数据的运行时认证。
