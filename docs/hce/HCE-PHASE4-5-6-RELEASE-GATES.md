# HCE Phase 4 → Phase 5 → Phase 6 放行总表

## 决策摘要

Phase 4 的主要架构可保留，但当前有三项 P1：比较器未真正分析解释差异、未完成 Lens Application 仍可能进入 Framework、对抗性复核对缺失/`revise` 状态的门禁过宽。真实文本人工基准为 0/20。因此不能将 Phase 4 判定为正式完成。

## 放行矩阵

| 阶段 | 现在允许做什么 | 现在禁止做什么 | 进入下一门槛的条件 |
|---|---|---|---|
| Phase 4 修复 | 修复 P4-01~09；补回归；准备人工基准 | 把当前比较或 Framework 当可靠结论发布 | P1/P2 修复、目标环境回归、人工基准通过 |
| Phase 5.0–5.1 | schema/API 预检、只读来源采集、RCA/ETSD 隔离输入 | 消费未验收 Phase 4 产物创建正式 Gap；任何 Focus 写入 | Phase 4 放行；来源证据和 scope 门禁通过 |
| Phase 5.2–5.5 | Gap 候选、用户决策、Focus patch 提案和双重审批实现 | 模型自动批准 Gap 或自动变更 Focus | 人工基准、审批门禁、幂等和版本历史通过 |
| Phase 6.0 | 设计、Phase 5 合同核验、只读预检 | 正式执行未批准研究任务 | Phase 5 完成并验收 |
| Phase 6.1–6.6 | 受控研究执行、实践迁移、证据反馈、HCE 复习闭环 | 绕过 P5 创建/批准 Gap；自动发布 Theory/Lens/Framework；把复习分数当真值 | 端到端、人工评测、Windows/Harness 真机验收通过 |

## 核心审批边界

1. Research Gap 被批准，不等于 Learning Focus 已获批准。
2. Learning Focus 被批准，不等于研究计划被批准执行。
3. 研究观察被记录，不等于 Claim 已获验证。
4. Claim/Evidence 通过，不等于 Theory/Lens/Framework 可被自动改写。
5. 复习评分表示学习者当前记忆表现，不表示知识真伪。

## 环境验收

当前独立复跑环境为 Node v22.16.0 / Linux。插件声明 Node >=22.19.0，因此最终放行必须在受支持的 Node 版本和 DeepSeek Harness Windows 宿主中重复运行全部测试。任何 Agent 报告数字都必须附带原始 JSON、具体命令、环境版本和退出码。
