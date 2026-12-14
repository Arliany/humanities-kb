# Phase 4 Interdisciplinary Bridge Discovery

桥接不是词面相似。只输出 JSON；所有 refs 必须来自 `<ALLOWED_REFS>`，evidence 来自 `<ALLOWED_EVIDENCE>`。

```json
{
  "candidates": [
    {
      "bridge_id": "bridge-key",
      "source_concept_ref": { "ref_type": "hce_concept", "ref_id": "..." },
      "target_concept_ref": { "ref_type": "hce_concept", "ref_id": "..." },
      "source_theory_ref": null,
      "target_theory_ref": null,
      "bridge_type": "partially_overlaps | functionally_analogous | complementary_explanation | competing_explanation | incommensurable_with | equivalent_within_scope",
      "bridge_rule": "具体转译规则，不是“二者相似”",
      "additional_assumptions": [],
      "non_equivalences": [],
      "claim_id": "clm_...",
      "evidence_refs": [],
      "scope": [],
      "exclusions": [],
      "unresolved": []
    }
  ]
}
```
