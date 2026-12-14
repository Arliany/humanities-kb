# HCE Harness 普通工具入口接入工程任务书

**项目：** humanities-kb / Holistic Conceptualization Engine（HCE）  
**任务类型：** Harness Tool Surface Integration  
**目标执行者：** DeepSeek Harness Agent  
**依据源码：** `humanities-kb-源码全量导出(3).md`（2026-11-30 版本，357 个内联文件块）  
**目标：** 让 Harness Agent 能在正常对话中调用 HCE，针对知识库中明确指定的材料，执行可追溯、可校验、可审查的结构化认知分析。  
**重要定位：** 本任务是“工具入口与运行适配”，不是重写 HCE，也不是开放无审批的自主知识写入。

---

## 0. Agent 执行总指令

请基于当前 `humanities-kb` 工作树，为已经存在的 HCE 程序化 API 建立正式 Harness 工具入口，使 Agent 能够在 Harness 会话中通过工具调用 HCE 进行理论画像、认知透镜生成、独立透镜应用、解释比较，以及受控的跨学科框架探索。

**不得把本任务做成只增加几个空工具定义。** 必须完成真实模型适配、知识库根目录绑定、工具可见性、参数校验、运行状态持久化、候选结果回传、超时与取消处理，以及目标 Harness 会话端到端测试。

### 本次交付必须遵守的五条原则

1. **复用现有 HCE。** 以 `lib/hce/index.js` 已导出的 `phase4` API 为主要调用入口；不得复制一套理论/透镜/框架数据模型，不得新建第二个 HCE 数据库。
2. **先候选、后审查。** 第一版 Harness 工具只能创建 Phase 4 Run 和候选结果；默认强制 `dry_run: true`，不允许自动提交 Theory、Lens、Framework 到正式 HCE 对象库。
3. **材料范围必须显式。** 每次思考都必须提供至少一个明确 locator（书籍、章节、知识卡、概念、Claim、Schema 或既有 HCE 对象）；禁止只给一个自然语言问题就触发全库综合。
4. **模型调用必须真实可用。** HCE 的 RCA/Phase 4 模型层需要 `context.chat` 或 `context.rcaChat`，而当前普通工具 `openBase()` 返回的是 `llm` 服务对象。必须接好适配器，不能把“有 ctx.llm”误认为“已有 context.chat”。
5. **保持知识论边界。** HCE 输出是基于指定材料生成的候选解释，不是模型的隐含思维过程，也不是已经确立的真理。输出必须保留来源、Evidence、验证状态、争议和未决问题。

本任务完成后，用户应当能够在 Harness 的 `humanities` preset 会话中直接要求 Agent：

> “请调用 HCE，对我指定的材料开展理论画像和多透镜比较。先不要写入正式知识库，把候选结果和证据依据交给我审阅。”

Agent 应当能够实际调用 `hce_think`，而不是仅凭普通语言模拟 HCE 的流程。

---

## 1. 当前源码事实与接入缺口

实施前先确认以下事实，不得重新设计已经存在的模块：

### 1.1 HCE 已有程序化 API

当前 `lib/hce/index.js` 已导出：

- `phase4`：Theory Profile、Cognitive Lens、Independent Application、Comparative Lens Analysis、Bridge、Framework、Run/Report/Candidate/Cancel/Commit 等 API；
- `pcd`：Research Gap、Gap 审批、Focus 提案等 Phase 5 API；
- `phase6`：受治理研究执行、实践迁移、观察裁决和复核等 Phase 6 API；
- 同时保留 HCE 通用模型、对象存储、验证、引用解析、Evidence 和 Focus API。

本任务第一版只正式接通 **Phase 4 的探索性思考入口及其运行查询入口**。Phase 5 / Phase 6 暂不开放自动执行工具；它们涉及用户审批和研究执行权限，应另立工具权限任务。

### 1.2 当前 Harness 工具架构

当前入口结构为：

- `index.js`：`apply()` 注册工具；维护 `READ_ONLY`、`TIMEOUTS`、`GLOBAL_TOOLS`；
- `lib/tools/index.js`：`buildTools(plugin)` 定义工具；`run()` 包装器负责打开知识库、结构化错误处理和关闭索引；`openBase()` 返回 `{ root, index, config, llm }`；
- `requireBase(root)`：确认知识库已初始化；
- `buildTools()` 的普通工具当前以 `hkb_*` 命名；`hkb_ask` 是当前全局工具，其余按现有 `toolScope` / `humanities` preset 规则注册。

当前还没有正式 `hce_*` 工具入口。不得绕过 `index.js` 的统一注册流程，也不得在工具回调中另行自行解析知识库根目录。

### 1.3 模型适配存在关键断点

HCE 的 `callRcaChat()` 从 `context.rcaChat` 或 `context.chat` 读取模型函数；当前 `openBase()` 只提供 `context.llm`。插件已有 `lib/learn/providers.js` 的 `buildChat()` / `dshChat()`，可以把 Harness 的 `ctx.llm.stream()` 包装为 HCE 所需的 `chat(prompt, options)`。

因此应复用现有 `buildChat()`，并将其结果注入 HCE 运行上下文：

```js
const chat = buildChat(
  {
    provider: 'dsh',
    routeProvider: route.provider ?? 'deepseek-account',
    model: route.model ?? 'deepseek-flash',
  },
  { llm: context.llm },
)

const hceContext = {
  ...context,
  chat,
  rcaChat: chat,
  modelLabel: `${route.provider ?? 'deepseek-account'}:${route.model ?? 'deepseek-flash'}`,
}
```

上面是适配方向示例。Agent 必须核实当前 `buildChat()` 的实际导出、参数和流式行为，再按当前源码实现；不得复制一套不同的模型流解析器。

### 1.4 Phase 4 默认行为需要由工具层明确覆盖

当前 Phase 4 `DEFAULT_POLICY.interpret_with_model` 是 `false`。如果 Harness 工具只传默认配置，部分理论解释和对抗审查不会真实调用模型。

`hce_think` 必须显式采用：

```js
policy: {
  interpret_with_model: true,
  require_adversarial_review: true,
  auto_publish: false,
  allow_cross_book: false,
}
```

其中 `allow_cross_book` 只允许由明确的用户范围参数决定，默认 `false`。`auto_publish` 强制 `false`，不得允许模型或工具参数覆盖。

### 1.5 Phase 4 已有 dry-run 与运行记录机制

`runPhase4(context, request)` 通过 `request.dry_run === false` 决定是否调用正式提交逻辑。即使 dry-run，也会写入 Phase 4 Run、候选、Validation、Checkpoint、Manifest 和 Summary 等运行记录。

因此，工具输出中必须如实说明：

- `dry_run: true` 不写入正式 Theory / Lens / Framework 对象库；
- 但会在当前知识库内保存本次运行记录和候选文件；
- 不能把 dry-run 描述成“完全不写入任何文件”。

---

## 2. 本次开发范围

### 2.1 必须交付的 Harness 工具

第一版采用“三工具”结构，避免让 Agent 面对过多零散的底层 API：

| 工具名 | 职责 | 读写性质 |
|---|---|---|
| `hce_think` | 发起一次范围受限的 HCE Phase 4 认知分析 | 会调用模型，并写入 Run/Candidate/Report 运行文件；默认不提交正式 HCE 对象 |
| `hce_think_status` | 查询运行状态、运行列表或取消运行 | list/get 为只读；cancel 会修改 Run 状态 |
| `hce_think_candidates` | 按 Run ID 查看 Theory / Lens / Framework 候选及验证摘要 | 只读 |

### 2.2 本次明确不交付的工具

第一版**不要**注册以下能力：

- `hce_commit_candidates`：正式提交 Theory / Lens / Framework；
- `hce_approve_gap` / `hce_change_focus`：批准 Research Gap 或修改 Learning Focus；
- `hce_start_research_execution`：启动 Phase 6 正式研究执行；
- 任何自动发布、自动批准或自动修改既有理论对象的工具。

原因：当前 `commitPhase4Candidates()` 是程序化提交接口，不等于它已经具备可验证的 Harness 用户审批机制。不得把“Agent 决定调用提交工具”当成“用户批准”。正式审批入口必须另行设计，让用户确认动作、候选对象、版本和变更摘要，并记录真实 user actor、confirmed 标记和理由。

### 2.3 本次允许的分析类型

`hce_think` 使用一个 `mode` 参数，映射到现有 `runPhase4()` 的 stages：

| mode | stages | 结果 |
|---|---|---|
| `theory_profile` | `['theory']` | 只生成理论画像候选和验证报告 |
| `lens_study` | `['theory', 'lens']` | 生成理论画像与认知透镜候选 |
| `comparative_study` | `['theory', 'lens', 'application', 'comparison']` | 对相同材料进行独立透镜应用与比较；至少需要两个可用 Lens |
| `framework_exploration` | `['theory', 'lens', 'application', 'comparison', 'bridge', 'framework']` | 探索性生成 Bridge / Framework 候选；必须提示尚未经过独立人工学术基准验收 |

所有模式都调用现有 `phase4.runPhase4()`，不得在 Harness 工具中重新实现 Theory、Lens 或 Framework 生成逻辑。

---

## 3. 工具参数合同

### 3.1 `hce_think`

建议参数 Schema（以当前 Harness tool schema 规范落地，所有工具均 `additionalProperties: false`）：

```json
{
  "type": "object",
  "properties": {
    "mode": {
      "type": "string",
      "enum": ["theory_profile", "lens_study", "comparative_study", "framework_exploration"]
    },
    "research_question": {
      "type": "string",
      "minLength": 4,
      "maxLength": 2000
    },
    "scope": {
      "type": "object",
      "properties": {
        "books": { "type": "array", "items": { "type": "string" }, "maxItems": 10 },
        "chapters": { "type": "array", "items": { "type": "string" }, "maxItems": 50 },
        "cards": { "type": "array", "items": { "type": "string" }, "maxItems": 100 },
        "concepts": { "type": "array", "items": { "type": "string" }, "maxItems": 100 },
        "claims": { "type": "array", "items": { "type": "string" }, "maxItems": 100 },
        "schemas": { "type": "array", "items": { "type": "string" }, "maxItems": 50 },
        "theories": { "type": "array", "items": { "type": "string" }, "maxItems": 30 },
        "lenses": { "type": "array", "items": { "type": "string" }, "maxItems": 30 },
        "mechanisms": { "type": "array", "items": { "type": "string" }, "maxItems": 50 },
        "structures": { "type": "array", "items": { "type": "string" }, "maxItems": 50 },
        "frameworks": { "type": "array", "items": { "type": "string" }, "maxItems": 30 },
        "allow_cross_book": { "type": "boolean", "default": false },
        "discipline_filter": { "type": "array", "items": { "type": "string" }, "maxItems": 20 },
        "exclusions": { "type": "array", "items": { "type": "string" }, "maxItems": 50 }
      },
      "additionalProperties": false
    },
    "focus_snapshot_ref": { "type": "string" },
    "limits": {
      "type": "object",
      "properties": {
        "max_sources": { "type": "integer", "minimum": 1, "maximum": 30 },
        "max_theories": { "type": "integer", "minimum": 1, "maximum": 5 },
        "max_lenses": { "type": "integer", "minimum": 1, "maximum": 5 },
        "max_applications": { "type": "integer", "minimum": 1, "maximum": 5 },
        "max_bridges": { "type": "integer", "minimum": 1, "maximum": 5 },
        "max_framework_candidates": { "type": "integer", "minimum": 1, "maximum": 2 },
        "max_model_calls": { "type": "integer", "minimum": 1, "maximum": 12 },
        "max_context_chars": { "type": "integer", "minimum": 1000, "maximum": 30000 },
        "model_timeout_ms": { "type": "integer", "minimum": 5000, "maximum": 120000 }
      },
      "additionalProperties": false
    }
  },
  "required": ["mode", "research_question", "scope"],
  "additionalProperties": false
}
```

Schema 中的 locator 数组采用字符串 ID，由现有 `resolvePhase4Scope()` 按字段自动补齐 ref_type。若 Agent 决定允许对象形式，必须兼容并验证 `ref_type`，不可接受任意外部 ref 类型。

**重要：** `research_question` 目前不是 Phase 4 请求的正式上下文项，不能只把它加到工具 Schema 后就丢弃。必须按第 4 节完成向下传递。

### 3.2 `hce_think_status`

参数：

- `action`：`list | get | cancel`；
- `run_id`：`get` 与 `cancel` 时必填；
- `limit`：`list` 时默认 10、最大 50。

映射到现有 API：

- `phase4.listPhase4Runs(context.root, filters)`；
- `phase4.getPhase4RunReport(context, runId)`；
- `phase4.cancelPhase4Run(context, runId)`。

如果当前 `listPhase4Runs()` 的过滤参数不支持某个过滤维度，工具层只使用其实际支持的参数，不要伪造 API 字段。

### 3.3 `hce_think_candidates`

参数：

- `run_id`：必填；
- `kind`：可选 `theory | lens | framework`；
- `limit`：默认 20、最大 50。

映射到 `phase4.listPhase4Candidates(context, run_id, filters)`。返回结果应压缩为候选摘要，至少包含：

- `object_id`、对象类型、标题；
- `candidate_status`、`suggested_lifecycle_status`、`publish_eligible`；
- errors / warnings 数量及简短文本；
- source_refs / claim_refs / evidence_refs 计数；
- 对应的详细候选可按 `run_id + candidate_id` 或报告引用继续查看（若当前 API 未提供单候选读取接口，可以先返回完整有限大小对象，或新增只读 API；不得自行扫描不受控路径）。

---

## 4. 必须完成的请求上下文扩展：research_question

为了让 HCE 真正围绕用户提出的问题思考，需要对 Phase 4 请求做一个向后兼容的小扩展。

### 4.1 数据流

确保 `research_question` 从 Harness 参数一路进入：

`hce_think` → `runPhase4()` request → `safeRequest()` → Run 记录 → `resolvePhase4Scope()` → `buildPhase4Context()` → Theory / Lens / Application / Bridge / Framework prompts。

### 4.2 修改边界

至少检查并按需要修改：

- `lib/hce/phase4/orchestrator.js`：`safeRequest()` 保留 `research_question`；
- `lib/hce/phase4/scope.js`：校验字符串长度并把它放进 resolved；
- `lib/hce/phase4/context-builder.js`：把研究问题作为 `research_question` 放进上下文；
- `lib/hce/phase4/theory-builder.js`；
- `lib/hce/phase4/lens-builder.js`；
- `lib/hce/phase4/lens-application.js`；
- `lib/hce/phase4/bridge-discovery.js`；
- `lib/hce/phase4/framework-builder.js`；
- 对应 prompt 文件。

### 4.3 研究问题的认识论地位

在 Prompt 中将用户问题放在独立区块，例如 `<USER_RESEARCH_QUESTION>`，明确告知模型：

- 它是本次研究的**问题焦点**，不是证据；
- 它不能授权模型创造新来源、Claim 或 Evidence；
- 理论判断必须来自 `<DATA>` 和白名单来源；
- 如果指定材料无法回答问题，必须返回 unresolved / evidence gap；
- 不得为了回答用户问题而扩大 scope；
- 不得把问题中隐含的假设自动当作事实。

旧请求不传 `research_question` 时必须保持原有行为，不得破坏现有测试和 API 兼容性。

---

## 5. 模型运行时适配

### 5.1 统一适配器

在 `hce_think` 的 handler 内，基于 `context.llm` 和 `context.config.correction` 构造 chat 函数。优先复用：

- `lib/learn/providers.js` 的 `buildChat()`；
- 其内部已有的 `dshChat()`，负责读取 Harness LLM stream、拼接 text-delta、识别 finish error、timeout 和 abort。

默认 route 读取当前配置：

- provider route：`context.config.correction.provider`，缺省按当前配置默认值；
- model：`context.config.correction.model`；
- 不得把 `deepseek-chat`、`deepseek-flash` 等模型名硬编码成唯一值；
- 不得将用户工具参数直接转换成任意 provider / model / endpoint，以免绕过已有配置与授权。

### 5.2 失败行为

当 `context.llm` 不存在、`stream` 不可用、模型调用失败、超时或 JSON 解析失败时：

- 返回清楚的结构化错误；
- 运行状态必须是 `failed` 或 API 定义的明确失败状态；
- 不得继续把空 JSON 当作有效 Theory / Lens；
- 不得静默退化成不调用模型的“假思考”；
- 日志记录模型 route label，但不记录凭据、密钥或完整敏感配置。

### 5.3 取消与超时

- 核查 Harness 当前 Tool execution context 是否提供正式 AbortSignal；只有确认存在后才映射到 `context.signal`；
- 如果 Harness 不提供可用的 AbortSignal，仍必须使用模型适配器和 HCE 自身 timeout；并在报告中说明取消只能在当前运行支持的边界内生效；
- HCE 内部 `model_timeout_ms` 与外部 `TIMEOUTS.hce_think` 必须协调；外部工具超时应高于一次完整运行的合理总预算；
- 第一轮默认限制建议：`max_model_calls <= 12`、`model_timeout_ms <= 60000`，外层工具超时建议约 12 分钟；以 Harness 当前宿主真实支持的上限为准，若宿主上限较低，必须相应降低模型调用数和单次 timeout；
- 超时不能导致后台请求无限运行；复用 `dshChat()` 已有 stream close / abort 行为。

---

## 6. 默认执行策略与权限门禁

`hce_think` 必须在工具层强制采用以下策略，不开放给模型覆盖：

```js
const safeRequest = {
  ...validatedRequest,
  dry_run: true,
  policy: {
    interpret_with_model: true,
    require_adversarial_review: true,
    auto_publish: false,
    allow_cross_book: validatedRequest.scope.allow_cross_book === true,
  },
}
```

### 6.1 范围门禁

- 至少一个显式 locator；
- 默认 `allow_cross_book=false`；
- 跨书分析必须由请求中 `scope.allow_cross_book=true` 明确授权；
- locator 必须能由 HCE reference resolver 解析；
- locator 超过工具层上限直接返回 `SCOPE_TOO_LARGE`，不能静默截断；
- 不能因为问题很宽泛而自动扩大到全库；
- scope、source manifest 和 coverage 必须写入 Run。

### 6.2 候选与正式对象分离

- `hce_think` 只运行 `runPhase4(..., dry_run:true)`；
- 第一版不得调用 `commitPhase4Candidates()`；
- 不得在工具中 `createHceObject()`、`reviseHceObject()` 或修改既有 Theory / Lens / Framework；
- 候选结果保存在本次 Run 的候选存储目录，供用户审阅；
- 不得把 `ready` 解释为“用户批准”或“正式发布”；
- 输出中明确声明 `publish_eligible:false` 或对应 Validation 语义。

### 6.3 对抗审查与不确定性

- 强制 `require_adversarial_review=true`；
- 强制 `interpret_with_model=true`，否则不能声称已完成模型解释与对抗审查；
- `revise`、`reject`、`failed`、超时、缺失字段均不能变成 `passed`；
- 未完成 Lens Application 不得进入比较；
- 不足 Evidence 时必须保持 `insufficient_evidence` / `under_review` / `failed`；
- Bridge 必须保留 `bridge_rule`、`additional_assumptions`、`non_equivalences` 和 Evidence；
- Framework 必须保留 unresolved disagreements、explanatory limits、open questions、competing frameworks；
- 不能把多个理论的差异强制合并为一个“统一理论”。

### 6.4 并发安全

更新 `index.js`：

- `hce_think` 不得加入 `READ_ONLY`；它调用模型并写入 Run/Candidate 文件；
- `hce_think_candidates` 可加入 `READ_ONLY`；
- `hce_think_status` 的 `list/get` 可只读，但 `cancel` 会写 Run 状态。因此如果仍用一个带 action 的工具，**不要**把整个 `hce_think_status` 标成 `READ_ONLY`；可以拆成只读 status 与单独 cancel，或统一按非只读处理；
- 如采用三工具方案，推荐将 status 工具整体视为非只读，避免 action=cancel 与并发任务覆盖。

---

## 7. 工具注册与可见性接入

### 7.1 代码位置

优先将 HCE 工具实现拆分为独立模块：

- 新增 `lib/tools/hce.js`：定义 HCE 工具及参数校验；
- 修改 `lib/tools/index.js`：导入并合并 `buildHceTools()`，复用现有 `run()`、`jsonOutput()`、`requireBase()` 或将必要 helper 明确传入；
- 修改 `index.js`：更新 `TIMEOUTS`、工具并发分类与必要的可见性名单。

如果 Agent 判断现有工具架构拆分成本过高，可以在 `lib/tools/index.js` 内以独立区域实现，但不得增加第二套 `openBase()`、root resolver 或 process lock。

### 7.2 复用现有 run wrapper

所有 HCE 工具必须通过当前 `run(plugin, handler)` 包装器执行，以复用：

- 当前插件绑定的唯一知识库根目录；
- `assertRootCompatible()` 根目录一致性保护；
- 打开和关闭 Search Index；
- `requireBase()` 初始化检查；
- `toFailure()` 结构化错误转换。

不要让 HCE 自己重新解析 `HKB_ROOT`、workspace 或 cwd。不得在 HCE 工具参数中允许任意切换 `root`。

### 7.3 工具可见性

默认遵循当前插件规则：

- `toolScope='preset'` 时，HCE 工具只在 `humanities` preset 可见；
- `toolScope='all'` 时，遵循既有全局可见配置；
- 第一版不把 HCE 工具默认加入 `GLOBAL_TOOLS`；
- 只有在单独完成权限评估后，才考虑让 `hce_think` 对所有会话开放。

### 7.4 工具描述必须教会 Agent 何时调用

`hce_think.description` 必须明确写出：

- 用于理论画像、认知透镜、透镜比较、跨学科框架探索；
- 必须给出具体材料范围；
- 不用于普通事实检索或简单问答（那些仍用 `hkb_ask`）；
- 默认 dry-run，不提交正式 HCE 对象；
- 应在报告中回传 Run ID、证据引用和验证状态。

工具数量以 3 个为上限，不要为每一个内部 Builder / Validator 新增一个外部 Tool。

---

## 8. 研究问题与阶段模式的实现要求

`hce_think` 应能根据 `mode` 形成明确的执行计划，并在返回值中回显：

- 用户研究问题；
- 采用的 Phase 4 stages；
- 实际解析后的 scope；
- 被纳入和排除的来源数量；
- 模型 route label；
- limits 和 policy；
- Run ID。

`framework_exploration` 属于高级探索模式，应在工具描述和结果中提示：Phase 4 真实文本人工学术基准尚未完成时，Framework 只能作为探索性候选，不可视为经独立学术验收的整体认识论。

### 第一轮建议默认值

工具层在未提供 limits 时，使用当前 `lib/hce/phase4/constants.js` 的 `DEFAULT_LIMITS` 与 `HARD_LIMITS` 做上限裁剪，不得手工维护一套与 HCE constants 漂移的第二份正式限额表。

可采用以下初始操作建议（如与 constants 不一致，以 constants 为准，并保留工具层更严格的上限）：

- `max_sources`: 10；
- `max_theories`: 3；
- `max_lenses`: 3；
- `max_applications`: 3；
- `max_bridges`: 3；
- `max_framework_candidates`: 1；
- `max_model_calls`: 12；
- `max_context_chars`: 30000；
- `model_timeout_ms`: 60000。

`comparative_study` 至少需要两个通过候选验证的 Lens。若少于两个，返回明确的不足原因，不要伪造比较。

---

## 9. 错误处理与返回合同

所有工具输出都采用现有插件 JSON output 结构。不得把复杂对象只转成一段不可解析的自然语言。

### 9.1 `hce_think` 成功返回至少包括

```json
{
  "ok": true,
  "run_id": "...",
  "status": "completed | completed_with_warnings | failed",
  "mode": "comparative_study",
  "research_question": "...",
  "scope_summary": {},
  "model": { "label": "deepseek-account:deepseek-flash" },
  "counts": {
    "theories": 0,
    "lenses": 0,
    "applications": 0,
    "bridges": 0,
    "frameworks": 0,
    "blocked": 0,
    "committed_theories": 0,
    "committed_lenses": 0,
    "committed_frameworks": 0
  },
  "candidate_summary": [],
  "comparison_summary": {},
  "warnings": [],
  "errors": [],
  "dry_run": true,
  "formal_objects_committed": false,
  "report_ref": "reports/hce/phase4-runs/.../summary.md"
}
```

上面只展示返回结构，不得硬编码测试数字或 Run ID。

### 9.2 失败返回

至少区分：

- `HCE_NOT_INITIALIZED` / 现有 `NOT_INITIALIZED`；
- `HCE_MODEL_UNAVAILABLE`；
- `HCE_SCOPE_EMPTY`；
- `HCE_REFERENCE_UNRESOLVED`；
- `HCE_MODEL_TIMEOUT` / `HCE_MODEL_FAILED`；
- `HCE_LIMIT_EXCEEDED`；
- `HCE_RUN_NOT_FOUND`；
- `HCE_CANCELLED`。

优先复用现有 `PHASE4_CODES` 与 `HkbError` 体系。若新增工具层错误代码，需加入集中常量并补测试，不要散落字符串。

### 9.3 不要超量返回

- `hce_think` 只回传候选摘要和统计，不要一次把 30 个完整对象、长篇 Evidence 和全文上下文塞回 Harness；
- 详细候选由 `hce_think_candidates` 单独读取；
- 不得把原始整章文本作为 Tool 返回结果；
- `report_ref` 是知识库相对路径，不是自动生成可下载的 sandbox 链接。

---

## 10. 测试与验收要求

必须新增独立测试，例如 `test/hce-harness-tool-check.mjs`，并接入 `scripts/run-tests.mjs`。不能只靠现有 Phase 4 单元测试。

### 10.1 工具注册测试

- `buildTools()` 确实包含 `hce_think`、`hce_think_status`、`hce_think_candidates`；
- 工具名唯一，无覆盖已有 `hkb_*` 工具；
- Schema 校验、required、enum、maxItems、additionalProperties 等有效；
- preset 下工具可见性符合现有规则；
- `TIMEOUTS` 包含 HCE 工具合适的外层预算；
- concurrency 分类准确：`hce_think` 不得误标只读。

### 10.2 模型适配测试

- 模拟 `ctx.llm.stream()` 返回多个 `text-delta` 和最终 finish；
- `buildChat()` 能构造 `context.chat` / `context.rcaChat`；
- 正确传入 provider route、model、timeout、signal；
- LLM 不可用时明确失败；
- 模型流 error、JSON 截断、超时和 abort 都产生结构化失败；
- 不得把 `llm` 对象直接传给需要函数的 HCE API。

### 10.3 范围与权限测试

- 无 locator 时阻断；
- locator 不存在时阻断；
- 默认单书；跨书需显式授权；
- `research_question` 不能扩大 scope；
- 模型不能新增白名单外 Ref / Evidence；
- 即使工具请求恶意传入 `dry_run:false`、`auto_publish:true` 或 commit 参数，也应被 Schema 拒绝或由工具层强制覆盖；
- 工具定义中不存在正式提交接口。

### 10.4 功能集成测试

至少覆盖四种 mode：

1. `theory_profile`：实际调用 `runPhase4` 并返回 Theory 候选；
2. `lens_study`：返回 Theory / Lens 候选；
3. `comparative_study`：至少两个 Lens 通过应用与比较门禁后才能成功；不足两个时必须失败或明确返回 blocked/partial；
4. `framework_exploration`：只有 Application / Comparison gate 通过，才允许进入 Bridge / Framework；不得在门禁失败时创建后续候选。

### 10.5 幂等、运行与取消测试

- 每次请求生成独立 Run ID；
- 重复 `get` 和候选读取不产生写入；
- cancel 后状态正确；
- 超时后不能伪报 completed；
- Run Summary、Scope Snapshot、Source Manifest 和 Context Manifest 一致；
- dry-run 不得增加正式 `theories/`、`lenses/`、`frameworks/` 对象记录数；
- 同时运行两个思考任务时，不得覆盖同一 Run 文件或引发 Search Index 泄漏。

### 10.6 真实 Harness E2E（硬性验收）

必须在目标 DeepSeek Harness / Windows / Node >=22.19 环境中进行真实会话测试：

1. 启动插件，确认 HCE 工具成功注册；
2. 切换到 `humanities` preset，确认 Agent 能发现 `hce_think`；
3. 用一份真实已导入的书籍/章节/卡片做 `theory_profile`；
4. 使用 Harness 的真实账号模型，不使用 fake chat；
5. Agent 输出 Run ID；
6. 调用 `hce_think_candidates` 查看候选；
7. 调用 `hce_think_status` 获取运行报告；
8. 检查正式 HCE 对象目录未被写入；
9. 检查报告中的来源、Evidence、Validation 与 scope 可回查；
10. 在非 humanities preset 会话检查工具可见性符合当前 toolScope 设置。

不得用测试夹具成功替代真实 Harness 工具 E2E。若真实账号路由无法调用，必须将 E2E 标为 `NOT RUN` / `BLOCKED`，不得标记 PASS。

---

## 11. 文件变更建议

优先采用以下变更边界：

```text
humanities-kb/
├─ index.js                              # 更新 TIMEOUTS / READ_ONLY 分类（按实际动作）
├─ lib/
│  ├─ tools/
│  │  ├─ index.js                        # 合并 HCE tool definitions
│  │  └─ hce.js                           # 新增 HCE Harness 工具模块（建议）
│  └─ hce/
│     └─ phase4/
│        ├─ orchestrator.js               # safeRequest 保留 research_question
│        ├─ scope.js                      # 校验和传递 research_question
│        ├─ context-builder.js             # 将研究问题放入 context
│        ├─ theory-builder.js              # Prompt 接入 research_question
│        ├─ lens-builder.js                # Prompt 接入 research_question
│        ├─ lens-application.js            # Prompt 接入 research_question
│        ├─ bridge-discovery.js            # Prompt 接入 research_question
│        └─ framework-builder.js           # Prompt 接入 research_question
├─ test/
│  └─ hce-harness-tool-check.mjs           # 新增
├─ scripts/
│  └─ run-tests.mjs                       # 注册新测试
└─ reports/hce/
   ├─ hce-harness-tool-preflight.md        # 新增
   ├─ hce-harness-tool-test-run.json       # 新增
   ├─ hce-harness-tool-e2e.md              # 新增
   ├─ hce-harness-tool-change-impact.md    # 新增
   └─ hce-harness-tool-rollback.md         # 新增
```

如果实际目录或函数名称已变化，以当前工作树为准，并在变更报告中说明，不得创建与现有 API 重名的模块。

---

## 12. Agent 执行顺序

### Step 0 — Preflight（只读）

1. 核验工作区版本与本任务依据版本是否一致；
2. 读取 `index.js`、`lib/tools/index.js`、`lib/learn/providers.js`、`lib/hce/index.js`、`lib/hce/phase4/*`；
3. 核验 `buildChat()`、`run()`、`openBase()`、`requireBase()`、`runPhase4()` 的真实参数合同；
4. 保存当前 Git diff / 文件哈希 / 可回滚基线；
5. 输出 `hce-harness-tool-preflight.md`。

### Step 1 — Model Adapter

先完成并测试 `context.llm` → `context.chat` 适配，不接工具入口时先跑单元测试。

### Step 2 — Tool Surface

新增 `hce_think`、`hce_think_status`、`hce_think_candidates`；接入现有工具构造、统一 run wrapper、错误处理、preset 可见性和 TIMEOUTS。

### Step 3 — Research Question Propagation

按第 4 节把 `research_question` 传到 HCE prompts；确保旧请求兼容。

### Step 4 — Permission / Scope Gates

落实显式 locator、单书默认、dry-run 强制、auto_publish=false、无 commit 工具、Evidence / Ref 白名单。

### Step 5 — Automated Regression

新增 `hce-harness-tool-check.mjs`，运行全部 HCE / RCA / ETSD / Plugin Tool tests。保存原始 JSON。

### Step 6 — Real Harness E2E

在 Windows / Node >=22.19 / DeepSeek Harness 的 humanities preset 中执行真实账号模型工具调用；保留运行记录和脱敏结果。

### Step 7 — Handoff

输出完成/未完成清单、测试命令、环境版本、退出码、失败样例、工具调用样例、变更影响和回滚方法。

---

## 13. 验收标准（不得降低）

只有同时满足以下条件，才可宣称“已完成 HCE Harness 工具入口接入”：

- [ ] HCE 工具实际注册，并能在目标 preset 中被 Harness Agent 发现；
- [ ] `hce_think` 能通过真实 `ctx.llm` 适配器调用模型，而不是 fake chat；
- [ ] `research_question` 真正进入 Phase 4 prompts 和 Run 报告；
- [ ] 至少一个真实知识库范围能完成 `theory_profile`；
- [ ] `lens_study` 能运行并返回可查询的候选；
- [ ] `comparative_study` 只能在至少两个完整、具有 Evidence 的 Lens Application 下继续；
- [ ] `framework_exploration` 遵守 Application / Comparison gate；
- [ ] 工具默认 dry-run，正式 Theory / Lens / Framework 对象库无新增提交；
- [ ] 没有自动提交、自动发布、自动批准、自动改变 Focus；
- [ ] 查询、候选读取、取消和失败状态均可通过 Run ID 追踪；
- [ ] 全量自动化回归通过；
- [ ] Windows / Harness / Node >=22.19 的真实 E2E 完成并附原始证据；
- [ ] 输出报告与回滚说明完整。

**不得把以下情况标记为通过：** 只有 import 成功；只有工具 Schema 存在；只在 Node 独立进程中运行 fake chat；只运行 Phase 4 fixture；或只返回一段 Agent 自己撰写的理论分析。

---

## 14. 人工学术基准与本任务的关系

人工学术基准不是 HCE Harness 工具注册的运行时前置文件，也不是 `hce_think` 每次调用必须读取的知识源。

本任务不得：

- 为了让工具入口注册成功而伪造 `phase4-human-review-results.md`；
- 把 `not_completed` 改为 `completed`；
- 在工具运行时强制要求 20 个人工基准案例文件存在；
- 把合成 fixture 当作人工基准。

工具入口可以在人工学术基准尚未完成时提供**受控探索性分析**，但返回结果必须标明：

`academic_benchmark_status: "not_completed"`

当运行 `framework_exploration` 时，额外提示：跨学科 Framework 只是候选，尚未完成真实文本双审阅者人工验收，不得作为正式整体认识论结论。

---

## 15. 回滚原则

- 新增的工具模块可以独立删除；
- 对 `lib/tools/index.js`、`index.js` 和 Phase 4 请求上下文的修改必须保持 additive / backward-compatible；
- 不迁移、不重写既有 HCE 对象；
- 不删除已有 Run / Candidate / Report；
- 如果真实 E2E 失败，先关闭 HCE 工具注册或回退 `buildHceTools()` 合并，不要禁用原有 `hkb_*` 工具；
- 回滚后确认 `hkb_ask`、书籍管理、自动学习、RCA、ETSD 和面板未受影响。

---

## 16. 最终交付清单

Agent 完成后必须返回：

1. 修改文件清单及每个文件的实际改动；
2. `hce_think`、`hce_think_status`、`hce_think_candidates` 的工具 Schema 与使用说明；
3. 模型适配器实际调用链说明（从 `ctx.llm.stream()` 到 HCE `context.chat()`）；
4. `research_question` 的完整数据传递链；
5. 所有模式与 stages 的映射表；
6. dry-run / scope / Evidence / user approval 的权限说明；
7. 自动化测试原始 JSON、具体命令、环境版本和退出码；
8. 真实 Harness E2E 记录及 Run ID（脱敏，不得包含密钥）；
9. 变更影响报告和回滚说明；
10. 明确列出未完成项，不能只报告“全部通过”。

**本任务的最终目标不是让 Agent 在对话中看起来像是在思考，而是让它能够调用 HCE 的真实结构化认知流程，并将每一步推理候选、材料范围、证据、验证状态和未决问题交给用户审查。**
