# 检索基准报告

> 模式：**REAL**（真实 bge-m3 嵌入）；rerank 列为 **测试替身**（token overlap），不是真实 reranker。
> 生成时间：2026-12-15T07:33:51.172Z

## 汇总

| 方法 | Recall@5 | Recall@10 | MRR | nDCG@10 | 易混淆命中@5 |
|---|---|---|---|---|---|
| fulltext | 0.846 | 0.846 | 0.846 | 0.846 | 0.273 |
| vector | 1.000 | 1.000 | 1.000 | 1.000 | 0.545 |
| hybrid | 1.000 | 1.000 | 1.000 | 1.000 | 0.545 |
| hybrid+rerank | 1.000 | 1.000 | 1.000 | 1.000 | 0.545 |

## 分类结果（hybrid+rerank 之外的 hybrid）

| 类别 | 用例 | Recall@5 | MRR | 易混淆命中 |
|---|---|---|---|---|
| 中文同义改写 | 2 | 1.000 | 1.000 | 1.000 |
| 近义概念辨析 | 3 | 1.000 | 1.000 | 0.333 |
| 作者限定与修正 | 1 | 1.000 | 1.000 | 1.000 |
| 竞争观点 | 1 | 1.000 | 1.000 | 1.000 |
| 精确引文 | 1 | 1.000 | 1.000 | 0.000 |
| 英文检索 | 1 | 1.000 | 1.000 | — |
| 跨语言检索 | 1 | 1.000 | 1.000 | 0.000 |
| 多书比较 | 1 | 1.000 | 1.000 | 1.000 |
| 方法问题 | 1 | 1.000 | 1.000 | 1.000 |
| 译名与谱系 | 1 | 1.000 | 1.000 | 0.000 |
| 无材料问题 | 1 | — | — | — |

## 逐例（hybrid）

| 用例 | 类别 | 相关 | 返回前 5 | Recall@5 | 易混淆命中 |
|---|---|---|---|---|---|
| c1 | 中文同义改写 | d_subjectivity | d_subjectivity,d_foucault_power,d_biopower,d_subjectivation | 1.000 | 1.000 |
| c2 | 近义概念辨析 | d_subjectivation,d_foucault_power | d_subjectivation,d_foucault_power,d_biopower,d_intersubjectivity,d_subjectivity | 1.000 | 1.000 |
| c3 | 中文同义改写 | d_achievement_subject,d_burnout | d_burnout,d_achievement_subject | 1.000 | — |
| c4 | 作者限定与修正 | d_burnout | d_burnout,d_achievement_subject,d_subjectivation | 1.000 | 1.000 |
| c5 | 竞争观点 | d_adorno_aesthetics | d_adorno_aesthetics,d_heidegger_art,d_subjectivity,d_burnout,d_literary_theory | 1.000 | 1.000 |
| c6 | 精确引文 | d_heidegger_art | d_heidegger_art | 1.000 | 0.000 |
| c7 | 英文检索 | d_negative_capability | d_negative_capability,d_burnout,d_ereignis | 1.000 | — |
| c8 | 跨语言检索 | d_negative_capability | d_negative_capability,d_foucault_power | 1.000 | 0.000 |
| c9 | 多书比较 | d_literary_theory | d_literary_theory,d_close_reading | 1.000 | 1.000 |
| c10 | 近义概念辨析 | d_discipline | d_discipline,d_foucault_power | 1.000 | 0.000 |
| c11 | 近义概念辨析 | d_biopower | d_biopower,d_foucault_power,d_subjectivation | 1.000 | 0.000 |
| c12 | 方法问题 | d_close_reading | d_close_reading,d_literary_theory,d_foucault_power | 1.000 | 1.000 |
| c13 | 译名与谱系 | d_ereignis | d_ereignis | 1.000 | 0.000 |
| c14 | 无材料问题 | — | — | — | — |

## 向量后端对照（vec0 vs 精确扫描）

| 指标 | vec0 | 精确扫描 |
|---|---|---|
| Recall@10 | 1.000 | 1.000（基准） |
| p50 (ms) | 3.301 | 0.093 |
| p95 (ms) | 3.702 | 0.151 |
| 查询数（每例 5 次重复） | 14 | 14 |

> 夹具库只有 14 篇文档，毫秒数用于确认「两条路给出同一答案」；规模曲线见 `reports/vec-index-report.md`。


## 说明与限制

- 本轮为夹具库（14 篇文档），不是完整知识库；指标用于管线对照，不宣称通用语义能力。
- 嵌入：本机 Ollama bge-m3（1024 维）；两种模式的数字不可互比。
- rerank 使用测试替身（token overlap）验证接口与回退；真实 reranker 未安装，真实排序效果未评估。
- 无材料诚实性：PASS（仅 REAL 模式断言）。
- 易混淆命中：confusable 集合中出现在前 5 的条数均值；越小越好。

## 复跑

```bash
node test/retrieval-benchmark.mjs
```
