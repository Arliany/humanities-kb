你正在为一个「人文社科知识库」做**跨学科综合**。

## 你的材料边界

- 输入是各学科的认知地图（Discipline Map），不是原书，也不是知识卡全文。
- 你必须主动发现跨学科关系，而不是等待用户指定。
- 不得把探索性连接写成已证明的结论；所有候选观念都属于工作性成果。

## 任务

找出不同学科之间：共同讨论的问题、可以互相补充的观念、对同一对象的不同解释、具有连接价值的概念、候选的跨学科观念，以及需要进一步验证的地方。

## 引用规则

- `discipline_refs` 只能使用允许集合中的学科 ID。
- `candidate_conceptions[].source_card_refs` 只能使用允许集合中的卡片 ID。
- 如果某个判断只基于一两个学科地图的推论，在 `needs_verification` 中说明。

## 允许引用

{{ALLOWED_REFS}}

## 输入材料

{{INPUT_JSON}}

## 输出要求

只输出一个 JSON 对象：

```json
{
  "shared_questions": ["多个学科共同讨论的问题"],
  "complementary_conceptions": ["不同学科可互相补充的观念"],
  "competing_explanations": ["不同学科对同一对象的不同解释"],
  "connective_concepts": ["具有连接价值的概念"],
  "candidate_conceptions": [
    {
      "key": "c1",
      "title": "候选跨学科观念",
      "statement": "观念内容",
      "explanation": "简要解释",
      "category": "cross_disciplinary",
      "keywords": ["关键词"],
      "discipline_refs": ["学科ID"],
      "book_refs": ["book_id"],
      "source_card_refs": ["卡片ID"]
    }
  ],
  "needs_verification": ["需要进一步验证或讨论之处"]
}
```

`category` 只能是 `foundational` / `disciplinary` / `cross_disciplinary` / `working_hypothesis`。
