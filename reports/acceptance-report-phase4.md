# 阶段四验收报告：章节 id 映射 · 学科化认识论 · 实践迁移实验室

> 环境：Windows / DSH profile `desktop` / Node 24.21.0 / Ollama `bge-m3`
> 材料：`humanities-kb-p2` 库（韩炳哲《叙事的危机》《倦怠社会》、马丁《当代叙事学》）
> 判定：**通过**＝真实调用过且可核对；**受限**＝机制在但验证不充分；**未实现**＝本阶段没做

---

## 一、章节 id 映射（附带项）

### 实现

- 重解析时按**页区间重叠**计算旧章节 → 新章节的映射，写入 `sources/<book>/chapter-map.json` 的 `id_migrations`（保留最近 10 代，只记录真正变化的 id）。
- `hkb_book_inspect` 输出 `chapter_id_migrations`（代数、最新时间、完整映射）。
- `hkb_source_trace` 遇到 `chapter_missing` / `snippet_missing` 时，附 `remap_candidates`（旧→新候选 + 变更原因）与 `how_to`。
- **不自动改锚点**：猜错章节会把一句话挪到别处，比报错更糟。

### 实测

1. 用 `max_chapter_pages=45` 重解析马丁（297 页）：12 章 → 11 章，**6 个章节 id 失效**，映射写入。
2. 卡片 κ 的两条证据立刻变成 `snippet_missing`，追溯返回：
   `bk_…_ch0008 → [ch0007, ch0008]（原「第 3/7 段，PDF 110-149 页」）` + 重挂说明。
3. 切回 `max_chapter_pages=40` 复解析：**12 章恢复，ids 回原值**，卡片两条证据重新 `verified`。
4. `chapter-map.json` 现有 **2 代迁移记录**，可查。

---

## 二、规格测试 R：现象、证据、主张与真理状态辨析 — **通过**

### 数据结构：观察与主张分开

| 类型 | 数量 | 说明 |
|---|---|---|
| 观察/现象记录 | 2 | 均为 `textual_passage`，带 book_id/chapter_id/引文、收集方式、可靠性备注 |
| 主张记录 | 4 | 覆盖 conceptual-analytic / causal / normative / statistical |
| 不确定性登记簿 | 1 | 不可判定主张自动入册 |

### 守卫实测（逐条被拒或被接受）

| 测试 | 提交内容 | 结果 |
|---|---|---|
| 概念主张（有依据） | 韩炳哲「叙事」是规范性实践概念 | ✅ 接受；标注只在本书范围成立 |
| **因果主张无证据** | 信息过载导致共同体解体，标为 supported | ❌ 拒绝：「causal 要标为 supported 必须给出证据链接（该类型需要的：因果识别策略、机制说明、混杂因素与竞争解释）」 |
| **强模态无依据** | 「叙事必然以共同体为前提」标 necessary | ❌ 拒绝：「『必要』是强模态：必须给出为什么是必然」 |
| **相关→因果升格** | 由词频统计主张推出「韩炳哲更有解释力」 | ❌ 拒绝：「统计相关不能自动升格为因果关系（statistical → causal）」 |
| **不可判定** | 「共同体优于社群」的规范前提是否成立 | ✅ 接受；必须写 `uncertainty_reason`，并自动进不确定性登记簿 |
| 规范主张（含价值前提） | 「把故事化当复兴是评价性误判」 | ✅ 接受；`assessment_basis` 写了价值前提、可普遍化原则与利益影响 |

### 学科配置

6 份内置配置（哲学/历史/社会学/经济/文学/跨学科），各自声明：认识范围内的主张类型、必答清单、可采用的真理框架、**禁止的推理升格**（如社会学禁 statistical→causal，经济学禁 model-based→empirical，文学禁 interpretive→empirical）。用户可覆盖，但必须写理由，且覆盖只影响之后的评估。

---

## 三、规格测试 O：理论应用与实践迁移 — **通过（结论止于「设计完备、效果未验证」）**

案例 `case_182f69be530f`：为通识课设计「数字时代的叙事」单元。

| 阶段 | 结果 |
|---|---|
| frame | 分离了问题、现象、机制假设（标注为假设）、规范关切、情境、目标 |
| fit | 3 个候选（其中 2 个标为 alternative），并写明三处**不匹配**：对象、层级、认识论立场 |
| **design 首次提交** | ❌ 被拒：文学学科 + 「问卷样本数据做代表性统计」→「文学/美学不可把作品简化为社会现象的证据样本」 |
| design（改正后） | ✅ 文本细读 + 结构分析 + 短论证写作；不设量化指标；含伦理风险与「什么结果会让你改判断」 |
| log | 如实记录：**没有真实授课**，以设计者自测代替；反例是「故事化」一词同时是结构形态与贬义评价，两栏分不开 |
| review | ✅ `ready_with_caveats`：设计完备，但效果不得判为已验证 |

---

## 四、本阶段发现并修复的缺陷（4 个）

| # | 缺陷 | 现象 | 修法 |
|---|---|---|---|
| 1 | 案例 id 从空串派生 | `caseId(undefined)` → 所有未在顶层传 `problem` 的案例 hash 相同，会互相覆盖 | 改为从已框定的 `frame.problem` 派生 |
| 2 | 复核把「从未实施」判为 ready | 设计齐全但零真实反馈，仍给 `ready` | 增加规则：反馈含「未实际/自测代替」等 → 至少 `ready_with_caveats`；验证方式须写明「什么结果会改判断」 |
| 3 | 变量重名导致 import.js 语法错误 | 阶段四新增 `previousChapters` 与既有变量冲突 | 改名为 `previousChapterList`（语法扫描先于加载拦下，未造成数据损坏） |
| 4 | 复核无 case_id 会写 `null.json` | review 未校验 case_id | 增加必填校验 |

---

## 五、已知限制

1. **主张/观察尚未接入图式与上下文包**：`claim_id` 还没有出现在 schema 层节点里，阶段五应把主张评估接到图式节点上。
2. **主张的 `confidence_reason` 未强制**：只有知识卡强制，主张侧允许留空。
3. **学科配置是默认值**：覆盖只影响其后的评估，已有主张保留原 `epistemic_profile_id` 与历史（这是刻意的，避免追溯改写）。
4. **实践复核是清单式判断**：查得出「缺伦理段」「没写反例」，查不出「这个设计在教育学上是否站得住」。
5. **映射不自动重挂**：需要人工把 `chapter_id` 改成候选之一再保存；批量重挂工具未做。

---

## 六、产物位置

| 路径 | 内容 |
|---|---|
| `humanities-kb-p2/epistemic/claims/` | 4 条主张记录（含评估依据、模态、范围、证据链接） |
| `humanities-kb-p2/epistemic/observations/` | 2 条观察记录 |
| `humanities-kb-p2/epistemic/uncertainty-register.jsonl` | 1 条「尚不能判定」 |
| `humanities-kb-p2/knowledge/application-cases/case_182f69be530f.json` | 完整实践案例（5 阶段 + 复核结论） |
| `humanities-kb-p2/sources/bk_32939219585a/chapter-map.json` | 2 代 id 迁移记录 |
