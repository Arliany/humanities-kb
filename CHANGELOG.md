# 更新日志

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循[语义化版本](https://semver.org/lang/zh-CN/)。日期为版本定稿日。

## [2.1.0] — 2026-12-15

### 新增

- `hkb_ask` 升级为知识库—模型协同问答：新增 `mode` 参数（`evidence` / `grounded` / `combined`），默认进入 `combined`。
- `combined` 模式先由模型生成受限问题规划（问题类型、子问题、关键概念、最多 4 条扩展查询、分析重点），原问题始终保留且权重最高；扩展查询复用现有混合检索并去重融合，返回 `question_plan`、`retrieval_summary`、`reasoning_summary` 等可追溯字段。
- 来源标记协议：`[E#]` 证据、`[C#]` 主张、`[S#]` HCE AI 工作性综合、`[INF#]` 模型推断、模型背景知识（本库未核验）；回答后引用审计会移除不存在的编号并记录在 `citation_audit`。
- `combined` 在知识库无直接证据时仍可给出有条件的分析，但会标明“本库未提供直接证据”，不伪造引用。
- 人文社科研究 preset persona 增加 `hkb_ask` 协同调用与来源分层协议；README 同步模式说明、兼容映射和示例。

### 变更

- 旧兼容参数 `synthesize` 保留：`false` 映射为 `evidence`，`true` 映射为 `grounded`；显式 `mode` 优先，非法 `mode` 返回参数错误。
- HCE 整体观念检索增加泛词过滤（如何/解释/关系/影响等）、标题与关键词加权、稀有词权重、最低命中与主题相关性阈值；不相关观念只出现在诊断信息中，不进入回答上下文。
- 主张匹配综合原问题、子问题与关键概念并过滤泛词，输出保留认识论状态、模态、不确定原因及来源关联标记。
- `hkb_ask` 仍只读，模型路由仍唯一经过 `resolveLearningRoute()`；路由失败保留检索结果并结构化报错，不静默切换模型。

### 说明

- 本次为问答运行时能力升级，未改动知识卡 schema、存储格式、学习/OCR/HCE 发布生命周期，也未宣称检索覆盖率或理论正确率已达到未经实测的数值。

## [2.0.4] — 2026-12-05

### 修复

- 控制面板编辑卡片时丢字段（保存后 `status`/`type` 等被清空）。
- 索引句柄泄漏：面板反复查询后句柄不释放。
- 空 `id` 请求返回 500，改为明确的 400 与错误信息。
- 状态轮询堆积：前端轮询在慢响应下自我叠加。

详见 [docs/V2.0.4-PANEL-REPAIR-NOTES.md](docs/V2.0.4-PANEL-REPAIR-NOTES.md)。

## [2.0.3] — 2026-12-05

### 新增

- NLCF 输出格式不合格时自动重试，并把重试次数记入审计。

### 变更

- 方法注入留痕：注入哪一版方法、内容哈希，可事后核对。

详见 [docs/V2.0.3-REPAIR-NOTES.md](docs/V2.0.3-REPAIR-NOTES.md)。

## [2.0.2] — 2026-12-04

### 修复

- 长章节学习中断后无法恢复。
- 综合材料生成时"看起来有出处、实际无依据"的内容，改为明确标注缺口。

详见 [docs/V2.0.2-REPAIR-NOTES.md](docs/V2.0.2-REPAIR-NOTES.md)。

## [2.0.1] — 2026-11-28

### 变更

- MLF 方法从"被选中"变为"可执行地进入 Prompt"：Job 快照携带
  `steps / inputs / outputs / not_applicable / limitations / relations / theory_sources / content_hash`，
  Job 创建后修改 Active 方法不再影响已启动的 Job。

详见 [docs/V2.0.1-REPAIR-NOTES.md](docs/V2.0.1-REPAIR-NOTES.md)。

## [2.0.0] — 2026-11-28

### 新增

- MLF 元学习基础认知操作系统：能力 / 方法 / 任务级策略 / 分级治理。
- NLCF/TLCM 三层语言理解与总阅读协议。
- 人类审批面板：候选方法的批准 / 驳回 / 暂缓 / 补充研究，版本历史与回滚。
  内容变化后原批准自动失效。
- TLCM 观察台：三层执行状态、引文核对与拒收、按需诊断样本。
- 自动学习改为"一次 NLCF 调用 + 一次学科阅读调用"；NLCF 失败明确标记降级，
  不再假装完整。

设计与运维见 [docs/V2.0-ARCHITECTURE.md](docs/V2.0-ARCHITECTURE.md)、
[docs/V2.0-MLF-GUIDE.md](docs/V2.0-MLF-GUIDE.md)、
[docs/V2.0-NLCF-TLCM-GUIDE.md](docs/V2.0-NLCF-TLCM-GUIDE.md)。

## [1.x]

1.x 为内部迭代版本，未公开发布。能力要点见 [docs/DELIVERY-MANUAL.md](docs/DELIVERY-MANUAL.md)。
