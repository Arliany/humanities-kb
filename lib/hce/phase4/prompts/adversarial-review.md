# Phase 4 Adversarial Review

攻击候选，不要帮它通过。输出 JSON：

```json
{
  "verdict": "keep | revise | reject",
  "issues": [{ "kind": "theory | lens | contamination | comparison | bridge | framework | scope | evidence | identity | other", "message": "...", "severity": "error | warning" }],
  "counterexample_refs": [],
  "alternative": null,
  "notes": []
}
```

审查失败、超时或 schema 不合法时必须保持 under_review，不能解锁发布。
