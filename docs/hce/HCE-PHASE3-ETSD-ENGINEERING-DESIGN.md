# HCE Phase 3 工程设计任务书

## ETSD：涌现性理论结构发现与机制建模引擎

> 目标读者：DeepSeek Harness Agent / Vibe Coding Agent  
> 项目：`humanities-kb`  
> 当前基础：Phase 1 HCE Cognitive Data Model；Phase 2 RCA  
> 本阶段定位：从局部、可追溯的 Relation 生成更高阶 Pattern、Structure 与 Mechanism 认知对象  
> 建议状态：**设计待执行；不得直接修改生产知识库**

---

# 0. 执行摘要

本任务书要求在现有 HCE 数据模型与 RCA（Relational Cognition Architecture）之上，实现 ETSD（Emergent Theoretical Structure Discovery，涌现性理论结构发现引擎）。

ETSD 的职责不是再做一次概念关系抽取，而是回答一个更高阶的问题：

> 已经存在的一组概念、关系、主张和证据，是否共同构成某种可解释的结构、机制、反馈过程或竞争性模型？如果构成，结构是如何形成的、依赖哪些条件、有哪些证据、有哪些反例，又在哪些范围内成立？

ETSD 必须先由确定性程序构建范围受限的关系图，再由模式检测器发现候选拓扑；模型只负责对已固定的子图作解释性分析和候选摘要，不得自行编造节点、关系、证据、页码或拓扑边。

本阶段只生成：

1. `Structure`：关系模式和高阶结构对象；
2. `Mechanism`：在证据足够时描述阶段、输入、条件、中介、调节、结果和反馈的机制对象；
3. ETSD Run：发现过程、子图、候选、验证结果、checkpoint 和报告。

本阶段**不生成最终跨学科 Integrative Framework**，不自动创建或改写 Cognitive Lens，不自动批准长期 Research Gap，也不改变用户的三层 Learning Focus。跨学科框架综合和 PCD 继续留待后续阶段。

## 0.1 总原则

**从关系中发现结构，不从语言相似度想象结构；从证据生成候选，不把候选直接升级成理论事实。**

## 0.2 本阶段进入开发前的阻断条件

必须先完成 `HCE-PHASE2-SOURCE-CODE-REVIEW.md` 中全部 P1 修复：

- `generation_mode` 要实际限制数据范围；
- query / counterevidence 搜索必须执行书籍范围过滤；
- book-only scope 必须实际装入章节证据；
- Structure / Mechanism 的子级引用必须完整校验；
- Structure / Mechanism 的稳定身份规则必须明确；
- reciprocal group 必须验证真实反向端点与独立证据。

如果上述项目未完成，ETSD 可以仅对合成 fixture 运行开发测试，不得针对真实知识库提交 Structure / Mechanism。

---

# 1. 与现有架构的关系

## 1.1 Phase 1 已有对象，必须复用

当前 HCE 已有以下对象类型：

- `concept`
- `relation`
- `mechanism`
- `theory`
- `lens`
- `structure`
- `framework`
- `research_gap`
- `learning_focus`
- `learning_snapshot`

Phase 3 不增加平行对象库，不改变公共 HCE envelope。必须复用：

- `normalizeHceObject()` / `builders`；
- `validateHceObject()`；
- `createHceObject()` / `reviseHceObject()` / `getHceObject()` / `listHceObjects()`；
- typed references 与 evidence references；
- existing epistemic Claim API；
- RCA relation objects；
- `lib/core/paths.js` 的 layout helper；
- HCE object history 与 version snapshots。

## 1.2 Phase 2 提供的输入

ETSD 从已保存的 HCE Relation 读取：

- relation type / family / directionality / arity；
- participants 与角色；
- mechanism explanation；
- conditions / scope note / boundary conditions；
- Claim refs 与 Claim 状态；
- source refs / evidence refs / counterevidence refs；
- provenance / derivation kind / generation run；
- lifecycle status 与 validation result；
- reciprocal group metadata；
- lens refs（如果现有对象中已存在）。

RCA Run 的原始候选文本不能代替已存储 Relation；ETSD 的正式图输入以 HCE Store 当前可解析的 Relation 为准。

## 1.3 本阶段不拥有的功能

| 能力 | 所属阶段 | Phase 3 处理方式 |
|---|---|---|
| 单条概念关系发现 | Phase 2 RCA | 只读取，不重做抽取 |
| 高阶模式与机制发现 | Phase 3 ETSD | 本阶段实现 |
| 理论 Lens 建立/系统比较 | Phase 4 | 只读引用既有 Lens |
| 跨学科 Framework 持续整合 | Phase 4 | 不自动生成 Framework |
| 主动研究缺口建议与用户审批 | Phase 5 PCD | 只记录结构发现出的待研究问题，不提交正式 Gap |
| 学习意图自然语言解析/工具界面 | 后续工具接入 | 本阶段只读取 HCE Learning Snapshot |

---

# 2. 核心概念定义

ETSD 内部需要严格区分以下对象：

## 2.1 Relation Graph（关系图）

由已存在 Concept / Relation / Claim / Evidence 构成的范围受限图视图。它是运行时计算结构，不是一个新的权威知识库。

## 2.2 Pattern（结构模式）

由确定性图算法识别的拓扑形态，例如 Chain、Branching、Convergence、Feedback Loop。Pattern 只说明关系如何组织，不自动证明因果机制。

## 2.3 Structure（高阶结构对象）

持久化的 HCE `structure` 对象，描述一组 Relation 如何形成某种模式、回答什么结构性问题、有哪些构成组件、证据、条件、边界和替代结构。

## 2.4 Mechanism（机制对象）

持久化的 HCE `mechanism` 对象，描述某个现象如何通过若干阶段、参与者、关系、条件、中介和反馈产生。Mechanism 不等于路径图：它必须说明运作过程与解释依据。

## 2.5 Candidate Theoretical Model（候选理论模型）

Phase 3 的输出可能接近理论模型，但本阶段不把它声明为完整理论或跨学科统一理论。它通常由一个或多个 Structure 与 Mechanism 组成，仍需要 Phase 4 进行 Lens 比较和框架整合。

---

# 3. ETSD 的八种结构模式

所有模式以 Phase 1 `PATTERN_TYPES` 为准，不得在代码中散落重复枚举。

| `pattern_type` | 识别目标 | 不允许的自动推断 |
|---|---|---|
| `chain` | 多条有向关系形成有序路径 | 不得仅因路径连续就宣称因果链 |
| `branching` | 一个节点沿多条关系分支连接多个节点 | 不得自动宣称同一原因导致多个结果 |
| `convergence` | 多个上游节点连接到一个共同节点 | 不得自动宣称多因一果 |
| `feedback_loop` | 经验证的有向反馈闭环 | 不得仅凭图中存在 cycle 就宣称反馈机制 |
| `conditional_structure` | 条件、促进、抑制、调节等关系形成的条件结构 | 不得遗漏条件与边界 |
| `multi_level` | 不同分析层次间存在明确连接 | 不得仅按学科名称猜测微观/中观/宏观 |
| `network` | 多节点、多边构成具有解释意义的连通子网 | 不得将任意大图都标记为理论网络 |
| `contradictory_structure` | 同一范围内出现竞争、挑战或相互冲突的解释 | 不得把不同研究对象或不同范围的差异误判为矛盾 |

### 3.1 拓扑与解释必须分离

例如：

`A explains B` + `B explains C` 可以产生一个解释关系 Chain；但不能仅由此生成“ A 导致 C”的因果结构。

图拓扑回答“连接方式是什么”；关系语义与 Claim 证据回答“这些连接究竟意味着什么”。两者必须分别保存。

---

# 4. 输入范围与关系图构建

## 4.1 Request 结构

建议实现程序 API：

```js
const request = {
  request_id: 'optional-caller-id',
  scope: {
    book_ids: [],
    chapter_refs: [],
    card_refs: [],
    concept_refs: [],
    claim_refs: [],
    schema_refs: [],
    allow_cross_book: false,
    discipline_filter: [],
    time_or_context_filter: null,
  },
  query: '',
  query_authorized: false,
  focus_snapshot_ref: null,
  lens_refs: [],
  generation_mode: 'within_scope',
  pattern_types: [
    'chain', 'branching', 'convergence', 'feedback_loop',
    'conditional_structure', 'multi_level', 'network', 'contradictory_structure'
  ],
  limits: {
    max_relations: 500,
    max_nodes: 300,
    max_pattern_candidates: 100,
    max_model_calls: 30,
    max_context_chars: 40000,
    max_depth: 4,
    batch_size: 30,
    model_timeout_ms: 90000,
  },
  policy: {
    allow_candidate_relations: true,
    allow_under_review_relations: true,
    allow_published_relations: true,
    allow_cross_book: false,
    create_mechanisms: true,
    create_structure_candidates: true,
    auto_publish_structures: false,
    require_adversarial_review: true,
  },
  dry_run: true,
}
```

参数仅为建议默认值；最终数值应服从 Phase 3 `HARD_LIMITS`，调用方不能突破硬上限。

## 4.2 Scope 是硬边界

ETSD 必须复用 Phase 2 修复后的统一 Scope Resolver，不得另写一个更宽松的范围系统。

- `within_chapter`：只允许该章节以及显式指定的该章节材料；
- `within_book`：只允许目标书籍；
- `within_scope`：允许多个已明确授权的来源，但跨书必须显式开启；
- query-only 范围必须有 `query_authorized=true`；
- 不可解析来源 lineage 的节点/关系必须排除，并记录 coverage warning；
- counterevidence 可以采用单独的挑战搜索 scope，但不得将范围外搜索结果伪装为原始 scope 内的支持证据。

## 4.3 图的节点类型

运行时 `GraphNode` 至少允许：

- HCE Concept；
- HCE Relation；
- Epistemic Claim；
- Ideational Schema；
- HCE Lens（只读上下文）；
- HCE Theory（只读上下文）；
- HCE Mechanism / Structure（已有结果的再分析输入）。

节点必须携带 typed ref、版本、lifecycle、validation、scope summary 和 source lineage。

## 4.4 GraphEdge 与 Hyperedge

二元 Relation 形成 `GraphEdge`；`arity=nary` 的 Relation 必须保留为 `Hyperedge`，不能拆成所有两两组合，否则会制造原始数据没有表达的 pairwise relations。

建议运行时结构：

```js
GraphEdge = {
  relation_ref,
  relation_type,
  family,
  directionality,
  from_ref,
  to_ref,
  participant_roles,
  claim_refs,
  evidence_refs,
  counterevidence_refs,
  scope_key,
  lifecycle_status,
  epistemic_statuses,
  derivation_kind,
}

Hyperedge = {
  relation_ref,
  relation_type,
  participants: [{ role, ref }],
  claim_refs,
  evidence_refs,
  scope_key,
  lifecycle_status,
}
```

## 4.5 Relation 纳入条件

默认纳入：

- `candidate`、`under_review`、`published` lifecycle 的关系，但在图上标记不同状态；
- validation 为 `passed` 或 `passed_with_warnings`；
- 所有关键 endpoint、Claim 和 evidence refs 可解析；
- source lineage 可满足本次 scope。

默认排除：

- `withdrawn`；
- 引用不可解析或来源版本失效；
- `validation.status=failed`；
- 参与者范围无法确认；
- 仅依赖 retrieval/vector similarity 而没有支持证据的关系。

`candidate` 关系可以参与探索，但生成的 Structure 只能保持 candidate / under_review；不能仅因多个 candidate edges 形成一个模式就提升为 supported。

## 4.6 Relation 语义权重

不得把 lifecycle 或 validation status 直接转换成“真值分数”。可以用于排序的指标必须拆开保存：

- source support coverage；
- claim epistemic status；
- evidence diversity；
- counterevidence presence；
- source revision stability；
- relation lifecycle；
- scope match；
- derivation kind。

若生成排序分数，必须可解释且不得命名为 truth_score。

---

# 5. 结构模式检测算法

优先使用确定性算法；模型不能决定哪些边存在。每个检测器返回 Pattern Candidate，不直接写 Store。

## 5.1 Chain

输入：兼容的有向边。

规则：

1. 构建有向路径；
2. 至少包含 2 条不同 Relation；
3. 中间节点必须严格相接；
4. 所有边都在同一个 scope key 内，或跨范围已获授权；
5. 不允许重复 Relation ref；
6. 路径分支处应拆分为不同候选，或转为 branching；
7. 关系类型不兼容时不得仅按节点连续性合成统一解释。

额外输出 `semantic_chain_kind`：`explanatory`、`conceptual_dependency`、`causal_candidate`、`process_sequence` 或 `mixed/undetermined`。`causal_candidate` 只有全部关键环节具备 causal Claim 与独立证据时才可使用。

## 5.2 Branching

规则：一个相同 source node 有两个或以上不同 target，并且至少两条有效有向边。输出分支数量、边 ref、公共 source、每条分支 scope 与 evidence coverage。

不得把一个 n-ary hyperedge 自动拆成 branching。

## 5.3 Convergence

规则：至少两个不同 source 指向同一个 target。输出每个上游路径以及是否有共同条件、机制解释或替代解释。

不得由拓扑本身宣称“多因一果”。

## 5.4 Feedback Loop

必须满足更强条件：

1. 至少两条不同有向 Relation 构成闭环；
2. 每条 Relation 都独立有效；
3. 两节点 reciprocal group 必须检查 A→B 与 B→A 的端点确实互反；
4. 反向边需要独立 Claim 和独立支持证据；
5. 若为三节点以上循环，必须逐边核验环内每条关系，不得仅凭同一 group id；
6. 关系类型必须具有反馈/循环语义，或存在 Claim 明确说明反馈机制；
7. 输出 `cycle_detected=true` 与 `feedback_interpretation_supported` 两个不同字段。

如果只检测到 graph cycle，但没有足够反馈语义证据，应记录为 `cycle_candidate`，不能将它解释为已验证反馈机制。

## 5.5 Conditional Structure

识别 `conditions`、`enables`、`inhibits`、`moderates`、`mediates` 等关系，但要求：

- `conditions` 字段非空；
- `boundary_conditions` 字段非空；
- 识别 moderator 与 mediator 时，必须有明确 relation type 或 Claim 支持；
- 条件缺失时只记录为结构缺口，不生成已支持条件结构。

## 5.6 Multi-level

只允许使用显式分析层次标记：`micro`、`meso`、`macro`，或一个经过配置注册的扩展层次集合。

层次标记来源必须可追溯，可存入 `extensions.etsd.level_annotations`，包含：

```js
{
  ref: { ref_type, ref_id },
  level: 'micro|meso|macro|registered-level',
  basis: 'source_explicit|user_supplied|agent_inference',
  evidence_refs: [],
  note: ''
}
```

不得根据 discipline 名称自动推定层次；不得把 micro/meso/macro 当作所有学科共用且无争议的自然分类。

## 5.7 Network

网络检测应使用有界诱导子图，不得把整个 HCE relation store 自动当作一个 network。

最低条件建议：

- 至少 4 个不同概念节点；
- 至少 4 条有效 Relation；
- 最大节点数和边数服从 request hard limits；
- 报告连通分量、孤立点、节点度、边类型分布和 scope coverage；
- 若子图主要由同一种泛化关系构成，降低为 needs_review，不创建正式结构。

网络连通不等于理论统一；结构描述必须保留内部子群和断裂。

## 5.8 Contradictory Structure

优先从已有 `supports`、`challenges`、`contradicts` 关系以及 Claim 的 scope、modality、epistemic status 中发现竞争结构。

必须检查：

- 是否讨论相同 explanandum；
- 是否在相同或可比较 scope；
- 是否存在命题内容冲突，而不是仅术语不同；
- 是否可能是不同历史时段、不同群体或不同条件下分别成立；
- 每个竞争解释是否有独立证据。

输出竞争模型集合，不以投票、关系数量或向量相似度决定谁“胜出”。

---

# 6. 从 Pattern 到 Structure

## 6.1 Structure 对象映射

复用 Phase 1 `structure` builder，建议至少填写：

```js
{
  object_type: 'structure',
  lifecycle_status: 'candidate',
  title: '候选结构：…',
  scope: { disciplines, traditions, time_range, geography, conditions, exclusions },
  data: {
    structure_key: 'stable-semantic-key',
    pattern_type: 'chain|branching|convergence|feedback_loop|conditional_structure|multi_level|network|contradictory_structure',
    structural_question: '该结构试图回答的结构性问题',
    component_refs: [/* hce_relation / hce_mechanism / hce_concept refs */],
    ordered_stages: [
      {
        stage_id, ordinal, description,
        participant_refs: [],
        relation_refs: [],
        claim_id,
        evidence_refs: []
      }
    ],
    participant_roles: [],
    conditions: [],
    inference_description: '从组件与关系推导出该结构的明确步骤',
    derived_from_refs: [],
    supporting_claim_refs: [],
    counterevidence_refs: [],
    alternative_structure_refs: [],
    scope_and_limits: '适用范围与限制',
    validation_findings: [],
    discovery_stage: 'observed_pattern|candidate_mechanism|candidate_structure|supported_for_scope|contested|rejected'
  },
  provenance: {
    created_by: 'agent',
    derivation_kind: 'agent_inference|cross_source_synthesis',
    derived_from: [/* upstream relations/claims/evidence refs */],
    generation_run_id: 'etsd_run_…',
    prompt_snapshot_id: null,
    change_reason: 'ETSD 结构发现'
  }
}
```

`structure_key` 是新增语义键，需保存在 `data` 或受控 extension 中，并在 ID 生成器中参与身份计算。

## 6.2 Structure identity

当前 `structureId()` 以 structural question 与 pattern type 作为主要身份输入，粒度不足以区分多个不同子图。Phase 3 必须：

1. 增加显式 `structure_key`；
2. 结构 key 由 pattern type、规范化组件 Relation refs、关键 Concept refs、scope key、可选 lens/theory context key 确定；
3. 排序不应破坏有序 chain 的语义；Chain 的顺序必须参与 key；Branching/Network 的无序成员应规范化排序；
4. 新 ID 算法必须兼容已存在的旧 ID；不得静默重写现有对象 ID；
5. 若发现相同旧 ID 但组件内容不同，应将其列为 identity conflict，不覆盖。

## 6.3 结构版本变化

- 相同结构、仅增加新证据：使用 `reviseHceObject()`，说明增加证据的理由；
- 结构成员实质变化：优先产生新候选对象，或由人工判断是否对同一对象 revise；
- 竞争解释不同：保留多个 Structure，通过 `alternative_structure_refs` 关联；
- 新证据推翻原结构：将原结构转为 `contested` / `rejected` discovery stage，生命周期和版本历史保留，不删除。

---

# 7. 从 Structure 到 Mechanism

## 7.1 何时创建 Mechanism

只有当 ETSD 能说明某现象如何通过多个环节发生时，才生成 Mechanism。单纯的 chain 或 network 不足以自动生成机制。

Mechanism 候选至少需要：

- 明确 `explanandum`；
- `mechanism_type`；
- 一个或多个带证据的 `stages`；
- 输入与输出；
- enabling / trigger conditions；
- 关键 mediator / moderator（如适用）；
- 替代机制或明确说明尚未找到；
- failure conditions / scope note；
- 对应的 relation / claim / evidence refs。

## 7.2 Mechanism 对象映射

```js
{
  object_type: 'mechanism',
  lifecycle_status: 'candidate',
  title: '候选机制：…',
  scope: { /* explicit applicability */ },
  data: {
    mechanism_key: 'stable-semantic-key',
    explanandum: '需要解释的现象',
    mechanism_type: 'process|causal_candidate|constitutive|interpretive|functional|undetermined',
    inputs: [],
    stages: [
      {
        stage_id, ordinal, description,
        participant_refs: [],
        relation_refs: [],
        claim_id,
        evidence_refs: []
      }
    ],
    enabling_conditions: [],
    trigger_conditions: [],
    moderators: [],
    mediators: [],
    feedback_relation_refs: [],
    outputs: [],
    alternative_mechanisms: [],
    failure_conditions: [],
    scope_note: '适用范围',
    linked_theory_refs: [],
    linked_schema_refs: []
  },
  provenance: { /* full source trace */ }
}
```

注意：`mechanism_type` 如果目前 Phase 1 validator 没有枚举白名单，应在 Phase 3 定义一个受控枚举和 migration/validator version，而不是任由模型输出自由字符串。

## 7.3 Mechanism 不等于因果声明

- `process` 可以描述文本支持的过程顺序；
- `interpretive` 可以描述解释性机制；
- `constitutive` 可以描述构成关系；
- `causal_candidate` 必须引用 causal Claim、条件、替代解释和混杂因素；
- `undetermined` 用于现有材料不足以判定机制性质的情况。

模型不得把“先后顺序”自动改写为“因果关系”。

---

# 8. Pattern → Structure → Mechanism 的工作流水线

建议新增以下目录：

```text
lib/hce/etsd/
├── index.js
├── constants.js
├── scope.js
├── graph-builder.js
├── eligibility.js
├── topology/
│   ├── index.js
│   ├── chain.js
│   ├── branching.js
│   ├── convergence.js
│   ├── feedback-loop.js
│   ├── conditional.js
│   ├── multi-level.js
│   ├── network.js
│   └── contradiction.js
├── candidate-builder.js
├── structure-normalizer.js
├── mechanism-builder.js
├── interpretation.js
├── validator.js
├── deduplicator.js
├── run-store.js
├── orchestrator.js
└── prompts/
    ├── interpret-pattern.md
    ├── propose-mechanism.md
    └── adversarial-review.md
```

最终文件分拆可按现有插件习惯微调，但各职责必须逻辑分离。

## 8.1 Step A — Resolve Scope

重用修复后的 RCA scope contract。建立不可变 ETSD scope snapshot；保存 request、generation mode、book lineage、focus snapshot hash 和 limits。

## 8.2 Step B — Load Eligible Relations

以分页方式读取 Relation，不允许无界 `listHceObjects('relation')` 全量载入。每个 Relation 必须经过引用、Evidence、Claim、Lifecycle、Scope 和 Source Version 检查。

## 8.3 Step C — Build Typed Graph

生成 nodes / edges / hyperedges；记录每条 edge 的 relation ref、参与者角色、scope、来源、Claim 和 evidence。只把可解析、范围内的关系加入拓扑计算。

## 8.4 Step D — Detect Patterns

确定性 detectors 产生候选 motif，并保留：

- detector name / version；
- 节点和边 refs；
- topology invariants；
- scope key；
- detection trace；
- excluded edges 及排除原因。

## 8.5 Step E — Generate Candidate Interpretation

可调用模型解释固定子图。模型接收的上下文只包括被选中的 nodes、edges、Claims、evidence excerpts、lens refs（若授权）与当前学习侧重快照。

模型输出只能引用已有 `ref_id` 和 `evidence_ref_id`；若提出新节点或关系，必须作为 `unresolved_questions` 或 `future_relation_hypotheses` 输出，不能直接加入当前图。

## 8.6 Step F — Build Structure / Mechanism Draft

代码将模型解释映射到 Phase 1 `structure` / `mechanism` builder；模型不能生成 object ID、version、lifecycle、evidence locator 或 source revision。

## 8.7 Step G — Adversarial Review

对候选结构反问：

- 是否只是表面拓扑相似？
- 中间是否缺少必要关系？
- 是否把相关关系错误解释为因果？
- 是否遗漏反向关系、调节变量或替代路径？
- 是否存在范围混合或跨书来源越权？
- 是否有反例可以破坏结构？
- 是否存在另一个同样合理但理论前提不同的结构？

## 8.8 Step H — Validate and Persist

先 dry-run；生成结构化 validation report。候选结构默认 `candidate` 或 `under_review`，不得自动 `published`。用户或后续治理流程批准后才可进入发布状态。

---

# 9. ETSD 认知校验体系

ETSD validator 至少分为九层：

| 层 | 检查内容 |
|---|---|
| 1. Object Contract | Phase 1 envelope / type / ID / version |
| 2. Reference Integrity | 所有 component / stage / Claim / Relation / Evidence refs 可解析 |
| 3. Scope Integrity | 节点、边、证据和 Claim 均在授权范围内 |
| 4. Topology Integrity | pattern-specific graph invariants 成立 |
| 5. Semantic Compatibility | 关系类型的语义可组成所声明模式 |
| 6. Mechanism Integrity | 阶段、条件、输入、输出和反馈逻辑完整 |
| 7. Evidence & Provenance | 每一关键结构环节可追溯到证据，推论有来源 |
| 8. Countermodel / Counterevidence | 反例、替代结构、竞争机制已检查或明确标记未检查 |
| 9. Identity / Version Integrity | ID 唯一性、幂等、历史版本和来源版本一致 |

### 9.1 校验通过不等于理论为真

`validation.ok=true` 只表示结构与治理规则通过；不能将其映射为“理论已被证明”。

### 9.2 Discovery stage 与 lifecycle 分离

`discovery_stage` 描述结构发现阶段；`lifecycle_status` 描述对象治理状态；Claim 的 `epistemic_status` 描述主张认识论状态。三者不得混用。

建议映射：

- `observed_pattern`：可保存为 draft/candidate，表示算法观察到拓扑；
- `candidate_mechanism`：candidate / under_review；
- `candidate_structure`：candidate / under_review；
- `supported_for_scope`：只能表示在特定 scope 内有多项证据支持，仍不等于普遍真理；发布仍需治理批准；
- `contested`：保留竞争解释与反例；
- `rejected`：保留历史，不删除。

---

# 10. 竞争性结构与替代机制

ETSD 不得只生成一个“最佳模型”。

如果同一组证据可以组织成多个合理结构，或者不同理论关系产生冲突，系统必须保留多个候选：

- `alternative_structure_refs`：互相竞争的 Structure；
- `alternative_mechanisms`：竞争机制说明；
- `counterevidence_refs`：挑战当前结构的证据；
- `validation_findings`：记录各模型的优势、缺陷和未决事项。

比较维度至少包括：

- 解释目标是否相同；
- 前提是否相容；
- 所需假设数量；
- 来源与证据覆盖；
- 能否解释反例；
- 适用范围；
- 解释盲点。

不要用一个未经论证的总分把竞争理论排成绝对排名。

---

# 11. Learning Focus 的只读使用

ETSD 可以读取 Phase 1 生成的不可变 Learning Intent Snapshot，用来决定本次结构发现关注什么，例如：

- 哪些关系模式优先检查；
- 哪些机制问题优先解释；
- 预期输出偏向解释机制还是设计迁移；
- 哪些理论视角可作为分析上下文。

但学习侧重只能调整注意力、候选排序和解释深度，不能：

- 改写 Relation 的证据；
- 改写 Claim 的 epistemic status；
- 删除不符合用户期待的反例；
- 降低反证检索要求；
- 自动改变长期 / 书籍 / 任务 Focus Profile。

ETSD Run 必须存储 focus snapshot ref 和 hash，保证之后可以复现当时的分析范围。

---

# 12. Run、恢复、取消与幂等

建议建立独立 ETSD Run 目录，使用 `lib/core/paths.js` 添加 layout helper；不要硬编码绝对路径。

推荐运行文件：

```text
reports/hce/etsd-runs/<etsd_run_id>/
├── run.json
├── graph-manifest.json
├── graph-nodes.jsonl
├── graph-edges.jsonl
├── patterns.jsonl
├── candidates.jsonl
├── validations.jsonl
├── checkpoints.jsonl
└── summary.md
```

该路径为建议布局，最终必须经 `paths.js` helper 统一构建。

Run 应具有：

- protocol version；
- immutable scope + focus snapshot；
- source/relation revision hashes；
- graph counts / excluded counts；
- detector versions；
- model adapter / label；
- limits / policy；
- checkpoint；
- cancel flag；
- summary / warnings / errors。

API 至少提供：

```js
buildEtsdGraph(context, request)
detectEtsdPatterns(context, graph, request)
proposeEtsdStructures(context, request)   // always dry-run
runEtsd(context, request)                // default dry-run
getEtsdRun(context, runId)
listEtsdRuns(context)
listEtsdCandidates(context, runId, filters)
commitEtsdCandidates(context, runId, candidateIds, policy)
cancelEtsdRun(context, runId)
resumeEtsdRun(context, runId)
```

约束：

1. 候选提交时重新验证全部 relation refs、claim refs、evidence refs、scope 和 source revisions；
2. 不得信任 Run JSONL 中保存的 validation result 作为唯一提交依据；
3. 提交前检测对象 ID 冲突；
4. Structure / Mechanism 写入失败不能删除原始 Relation 或 Claim；
5. 多对象写入目前可能不是跨文件事务，必须记录 orphan / partial commit，并提供恢复报告；
6. 不更改 RCA Run 状态或内容；
7. 不操作章节学习状态机、OCR 状态或 `humanities-kb-live` 之外的任何外部目录。

---

# 13. 性能与资源限制

ETSD 的图算法可能组合爆炸，必须明确复杂度预算。

建议采用：

- scope-first 分批加载；
- 先按组件/关系类型筛选，再建局部图；
- 限制最大节点、边、深度和候选数；
- 使用确定性 detector，不做全图穷举路径；
- Chain 限定最大路径长度；
- Feedback cycle 只在限定节点数和边数的子图中检测；
- Network 检测采用连通分量与受限子图；
- 模型调用按固定 batch，硬超时、AbortSignal 和调用上限；
- 每个 detector 产生 checkpoint；
- 内存中不得保存整本书全文，只保留必要 evidence excerpt 和 refs。

达到预算上限时，必须返回 `partial` / `truncated` / `needs_scope_split` 状态和覆盖报告，不得静默声称完成整库分析。

---

# 14. 提示词与模型边界

## 14.1 Pattern Interpretation Prompt

模型的工作内容：

- 解释确定性 detector 给出的 pattern；
- 说明子图中的关系如何共同回答 structural question；
- 指出缺失环节和不兼容边；
- 提出竞争解释；
- 为每个关键解释引用给定 relation / claim / evidence refs。

模型禁止：

- 增加输入中不存在的节点或关系；
- 创建假页码、假引用、假 source version；
- 将文本相似度写成关系；
- 将路径顺序写成因果链；
- 把不同理论前提强行统一；
- 省略反例以满足用户学习侧重。

## 14.2 Mechanism Proposal Prompt

输出必须区分：

- source-explicit mechanism；
- cross-source synthesis；
- agent-inferred candidate mechanism；
- exploratory hypothesis。

每个 stage 必须映射到已有 Relation / Claim / Evidence；无法映射时列为 unresolved stage，不得创建虚构引用。

## 14.3 Adversarial Review Prompt

复核者的任务是攻击结构，而不是帮助它通过。必须检查结构是否由错误的方向、缺失的中间关系、混淆的概念、越权的来源或不成立的因果前提构成。

---

# 15. 建议测试目录

```text
test/
├── fixtures/etsd-fixture.mjs
├── hce-etsd-graph-check.mjs
├── hce-etsd-scope-check.mjs
├── hce-etsd-chain-check.mjs
├── hce-etsd-branching-check.mjs
├── hce-etsd-convergence-check.mjs
├── hce-etsd-feedback-check.mjs
├── hce-etsd-conditional-check.mjs
├── hce-etsd-multilevel-check.mjs
├── hce-etsd-network-check.mjs
├── hce-etsd-contradiction-check.mjs
├── hce-etsd-structure-validation-check.mjs
├── hce-etsd-mechanism-validation-check.mjs
├── hce-etsd-version-check.mjs
├── hce-etsd-run-recovery-check.mjs
├── hce-etsd-idempotency-check.mjs
├── hce-etsd-performance-check.mjs
└── hce-etsd-benchmark-check.mjs
```

## 15.1 必须包含的合成测试

### A. Chain

- 有效 3 段解释路径；
- 中间节点断开；
- 边方向相反；
- 其中一条边为 symmetric；
- 只有关系相似、节点未连接；
- 有向路径不能自动升级为 causal chain。

### B. Branching / Convergence

- 单源多目标；
- 多源共同目标；
- 伪分支（其实是不同 scope）；
- n-ary hyperedge 不得拆为多个 pairwise edges。

### C. Feedback

- 两条真正反向且 Claim/evidence 独立的关系；
- 两条同方向关系；
- 两条边共享同一 evidence；
- 同 group id 但端点不是相反方向；
- 一个闭环但关系语义不是 feedback；
- 多节点环中缺少一个关键 edge。

### D. Conditional / Multi-level

- 有条件和边界；
- 有条件无边界；
- 无显式层次标注；
- 层次标注来自 user inference 与 source explicit 的区分；
- 跨层边的证据缺失。

### E. Network / Contradiction

- 连通与非连通子图；
- 网络规模超过上限；
- 关系大多为低质量 candidate；
- 相同问题、相同范围的互相挑战 Claim；
- 不同历史时期的差异不能误报为逻辑矛盾。

### F. References / Persistence

- dangling relation ref；
- dangling stage claim id；
- dangling stage evidence ref；
- invalid participant ref type；
- stale source revision；
- structure ID collision；
- mechanism ID collision；
- dry-run 不写正式对象；
- commit 再校验；
- retry 不重复创建；
- 中断恢复不会重复提交或丢失候选。

## 15.2 人工标注质量基准

必须建立至少 20 个真实文本结构发现 case（先以 20 个小样本开始，不要求大规模），人工标注：

- 允许纳入的关系 refs；
- 正确 pattern type；
- 不应连接的关系；
- 是否需要 Mechanism；
- 关键条件和边界；
- 主要反例/竞争结构；
- 对 evidence refs 的最小要求。

报告至少给出：

- pattern precision / recall；
- structure component precision；
- unsupported mechanism rate；
- false causal interpretation rate；
- scope leakage rate；
- evidence completeness；
- human reviewer overturn rate。

不得用纯合成 fixture 的通过率替代人工标注质量报告。

---

# 16. 端到端验收场景

建议使用一个可控的研究主题作为第一条完整链路，例如“仪式重复、群体认同与群体边界”。使用测试知识卡和 Claim 建立若干已审阅 Relation。

期望 ETSD：

1. 读取范围内关系；
2. 检测一个有证据的 Chain 或 Branching；
3. 发现可能的 Feedback Loop，但在缺少独立证据时只输出候选；
4. 生成一个 `Structure` 草案；
5. 在确有阶段机制证据时生成 `Mechanism` 草案；
6. 指出替代解释、缺失环节和适用边界；
7. dry-run 默认不写 HCE Store；
8. 用户选定候选提交后，重新验证并保存版本；
9. 新证据加入后能够 revise 或建立竞争结构，不覆盖历史。

验收不以“模型生成了一段听起来有道理的理论”为通过标准；以关系 ref 正确、拓扑正确、证据可回查、范围受控、机制不夸大为标准。

---

# 17. 代码变更边界

## 17.1 允许新增

- `lib/hce/etsd/`；
- `test/fixtures/etsd-fixture.mjs` 与 `test/hce-etsd-*.mjs`；
- `reports/hce/phase3-*.md` 与 JSON 测试结果；
- `lib/core/paths.js` 的 ETSD Run layout helpers；
- `lib/hce/index.js` 的 additive API export；
- 必要的 Phase 1 validator / ID generator 兼容性补强。

## 17.2 除非 Phase 0 证明必要，否则禁止修改

- OCR、PDF 解析、导入/删除知识卡主流程；
- `lib/learn/` 章节学习状态机；
- `lib/knowledge/schema.js` 的旧知识卡类型；
- `lib/schema/` 十层图式的含义和存储协议；
- `lib/genealogy/edges.js` 的 E1–E5 谱系规则；
- `lib/linguistics/` L0–L7 语言分析协议；
- SQLite embedding/index schema；
- Harness 工具的可见性三名单；
- Agent.md / system prompt / Harness 权限。

## 17.3 不得做

- 不运行任何针对 `humanities-kb-live` 的写入、迁移、重建、清理或批量处理；
- 不因 ETSD 需要而复制整个 live knowledge base 到新存储；
- 不建立第二个向量库；
- 不把旧知识卡关系批量自动转成 HCE Relation；
- 不把所有 HCE Relation 无上限加载到内存；
- 不自动 publish Agent-inferred structure；
- 不把 Phase 3 变成 Phase 4 跨学科 Framework 生成或 Phase 5 PCD。

---

# 18. 实施步骤

## Phase 3.0 — Preflight / 代码核验

1. 读取当前工作区 `lib/hce/` 真实源码；
2. 核对 Phase 1 / Phase 2 公开 API 和当前导出哈希；
3. 修复 Phase 2 源码审阅报告中的全部 P1；
4. 增强 Structure / Mechanism validator；
5. 定义 `structure_key` / `mechanism_key` 与向后兼容策略；
6. 运行 Phase 1、Phase 2、插件全量回归。

交付：`reports/hce/phase3-preflight.md`。

**若 P1 未全部解决，不得进入真实知识库 ETSD 运行。**

## Phase 3.1 — Scoped Graph Foundation

实现 ETSD scope、eligible relation reader、GraphNode/GraphEdge/Hyperedge 与 graph manifest；先不接模型。

交付：graph unit tests、coverage report。

## Phase 3.2 — Deterministic Pattern Detectors

逐一实现八种模式；每种 detector 独立测试、独立版本号、独立排除理由。

交付：pattern detector APIs 与基准报告。

## Phase 3.3 — Structure Candidate Builder

将 pattern candidate 映射到 Phase 1 Structure；实现稳定 `structure_key`、去重、对比和竞争结构 refs。

交付：Structure draft / validator / idempotency tests。

## Phase 3.4 — Mechanism Candidate Builder

只有证据支持时才创建 Mechanism；实现 stage links、conditions、alternative mechanisms、failure conditions 和 `mechanism_key`。

交付：Mechanism draft / validator / causal guard tests。

## Phase 3.5 — Model Interpretation & Adversarial Review

为固定图子结构生成解释草案，运行 adversarial review；模型只可引用既有 refs。

交付：prompt snapshots、malformed-output tests、hallucinated-ref tests。

## Phase 3.6 — Run / Commit / Recovery

实现 ETSD Run、checkpoint、cancel、resume、explicit commit、source revision recheck、idempotent storage。

交付：run-store / crash recovery / concurrency tests。

## Phase 3.7 — Real-text Human Benchmark

在临时 root 中使用人工标注小样本，记录 precision / recall / unsupported mechanism / false causal interpretation / scope leakage。

交付：`phase3-etsd-benchmark.json`、`phase3-etsd-benchmark-report.md`。

## Phase 3.8 — Final Regression & Delivery

运行全部 HCE、RCA、旧模块与插件回归；生成完整实施报告和变更清单。

交付：

- `reports/hce/phase3-etsd-implementation-report.md`
- `reports/hce/phase3-etsd-test-results.json`
- `reports/hce/phase3-etsd-regression-run.json`
- `reports/hce/phase3-etsd-benchmark-report.md`

---

# 19. 总体验收标准

所有 hard invariants 必须通过：

- [ ] ETSD 只读取 scope 内 Relation；跨书权限不能被 query 检索绕过。
- [ ] 不把 retrieval similarity 当作图边。
- [ ] n-ary relation 保持 hyperedge，不转换为伪 pairwise edges。
- [ ] symmetric relation 不被误读为有向边。
- [ ] feedback loop 必须通过端点、独立 Claim、独立 evidence 与语义校验。
- [ ] Chain 不自动变为因果链。
- [ ] Multi-level 必须有显式分析层次来源。
- [ ] Contradictory structure 必须比较相同问题与可比较 scope。
- [ ] 每个 Structure 的关键组件都有可解析 relation / claim / evidence refs。
- [ ] 每个 Mechanism stage 都有有效 Claim / Relation / Evidence 之一，且引用逐项可解析。
- [ ] `structure_key` / `mechanism_key` 不发生静默身份冲突。
- [ ] dry-run 不写正式 Structure / Mechanism。
- [ ] commit 时重新读取来源版本并重新校验。
- [ ] 推论和原文陈述严格区分。
- [ ] 反例和竞争结构不会被自动丢弃。
- [ ] run 可以取消、恢复、幂等提交。
- [ ] 所有运行都使用临时 root，不访问 `humanities-kb-live`。
- [ ] Phase 1、Phase 2、旧模块和插件全量回归无新失败。
- [ ] 人工标注 benchmark 报告明确区分算法拓扑正确性与模型解释质量。

## 19.1 不允许作为验收证据的内容

以下均不能单独证明 ETSD 成功：

- 只展示一张图；
- 只展示模型生成的一段理论叙述；
- 只显示生成了多少 Structure；
- 只报告单元测试通过数量；
- 只报告模型自评置信度；
- 只用合成数据集测试，没有真实文本人工标注。

---

# 20. 最终交付要求

Agent 完成 Phase 3 后，必须向用户说明：

1. 修改了哪些文件；
2. 每个 ETSD 模块的职责与 API；
3. 八种 Pattern detector 的实际实现状态；
4. Structure / Mechanism 对象如何保存、版本化和引用来源；
5. 哪些候选是 Agent 推论，哪些来自作者明确陈述；
6. 反例检索与竞争结构如何保留；
7. Phase 2 P1 修复如何测试；
8. 所有测试的实际命令、退出码和结果；
9. 人工标注 benchmark 的数据量与真实指标；
10. 仍未解决的限制；
11. 回滚步骤；
12. 明确声明没有对 `humanities-kb-live` 执行写入或迁移。

---

# 21. 给 Harness Agent 的最终执行指令

请严格按 Phase 3.0 → 3.8 的顺序执行。先审查当前工作区，不要假定源码与本任务书或历史报告完全一致。所有现有 API 必须通过源码核验后才能调用。发现接口差异时，先在 `phase3-preflight.md` 记录证据、影响和最小修复方案。

本任务的成功标准不是“生成一个复杂理论”，而是建立一套可审计的结构发现机制：它能够从真实且可追溯的局部关系中发现高阶模式，解释这些模式在什么条件下具有意义，记录竞争解释与反例，并把成熟度不同的结构作为可版本化对象保存。

**不得跳过前置修复，不得越权访问生产知识库，不得自动发布 Agent 推论，不得将结构相似误写为理论等价或因果关系。**
