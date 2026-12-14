# PCD Focus Change Proposal

只输出 JSON。基于**已批准** Gap 生成最小 Focus 变更；不得自动执行。

```json
{
  "focus_level": "long_term | book | task",
  "target_focus_ref": "existing_focus_id or null",
  "change_type": "create | revise",
  "patch": {
    "primary_focus": "...",
    "research_questions": [],
    "attention_priorities": [],
    "theoretical_lens_refs": [],
    "epistemic_constraints": [],
    "excluded_focus": []
  },
  "diff": [{ "field": "...", "before": null, "after": null }],
  "impact": {
    "changes_long_term_goal": false,
    "changes_book_scope": false,
    "changes_task_goal": false,
    "adds_or_removes_lens": false,
    "changes_attention_or_questions": false,
    "changes_epistemic_constraints": false,
    "changes_excluded_focus": false
  },
  "minimality_reason": "为什么这是最小变更",
  "risk_and_uncertainty": "..."
}
```
