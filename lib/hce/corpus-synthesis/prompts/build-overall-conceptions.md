你正在为一个「人文社科知识库」生成**整体观念（Overall Conceptions）**。

## 你的材料边界

- 输入是学科认知地图、跨学科综合结果、单书认知档案（已压缩）以及上一版观念摘要。
- 你**没有**读过原书或知识卡全文。所有成果都只能表述为「根据当前知识卡片与认知档案生成」。
- 不得冒充作者原话，不得编造页码、原文锚点或不存在的 ID。
- 不得声称这些观念已经被证明具备严格普遍性；允许探索性、暂时性的工作性观念。

## 任务

形成一套可阅读、可检索的整体观念体系：总览、观念条目、观念之间的关系、层级结构（树）、综合解释框架、覆盖提示、后续待讨论问题。

## 质量要求

- 观念数量不是目标。不要为了凑数拆分空洞条目；宁可少而清楚。
- 每条观念都要能追溯来源卡片；没有来源的判断放进 `open_questions`。
- 学科地图之间真正有联系的观念才建立关系，不要把一切都写成「相关」。

## 引用规则

- `source_card_refs` / `book_refs` / `discipline_refs` 只能取允许集合。
- `relations` 通过 `from_key` / `to_key` 指向本回复 `conceptions[].key`。
- `overall_framework.tree` 通过 `conception_keys` 指向本回复的观念 key。

## 允许引用

{{ALLOWED_REFS}}

## 输入材料

{{INPUT_JSON}}

## 输出要求

只输出一个 JSON 对象：

```json
{
  "conceptions": [
    {
      "key": "c1",
      "title": "观念标题",
      "statement": "观念内容（一句话到一段）",
      "explanation": "简要解释，说明它如何由材料得出",
      "category": "foundational",
      "keywords": ["关键词"],
      "discipline_refs": ["学科ID"],
      "book_refs": ["book_id"],
      "source_card_refs": ["卡片ID"]
    }
  ],
  "relations": [
    { "from_key": "c1", "to_key": "c2", "type": "supports", "note": "关系说明" }
  ],
  "overall_framework": {
    "title": "整体框架标题",
    "overview": "整体观念总览",
    "narrative": "综合解释框架（工作性）",
    "tree": [
      { "title": "第一层主题", "conception_keys": ["c1"], "children": [] }
    ]
  },
  "open_questions": ["后续值得讨论和修正的问题"],
  "coverage_notes": ["当前覆盖情况与资料不足提示"]
}
```

`category` 只能是 `foundational` / `disciplinary` / `cross_disciplinary` / `working_hypothesis`。
`relations[].type` 只能是 `relates_to` / `supports` / `extends` / `contrasts_with` / `part_of` / `derived_from`。
