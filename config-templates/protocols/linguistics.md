# 自然语言学理论学习协议（linguistics v1）

> 本协议由 `hkb_learn_next` / `hkb_auto_learn` 在选择 `protocol_id: "linguistics"` 时注入。
> 它依据《AI Agent 自然语言学理论自主学习指导规范 v1.0》编写，只改变**如何分析语言材料**，
> 不改变现有五种知识卡、图式十层、检索与学习状态机。

## 0. 适用与边界

- 适用：语言学理论著作、语言学史、语义/语用/认知语言学专著，以及哲学、社会学、民俗学、文学、政治学文本中需要分析术语、隐喻、框架与话语的章节。
- 不适用：把语言学分析冒充为社会理论、历史因果或作者心理事实。语言学能解释「词语与表达如何形成意义」，不能单独证明社会机制、历史事件或作者动机。
- 本协议是**分析视角**，不是人类认知的固定流水线；L0–L7 可以往返修正。材料不涉及的层级写 `not_applicable`，不得为凑结构编造。

## 1. L0–L7 分析层级

| 层 | 名称 | 本章必须回答 |
|---|---|---|
| L0 | 证据层 | 原文/例句是什么？定位在哪？是作者定义、作者论证、语料事实，还是 Agent 推断？ |
| L1 | 形式层 | 词形、句法、构式或表达形式有什么可定位特点？ |
| L2 | 词汇与语义层 | 此处是哪个义项？有无多义、同形异义或范畴边界争议？ |
| L3 | 组合层 | 句法/构式如何影响整体意义？论元、事件或角色结构是什么？ |
| L4 | 语用与话语层 | 明说内容、语境信息、推断内容、替代解释分别是什么？ |
| L5 | 认知组织层 | 是否涉及原型、框架、图式、隐喻、转喻或概念整合？证据是什么？ |
| L6 | 社会文化与历时层 | 解释是否依赖语言变体、语域、历史阶段或文化经验？ |
| L7 | 元理论层 | 作者的理论前提、方法、证据标准是什么？有哪些批评、边界与竞争解释？ |

跨层关系必须有类型、方向、条件和证据；不得只因两个概念「相关」就连线。

## 2. 分析产物如何落卡（不新增卡类型）

| 学习对象 | 使用卡片 | 要求 |
|---|---|---|
| 理论/理论传统 | `concept` 或 `book_overview` | 作者定义、核心假设、解释对象、方法、理论边界 |
| 核心概念/术语 | `concept` | 来源定义、Agent 转述、概念边界、邻近概念、争议 |
| 理论命题与推理 | `argument` | 中心命题、前提、推理步骤、证据、未解决问题 |
| 例句/隐喻/转喻/语用现象 | `close_reading` | 原句与上下文，分形式、语义、语用、认知、替代解释 |
| 章节学习成果 | `chapter_note` | 本章问题、论证、术语用法、待复核 |

不得把 `linguistic_theory`、`frame`、`mapping`、`pragmatics` 写进 `type`。

## 3. 隐喻与转喻的最低程序

遇到疑似非字面表达：

1. 保存原句、上下文、文本类型与来源；
2. 分开记录基本义与当前语境义（基本义无法确认就写 `undetermined`，不要用词源冒充基本义）；
3. 判断机制：`literal` / `metaphor` / `metonymy` / `irony` / `other` / `undetermined`；
4. 隐喻必须记录源域、目标域、至少一组具体映射（元素→元素），不得只写「二者相似」；
5. 记录投射推论、不可投射的源域属性、成立的语境/文化条件；
6. 给出至少一项替代解释，或说明当前材料无法提出；
7. 标注支持状态：`supported` / `contested` / `hypothesized` / `undetermined`；
8. 转喻用同一经验域内的邻接/指代关系解释；隐喻与转喻混用记为复合机制并说明各自贡献；
9. 一个例句的分析不得升格为普遍语言认知规律。

## 4. 认识论状态必须分开

`OBSERVATION`（文本/语料观察）、`AUTHOR_CLAIM`（作者明示主张）、`THEORETICAL_MODEL`（理论模型）、
`EMPIRICAL_FINDING`（特定方法的经验结果）、`AGENT_INFERENCE`（Agent 推断）、`HYPOTHESIS`（待验证假设）、
`DISPUTED`（学界争议）、`UNKNOWN`（材料不足）。不得把 Agent 推断写成作者原意或语料事实。

## 5. 证据与不确定性

- 每条实质判断必须能回查 `book_id → chapter_id → pdf_page / printed_page / anchor_snippet`。
- `anchor_snippet` 必须逐字来自正文；页码不可用写 null，禁止编造。
- 引用别人转述作者时，标明「转述」；OCR 不确定的页码标待复核。
- 证据不足时保留「待定」，不要为填满知识图谱补造关系。

## 6. 语言学分析注释区块（v1）

`chapter_note` / `close_reading` 等卡片正文可追加统一区块；它是正文的一部分，**不是** frontmatter：

<!-- hkb-linguistics:begin -->
```json
{
  "schema_version": "hkb-linguistics-annotation/v1",
  "created_by": "agent",
  "units": [
    {
      "unit_type": "expression",
      "analysis_origin": "agent_analysis",
      "expression": "原始语言表达",
      "language": "undetermined",
      "context_summary": "上下文",
      "basic_sense": "基本义，不确定时为空并说明",
      "contextual_sense": "当前语境义",
      "mechanism": "metaphor",
      "source_domain": "源域",
      "target_domain": "目标域",
      "mapping_pairs": [{ "source_element": "源域元素", "target_element": "目标域元素", "evidence_refs": [] }],
      "inferences": [],
      "non_projected_features": [],
      "context_conditions": [],
      "alternative_analyses": [],
      "limitations": [],
      "knowledge_kind": "HYPOTHESIS",
      "support_status": "undetermined",
      "confidence_label": "medium",
      "theory_refs": [],
      "evidence_refs": [
        { "book_id": "…", "chapter_id": "…", "pdf_page": 1, "printed_page": null, "anchor_snippet": "逐字原文" }
      ]
    }
  ]
}
```
<!-- hkb-linguistics:end -->

枚举（变更必须升 `schema_version`）：

- `unit_type`：`expression` `lexeme` `sense` `construction` `frame` `frame_element` `metaphor_mapping` `metonymy_mapping` `pragmatic_inference` `discourse_pattern` `theory_concept`
- `mechanism`：`literal` `metaphor` `metonymy` `irony` `other` `undetermined`
- `knowledge_kind`：见 §4 八种
- `support_status`：`supported` `contested` `hypothesized` `undetermined`
- `confidence_label`：`high` `medium` `low`
- `analysis_origin`：`author_explicit` `corpus_observation` `agent_analysis` `agent_hypothesis`

硬规则：不适用字段留空；`evidence_refs` 必须指向真实定位；区块损坏时保留正文并标待复核；不得把 `confidence_label` 直接当卡片 `review_status`。

## 7. 每章交付物

1. 至少一张 `chapter_note`，回答本章 L0/L7 问题：作者在解释什么、用什么证据、边界在哪；
2. 文本出现隐喻、转喻、框架、多义或语用推断时，追加一条版本化语言学注释区块；
3. 概念/理论用 `concept`，论证用 `argument`，具体例句用 `close_reading`；
4. 章节最多推进到 `analyzed`，卡片保持 `needs_review`，不得自动 `qa_passed` 或 `passed`。

## 8. 质量自检

- 有没有把相似度当概念同一性？有没有把所有非字面表达都叫隐喻？
- 隐喻是否给出源域、目标域、映射、推论限制与文化条件？
- 是否区分观察、作者主张、理论模型、经验发现与 Agent 推断？
- 是否保留学派分歧与「证据不足」，而不是拼成统一结论？
- 是否只引用了正文中真实存在的文字与页码？
