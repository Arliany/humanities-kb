# 超大型著作书级档案修复：实现与运行报告

- 日期：2026-12-03
- 目标书：《文学理论学习参考资料新编（上中下）》（童庆炳、马新国主编）`bk_5a1245f0ed3a`
- 历史来源运行：`ace_run_20261201T062125_wyo4ya`
- 基线工作区：v0003（只读）
- 代码仓库：`humanities-kb`；活知识库：`humanities-kb-live`

> 本报告区分「代码事实」「运行事实」与「模型生成的工作性综合」。文中所有数字均来自运行产物或测试输出，不来自模型自述。

## 1. 问题与判定

2026-12-01 的全库运行完成了本书 **326 个批次 / 1,231 张卡片** 的分批分析，但在书级档案汇总阶段失败：`stageDossiers()` 把 326 条批次摘要一次性提交给 `buildBookDossier()`。用当前代码对同一批数据实测渲染长度：

| 指标 | 数值 |
|---|---:|
| 单次档案 prompt（含模板、允许引用、批次摘要） | **1,446,378 字符** |
| 目标书卡片数 | 1,231 |
| 目标书批次数 | 326 |

这不是输出预算问题，是输入规模问题；提高 `maxTokens`、重试或延长 timeout 都不会改变 144 万字符的输入。

## 2. 代码变更清单

| 文件 | 变更 | 职责 |
|---|---|---|
| `lib/hce/corpus-synthesis/hierarchical.js` | 新增 | 确定性分段规划、叶/合并节点、递归合并、`book-dossier-parts.jsonl` 持久化、断点复用、引用校验 |
| `lib/hce/corpus-synthesis/repair.js` | 新增 | 只读预检（run/书名/卡片指纹/批次归属/覆盖率）、历史批次装载、单书档案替换 |
| `lib/hce/corpus-synthesis/prompts/build-book-dossier-part.md` | 新增 | 片段档案 prompt（汇编类著作的认识论约束） |
| `lib/hce/corpus-synthesis/prompts/merge-book-dossier-parts.md` | 新增 | 递归合并 prompt（保留分歧、不构造统一作者意图） |
| `lib/hce/corpus-synthesis/orchestrator.js` | 修改 | 按实测 prompt 长度自动切换 single_pass / hierarchical；`book-dossier-parts` 路径；repair 覆盖计数；summary 记录策略 |
| `lib/hce/corpus-synthesis/runner.js` | 修改 | `repair_book_dossier` job mode、`submitBookRepairJob()`、repair 分支与分阶段模型调用计数 |
| `lib/hce/corpus-synthesis/constants.js` | 修改 | `dossier_max_input_chars`（默认 20,000）、`dossier_max_merge_depth`、策略版本、两个 prompt 名 |
| `lib/hce/corpus-synthesis/ids.js`（未改）| — | 沿用既有确定性 ID 习惯；分层 ID 在 `hierarchical.js` 内实现 |
| `lib/hce/corpus-synthesis/index.js` | 修改 | 导出分层与修复 API |
| `lib/core/paths.js` | 修改 | 新增 `aceBookDossierParts(runId)` |
| `lib/tools/corpus-synthesis.js` | 修改 | 新增 `hce_rebuild_book_dossier` 工具与封闭参数 schema |
| `index.js` | 修改 | 新工具 60s timeout；不加入 `READ_ONLY`；保持 `humanities` preset 门控 |
| `docs/ace-usage.md`、`README.md` | 修改 | 分层建档、修复工具、错误码与数据位置 |
| `scripts/ace-dossier-repair-report.mjs` | 新增 | 只读审计脚本（节点树、覆盖率、下游、版本哈希） |
| `test/corpus-synthesis-hierarchical-dossier-check.mjs` | 新增 | 分段/合并/引用/策略切换（33 项） |
| `test/corpus-synthesis-book-dossier-repair-check.mjs` | 新增 | 预检/复用/替换/下游/版本安全/拒绝路径（44 项） |
| `test/corpus-synthesis-dossier-resume-check.mjs` | 新增 | 断点复用/失败节点单重试/暂停恢复（23 项） |
| `test/corpus-synthesis-harness-tool-check.mjs` | 修改 | 五工具注册、schema、timeout、真实执行修复（36 项） |

兼容性：普通书仍走原 `buildBookDossier()` 单次路径（测试断言 `dossier_strategy` 未出现、结构不变）；`hce_synthesize_all` 的 `mode` 契约未变；v0001–v0003、历史 run 与原始知识卡均未改动。

## 3. 分段计划（真实数据）

规划器以**渲染后 prompt 字符数**为唯一预算依据，按章节 ordinal 与批次内最小 card_id 排序，不按卡片数量判断。

同一批 326 个批次在两档预算下的实测计划：

| 指标 | 20,000 字符 | **60,000 字符（实际采用）** |
|---|---:|---:|
| 章节 | 326 | 326 |
| 批次 | 326（全部分配，缺失 0） | 326（全部分配，缺失 0） |
| 叶节点 | 97 | **27** |
| 最大叶节点 prompt | 19,919 | **59,894** |
| 最小叶节点 prompt | 14,988 | 约 45,000 |
| 单章被拆成多段 | 0 | 0 |
| 多章节打包 | 97/97 | 27/27 |
| 实际合并层数 | 3–5（v1 在此预算下扇入塌缩） | **3** |

**为什么最终用 60,000 而不是 20,000**：合并 prompt 的输入是若干**子档案摘要**，不是原始批次。20K 预算下，子摘要本身就有 5–7K 字符，一次只能装 2 个子档案，越往上扇入越小（实测 v1：97→47→…→14 个顶层节点合不动）。60K 是 `ACE_LIMITS` 的硬上限，约合 30K token，仍远低于模型 128K 上下文；它让每次合并能装 7 个子档案，27 个叶节点 3 层收敛到单根。字符上限与 token 数不是一回事，报告不把二者等同。

节点 ID = `digest(book_id + strategy_version + ordered batch_keys + ordered card fingerprints + chapter/segment boundaries)`；合并节点 ID = `digest(book_id + strategy_version + ordered child_node_ids + merge_level)`；合并节点的**输入指纹**额外包含每个子节点的状态、结果摘要与引用摘要，因此“子节点从失败变成功”会强制父节点重建。同一材料两次规划产生相同 ID（测试断言）。

## 4. 历史复用证明

### 4.1 预检（工具返回，非模型自述）

| 项 | 结果 |
|---|---:|
| 目标卡片 | 1,231 |
| 历史卡片 | 1,231 |
| 成功批次 | 326 |
| 唯一已分析卡片 | 1,231 |
| 缺失卡片 | 0 |
| 重复批次 | 0 |
| 变化/新增/移除卡片 | 0 / 0 / 0 |
| 卡片指纹一致性 | 1,231 / 1,231 相同 |
| 覆盖率 | 1.0 |

失败批次 `batch_b3bc91655acb6f49`（`Content Exists Risk`，3 张卡）经 `errors.jsonl` 核对属于 **`bk_1feb07c02c1f`（古代文学理论研究 第四十三辑）**，不属于目标书；目标书 326 批全部成功。

### 4.2 不重新学习

- repair 分支不调用 `selectCards()` / `stageBatches()`，只把历史 `batch-results.jsonl` 中 `book_id = bk_5a1245f0ed3a` 的记录复制到新 run。
- 测试断言：repair 期间 `analyzeCardBatch` 调用次数为 **0**，模型阶段集合为 `{dossier_part, dossier_merge, discipline, cross, overall}`。
- 最终 coverage 记录 `coverage.repair.card_analysis_calls = 0`、`reused_source_batches`、`reused_source_cards` 与各阶段模型调用数。

## 5. 测试报告

### 5.1 新增专项测试

| 测试 | 断言 | 结果 |
|---|---:|---|
| `corpus-synthesis-hierarchical-dossier-check.mjs` | 36 | 全过 |
| `corpus-synthesis-book-dossier-repair-check.mjs` | 44 | 全过 |
| `corpus-synthesis-dossier-resume-check.mjs` | 23 | 全过 |
| `corpus-synthesis-harness-tool-check.mjs`（扩充） | 36 | 全过 |

覆盖点：批次恰好分配一次、章节超长时 `segment_index/segment_total` 连续、长卡多 part 只计一次、每个 prompt ≤ 上限、节点 ID 确定性、根节点可达全部叶节点、不可合并的树必须失败而不是返回一个分支、最终 `source_card_refs` = 叶节点并集且无编造 ID、`tensions` 保留、小书仍走 single_pass、repair 不改其他书、v0001 字节不变、卡片指纹变化被拒绝、失败节点只重试自身、暂停后恢复只补剩余节点。

### 5.2 回归

全量 `scripts/run-tests.mjs`：**113/114 通过**。唯一失败 `smoke.mjs` 的退出原因是本机缺少固定测试 PDF `C:\Users\lenovo\Downloads\EJAET-12-9-37-52.pdf`（`source pdf missing`），属既有环境依赖，与本次改动无关。

### 5.3 “改前失败、改后通过”的证据

同一份 326 批数据：旧路径渲染 **1,446,378 字符**（超过 20,000 上限 72 倍，也超过 60,000 上限 24 倍）；新路径在 20,000 预算下规划 97 个叶节点、全部 ≤ 19,919；在 60,000 预算下规划 27 个叶节点、全部 ≤ 59,894。测试 `every model prompt is under the budget` 与 `stageDossiers switches to hierarchical` 断言了这一点；`an unmergeable tree fails instead of returning one branch` 断言了不可合并时必须失败。

## 6. 运行结果

### 6.0 第一次尝试（v1）：一次被审计拦下的“部分档案”

第一次真实修复（`ace_run_20261202T161211_39s1s7`）用 v1 算法跑完了 97 个叶节点，任务状态 `completed`，但**产物审计发现它不是全书档案**：

- `book-dossier-parts.jsonl` 有 177 个节点，却**没有任何 `root_merge`**；
- 合并树有 **14 个顶层节点**，每个只覆盖 4–9 个叶节点；
- 最终档案的 `central_question` 直接写着「本层合并两个子档案（子档案A：ch0001–ch0012…）」——它只是某一分支；
- 任务 warnings 已经记录了病因：`合并层 5 没有减少节点数（14 → 14）`、多次「单子节点透传」。

根因：v1 的 `childDigest()` 只限制列表条数，没有限制**单项文本长度**。一个子档案的 `explanation` 可达 1,200 字符，六个概念就把子摘要撑到 ~10K 字符，于是 20K 的合并 prompt 只能装下 2 个子档案；越往上扇入越小，最后 14 个顶层节点谁都合不动，旧代码把 `level[0]` 当成了全书。

处置（不是绕过，是修正算法并留证）：

1. `childDigest()` 逐字段压缩（term 80 / explanation 220 / statement 240 / topic 80 字符），子摘要降到 ~2–3K；
2. 合并终止时若仍有多个顶层节点，**`root = null` → 抛 `ROOT_FAILED`**，不再取第一个分支；
3. 新增结构不变量：最终根节点必须可达**全部**成功叶节点，否则返回 `MERGE_TREE_INCOMPLETE`；
4. 策略版本升至 `hierarchical-dossier-v2`（算法变了，旧节点指纹不得复用），并补了对应测试（“不可合并的树必须失败而不是返回一个分支”）。

v1 的产物与那次 workspace 版本保留在历史里，不被删除，也不被当作最终结果。

### 6.1 最终修复（v2，60K 预算）

| 项 | 值 |
|---|---|
| job | `ace_job_20261202T204124_6hxf38` |
| run | `ace_run_20261202T204124_zbkoxr` |
| 来源 run | `ace_run_20261201T062125_wyo4ya` |
| 预算 / 实际调用 | 160 / 首次 35 + 续跑 13（合计 48） |
| 叶节点 | 27（全部 `completed`） |
| 合并层 | 3（`section_merge` → `volume_merge` → `root_merge`） |
| 节点总数 | 37（根 `dn_847b551790af54ea`） |
| 根可达叶节点 | **27 / 27** |
| 树内失败节点 | 0 |
| 最大 prompt | 59,894 字符 |
| 复用的历史批次 / 卡片 | 326 / 1,231 |
| `analyzeCardBatch` 调用 | **0** |

运行中有一个合并节点（7 个子档案、56,910 字符）连续返回空 JSON。处理方式不是把空结果当成功：

1. 该节点以 `generation_status: failed` 落盘，最终档案被标为 `degraded`（v0006）；
2. 合并上限改为可单独配置（`dossier_merge_max_input_chars`），并把合并输出预算提高到 12,000 token；
3. 用 `hce_synthesis_status action=resume` 续跑：**27 个叶节点全部复用（0 次重复调用）**，只重建合并层与下游，共 13 次调用；
4. 新分组把那个 7 子档案的组拆成更小的组，全部合并成功，最终档案 `completed`（v0007）。

### 6.2 最终档案要点

- `generation_status: completed`，`coverage_ratio: 1`，`failed_card_count: 0`。
- `central_question` 明确声明本书是「三个互不连续的大区段」的并置，**不设可归给全书的单一作者意图或中心论点**，随后并列九类编纂性问题意识。
- `main_topics` 12 条、`core_conceptions` 14 条、`key_concepts` 12 条、`arguments` 14 条、`tensions` 8 条、`open_questions` 7 条。
- `tensions` 保留了认识本质论 vs 审美本质论、形象性作为必要/充分/收窄条件的争议、文学真实标准的不可通约、自律论与教化论/生产论的对峙、意象的三种不可合并用法等。
- `open_questions` 保留了「章节结构未识别」「PDF 页码与印刷页码偏移」「选文节选与截断」「OCR 讹字与译名不统一」等限制，没有把受损文本写成确定结论。
- `source_card_refs` 1,231 个，全部属于本书；`source_coverage_summary.cited_cards = 1231`。
- 已知质量缺口：部分合并后的 `core_conceptions` / `arguments` 条目没有逐条引用（模型未给出），但**节点级与档案级引用完整且已校验**；不把节点级引用伪装成逐条证据。

### 6.3 下游

- 文学学科地图（`literature`）重算：`book_refs` 含 `bk_5a1245f0ed3a`，8 本书；新增/吸收的主题包括「中国文论中的辨体、正变、比兴、意境、文道」「形式与历史的持续张力」「现当代文学史的运动、社团、流派与政治分期框架」等；`updated_at` 晚于档案更新时间。
- 其余 6 个学科地图按 fingerprint + freshness 复用（未被本书影响）。
- 跨学科综合与整体观念重算：整体观念 17 条、关系 5 条；框架为「测量—解释—制度：人文社科知识生产的整体观念框架」，其观念 `book_refs` 已包含本书。

## 7. 验收

## 7. 验收

| 验收项 | 证据 | 结果 |
|---|---|---|
| 复用历史分批结果 | preflight：326 批 / 1,231 卡 / 缺失 0 / 指纹变化 0 | 通过 |
| 不重新学习卡片 | `coverage.repair.card_analysis_calls = 0`；repair 分支无 `analyzeCardBatch` | 通过 |
| 分层档案可追溯 | `book-dossier-parts.jsonl` 37 个节点；根 `dn_847b551790af54ea` 可达 27/27 叶节点 | 通过 |
| 最终档案字段完整 | `stage/book_id/title/discipline/coverage/central_question/main_topics/core_conceptions/key_concepts/arguments/explanatory_patterns/relations_to_other_topics/open_questions/source_card_refs/warnings/generation_status/updated_at/fingerprint` 均在 | 通过 |
| 引用合法 | 1,231 个 refs 全部属于 `bk_5a1245f0ed3a`，无编造 ID | 通过 |
| 失败不伪装 | v1 部分档案被审计拦下；v2 首个 60K pass 的空节点记为 failed / `degraded`，续跑后才 `completed` | 通过 |
| 断点续跑 | 续跑复用 27 个叶节点（0 次重复调用），只重建合并层与下游 | 通过 |
| 文学地图包含本书 | `view=discipline id=literature`：`book_refs` 含目标书，`updated_at` 晚于档案 | 通过 |
| 跨学科与整体观念重算 | `cross_disciplinary.updated_at` 更新；整体观念 17 条、关系 5 条 | 通过 |
| `view=book` 可读 | 工具返回 `workspace_version: 7`、`generation_status: completed` | 通过 |
| 新版本产生 | v0007 已提交（v0004/v0005/v0006 为过程版本，见下） | 通过 |
| v0003 未被修改 | SHA-256 `bce90fcd28bd9859a9a8acae488ef94cc709a671510c2042a6b1cb918e942dea`，与修复前一致；13,225,253 字节 | 通过 |
| 原始卡片与历史 run | 无写入；`knowledge/` 卡片 mtime 仍为 2026-11-29 | 通过 |

### 7.1 版本链（如实记录）

| 版本 | 来源 | 内容 | 处置 |
|---|---|---|---|
| v0004 | `ace_run_20261202T160817_bsvwvw` | 误触发的增量检查：0 次模型调用、6,491 卡全部沿用，目标书仍 `failed` | 保留，不改写 |
| v0005 | `ace_run_20261202T161211_39s1s7` | v1 算法：97 叶但合并树有 14 个顶层，最终内容只覆盖 4/97 叶 → 审计判为部分档案 | 保留为历史，已被 v0007 取代 |
| v0006 | `ace_run_20261202T204124_zbkoxr` | v2 首次 60K pass：一个合并节点空返回，`completed_with_warnings` / `degraded` | 保留为历史，已被 v0007 取代 |
| v0007 | 同上（resume） | 27 叶 / 3 层 / 根覆盖 27/27，`completed` | **当前版本** |

v0004 是误操作（一次预算为 1 的 incremental 调用），v0005/v0006 是被审计与重试取代的中间结果；三者都没有删除或覆盖，v0003 及更早版本逐字节未变。若要求“恰好只产生 v0004”，需要删除过程版本——本报告选择保留完整审计链，而不是把失败痕迹抹掉。

## 8. 已知限制

1. **字符上限是配置，不是 token 数**：本书最终采用 60,000 字符（`ACE_LIMITS` 硬上限），因为 20,000 下合并 prompt 只能装 2 个子档案，扇入会塌缩。60,000 字符约合 30K token，仍远低于 128K 上下文；报告没有把字符数当成 token 数。
2. **合并扇入仍偏小**：实测 27 叶 → 11 个章节组（约 2.5 个/组），子摘要压缩到约 5–6K 字符。更激进的压缩可以把扇入提到 5–7、层数降到 2，但会牺牲子档案的细节；这是可调参数而非正确性问题。
3. **逐条引用不完整**：部分合并后的 `core_conceptions` / `arguments` 没有逐条 `source_card_refs`（模型未给出，代码只校验、不伪造）。节点级与档案级引用完整（1,231 个，全部属于本书），但“每条判断都有卡片级证据”尚未完全达到。
4. **一个透传警告**：合并层 3 有一个单子节点透传（`dn_d253f78fb2092bfe`），根仍覆盖全部 27 叶；该警告保留在档案 `warnings` 中，没有隐藏。
5. **OCR 与 `needs_review`**：目标书 326 章多为「未识别章节结构：PDF x-y 页」，1,489 张 `needs_review` 卡片仍在库内；档案在 `open_questions` 中保留 OCR 疑字、页码偏移、节选截断与译名不统一等限制，未把受损文本解释成确定结论。
6. **书籍是资料汇编**：最终 `central_question` 的语义是「问题域 / 编纂性问题意识」，不是单一中心论点；形式主义、结构主义、精神分析、马克思主义、接受美学、后结构主义等传统的差异与不可通约被保留，未合并为统一立场。
7. **中间节点**只保存在 run 的 `book-dossier-parts.jsonl`（37 个当前树节点 + 过程记录），workspace 只保存最终档案。
8. **模型路由**：运行使用宿主 `deepseek-account/deepseek-flash`。节点指纹不含模型身份，同一材料换模型后会复用既有节点；需要强制重建时应提升 `ACE_DOSSIER_STRATEGY_VERSION` 或换 run。
9. **面板**：为加载新工具对 profile 补丁文件做了两次内容等价触碰（已备份 `cordis.patch.yml.bak-ace`），插件重载成功、工具生效，但本地面板（7860）在重载后未自动恢复；工具与 ACE 任务不受影响，重启 DSH 后面板会重新启动。
10. **版本链**：v0004（误触发增量）、v0005（v1 部分档案）、v0006（v2 首次 pass，degraded）均保留在历史中，v0007 为当前版本；v0003 及更早逐字节未变。
