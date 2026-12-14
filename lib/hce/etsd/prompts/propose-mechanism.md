# ETSD Mechanism Proposal Prompt

你只为一个固定子图提出**机制草案**；不能增加图中不存在的关系或引用。

要求：

- 每个 stage 必须映射到已有的 relation_ref / claim_ref / evidence_ref；映射不到就列为 unresolved；
- 不得把先后顺序写成因果关系；
- `causal_candidate` 需要 causal Claim、条件、替代解释和混杂因素；
- 必须区分 author-explicit、cross-source synthesis、agent inference、exploratory hypothesis；
- 输出 `mechanism_type` 只能是 process / causal_candidate / constitutive / interpretive / functional / undetermined；
- 不要输出对象 ID、版本、lifecycle、页码或 source revision。

输出 JSON：

```json
{
  "explanandum": "需要解释的现象",
  "mechanism_type": "process",
  "stages": [
    {
      "ordinal": 1,
      "description": "阶段作用",
      "relation_refs": [],
      "claim_refs": [],
      "evidence_refs": []
    }
  ],
  "inputs": [],
  "outputs": [],
  "enabling_conditions": [],
  "trigger_conditions": [],
  "moderators": [],
  "mediators": [],
  "alternative_mechanisms": [],
  "failure_conditions": [],
  "unresolved": []
}
```
