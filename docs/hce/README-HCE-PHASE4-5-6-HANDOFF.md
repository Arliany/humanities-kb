# HCE Phase 4 审阅与 Phase 5/6 开发交接包

## 本次审阅结论

Phase 4 暂不正式验收。独立源码审阅确认有三个 P1：Lens 比较缺少解释层比较；未完成 Lens Application 仍流入比较/Framework；不合法或 `revise` 对抗审查结果可能被标记为通过。Phase 4 人工基准为 0/20。请先按审阅报告修复这些门禁。

## 建议交给 Agent 的执行顺序

1. 先交付 `HCE-PHASE4-INDEPENDENT-SOURCE-REVIEW.md`，要求 Agent 逐项修复 P4-01 至 P4-09，先写失败测试，再提交修复。
2. Phase 4 P1 通过后，再执行 `HCE-PHASE5-PCD-RESEARCH-GAP-AND-LEARNING-FOCUS-ENGINEERING-DESIGN.md`。Phase 5.0–5.1 可先做 schema/API 预检与只读采集，但不能让未验收的 Phase 4 输出进入正式 Gap 决策。
3. Phase 5 合同和双重审批机制通过后，执行 `HCE-PHASE6-GOVERNED-RESEARCH-PRACTICE-AND-REVIEW-LOOP-ENGINEERING-DESIGN.md`。
4. 使用 `HCE-PHASE4-5-6-RELEASE-GATES.md` 检查阶段间放行条件。
5. `HCE-PHASE4-INDEPENDENT-TEST-RERUN.md` 与 `phase4-hce-regression-independent.json` 是本次独立复跑证据，不替代用户 Windows / DeepSeek Harness 目标环境测试。

## 重要边界

- Gap 批准不代表 Focus 自动修改；必须二次审批。
- Focus 修改不代表研究执行已批准；研究计划要再确认。
- 实践观察不自动成为 Claim；Claim 不自动改写 Theory/Lens/Framework。
- 复习等级只代表学习者的记忆表现，不代表知识真伪。
- 不创建并行的 Research Gap、Learning Focus、Practice 或 Review 数据库。
- 所有真实库写入继续保持显式授权、版本历史、审计和可回滚。
