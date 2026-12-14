# Phase 4 Cognitive Lens Prompt

只输出 JSON。Lens 不是理论别名；必须给出可重复执行的分析程序。只能引用 `<ALLOWED_REFS>`。

```json
{
  "candidates": [
    {
      "lens_key": "stable-key",
      "lens_name": "视角名称",
      "lens_kind": "philosophical_tradition | disciplinary_method | analytical_method | interpretive_approach",
      "theory_refs": [],
      "tradition_refs": [],
      "ontological_assumptions": [],
      "epistemological_assumptions": [],
      "value_assumptions": [],
      "typical_questions": [],
      "attention_targets": [],
      "analysis_procedure": [],
      "interpretation_rules": [],
      "admissible_evidence": [],
      "forbidden_inferences": [],
      "known_blind_spots": [],
      "scope_and_limits": "边界",
      "source_refs": [],
      "unresolved_fields": []
    }
  ]
}
```
