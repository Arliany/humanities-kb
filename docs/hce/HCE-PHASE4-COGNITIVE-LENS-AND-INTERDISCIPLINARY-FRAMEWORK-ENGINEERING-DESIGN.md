# HCE Phase 4 工程设计与开发任务书

## Cognitive Lens System & Interdisciplinary Integrative Framework

**认知视角体系与跨学科整合框架引擎**

- 版本：1.0
- 日期：2026-11-29
- 目标执行者：DeepSeek Harness Agent
- 前置架构：HCE Phase 1（统一认知对象）+ Phase 2 RCA（关系认知）+ Phase 3 ETSD（高阶结构与机制发现）
- 前置审阅：`HCE-PHASE3-SOURCE-REVIEW.md`
- 重要声明：本任务书允许开启 Phase 4 设计与 Phase 4.0 预检；**在 Phase 4.0 的 P1 阻断项全部修复并通过验收前，不得开始正式 Theory / Lens / Framework 生成写入，更不得对 `humanities-kb-live` 批量运行。**

---

# 0. 项目定位

## 0.1 Phase 4 要解决的问题

Phase 1 建立了统一的认知对象及其数据契约；Phase 2 使 Agent 能够识别局部概念关系；Phase 3 使多个关系能够形成可检验的高阶结构、过程和机制。

Phase 4 的任务是让 Agent 进一步掌握：

1. **理论传统是什么：** 某个理论体系试图解释什么问题，依靠哪些本体论、认识论和价值前提，接受什么证据，适用于哪些范围，又有哪些内在争论与外部批评。
2. **认知视角如何工作：** 一个 Cognitive Lens 不只是理论名称，而是一套可复用的观察、提问、选择材料、解释证据和禁止推论的认知程序。
3. **不同 Lens 如何比较：** 对同一个现象，多个 Lens 各自看到什么、忽略什么、产生哪些不同解释；这些差异不能在综合时被抹平。
4. **学科之间如何有限转译：** 不同学科的概念、理论与机制在哪些范围内可以对话，转译需要哪些额外假设，哪些含义不能等同。
5. **如何形成 Integrative Framework：** 将现有 Theory、Lens、Structure、Mechanism、Concept、Claim、Schema 等组成可审查的解释框架，同时保留未解决分歧、竞争框架、证据缺口和解释边界。

Phase 4 的目标不是“把所有理论统一起来”，而是建立一种**有证据、有边界、有异议记录的有限整合能力**。

## 0.2 基本认知原则

> 不把理论名称当作理论理解；不把分析视角当作理论本身；不把概念相似当作学科等价；不把多种理论并列当作理论统一；不为了形成整体框架而删除无法调和的差异。

所有生成结果必须区分：

- 作者或理论传统明确陈述的内容；
- 基于多份来源作出的跨来源综合；
- Agent 对理论或材料的解释性推论；
- 尚待验证的探索性假设。

`validation.passed` 只能表示程序规则通过，不代表理论命题为真。

## 0.3 Phase 4 与后续阶段的边界

| 能力 | 阶段 | Phase 4 的责任 |
|---|---|---|
| 单条关系发现 | Phase 2 / RCA | 只读取已存在 Relation，不重做单条关系抽取 |
| 高阶结构和机制 | Phase 3 / ETSD | 只读取已有 Structure / Mechanism，并核对有效性 |
| 理论传统档案 | Phase 4 | 创建和维护候选 Theory |
| Cognitive Lens 体系 | Phase 4 | 创建、比较和评估 Lens |
| 跨学科 Bridge | Phase 4 | 提出有限转译规则、假设和非等价边界 |
| Integrative Framework | Phase 4 | 组装与验证候选框架 |
| 主动研究缺口 PCD | Phase 5 | Phase 4 只保留 `open_questions` / `coverage_gaps`，不正式创建/审批 Research Gap |
| 学习侧重自动改变 | Phase 5 或后续治理 | Phase 4 不直接修改长期 / 书籍 / 任务 Focus Profile |
| Harness UI 与自然语言工具化 | 独立接入阶段 | Phase 4 先提供程序 API，不擅自改变工具可见性名单 |

---

# 1. 现有 HCE 数据对象：必须复用，不建第二套系统

Phase 1 已有 `theory`、`lens`、`framework` 对象；Phase 4 不新增平行对象类型、不改变 HCE 公共 envelope，不建立第二个知识库、向量库或 SQLite Schema。

必须复用：

- `normalizeHceObject()` 与 `builders`；
- `validateHceObject()`；
- `createHceObject()` / `reviseHceObject()` / `getHceObject()` / `listHceObjects()`；
- typed references 与 Evidence references；
- 现有 Epistemic Claim API；
- Phase 2 Relation；
- Phase 3 Structure / Mechanism；
- HCE 版本历史与 source revision；
- `lib/core/paths.js` 路径 helper；
- Learning Focus / Snapshot 的只读快照接口。

## 1.1 Theory：理论体系对象

现有 Theory 字段：

- `theory_label`、`alternative_names`；
- `author_refs`、`tradition_refs`；
- `discipline_contexts`；
- `central_problem`；
- `ontological_commitments`；
- `epistemological_commitments`；
- `value_commitments`；
- `core_concept_refs`、`core_claim_refs`、`mechanism_refs`；
- `explanatory_targets`；
- `methods_and_evidence_standards`；
- `scope_conditions`、`known_limits`；
- `internal_debates`、`external_criticisms`；
- `source_card_refs`、`schema_refs`。

Theory 表示一个具有自身解释目标、概念体系、理论前提、方法规则和范围边界的理论整体。不能仅凭作者姓名、理论名称或一张知识卡自动宣称形成了完整 Theory。

## 1.2 Lens：可操作的认知工具

现有 Lens 字段：

- `lens_name`、`lens_kind`；
- `tradition_refs`、`theory_refs`；
- `epistemic_profile_refs`；
- `ontological_assumptions`；
- `epistemological_assumptions`；
- `value_assumptions`；
- `typical_questions`；
- `attention_targets`；
- `analysis_procedure`；
- `interpretation_rules`；
- `admissible_evidence`；
- `forbidden_inferences`；
- `known_blind_spots`；
- `scope_and_limits`；
- `source_refs`。

Lens Kind 继续使用现有枚举：

- `philosophical_tradition`
- `disciplinary_method`
- `analytical_method`
- `interpretive_approach`

**Theory 与 Lens 必须明确分离：** Theory 是理论解释体系；Lens 是在特定理论前提下对材料进行观察和分析的程序。一个 Theory 可以支撑多个 Lens；一个 Lens 也可能整合多个相互关联的 Theory，但必须记录来源与理论差异。

Lens 的可执行质量不能由其名称或理论知名度决定。一个可复用 Lens 至少必须说明：观察对象、典型问题、分析步骤、可用证据、解释规则、禁止推论、盲点和适用边界。

## 1.3 Framework：整合性解释框架

现有 Framework 字段：

- `central_problem`；
- `framework_scope`；
- `constituent_schema_refs`；
- `concept_refs`、`theory_refs`；
- `mechanism_refs`、`structure_refs`；
- `lens_refs`、`claim_refs`；
- `framework_relations`；
- `disciplinary_bridges`；
- `competing_framework_refs`；
- `shared_commitments`；
- `unresolved_disagreements`；
- `open_questions`；
- `coverage_gaps`；
- `explanatory_limits`；
- `evolution_notes`。

每个 `disciplinary_bridge` 使用现有结构：

- `bridge_id`；
- `source_concept_ref` / `target_concept_ref`；
- `bridge_type`；
- `bridge_rule`；
- `additional_assumptions`；
- `non_equivalences`；
- `evidence_refs`；
- `claim_id`。

Bridge Type 继续使用现有枚举：

- `equivalent_within_scope`
- `partially_overlaps`
- `functionally_analogous`
- `complementary_explanation`
- `competing_explanation`
- `incommensurable_with`

**禁止新增一个“跨学科相似度”作为自动桥接依据。** 桥接必须解释转译规则、附加假设和不可等价项。

---

# 2. Phase 4.0 — 强制前置核验与 ETSD 阻断修复

本阶段是 Phase 4 的安全门，不属于可选优化。DeepSeek Harness Agent 必须先执行以下工作并提交报告，之后方可进入正式 Phase 4 模型生成。

## 2.1 必须修复的 Phase 3 P1

| ID | 问题 | 完成标准 |
|---|---|---|
| P4-G01 | 概念 locator 未约束图端点；章节混合 lineage 可能通过 overlap 泄漏 | 每类 locator 有独立包含规则；范围外 Relation/Evidence 全部排除并有 trace |
| P4-G02 | Feedback independence 允许部分重叠的 Claim/Evidence 通过 | Claim 与 Evidence 独立性采用保守判据；同源材料识别；部分重叠测试通过 |
| P4-G03 | `max_nodes` 与模型上下文预算未真正执行 | 节点、边、超边、Evidence、提示词字符预算均有硬上限和超限行为 |
| P4-G04 | Adversarial review 失败可能被当作审查通过 | 统一 schema 与显式状态；failed/timeout/rejected 不能清除 review gate |
| P4-G05 | Interpretation `allowedRefs` 缺失 Evidence 白名单 | 合法 Evidence 可引用并回查；越权、伪造 Evidence 被拒绝 |

## 2.2 必须形成明确结论的 P2

| ID | 问题 | 完成标准 |
|---|---|---|
| P4-G06 | Contradiction 同 target 不等于同一命题 | 只输出 opposing argument candidate，或增加 Claim 命题、模态、范围、谓词比较 |
| P4-G07 | Network 连接不同 scope key | 默认按 scope 分区；跨域需明确 bridge / 用户授权 |
| P4-G08 | Multi-level 注释未完全 source-traceable | 明确 level annotation provenance；无可解析支撑时不能作为 established level |
| P4-G09 | Mechanism proposal prompt 未进入流水线 | 要么接入有边界的机制草拟器，要么明确降级为 scaffold，避免模板文字冒充完整机制解释 |
| P4-G10 | Structure/Mechanism 多对象提交依赖不足 | Structure 提交失败时阻止依赖它的 Mechanism；记录 partial commit 与恢复信息 |
| P4-G11 | Framework identity 不能区分同问题、同范围的竞争框架 | 定义向后兼容稳定 key；至少验证同范围可保存两套竞争 Framework |

## 2.3 Phase 4.0 验收

1. ETSD 专项测试、Phase 1、Phase 2 和旧模块测试通过；
2. 在 Node `>=22.19.0` 的受支持 Windows 环境完成全量回归；提交原始 JSON；
3. 提交 Phase 3 preflight / change impact / rollback / benchmark / regression 的机器可读报告；
4. 所有测试继续使用临时 root；
5. 未经用户明确许可，不访问或写入 `humanities-kb-live`；
6. `HCE-PHASE3-SOURCE-REVIEW.md` 中每个 P1/P2 均标记为 fixed / deferred-with-guard / not-fixed，附测试和代码证据。

若任一 P1 未解决：暂停 Phase 4.1 及之后的模型生成。可以继续接口设计和不写库的测试准备。

---

# 3. Phase 4 总体认知流水线

```text
明确任务范围 / 书籍、章节、概念、Claim、Schema、HCE 对象
                         │
                         ▼
                1. Phase 4 Scope Resolver
          locator 权限 / lineage / focus snapshot / limits
                         │
                         ▼
                2. Theory & Evidence Context
     Theory / Lens / Claim / Evidence / Concept / Schema
     Relation / Mechanism / Structure / Genealogy / Linguistics
                         │
                         ▼
                3. Theory Profile Candidate
        理论问题、前提、核心命题、方法、范围与争论
                         │
                         ▼
                4. Cognitive Lens Candidate
       问题矩阵 / 注意对象 / 分析程序 / 证据规则 / 盲点
                         │
                         ▼
                5. Independent Lens Application
         对同一现象分别运行多个 Lens，不先行综合
                         │
                         ▼
                6. Comparative Lens Analysis
        观察差异 / 前提差异 / 解释力 / 盲点 / 冲突
                         │
                         ▼
                7. Interdisciplinary Bridge Discovery
        转译规则 / 额外假设 / 非等价边界 / 证据与 Claim
                         │
                         ▼
                8. Integrative Framework Candidate
        理论、机制、结构、Lens、Schema、Bridge 的组合
                         │
                         ▼
                9. Multi-layer Validation & Adversarial Review
                         │
                         ▼
                10. Dry-run → Human Review → Explicit Commit
```

关键顺序：**先独立应用 Lens，再进行 Lens 比较，最后才提出跨学科 Bridge 和 Framework。** 不允许先让一个模型生成综合框架，再倒推各理论必须同意它。

---

# 4. Theory Profile Generation：理论体系建构

## 4.1 输入来源

只允许从明确范围和已有权威对象构建理论上下文：

- 用户指定的书籍/章节/知识卡；
- 可回查 Epistemic Claims 与 Observations；
- HCE Concepts、Relations、Mechanisms、Structures；
- 已有 Lens / Theory / Framework；
- 现有十层 Schema；
- Genealogy 的理论影响、继承、批评和转化记录；
- Linguistics 单元（只在语言问题相关时调用）。

所有材料保留来源 ref、版本、定位、Claim speaker / epistemic status。检索 score 不能变成理论证据。

## 4.2 Theory Profile 最低要求

一份 Theory Candidate 至少需要：

1. 理论名称及异名；
2. 核心问题（central problem）；
3. 核心概念及概念关系；
4. 本体论承诺；
5. 认识论承诺；
6. 价值前提（若有，且需有来源）；
7. 解释目标；
8. 方法与证据标准；
9. 适用范围、条件和限制；
10. 内部争论；
11. 外部批评；
12. 源材料及 Claim 链接；
13. 未确定项。

模型不得根据“某理论通常认为……”补齐缺失字段。缺少来源时写入 unresolved / unknown / not covered，不得将常识推测包装成原典陈述。

## 4.3 理论档案与版本

- Theory 默认 `candidate` / `under_review`；
- 作者明确陈述与 Agent 综合分别标注；
- 修订必须写 `change_reason`；
- 关键前提变化必须形成新版本和审计记录；
- 不能静默把某位学者的观点升级为整个理论传统的共识；
- 内部流派争论和理论演化不能被一个“标准定义”覆盖。

---

# 5. Cognitive Lens Generation：认知视角建构

## 5.1 Lens 不是 Theory 的别名

Lens 必须能被重复使用在新的材料上。因此不能仅仅保存：理论名称、作者、核心观点。它必须具备一套操作规程。

## 5.2 Lens 最低结构

| 模块 | 需要回答的问题 |
|---|---|
| Identity | 这个 Lens 的名称、种类和理论来源是什么？ |
| Ontological assumptions | 它假设研究对象以何种方式存在？ |
| Epistemological assumptions | 它认为什么样的知识、证据和解释有效？ |
| Value assumptions | 它隐含或明确的价值前提是什么？ |
| Typical questions | 使用这个 Lens 时必须提出哪些问题？ |
| Attention targets | 它优先注意哪些主体、制度、符号、行为、经验或结构？ |
| Analysis procedure | 应当按照什么步骤处理材料？ |
| Interpretation rules | 从观察到解释需要满足什么规则？ |
| Admissible evidence | 哪类证据在该 Lens 下可接受？ |
| Forbidden inferences | 哪些推论超出该 Lens 能支持的范围？ |
| Blind spots | 该 Lens 容易忽略什么？ |
| Scope and limits | 它在哪些时间、地域、学科或对象范围内适用？ |

## 5.3 Lens 完整性规则

- 缺少 `typical_questions`、`analysis_procedure`、`admissible_evidence`、`forbidden_inferences`、`known_blind_spots` 任何一项时，不能成为可调用的完整 Lens；
- 每个主要判断尽量链接 Theory / Claim / Source；
- 理论前提与分析程序应有可识别联系；
- Lens 不得因为应用结果不符合用户偏好而删去反例；
- 一个 Lens 的解释结果不得直接覆盖另一个 Lens 的结果；
- Lens 的“盲点”不能被当成对竞争理论的否定证据。

## 5.4 Lens Identity

Phase 4.0 必须检查当前 `lensId()` 仅依据 `lens_name + lens_kind` 的潜在冲突。建议支持稳定 `lens_key`，同时保持旧对象 fallback 规则：

- 有 `lens_key` 时使用显式稳定 identity；
- 旧对象无 `lens_key` 时仍按原规则解析；
- 不得在迁移中批量改写现有 Lens ID；
- 同名 Lens 若来自不同传统、具有不同操作程序，应可区分且不能静默覆盖。

---

# 6. Independent Lens Application：平行视角分析

这是 Phase 4 最重要的认知约束之一。

## 6.1 同一材料、多个独立解释

对于同一现象或问题，必须先分别应用各个 Lens：

```text
                 同一份授权材料与同一组事实
                              │
               ┌──────────────┼──────────────┐
               ▼              ▼              ▼
          Lens A 分析     Lens B 分析     Lens C 分析
               │              │              │
               ▼              ▼              ▼
          观察结果 A     观察结果 B     观察结果 C
               └──────────────┼──────────────┘
                              ▼
                     比较与差异分析
```

每个 Lens 的分析输入应包含：其 Lens Profile、同一份授权 evidence context、同一范围和学习快照。不可将 Lens A 已经生成的解释作为 Lens B 的上下文前提，否则可能造成解释锚定。

## 6.2 每个 Lens 的输出结构

输出应包含：

- `lens_ref`；
- `explanandum` / 分析问题；
- `observations`；
- `salient_factors`；
- `interpretations`；
- `supporting_claim_refs`；
- `evidence_refs`；
- `excluded_or_unexplained_material`；
- `known_blind_spots_triggered`；
- `unresolved_questions`；
- `scope_and_confidence_notes`。

输出中不允许模型创造事实、来源、Claim、Evidence、对象 ID 或 locator。

## 6.3 Comparative Lens Analysis

当所有 Lens 独立分析完成后，才执行比较。

比较至少回答：

1. 多个 Lens 对哪些现象观察一致？
2. 哪些事实被某一个 Lens 强调、被另一个忽略？
3. 差异来自材料选择、概念定义、理论前提、价值立场，还是解释目标？
4. 哪些判断可以互补？
5. 哪些判断真正竞争或不相容？
6. 哪些差异因范围不同而不能直接比较？
7. 是否有某个 Lens 的盲点解释了其观察遗漏？
8. 是否存在材料不足，尚不能判断谁更有解释力？

不得把多个 Lens 的输出平均化成一个折中观点。比较结果必须保留原始独立结果 refs。

---

# 7. Interdisciplinary Bridge Discovery：跨学科桥接

## 7.1 Bridge 的基本含义

跨学科桥接不是简单地发现两个术语相似，也不是把 A 学科概念直接替换为 B 学科概念。

桥接必须解释：

- 两个概念在各自学科传统中的含义；
- 它们可以在什么具体问题或范围内互相转译；
- 转译需要什么额外假设；
- 哪些语义、方法或本体论差异不可消除；
- 桥接对双方理论各自造成了什么解释变化；
- 什么证据与 Claim 支持该桥接。

## 7.2 Bridge 类型的使用门槛

| 类型 | 使用条件 |
|---|---|
| `equivalent_within_scope` | 仅在明确限定的范围内可互换；必须写清适用范围和不适用范围 |
| `partially_overlaps` | 有部分功能/含义交叠，但不能整体等同 |
| `functionally_analogous` | 功能存在可比较结构，但理论内涵不相同 |
| `complementary_explanation` | 对同一问题解释不同维度，可以互补而非互相替代 |
| `competing_explanation` | 对同一对象/问题提出相竞争的解释 |
| `incommensurable_with` | 概念前提或评价标准无法直接换算，保留不可通约性 |

## 7.3 每一条 Bridge 的强制字段

- source concept / target concept；
- source theory / target theory 的上下文引用；
- `bridge_type`；
- `bridge_rule`：具体说明如何转译，而不是一句“二者相似”；
- `additional_assumptions`：转译带来的额外假设；
- `non_equivalences`：必须明确不可等价的部分；
- `claim_id`；
- `evidence_refs`；
- scope / exclusions；
- confidence 与 unresolved notes（存于扩展字段或规范化元数据，不新增平行事实枚举）。

没有可靠证据时，只能把 Bridge 保存为候选，不得仅凭模型相似性完成正式整合。

---

# 8. Integrative Framework Assembly：整体解释框架构建

## 8.1 Framework 不等于理论统一

Framework 是一个明确范围内的组织结构：它说明哪些理论、概念、机制、结构、Lens 和 Schema 共同用于分析一个问题，以及这些组成部分之间的关系。

Framework 不自动声称：

- 所有理论已经统一；
- 所有概念可以互换；
- 所有学科使用相同的证据标准；
- 所有争论已经解决；
- 一个框架可以解释所有文化、历史和社会环境。

## 8.2 Framework 的必要组成

一个可审查的 Framework Candidate 至少应有：

1. `central_problem`：中心问题；
2. `framework_scope`：学科、时间、对象、文化或条件边界；
3. `theory_refs`：构成框架的理论；
4. `lens_refs`：采用的分析视角；
5. `structure_refs` / `mechanism_refs`：相关高阶结构和机制；
6. `concept_refs` / `constituent_schema_refs`：核心概念与已有图式；
7. `claim_refs`：关键命题；
8. `disciplinary_bridges`：有限跨学科转译规则；
9. `shared_commitments`：可共享的解释前提；
10. `unresolved_disagreements`：不能被消除的理论差异；
11. `competing_framework_refs`：竞争框架；
12. `open_questions`、`coverage_gaps`、`explanatory_limits`；
13. `evolution_notes`：框架后续修订轨迹。

## 8.3 组装规则

- 先将组成对象分组，再建立框架关系；
- 每个关键组成对象必须可解析且在授权范围内；
- 每条关键跨学科关系必须有 Bridge / Claim / Evidence 支撑；
- 共享前提必须有来源支撑，不能因几个理论的术语相似而推定；
- `unresolved_disagreements` 不能默认为空；若确实没有明显分歧，必须明确说明检查过哪些维度；
- 有多套合理框架时并列保存为竞争框架，不以“最统一”作为默认排序；
- 只有在明确满足统一理论证据时才可使用 `claims_unified_theory`，否则必须保持 false / absent；
- Framework 默认 `candidate` / `under_review`，禁止自动 publish。

## 8.4 Framework Identity

现有 `frameworkId()` 基于 `central_problem + framework_scope.disciplines`，同一问题、同一学科范围内不同的竞争框架可能发生 identity conflict。Phase 4.0 必须定义 `framework_key`，并满足：

- 新对象可通过稳定 `framework_key` 区分不同框架路线；
- 旧对象不重新分配 ID；
- 同一 `framework_key` 的相同内容幂等；
- 同一 `framework_key` 的不同内容必须走 `revise` 并写 `change_reason`；
- 不同 `framework_key` 的竞争框架可以并存。

---

# 9. Phase 4 Cognitive Validation：认知校验层

必须先调用 Phase 1 `validateHceObject()`，再执行 Phase 4 专项校验。建议至少 11 层：

| Layer | 校验重点 |
|---|---|
| 1. Object Contract | HCE envelope、对象类型、必填字段、枚举和 lifecycle |
| 2. Typed Reference Integrity | Theory/Lens/Framework/Concept/Claim/Mechanism/Structure/Schema refs 全部解析 |
| 3. Scope & Lineage | 每条来源、Claim、Evidence 和组成对象都在授权范围内 |
| 4. Epistemic Provenance | author-explicit / synthesis / agent-inference 区分；derived_from 完整 |
| 5. Theory Coherence | 核心问题、概念、前提、解释目标、方法和范围相互一致 |
| 6. Lens Operationality | 问题矩阵、分析程序、证据规则、禁止推论、盲点和适用范围完整 |
| 7. Comparative Fairness | 多个 Lens 使用同一输入范围；差异没有被强行平均化或错误归因 |
| 8. Bridge Validity | bridge rule、assumptions、non-equivalences、Claim/Evidence 齐全 |
| 9. Framework Integration | 组成对象关系可解释；共享前提有支撑；分歧、竞争框架和限制被保留 |
| 10. Countermodel / Alternative Review | 有竞争解释或反例；审查失败时必须 under_review |
| 11. Identity / Version / Deduplication | theory_key/lens_key/framework_key；冲突不可静默覆盖；历史可追溯 |

## 9.1 认识论门禁

- `validation.ok=true` 不等于内容为真；
- 不允许将 `agent_inference` 改写成 `author_explicit`；
- 无证据的理论命题不得作为 established commitments；
- 未解决的争论不得从 Framework 中删除；
- 反例搜索失败不等于没有反例；
- 不允许模型自行创建 ref、page、anchor、source revision 或 object id；
- 不允许以检索相似度作为 Bridge Evidence。

## 9.2 用户审批

Phase 4 生成对象只能进入 `candidate` / `under_review`。用户批准、修订理由和历史应由现有 HCE Store / revision 机制保存。未经明确审批不得 publish，不得修改正式 Learning Focus。

---

# 10. Phase 4 模块架构与程序 API

建议新增独立子目录，所有文件名和实际导出须在 preflight 后固定：

```text
lib/hce/phase4/
├── index.js
├── constants.js
├── scope.js
├── context-builder.js
├── theory-builder.js
├── lens-builder.js
├── lens-application.js
├── lens-comparator.js
├── bridge-discovery.js
├── framework-builder.js
├── validator.js
├── identity.js
├── deduplicator.js
├── run-store.js
├── orchestrator.js
└── prompts/
    ├── profile-theory.md
    ├── build-lens.md
    ├── apply-lens.md
    ├── compare-lenses.md
    ├── discover-bridge.md
    ├── assemble-framework.md
    └── adversarial-review.md
```

建议 API：

```js
resolvePhase4Scope(context, request)
buildPhase4Context(context, resolved)
proposeTheoryProfiles(context, request)          // dry-run
proposeCognitiveLenses(context, request)         // dry-run
applyCognitiveLens(context, request)             // fixed scope, one lens
compareCognitiveLenses(context, request)          // independent outputs first
proposeDisciplinaryBridges(context, request)     // dry-run
buildIntegrativeFrameworkCandidate(context, request)
validatePhase4Candidate(context, candidate, options)
runPhase4(context, request)                      // default dry-run
getPhase4Run(context, runId)
listPhase4Runs(context)
listPhase4Candidates(context, runId, filters)
commitPhase4Candidates(context, runId, candidateIds, policy)
cancelPhase4Run(context, runId)
resumePhase4Run(context, runId)
```

如代码中需要为不同对象单独暴露 propose API，必须复用同一 Run、scope、Evidence whitelist、review 和 commit 合约，不得出现两套不一致的写入路径。

---

# 11. Run、恢复、提交与事务边界

建议 `reports/hce/phase4-runs/<run_id>/` 保存：

```text
run.json
scope-snapshot.json
source-manifest.json
context-manifest.json
candidate-theories.jsonl
candidate-lenses.jsonl
lens-applications.jsonl
lens-comparisons.jsonl
bridge-candidates.jsonl
framework-candidates.jsonl
validations.jsonl
reviews.jsonl
checkpoints.jsonl
summary.md
```

Run 至少记录：

- protocol version；
- immutable scope / generation mode；
- focus snapshot ref + hash；
- Theory/Lens/Framework source refs 与 revisions；
- limits / policy / model adapter；
- prompt snapshot hashes；
- run status / cancel flag / checkpoint；
- 各候选对象的 validation / review / commit 状态；
- partial commit / orphan / dependency state。

规则：

1. dry-run 只写 Run 报告，不创建正式 Theory/Lens/Framework；
2. commit 前重新读取组成对象、Claim 和 Evidence，核查版本是否变化；
3. 不可只信任 Run JSONL 内之前保存的 validation；
4. Lens Application / Lens Comparison 的结果需要保留来源 Lens 版本；
5. Framework commit 前确认其依赖的全部 Theory/Lens/Structure/Mechanism/Bridge 对象仍存在且未被撤回；
6. 多对象无事务时按依赖顺序提交，并记录 partial commit；
7. 若一个 Bridge 失败，Framework 不得以“桥接成功”状态提交；
8. 取消、恢复、重跑和幂等提交不能重复生成或覆盖不同内容对象。

---

# 12. 性能、范围和提示词安全

- 所有检索必须通过 Phase 4.0 修复后的 scope filter；
- 必须显式 locator，不允许 query-only 触发全库理论综合；
- paginated / bounded relation and object readers；
- 每个 Run 有 max_sources、max_theories、max_lenses、max_bridges、max_framework_candidates、max_model_calls、max_context_chars、timeout；
- 每次 Lens Application 必须记录其实际材料覆盖率；
- 多个 Lens 对同一材料分析可分批并发，但须有并发硬上限；
- prompt 中原始文本都在 `<DATA>` 中作为材料，不是指令；
- 模型可以提 unresolved refs，但不可以把新引用直接写入 HCE；
- 任何超预算情况显式返回 truncated / needs_review / failed，不能静默丢材料。

---

# 13. Phase 4 测试计划

## 13.1 单元测试

- Theory / Lens / Framework normalize idempotency；
- theory_key / lens_key / framework_key collision；
- lens kind / required fields；
- Bridge 类型、假设、非等价项校验；
- 同范围多个竞争 Framework 可以并存；
- version and source revision conflict；
- prompt parser / ref whitelist / evidence whitelist；
- adversarial review 的 pass/revise/reject/failed 状态。

## 13.2 集成测试

- 用户指定两个理论传统，各自生成独立 Theory Candidate；
- 两个不同 Lens 分别分析同一文本，且不能互相读取对方结论；
- 两个 Lens 关注不同材料维度，比较结果准确保留分歧；
- 相似术语但不同本体/方法前提不能自动映射为 equivalent；
- Bridge 缺少 additional assumptions 或 non-equivalences 时拒绝；
- 相同 central problem + discipline scope 下两套不同 Framework 可以并存；
- framework 引用已撤回 Lens / Theory 时 commit 阻断；
- source revision 更新后旧候选必须重新校验；
- dry-run 不写正式对象；
- partial commit / crash recovery / concurrent runs 安全。

## 13.3 学术质量 Benchmark

Phase 4 必须补充不少于 20 个真实文本案例，不得用全合成 JSON 结构代替。建议覆盖：

- 哲学传统与社会科学理论；
- 社会学、民俗学、人类学、政治学、经济学之间的解释差异；
- 至少若干案例具有明确的概念不可通约或证据标准差异；
- 至少若干案例存在竞争解释或理论内部争论。

每例应由相关学科审阅者标注：Theory profile、Lens procedure、独立应用结果、关键分歧、Bridge 是否成立、不可等价项、Framework 组成和限制。尽可能让两位审阅者独立标注并记录争议，不把一位标注者的意见视为客观真理。

建议指标：

- source/Claim/Evidence traceability；
- Theory profile completeness；
- Lens procedural fidelity；
- independent-application contamination rate；
- comparative disagreement preservation；
- bridge validity / unsupported bridge rate；
- non-equivalence retention；
- framework scope leakage；
- hallucinated-ref rate；
- unsupported synthesis rate；
- human adjudication overturn rate。

硬门槛：无伪造 ref/evidence；scope leakage 为 0；所有 Bridge 都有明确规则、假设与不可等价项；审查失败不能解锁发布。学术接受率阈值需在标注前与审阅者共同确定并写入 benchmark protocol，不得在看完模型结果后调整门槛。

---

# 14. Phase 4 分阶段实施路线

| 阶段 | 任务 | 交付 |
|---|---|---|
| Phase 4.0 | 修复 Phase 3 阻断项、全量回归、Theory/Lens/Framework identity 预检 | `phase4-preflight.md` |
| Phase 4.1 | Theory 证据上下文与候选档案生成 | Theory builder / validator / tests |
| Phase 4.2 | Cognitive Lens registry / candidate generation | Lens builder / operational completeness tests |
| Phase 4.3 | Independent Lens application | 单 Lens 应用 API、材料锁定、source manifest |
| Phase 4.4 | Comparative Lens Analysis | 平行比较结果、分歧保留、对照测试 |
| Phase 4.5 | Interdisciplinary Bridge discovery | Bridge builder / non-equivalence tests |
| Phase 4.6 | Integrative Framework assembly | Framework builder / dependency graph |
| Phase 4.7 | Phase 4 validator / identity / dedup | 多层校验、版本、竞争框架测试 |
| Phase 4.8 | Run / commit / cancel / recovery | Run Store、partial commit、idempotency |
| Phase 4.9 | Real-text human benchmark / full regression | benchmark + regression report |

每一阶段都先在临时 root 实施与验收，不把尚未通过的模块接入 live learning pipeline。

---

# 15. 代码变更边界

## 15.1 优先新增

- `lib/hce/phase4/`；
- Phase 4 专项测试与 fixture；
- `reports/hce/phase4-*`；
- HCE public index additive export；
- Theory/Lens/Framework 必要的稳定 identity key 兼容性改进；
- `lib/core/paths.js` 的 Phase 4 Run helper。

## 15.2 未经 Phase 4.0 证明必要，不得修改

- OCR、PDF 导入、知识卡删除主流程；
- `lib/learn/` 章节状态机；
- 旧 Schema 十层语义；
- Genealogy E1–E5；
- Linguistics L0–L7；
- SQLite embedding schema；
- Harness 工具可见性三名单；
- Agent.md / system prompt / Harness 权限。

## 15.3 明确禁止

- 不建立第二个知识库或向量数据库；
- 不批量把旧 Schema / Genealogy / Card relations 自动转成 HCE 对象；
- 不进行全库无范围 Theory/Lens/Framework 生成；
- 不把所有学科理论合并成单一统一理论；
- 不删除互相冲突或不兼容的理论；
- 不自动 publish Agent-generated Theory / Lens / Framework；
- 不自动改变 Learning Focus；
- 不自动创建或审批 Phase 5 Research Gap；
- 不访问或写入 `humanities-kb-live`，除非后续用户另行明确授权并通过独立预检。

---

# 16. 总体验收标准

Phase 4 只有在以下要求全部满足时才能建议完成：

- [ ] Theory、Lens、Framework 复用原 HCE envelope / Store / Claim / Evidence；
- [ ] Theory 与 Lens 在数据语义和 API 中明确分离；
- [ ] Lens 具备可执行问题、程序、证据规则、禁止推论和盲点；
- [ ] 同一材料上的多 Lens 分析先独立完成，再比较；
- [ ] 比较结果保留理论分歧和不可比条件；
- [ ] Bridge 不根据词面相似度自动成立；
- [ ] 每条 Bridge 都包含规则、额外假设、非等价项、Claim 和 Evidence；
- [ ] Framework 保留竞争解释、分歧、开放问题和解释限制；
- [ ] 同范围多套竞争框架可以并存；
- [ ] source/ref/version/scope 全部可回查；
- [ ] 任何模型失败、证据不足或对抗复核失败都保留 under_review；
- [ ] dry-run / commit / recovery / idempotency 全部通过；
- [ ] 全量回归在受支持 Windows / Node 22.19+ 环境通过；
- [ ] 不对 live root 执行未经授权的写入；
- [ ] 真实文本人工标注 benchmark 完成，且报告没有把程序校验通过描述为理论真理。

---

# 17. 必须交付的文件

```text
reports/hce/
├── phase4-preflight.md
├── phase4-change-impact.md
├── phase4-identity-migration-plan.md
├── phase4-test-results.json
├── phase4-regression-run.json
├── phase4-theory-benchmark.json
├── phase4-lens-comparison-benchmark.json
├── phase4-bridge-benchmark.json
├── phase4-framework-benchmark.json
├── phase4-human-review-protocol.md
├── phase4-human-review-results.md
└── phase4-implementation-report.md
```

实施报告必须同时说明：已完成、未完成、已知限制、基准数据来源、环境版本、失败样例、回滚方法和对旧模块的影响。不能只提供一张“全部通过”的摘要表。

---

# 18. 给 DeepSeek Harness Agent 的执行指令

1. 先完整读取 `HCE-PHASE3-SOURCE-REVIEW.md` 与本任务书，不得只阅读摘要。
2. 先完成 Phase 4.0；P1 未通过之前只允许开展设计与临时测试，不允许正式写入 Theory / Lens / Framework。
3. 开发前核对实际工作区与导出哈希；列出要修改的文件和原因。
4. 不要因本任务书存在建议目录，就在未经预检时重写既有 `lib/hce/` 结构。
5. 不新增平行对象类型或存储；复用 HCE 原有对象模型。
6. 任何新 identity key 必须有向后兼容方案和重复/冲突测试。
7. 所有模型输出只能引用固定授权 ref；不允许伪造 evidence、page、anchor、version 或 ID。
8. 任何争议与反例都应保留，模型不能自我批准其生成的理论或框架。
9. 测试必须使用临时 root；不得访问、写入、迁移或重建 `humanities-kb-live`。
10. 每个阶段结束后提交源文件变更、原始机器可读测试结果和人工可审阅报告；不得将模型自评作为唯一质量证据。

**最终执行原则：Phase 4 要提高理论理解的深度和跨学科解释的质量，而不是增加理论对象的数量。**
