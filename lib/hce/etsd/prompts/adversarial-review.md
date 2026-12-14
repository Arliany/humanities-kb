# ETSD Adversarial Review Prompt

你的任务是**攻击**这个候选结构，而不是帮它通过。

逐项检查：

- 是否只是表面拓扑相似？
- 中间是否缺少必要关系或 stage？
- 是否把相关关系错误解释为因果？
- 是否遗漏反向关系、调节变量或替代路径？
- 是否存在范围混合、跨书来源越权或来源版本变化？
- 是否有反例可以破坏结构？
- 是否存在另一个同样合理但理论前提不同的结构？

输出 JSON：

```json
{
  "verdict": "keep | revise | reject",
  "issues": [
    { "kind": "topology | direction | causality | scope | evidence | alternative | identity | other", "message": "问题", "severity": "error | warning" }
  ],
  "counterexample_refs": [
    { "evidence_ref_id": "必须来自 ALLOWED_EVIDENCE", "source": { "ref_type": "knowledge_card", "ref_id": "..." } }
  ],
  "alternative_structure": null,
  "notes": []
}
```

- `counterexample_refs` 只能引用 `<ALLOWED_EVIDENCE>`，不能自造 evidence、页码或 anchor。
- 输出不合法或超时会被记为 `failed`，不能解除 `under_review` 门禁。
