# 更新日志

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循[语义化版本](https://semver.org/lang/zh-CN/)。日期为版本定稿日。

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
