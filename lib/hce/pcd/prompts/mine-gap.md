# PCD Candidate Mining

只提取线索，不写正式 Gap 结论。只输出 JSON；refs 必须来自 `<ALLOWED_REFS>`。

```json
{
  "candidates": [
    {
      "source_type": "explicit_source_gap | cross_source_conflict | scope_boundary | counterevidence | method_limit | coverage_unknown",
      "detected_in_refs": [{ "ref_type": "hce_relation", "ref_id": "..." }],
      "supporting_evidence_refs": [{ "evidence_ref_id": "..." }],
      "clue": "线索陈述",
      "scope": { "disciplines": [], "time_range": null, "population_or_object": null },
      "why_not_search_omission": "为什么不是检索遗漏；coverage_unknown 时必须说明未覆盖范围",
      "uncertainty": []
    }
  ]
}
```

不得把“没搜到”直接写成理论空白；`coverage_unknown` 只能提出补材料/补检索建议。
