# HCE Phase 4 独立源码审阅报告

**审阅对象：** `humanities-kb` 插件完整 Markdown 源码导出（2026-11-30 上传版本）  
**审阅范围：** HCE Phase 4 理论画像、认知透镜、独立应用、透镜比较、跨学科桥接、综合框架、认知校验、运行与测试  
**结论：** **暂不通过正式验收；不允许将 Phase 4 当前输出作为 Phase 5 的默认可信输入。**  
**审阅性质：** 对用户上传的源码快照进行独立静态审阅、抽取哈希校验、定向复跑和针对性复现；不等同于在用户 Windows / DeepSeek Harness 当前工作树上的现场验收。

---

## 1. 执行摘要

Phase 4 的整体工程架构方向基本正确：它复用现有 HCE 对象模型和存储体系，采用独立 Lens 应用、Evidence/Ref 白名单、Bridge 明示非等价项、Framework 保留分歧以及显式提交的设计；没有另建第二套理论或框架数据库。Phase 3 P1 修复、RCA、ETSD、焦点档案和 Phase 4 专项自动化测试在本次 Linux 环境中均能通过。

但 Phase 4 的核心学术能力并未完全形成闭环。最重要的问题不是“某个字段缺失”，而是**系统有机会把未完成的 Lens 分析视为可比较材料，继续完成 Bridge / Framework 流程**；比较器本身也没有真正对解释内容进行语义层面的比较。另有对抗审查的状态门禁过宽，以及人工学术基准 0/20 的验收缺口。

因此本报告的判断如下：

- **底层工程稳定性：** 在本次可运行的 HCE 专项测试范围内通过。
- **Phase 4 核心流程：** 存在 P1 级阻断问题。
- **理论解释和跨学科比较质量：** 真实文本人工基准尚未执行，不能宣称验收。
- **Phase 5 / Phase 6：** 可以开始任务设计、预检和不依赖 Phase 4 未验收输出的隔离开发；不得直接开启以当前 Phase 4 Framework 为可信输入的生产式自动决策。

## 2. 源码归档与测试证据

### 2.1 源码快照校验

从用户上传的源码 Markdown 中提取了全部内联源码块：

- 文件块数量：321。
- SHA-256 与记录的字节数：321/321 匹配。
- 不匹配：0。

这证明本次审阅使用的 Markdown 内嵌源码块与其导出元数据一致；**不证明**此快照与 DeepSeek Harness 当前真实工作目录完全一致，也不证明未内联的第三方、报告、缓存或运行产物已逐项检查。

### 2.2 自动化复跑

独立复跑范围包含 HCE 核心对象、引用、关系、焦点、Framework、迁移、RCA、Phase 2 P1、Phase 3 P1 修复、Phase 4 五组专项测试，以及 ETSD 全部专项测试。

| 项目 | 结果 |
|---|---:|
| 测试套件 | 33/33 通过 |
| 断言 | 466 通过 / 0 失败 |
| Node | v22.16.0 |
| 平台 | linux-x64 |

**环境限制：** 插件 `package.json` 声明 Node `>=22.19.0`。本次运行环境低于声明的最低版本，且不是用户的 Windows / DeepSeek Harness 宿主环境。因此这些结果是有价值的独立回归证据，但不是最终兼容性认证。完整插件全量测试、Windows OCR/PowerShell 链路、真实 Harness 工具调用以及用户当前数据根目录上的读写行为，仍需在受支持环境复核。

### 2.3 Agent 报告缺失

本轮会话可访问的最新上传文件只有完整源码导出。归档的未内联清单虽然记录了 Phase 4 相关报告文件及其哈希，但报告正文没有包含在本轮可审阅材料中。因此以下内容不能由本报告确认：

- Agent 声称的全量测试套件和断言统计；
- 变更影响分析、预检、回滚和真实运行日志；
- 是否做过目标 Windows / Harness 环境验收。

不能把“清单中出现报告文件名”当作已经检查报告正文。

## 3. P1 阻断问题

### P4-01：Lens 比较器没有比较解释内容（P1）

**位置：** `lib/hce/phase4/lens-comparator.js`；`lib/hce/phase4/prompts/compare-lenses.md`。

比较器将 `interpretations` 转成集合后，没有在后续比较中使用；核心差异计算主要针对 `observations` 的字符串交集与差集。返回值中的 `incompatible` 被固定为空数组。代码没有真正判断：

- 不同 Lens 是否对同一解释对象给出相反判断；
- 分歧是由本体论、认识论、价值预设还是方法导致；
- 两个判断是否适用不同的范围、层级、模态或时间条件；
- 是否存在不可通约，而不是简单的“观察到不同材料”；
- 某一 Lens 的证据标准是否不允许另一 Lens 的推论。

此外，`compare-lenses.md` 提示模板没有被比较器或编排器实际调用。故当前结果应被标记为“观察项差异清单”，不能称为完整的 Comparative Lens Analysis。

**修复要求：** 接入比较提示词或等效的结构化语义比较器；输入必须是同一材料范围内已完成的独立应用；输出至少包括共同解释对象、各 Lens 结论、前提差异、证据标准差异、条件差异、冲突类型、不可比原因、不可通约项、互补关系和未决问题。不得强制合并为共识。

### P4-02：未完成的 Lens Application 仍可进入比较和 Framework（P1）

**位置：** `lens-application.js`、`lens-comparator.js`、`orchestrator.js`、`validator.js`。

`applyCognitiveLens()` 会将字段缺失的应用标记为 `under_review`。但编排器仍把该应用写入比较输入，并在比较后继续 Bridge 和 Framework；比较器没有拒绝非 `completed` 的应用。Framework 验证器只检查比较结果中的 `errors`，不检查各来源应用的状态。

**独立复现：** 使用仓库内 `createPhase4Fixture()` 和 `runPhase4()` 执行完整 dry-run：两份 Lens Application 都返回 `under_review`，均有 `P4_LENS_INCOMPLETE`，Evidence refs 都为 0；比较器仍返回 `ok: true`、`errors: []`、`incompatible: []`；编排器仍生成 1 条 Bridge 和 1 个 Framework 候选，Framework 的比较层 `layer7.ok` 仍为 true。运行整体只显示 `completed_with_warnings`。这不是理论上的可能性，而是本次对该源码快照的可重复反例。

另有字段定义问题：`known_blind_spots_triggered` 属于可能合理为空的结果字段，但当前 `APPLICATION_FIELDS` 的缺失逻辑会把空数组视为缺项。反过来，`evidence_refs` 和 `supporting_claim_refs` 又被明确排除在必需检查外，因此空 Evidence 应用可进入 `completed` 路径。

**修复要求：**

1. 显式区分必需字段、允许为空的列表、必须满足其一的证据字段。
2. `known_blind_spots_triggered: []` 应表示“未触发”，不能被视为缺失。
3. Application 必须有至少一条可解析的 Evidence 或 Claim/Evidence 组合；若某类材料确实没有可用证据，必须返回明确的 `insufficient_evidence` / `not_applicable` 状态及原因，不能伪装为 completed。
4. Comparator 对每个输入检查 `status === 'completed'`、范围一致、版本和来源可追溯；任何 `under_review`、`failed` 或缺失应用都应阻断比较。
5. Framework 阶段必须检查比较状态和应用覆盖率；前置门禁失败时，不生成可提交 Framework。
6. 新增“一个 Lens 完成、另一个 under_review”“缺 Evidence”“空盲点数组合法”等回归测试。

### P4-03：对抗性审查的错误状态可以被认作通过（P1）

**位置：** `orchestrator.js::reviewCandidate()` / `applyReview()`；`validator.js` layer 10。

当前代码将 `reject` 或 error 级 issue 标记 rejected，将 `revise` 标记 `passed_with_warnings`，而其他值（包括空对象或缺失 verdict）落入 `passed`。随后验证器将 `passed` 和 `passed_with_warnings` 都视作 reviewed。结果是：

- 缺失 verdict 的可解析 JSON 可能通过；
- `revise` 可能解锁审查门禁；
- issues 字段类型错误或结构不完整，没有严格 Schema 拒绝。

**独立复现：** 在同一个 fixture 中启用模型审查，让审查模型分别返回 `{}` 和 `{'verdict':'revise','issues':[]}`。前者实际被记录为 `status='passed'`、`verdict='revise'`、对象 lifecycle=`candidate`、Validator `layer10.ok=true`、候选 `ready`；后者被记录为 `passed_with_warnings`，同样得到 `layer10.ok=true`、候选 `ready`。因此这是实测门禁绕过，不只是静态代码风险。

**修复要求：** 使用严格 JSON Schema/等效运行时校验；verdict 仅允许 `keep | revise | reject`；只有 `keep` 且 schema 合法、issues 格式合法、没有阻断问题时才可得到 `passed`。`revise` 必须为 `needs_revision` / `under_review`，`reject` 为 `rejected`，超时、解析失败、字段缺失或未知 verdict 为 `failed`。所有非 `passed` 状态均不能发布，也不能被下一阶段当作认可结论。

## 4. P2 问题与一致性缺口

### P4-04：Context 构建状态未被严格门禁（P2）

`buildPhase4Context()` 的 `ok` / `errors` 结果没有在 Orchestrator 一开始被强制检查；编排器主要收集 warnings 后继续执行。上下文超限、关键来源无法解析或上下文不完整时，可能得到一个形式上结束的运行状态。

**要求：** 若 `contextData.ok !== true` 或存在阻断错误，运行必须进入 `failed` / `blocked`，不调用 Theory/Lens 模型、不生成 Bridge/Framework、不允许 commit；报告中保留原始错误和覆盖信息。

### P4-05：理论必填字段可能与“至少一种承诺”规则冲突（P2）

`THEORY_REQUIRED_FIELDS` 同时将 ontological / epistemological commitments 列为必填，而此前 Phase 4 规范的最低门槛是二者至少有一项。Builder 和 Validator 必须使用同一规则，避免“生成阶段允许、验证阶段阻断”或相反。

**要求：** 明确区分单字段必填与字段组约束，例如 `ontological_commitments OR epistemological_commitments`；测试分别覆盖仅本体论、仅认识论、两者皆有、两者皆无。

### P4-06：Bridge 校验分层的诊断状态不一致（P2）

`checkBridge()` 将错误写入全局错误数组，但 layer8 的局部错误列表没有收集这些错误，因此 `checks.layer8.ok` 可能显示 true，而总体 `ok` 为 false。虽然全局错误仍阻止通过，但审查报告会误导调试与 Agent 修复。

**要求：** 所有层的 `checks[layer].ok` 必须由该层实际错误计算；输出错误应具有一致的 `layer`、`code` 和对象定位。

### P4-07：Builder 错误未完整传入最终验证与审计（P2）

Theory/Lens Builder 产生的错误与被过滤的引用必须进入候选验证记录；不得静默丢弃不可用的模型引用，再把“删去坏引用后的对象”当作模型原始结果通过。

**要求：** 记录 raw candidate、normalized candidate、ref filtering log、builder errors、validation errors；丢弃不合法引用可以防止写入，但不能抹掉模型幻觉的发生记录。

### P4-08：部分运行恢复的幂等性尚缺少强测试（P2）

现有 Phase 4 恢复测试不足以证明在 Theory/Lens/Application/Bridge 中段中断后恢复，不会重复追加候选、审计记录或提交对象。

**要求：** 在每个阶段完成后故障注入；重启后基于 checkpoint 和幂等键恢复，已完成阶段不重复执行/写入；对象 commit、run log 和 summary 的重复运行行为必须有确定语义。

### P4-09：运行上限有未落实项（P2）

`max_applications` 有配置定义，但 Orchestrator 未见对应用数量的显式截断或拒绝；`max_concurrent_applications` 也未发挥作用（当前顺序执行虽安全，但参数容易使使用者误以为并发上限已受控）。

**要求：** 要么实现并测试这些限额，要么移除未生效参数并记录实际执行策略。达到上限要产生 `LIMIT_EXCEEDED` / partial 状态，不能静默丢弃或越界继续。

## 5. 人文学术质量验收缺口

仓库中的 `scripts/hce-phase4-benchmarks.mjs` 明确将 Theory、Lens Comparison、Bridge、Framework 人工基准记录为 `not_completed`、`completed_cases: 0`、`required_cases: 20`，理由是没有真实文本与学科审阅者；脚本拒绝用合成数据冒充学术质量基准。

这项诚实披露是正确的，但它意味着以下内容尚未验证：

- Theory Profile 对理论前提、核心概念、方法、范围和内部争论的忠实度；
- Lens 是否保留其学科/理论程序，而不是退化成常识性分析标签；
- 多 Lens 对同一材料的解释差异、不可通约与互补判断是否可靠；
- Bridge 是否只是词语相似或表面类比；
- Framework 是否忠实保留竞争解释、范围条件、未决分歧与证据边界。

**建议最低验收计划：** 不少于 20 个真实文本案例；跨哲学、社会学、人类学、政治学、经济学、文学/语言学等领域；至少两名审阅者独立标注；先冻结指标再运行模型；保存 adjudication 分歧。合成 fixture 仍用于单元测试，但不得替代人工基准。

## 6. 可以保留的架构成果

以下设计可以继续保留，不建议为了修复问题而推倒重写：

1. Phase 4 复用 HCE Theory / Lens / Framework 对象模型和 store。
2. 独立 Lens 应用的接口避免把其他 Lens 结果注入本轮提示词，结构上有利于减少锚定污染。
3. Ref / Evidence 白名单、scope 解析和来源清单是正确方向。
4. Bridge 数据结构强制表达 bridge type、rule、additional assumptions、non-equivalences 和 evidence。
5. Framework 模型包含 competing frameworks、shared commitments、unresolved disagreements、open questions、coverage gaps 和 explanatory limits。
6. `dry_run` / 显式 commit / `auto_publish=false` 的默认原则正确。
7. Phase 3 P1 修复、RCA/ETSD 现有结构可以作为 Phase 5 输入来源，但仍应遵守对象生命周期和证据门禁。

## 7. Phase 4 修复验收门槛

以下全部通过后，才允许把 Phase 4 标记为可供 Phase 5 消费：

- [ ] P4-01：同一材料下语义冲突、前提差异、方法差异、不可通约可被正确表达；不得把解释差异简化为观察文本差异。
- [ ] P4-02：任何非 completed Lens Application 都阻断比较和 Framework；缺证据不能冒充完成。
- [ ] P4-03：只有严格合法的 `keep` 审查结果清除 review gate；空对象、未知 verdict、revise、timeout、schema error 全部不能通过。
- [ ] P4-04：上下文阻断错误使运行失败且无后续生成/提交。
- [ ] P4-05 至 P4-09：规则一致、诊断准确、错误不丢失、恢复幂等、限额真实生效。
- [ ] 重新运行全部 HCE / RCA / ETSD / Phase 4 自动化回归。
- [ ] 在 Node >=22.19 的 Windows / Harness 目标环境完成完整插件回归与宿主烟测。
- [ ] 人工基准至少完成 20 个真实材料案例并交付结果。
- [ ] 输出 raw test JSON、变更清单、差异报告、回滚说明和运行报告。

## 8. 对 Phase 5 与 Phase 6 的放行决定

**不允许**将 Phase 4 当前的比较结果或 Framework 当作默认可信事实来源。Phase 5 可先进行设计、数据模型复核、无写入预检和与 Phase 4 解耦的 RCA/ETSD 数据读取；凡是消费 Phase 4 Theory/Lens/Application/Bridge/Framework 的 PCD 检测，必须等待上述 Phase 4 门槛通过，并只消费通过验证且经用户批准/发布的对象。

Phase 6 可以先进行与 P5 兼容的闭环设计，但正式实现必须依赖 P5 的 Gap 决策与 Focus 版本管理契约；不得绕过用户审批直接更改长期、书籍或任务学习侧重。

