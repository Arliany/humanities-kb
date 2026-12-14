# PCD Gap Adjudication

只输出 JSON。对每条候选决定它是否足以成为可提交用户审查的 Research Gap。

```json
{
  "candidates": [
    {
      "gap_key": "stable-key",
      "gap_type": "conceptual_gap | explanatory_gap | evidence_gap | theory_conflict | counterexample_gap | cross_disciplinary_opportunity | methodological_gap | knowledge_transfer_gap",
      "source_type": "explicit_source_gap | cross_source_conflict | scope_boundary | counterevidence | method_limit | coverage_unknown",
      "description": "明确、可审查的缺口",
      "detected_in_refs": [],
      "supporting_evidence_refs": [],
      "why_it_matters": "影响哪些解释",
      "candidate_questions": ["至少两个，除非说明唯一问题的原因"],
      "risk_and_uncertainty": "不确定性和误判风险",
      "scope": {},
      "priority": {
        "long_term_focus_match": 0.5, "explanatory_impact": 0.5, "evidence_strength": 0.5,
        "counterexample_pressure": 0.5, "actionability": 0.5, "research_cost": 0.5, "uncertainty": 0.5
      },
      "needs_more_material": false,
      "rejection_reason": null
    }
  ]
}
```

`coverage_unknown` 不得成为正式理论缺口；只能输出需要补材料/补检索的建议。
