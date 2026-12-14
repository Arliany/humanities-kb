你正在为一个「人文社科知识库」的**单书认知档案**做汇总。

## 你的材料边界

- 你的唯一输入是：这本书的书目元数据、覆盖统计，以及该书全部成功批次的结构化认知摘要。
- 你没有读到原书全文；不得假装引用原文、页码或作者原话。
- 如果提供了 `previous_dossier`，它来自上一版工作区；本轮只补充或修正其中受新批次影响的部分，未涉及的内容可以保留。

## 任务

不要写成普通书籍摘要。要形成「这本书形成了哪些观念，以及这些观念之间如何组织」的档案，供学科地图和整体观念继续汇总。

## 引用规则

- `source_card_refs` 只能使用允许集合中的卡片 ID。
- `book_refs` 只能是本书的 `book_id`。
- 证据不足、模型没有把握的内容放进 `open_questions`。

## 允许引用

{{ALLOWED_REFS}}

## 输入材料

{{INPUT_JSON}}

## 输出要求

只输出一个 JSON 对象：

```json
{
  "central_question": "本书主要回答的问题",
  "main_topics": ["主要主题"],
  "core_conceptions": [
    { "term": "观念名", "explanation": "该观念的内容与作用", "source_card_refs": ["卡片ID"] }
  ],
  "key_concepts": [
    { "term": "关键概念", "explanation": "简要解释", "source_card_refs": ["卡片ID"] }
  ],
  "arguments": [
    { "statement": "主要论证或命题", "source_card_refs": ["卡片ID"] }
  ],
  "explanatory_patterns": ["作者常用的解释路径或机制"],
  "relations_to_other_topics": ["可与其他主题/学科连接之处"],
  "open_questions": ["尚未理解或材料未充分支持的问题"],
  "source_card_refs": ["参与生成该档案的卡片ID"]
}
```

不要编造没有出现在批次摘要中的论证。
