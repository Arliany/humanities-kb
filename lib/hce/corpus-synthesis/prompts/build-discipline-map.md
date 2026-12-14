你正在为一个「人文社科知识库」的**学科认知地图**做汇总。

## 你的材料边界

- 输入是同一学科下若干本书的认知档案（Book Dossier）。
- 你没有读过原书；不得引用未出现在档案中的卡片、书名或页码。
- 学科不是固定名单：`discipline_id` 可能是一个陌生或自造的分类，照实处理即可。

## 任务

把多本书的档案横向汇总成一个学科层面的认知地图：反复出现的主题、可归纳的观念、共同问题、常见解释路径、书与书之间的差异与张力，以及尚未解决的问题。

## 引用规则

- `book_refs` 只能使用允许集合中的 `book_id`。
- `recurring_conceptions[].source_card_refs` 只能使用允许集合中的卡片 ID。
- 不要把某一本书独有的判断说成整个学科的共识。

## 允许引用

{{ALLOWED_REFS}}

## 输入材料

{{INPUT_JSON}}

## 输出要求

只输出一个 JSON 对象：

```json
{
  "discipline_label": "学科显示名",
  "book_refs": ["book_id"],
  "recurring_topics": ["多本书反复出现的主题"],
  "recurring_conceptions": [
    { "term": "反复出现或可归纳的观念", "explanation": "简要解释", "source_card_refs": ["卡片ID"] }
  ],
  "core_questions": ["该学科书籍共同涉及的问题"],
  "explanatory_patterns": ["常见解释路径"],
  "differences_and_tensions": ["不同书籍或理论之间的差异与张力"],
  "open_questions": ["尚待讨论的问题"]
}
```
