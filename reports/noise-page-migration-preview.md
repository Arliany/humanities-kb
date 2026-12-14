# 噪音页面迁移预览（只读）

- 生成时间：2026-11-27T15:45:52.349Z
- 数据来源：`C:\Users\lenovo\Documents\deepseek-harness\default-workspace\humanities-kb-data` 的**副本**（原知识库未被读写）
- 候选总数（规则可提议）：8
- 可明确确认数（规则强证据）：0
- 不确定数（仅候选，需人工确认）：8
- OCR 失败/低质量页：见各书页级状态；本次预览未把 OCR 问题当作噪音
- 无页级定位的章节：0（这些章节不会自动迁移任何页面）
- 将影响的章节数：9
- 历史无效章节（unparsable / 无正文 / 书框标题）：3
- 现有页级状态记录：0

## 结论

- 注意：历史无效章节 3 个，默认迁移数 0。
- 一次规则扫描最多产出**候选**；`noise_confirmed` 需要用户确认或强证据（见 lib/pages/rules.js）。
- 未做任何写入：本报告由 `scripts/12-noise-migration-preview.mjs` 在临时副本上计算。
- 迁移幂等、可回滚：分类记录写在 `sources/<book>/page-state/classification.jsonl`，审计写在 `audit.jsonl`；恢复只改分类字段。

## 逐书明细

| 书籍 | 页数 | 无文字层页 | 章节 | 历史无效章节 | 页级状态 | 规则候选 | 规则确认 |
|---|---:|---:|---:|---:|---:|---:|---:|
| 《世说新语》中的行走与士人心态 | 18 | 0 | 3 | 0 | 0 | 4 | 0 |
| 当代叙事学当代世界学术名著7521-复制_拆分 | 26 | 26 | 3 | 3 | 0 | 0 | 0 |
| From Attention to Generative AI: A Decade of Architectural | 16 | 0 | 6 | 0 | 0 | 4 | 0 |

## 规则会提议的页面（样例，最多 12 条）

- 《《世说新语》中的行走与士人心态》第 1 页 → noise_candidate
- 《《世说新语》中的行走与士人心态》第 2 页 → noise_candidate
- 《《世说新语》中的行走与士人心态》第 3 页 → noise_candidate
- 《《世说新语》中的行走与士人心态》第 4 页 → noise_candidate
- 《当代叙事学当代世界学术名著7521-复制_拆分》第 6 页 → learnable
- 《From Attention to Generative AI: A Decade of Architectural》第 1 页 → noise_candidate
- 《From Attention to Generative AI: A Decade of Architectural》第 2 页 → noise_candidate
- 《From Attention to Generative AI: A Decade of Architectural》第 3 页 → noise_candidate
- 《From Attention to Generative AI: A Decade of Architectural》第 4 页 → noise_candidate

## 迁移步骤（默认不执行）

1. 在面板「噪音页面回收站」点「识别书籍框架页（本地规则）」——只产生候选/确认，不改原文。
2. 逐条查看理由、来源与置信度；把候选确认为噪音（或标为可学习）。
3. 需要回退时点「恢复」：只恢复分类字段，OCR/学习/索引状态保持不动。
4. 原始 PDF、OCR 工件与章节原文永不删除。
