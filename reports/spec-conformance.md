# 规格符合性审计（由子代理生成，待主代理复核）

> **规格**：`C:\Users\lenovo\Downloads\DeepSeek_Harness_人文社科深度知识库模块_创建规格(2).md`（v1.3，1775 行）
> **实现**：`humanities-kb/`（Node ESM 插件，`lib/tools/index.js` 注册 **28 个** `hkb_*` 工具）
> **审计方式**：逐条读代码，只采信文件:行号；不采信 `reports/acceptance-report*.md` 与 README 的自述。
> **判定词表**：`完成` / `等效` / `部分` / `未实现`（仅此四值）。

## 0. 审计快照与重要警告

**审计期间实现正在被改动**（本审计开始时 `lib/tools/index.js` 为 1939 行，中途变为 1969 行；`lib/knowledge/schema.js`、`lib/export/pack.js`、`lib/ingest/import-package.js` 亦在同期变更）。本报告的全部行号以**下表快照**为准；若文件再次变化，行号需重新核对。

| 文件 | SHA-256（前 12） | 行数 | 快照 mtime |
|---|---|---|---|
| `lib/tools/index.js` | `9FC7447B2A6C` | 1969 | 01:04:37 |
| `lib/knowledge/schema.js` | `BD154669B691` | 262 | 01:04:59 |
| `lib/export/pack.js` | `7F7CF83D3C98` | 394 | 01:03:35 |
| `lib/ingest/import-package.js` | `A4A6C06352EC` | 356 | 01:03:37 |
| `lib/meta/store.js` | `A28448861BB8` | 531 | 00:57:14 |
| `lib/meta/strategy.js` | `6F3F2F9823CD` | 226 | 00:57:13 |
| `lib/epistemic/store.js` | `803B98A65017` | 353 | 00:28:45 |
| `lib/epistemic/profiles.js` | `33CF9577DACF` | 217 | 00:28:24 |
| `lib/schema/model.js` | `13850F055CEF` | 365 | 00:37:52 |
| `lib/schema/compile.js` | `4D1FB51D7C52` | 296 | 00:21:10 |
| `lib/genealogy/edges.js` | `16C13A82C9D9` | 228 | 00:23:40 |
| `lib/practice/store.js` | `45CC96C9DFBD` | 240 | 00:31:30 |
| `lib/learning/state.js` | `A2A0BF6C4545` | 224 | 00:19:11 |
| `lib/knowledge/store.js` | `B8C8561AAF81` | 257 | 00:37:48 |
| `lib/knowledge/quality.js` | `0E5BD04039F9` | 197 | 00:37:48 |
| `lib/core/paths.js` | `FC2B3D96AE27` | 154 | 00:28:45 |
| `lib/ingest/import.js` | `E6F6678C132E` | 529 | 00:29:30 |
| `index.js` / `cordis.patch.yml` | `F25997F6E8A9` / `43F41D70368A` | 100 / 164 | 00:50:44 / 00:58:59 |

**另一项事实**：`reports/acceptance-report*.md` 与 `README.md` §8.1 的自述与代码现状不符（例：README 称「迁移包只能导出不能导入」「L/M/N/O/Q 未实现」，而 `lib/ingest/import-package.js`、`lib/schema/*`、`lib/genealogy/*` 均已实现）。本报告一律以代码为准。

---

## 一、模块与工具对照

统计口径：`hkb_` 前缀不计入名称差异——`book_list` → `hkb_book_list` 记 `完成`；名称实质不同（`book_ingest` → `hkb_book_import`）记 `等效`。

| 模块 | 规格工具名 | 实现 | 证据（文件:行） | 判定 |
|---|---|---|---|---|
| 1 书籍管理 | `book_list` | `hkb_book_list` | lib/tools/index.js:317 | 完成 |
| 1 | `book_register` | `hkb_book_import`（目录扫描＋哈希去重登记） | lib/tools/index.js:278；lib/ingest/import.js:188 | 等效 |
| 1 | `book_inspect` | `hkb_book_inspect` | lib/tools/index.js:359 | 完成 |
| 1 | `book_ingest` | `hkb_book_import` | lib/tools/index.js:278 | 等效 |
| 1 | `book_reparse` | `hkb_book_import`（`reparse:true`，book_id 稳定） | lib/tools/index.js:286 | 等效 |
| 2 阅读调度 | `learning_queue` | 无队列工具；`nextTask` 动态排序＋`hkb_status` 状态分布；`learning-state/queue.json` 只声明未写 | lib/learning/state.js:179；lib/core/paths.js:106 | 部分 |
| 2 | `learning_start` | `hkb_learn_next` | lib/tools/index.js:472 | 等效 |
| 2 | `learning_continue` | `hkb_learn_next`（写/读检查点续学） | lib/tools/index.js:521；lib/learning/state.js:50 | 等效 |
| 2 | `learning_pause` | 无暂停工具、无暂停状态位（只能不调用） | — | 未实现 |
| 2 | `learning_status` | `hkb_status`（改进度/复核队列/能力） | lib/tools/index.js:984 | 等效 |
| 3 深度阅读 | `chapter_analyze` | `hkb_learn_next`（注入学科协议＋正文＋作业）＋`hkb_note_save`(chapter_note) | lib/tools/index.js:472、555、578 | 等效 |
| 3 | `concept_extract` | `hkb_note_save` type=`concept` | lib/tools/index.js:578；lib/knowledge/schema.js:56 | 等效 |
| 3 | `argument_reconstruct` | `hkb_note_save` type=`argument` | lib/knowledge/schema.js:62 | 等效 |
| 3 | `literary_close_read` | `hkb_note_save` type=`close_reading` | lib/knowledge/schema.js:69 | 等效 |
| 3 | `book_synthesize` | 无书级综合：无对应卡类型，`knowledge/books/<id>/overview.md` 只声明从未写入 | lib/core/paths.js:82；lib/knowledge/schema.js:22 | 未实现 |
| 4 写入与版本 | `knowledge_upsert` | `hkb_note_save`（同标题/同 id 更新并递增版本） | lib/tools/index.js:578；lib/knowledge/store.js:36 | 等效 |
| 4 | `knowledge_get` | `hkb_knowledge_get` | lib/tools/index.js:686 | 完成 |
| 4 | `knowledge_history` | `hkb_knowledge_get{version}`＋`listVersions` | lib/knowledge/store.js:168；lib/knowledge/store.js:75 | 等效 |
| 4 | `knowledge_link` | `hkb_relation_save`（概念关系）＋`hkb_genealogy`（谱系） | lib/tools/index.js:828、1373 | 等效 |
| 4 | `knowledge_export` | `hkb_export` | lib/tools/index.js:1112 | 完成 |
| 5 检索问答 | `knowledge_search` | `hkb_knowledge_search`（全文＋向量＋结构化） | lib/tools/index.js:709 | 完成 |
| 5 | `concept_compare` | `hkb_concept_compare` | lib/tools/index.js:1212 | 完成 |
| 5 | `source_trace` | `hkb_source_trace` | lib/tools/index.js:773 | 完成 |
| 5 | `research_answer` | 无组装回答的工具；只有检索＋persona 措辞要求 | lib/tools/index.js:709；cordis.patch.yml:66 | 部分 |
| 6 关系与谱系 | `graph_query` | 关系只写不读：`relations.jsonl` 无任何查询工具（仅导出统计时读） | lib/knowledge/store.js:183 | 部分 |
| 6 | `concept_compare` | `hkb_concept_compare` | lib/tools/index.js:1212 | 完成 |
| 6 | `relation_review` | 无关系复核工具（写入时只强制「至少一条 evidence」） | lib/knowledge/store.js:195 | 未实现 |
| 6 | `genealogy_trace` | `hkb_genealogy{action:trace}` | lib/tools/index.js:1373；lib/genealogy/edges.js:179 | 等效 |
| 7 质量审查 | `quality_check` | `hkb_quality_check`（卡/章双通道＋来源回查） | lib/tools/index.js:869；lib/knowledge/quality.js:73 | 完成 |
| 7 | `coverage_report` | `hkb_status` 的 `progress`＋HTML 面板 | lib/learning/state.js:75；lib/report/dashboard.js:41 | 等效 |
| 7 | `review_queue` | `hkb_review_queue`（list/next/resolve） | lib/tools/index.js:952 | 完成 |
| 7 | `epistemic_check` | `hkb_epistemic`（claim 校验/冲突扫描）；**未**接入 `quality_check` | lib/tools/index.js:1456；lib/epistemic/store.js:154 | 等效 |
| 8 学习面板 | （规格未列工具） | 自包含 HTML 快照＋工具查询；缺学科分布/常见概念/最近学习记录/失败任务，且非内嵌 UI | lib/report/dashboard.js:41；lib/tools/index.js:984 | 部分 |
| 9 迁移恢复 | `knowledge_base_export` | `hkb_export` | lib/tools/index.js:1112 | 等效 |
| 9 | `knowledge_base_validate_archive` | `hkb_export{action:verify}` | lib/tools/index.js:1118、1135；lib/export/pack.js:237 | 等效 |
| 9 | `knowledge_base_import_preview` | `hkb_import{action:preview}` | lib/tools/index.js:1179、1197；lib/ingest/import-package.js:97 | 等效 |
| 9 | `knowledge_base_restore` | `hkb_import{action:restore}` | lib/ingest/import-package.js:158 | 等效 |
| 9 | `knowledge_base_merge` | `hkb_import{action:merge}`（冲突不覆盖） | lib/ingest/import-package.js:38、158 | 等效 |
| 9 | `knowledge_base_rebuild_index` | `hkb_maintenance{action:reindex}` | lib/tools/index.js:1792；lib/ingest/rebuild.js:31 | 等效 |
| 9 | `knowledge_base_migration_report` | 只写 `import-*.json`/`conflicts-*.md` 并提供 `list`；无独立迁移报告工具，`writeExportReport` 未被调用 | lib/ingest/import-package.js:300；lib/tools/index.js:1190 | 部分 |
| 10 整体图式 | `schema_build` | `hkb_schema_build`（10 层＋十项校验） | lib/tools/index.js:1242；lib/schema/build.js:69 | 完成 |
| 10 | `schema_get` | `hkb_schema_get` | lib/tools/index.js:1318 | 完成 |
| 10 | `schema_compare` | 无图式对比工具 | — | 未实现 |
| 10 | `schema_validate` | `hkb_schema_validate` | lib/tools/index.js:1344；lib/schema/model.js:155 | 完成 |
| 10 | `schema_evolve` | `hkb_schema_build` 更新已有 `schema_id`＋`change_reason`，版本不可覆盖 | lib/tools/index.js:1242；lib/schema/build.js:69 | 等效 |
| 10 | `schema_explain` | `hkb_schema_get`＋`overview.md` 渲染 | lib/schema/model.js:307 | 等效 |
| 10 | `schema_export` | `hkb_export`（`knowledge/schemas/` 整体随包） | lib/export/pack.js:51 | 等效 |
| 11 动态调用 | `schema_retrieve` | 仅 `hkb_context_packet` 内部路由打分，无独立检索工具 | lib/schema/compile.js:48 | 部分 |
| 11 | `schema_context_compile` | `hkb_context_packet` | lib/tools/index.js:1418；lib/schema/compile.js:48 | 等效 |
| 11 | `schema_path_explain` | packet 内含谱系路径+选取理由+预算丢弃记录，但无「路径专用解释」 | lib/schema/compile.js:220 | 部分 |
| 11 | `schema_conflict_scan` | packet 内输出 contested 关系/竞争观点/低置信节点 | lib/schema/compile.js:48 | 等效 |
| 11 | `knowledge_context_packet` | `hkb_context_packet` | lib/tools/index.js:1418 | 等效 |
| 12 实践迁移 | `practice_problem_frame` | `hkb_practice{action:frame}`（6 必填字段） | lib/tools/index.js:1550；lib/practice/store.js:22 | 等效 |
| 12 | `theory_fit_assess` | `{action:fit}`（≥2 候选，须含 `role:"alternative"`） | lib/practice/store.js:31 | 等效 |
| 12 | `mechanism_map` | `{action:design}` 的 `mechanism_map` 字段 | lib/practice/store.js:36 | 等效 |
| 12 | `application_design` | `{action:design}` | lib/practice/store.js:122 | 等效 |
| 12 | `practice_evidence_log` | `{action:log}` | lib/practice/store.js:44 | 等效 |
| 12 | `application_review` | `{action:review}`（§16.5 成功标准判据） | lib/practice/store.js:199 | 等效 |
| 13 策略治理 | `meta_learning_observe` | `{action:observe}`（记方法层观察，不动生效策略） | lib/meta/store.js:111 | 等效 |
| 13 | `meta_learning_proposal_create` | `{action:propose}`（改动域限 5 类） | lib/meta/store.js:192、52 | 等效 |
| 13 | `meta_learning_proposal_diff` | `{action:diff}`＋结构化 `diffStrategies` | lib/meta/store.js:142；lib/tools/index.js:1683 | 等效 |
| 13 | `meta_learning_simulate` | `{action:simulate}`（回归集沙盒回放） | lib/meta/store.js:281 | 等效 |
| 13 | `meta_learning_approval_request` | `{action:request_approval}`（返回绑定哈希的确认串） | lib/meta/store.js:314 | 等效 |
| 13 | `meta_learning_approve` | `{action:approve}`（逐字比对 `approve:<id>:<hash12>`） | lib/meta/store.js:349、360 | 等效 |
| 13 | `meta_learning_reject` | `{action:reject}` | lib/meta/store.js:398 | 等效 |
| 13 | `meta_learning_defer` | `{action:defer}` | lib/meta/store.js:398 | 等效 |
| 13 | `meta_learning_history` | `{action:versions}`/`audit`；无「任意两版本对比」（仅提案 vs 生效版） | lib/meta/strategy.js:201；lib/meta/store.js:142 | 部分 |
| 13 | `meta_learning_rollback` | `{action:rollback}`（须目标版本有可验证批准记录） | lib/meta/store.js:466 | 等效 |
| 13 | `meta_learning_audit` | `{action:audit}`（append-only JSONL） | lib/meta/strategy.js:214 | 等效 |
| 14 认识论 | `claim_extract` | 只有 `{action:claim_add}` 落库；抽句/拆主张由模型完成，无抽取工具 | lib/epistemic/store.js:214 | 部分 |
| 14 | `phenomenon_record` | `{action:observation_add}`（与 claim 分表存） | lib/epistemic/store.js:113 | 等效 |
| 14 | `claim_type_classify` | `claim_type` 13 类枚举＋学科 profile 认可检查 | lib/epistemic/profiles.js:21；lib/epistemic/store.js:158 | 等效 |
| 14 | `epistemic_profile_get` | `{action:profiles}`/`{action:profile}` | lib/tools/index.js:1456；lib/epistemic/profiles.js:89 | 等效 |
| 14 | `epistemic_assess` | `claim_add` 的强制性校验（证据门槛/依据长度/模态） | lib/epistemic/store.js:154 | 等效 |
| 14 | `scope_check` | 仅有 `scope` 字段存储，无范围检查规则 | lib/epistemic/store.js:235 | 部分 |
| 14 | `counterevidence_search` | 仅 `counterevidence_links` 字段＋`conflictScan` 的「状态超出证据」检查，无检索 | lib/epistemic/store.js:326 | 部分 |
| 14 | `modality_check` | necessary 须给 `modality_basis`；necessary＋反证互斥报错 | lib/epistemic/store.js:181、184 | 等效 |
| 14 | `epistemic_conflict_scan` | `{action:conflict_scan}` | lib/epistemic/store.js:326 | 等效 |
| 14 | `epistemic_status_history` | `assessment_history` 追加＋`claim_get` 可读 | lib/epistemic/store.js:260（历史追加）；:214 | 等效 |
| 14 | `epistemic_user_override` | `{action:override}`（须理由≥16 字） | lib/epistemic/store.js:71 | 等效 |
| 14 | `uncertainty_register_query` | `{action:uncertainty}` | lib/epistemic/store.js:318 | 等效 |

**工具矩阵小计（80 条建议工具名，去重后 79 个唯一名）**：完成 13 / 等效 53 / 部分 10 / 未实现 4。
另有模块 8（规格未列工具，面板能力）1 条：部分。

---

## 二、数据结构对照

### 2.1 §5.1 目录结构（`lib/core/paths.js` 的 `layout()` ＋ `REQUIRED_DIRS`）

| 规格条目 | 实现 | 证据（文件:行） | 判定 |
|---|---|---|---|
| `README.md` | 存在，init 写入 | lib/core/paths.js:70 | 完成 |
| `config/disciplines.yml`、`reading-protocols.md`、`schema.json` | 路径声明 `config/disciplines.json` 但**无任何写入方**；协议为 `config/protocols/<id>.md` 且仅哲学/文学 2 套；无 `schema.json`（schema 在代码里） | lib/core/paths.js:72、73；lib/tools/index.js:241 | 部分 |
| `catalog/books.jsonl`、`topics.json` | books.jsonl 有；`topics.json` 不存在 | lib/ingest/import.js:407 | 部分 |
| `sources/<book_id>/`（metadata/toc/parsing-report/chapter-map） | 四件齐全 | lib/ingest/import.js:312、313、354、345 | 完成 |
| `knowledge/books/<book_id>/`（overview、chapter-notes、arguments、reading-log.jsonl） | `bookOverview`/`chapterNote` 路径声明但从未写入；卡片实际写扁平目录；无 reading-log | lib/core/paths.js:82、83、84；lib/knowledge/store.js:44 | 部分 |
| `knowledge/{concepts,theories,methods,debates}/` | 仅 `concepts` 有卡类型；theories/methods/debates 只是空目录 | lib/core/paths.js:131-133；lib/knowledge/schema.js:22 | 部分 |
| `knowledge/schemas/<id>/`（overview、structure.json、versions.jsonl、application-guides） | 前三项齐全；无 `application-guides/` | lib/core/paths.js:92、93、94 | 部分 |
| `knowledge/genealogies/<id>.md` | 谱系以 `knowledge/relations/genealogy.jsonl` 存储（格式不同、信息层级等价） | lib/core/paths.js:90；lib/genealogy/edges.js:116 | 等效 |
| `knowledge/application-cases/<id>.md` | 实践案例存为 JSON 文件 | lib/core/paths.js:104；lib/practice/store.js:189 | 等效 |
| `knowledge/relations/relations.jsonl` | 存在，带文件锁写入 | lib/core/paths.js:89；lib/knowledge/store.js:209 | 完成 |
| `indexes/fulltext-index.*`、`vector-index/` | SQLite FTS5（`indexes/hkb.sqlite`），无 node:sqlite 时降级 JSON；向量存于同一索引 | lib/core/paths.js:110；lib/search/index.js:627 | 完成 |
| `learning-state/`（queue、progress、review-queue、checkpoints/） | progress/review-queue/checkpoints 有；`queue.json` 只声明未写；另有 `review-plan.json` | lib/core/paths.js:106-109 | 部分 |
| `meta-learning/`（active-strategy、strategy-versions、proposals、approvals、audit-log、test-cases、rollback-points） | 七项全部落地 | lib/meta/strategy.js:62-77 | 完成 |
| `epistemic/`（discipline-profiles、claims、observations、assessments、uncertainty-register、user-overrides） | claims/observations/uncertainty/user-overrides 有；`discipline-profiles/` 在代码里、`assessments/` 无独立目录（评估内嵌于 claim） | lib/core/paths.js:98-103；lib/epistemic/profiles.js:89 | 部分 |
| `reports/{ingestion,quality,cross-disciplinary}` | ingestion 有；`quality` 目录建了但**从不写入**；无 cross-disciplinary | lib/core/paths.js:113；lib/ingest/import.js:488 | 部分 |
| `backups/` | 目录建了，无任何备份写入（备份能力由导出包承担） | lib/core/paths.js:146；lib/export/pack.js:182 | 部分 |

### 2.2 §5.2 知识条目通用字段

卡片 frontmatter 的实际字段集：`normalizeCard` ＋ `extra` 白名单。

| 规格字段 | 实现 | 证据（文件:行） | 判定 |
|---|---|---|---|
| `id` | 由 type+title(+book) 派生，稳定 | lib/core/ids.js:32；lib/knowledge/store.js:41 | 完成 |
| `title` | 有 | lib/knowledge/schema.js:213 | 完成 |
| `aliases` | 有 | lib/knowledge/schema.js:215 | 完成 |
| `discipline` | `{primary, secondary[]}` | lib/knowledge/schema.js:216 | 完成 |
| `type` | 仅 4 类（concept/argument/close_reading/chapter_note）；规格的「理论/方法/命题/争论/案例」无卡类型 | lib/knowledge/schema.js:22 | 部分 |
| `definition` | 有（缺省不写） | lib/knowledge/schema.js:237 | 完成 |
| `context` | 有 | lib/knowledge/schema.js:238 | 完成 |
| `structure` | 有 | lib/knowledge/schema.js:239 | 完成 |
| `distinctions` | 有 | lib/knowledge/schema.js:240 | 完成 |
| `function` | 有 | lib/knowledge/schema.js:241 | 完成 |
| `evidence` | 必填（≥1 条，须 book_id+chapter_id+页码或引文） | lib/knowledge/schema.js:158 | 完成 |
| `relations` | 不在条目字段上：单独存 `relations.jsonl`，无「每条关系含 ID/方向/说明/证据」的条目内嵌视图 | lib/knowledge/store.js:183 | 部分 |
| `system_role` | 有 | lib/knowledge/schema.js:242 | 完成 |
| `genealogical_status` | 有，5 值枚举并校验 | lib/knowledge/schema.js:43、243 | 完成 |
| `schema_memberships` | 有 | lib/knowledge/schema.js:244 | 完成 |
| `application_conditions` | 有 | lib/knowledge/schema.js:245 | 完成 |
| `debates` | 有 | lib/knowledge/schema.js:246 | 完成 |
| `scope_and_limits` | 有 | lib/knowledge/schema.js:228 | 完成 |
| `confidence` | high/medium/low；中低须理由 | lib/knowledge/schema.js:132 | 完成 |
| `review_status` | pending/needs_review/passed | lib/knowledge/schema.js:52 | 完成 |
| `claim_type` | 13 类（与认识论模块共用同一词表） | lib/knowledge/schema.js:37、120 | 完成 |
| `phenomenon_status` | 有，7 值枚举并校验 | lib/knowledge/schema.js:40、135、247 | 完成 |
| `epistemic_status` | 8 值全量（已不再是阶段一的 4 值） | lib/knowledge/schema.js:38、123 | 完成 |
| `modality` | 6 值；necessary 须 `modality_basis` | lib/knowledge/schema.js:141、152 | 完成 |
| `scope` | 结构化对象（时间/地点/总体/层次/条件） | lib/knowledge/schema.js:253 | 完成 |
| `evidence_basis` | 有 | lib/knowledge/schema.js:248 | 完成 |
| `counterevidence`、`alternative_explanations` | 有 | lib/knowledge/schema.js:249、250 | 完成 |
| `uncertainty_reason` | 有；`undetermined_or_unclassifiable`/`not_assessable_from_current_material` 必须写 | lib/knowledge/schema.js:149、229 | 完成 |
| `epistemic_profile_id` | 有 | lib/knowledge/schema.js:251 | 完成 |
| `assessment_history` | 有 | lib/knowledge/schema.js:252 | 完成 |
| `created_at`/`updated_at`/`version` | 保存时递增版本，历史快照保留 | lib/knowledge/store.js:46-51、75 | 完成 |

### 2.3 §5.3 来源定位（`book_id → 版本 → 章节层级 → 印刷页 → PDF 页序 → 段落锚点`）

| 元素 | 实现 | 证据（文件:行） | 判定 |
|---|---|---|---|
| `book_id` | evidence 必填 | lib/knowledge/schema.js:166 | 完成 |
| 版本 | **缺**：evidence 无版本字段，书籍 `edition` 硬编码 `null` | lib/ingest/import.js:274 | 未实现 |
| 章节层级 | `chapter_id`＋chapter-map 的 level/parent | lib/knowledge/schema.js:167；lib/ingest/import.js:317 | 完成 |
| 印刷页码 | `printed_page`，不可用时 null 并在报告中标注「不可用」 | lib/knowledge/schema.js:203；lib/ingest/import.js:474 | 完成 |
| PDF 页序 | `pdf_page`，与印刷页分列 | lib/knowledge/schema.js:202；lib/ingest/import.js:348 | 完成 |
| 段落/文本锚点 | `anchor_snippet`（≤400 字，回查用） | lib/knowledge/schema.js:204；lib/knowledge/quality.js:38 | 完成 |

### 2.4 §5.4 迁移与可移植性

| 要求 | 实现 | 证据（文件:行） | 判定 |
|---|---|---|---|
| 5.4.1 数据/环境分离（根可配、内部相对路径、绝对路径不作唯一来源） | 根解析：参数 > `HKB_ROOT` > 配置 > 工作区；内部路径均相对根；`source_path` 明确为「仅本机」 | lib/core/paths.js:32、51；lib/ingest/import.js:293 | 完成 |
| 5.4.1 存储层适配接口 | 索引层有 sqlite/json 双后端同一接口；但卡片/知识库层是直接文件写入，无适配层抽象 | lib/search/index.js:627；lib/knowledge/store.js:74 | 部分 |
| 5.4.1 索引为可重建派生数据 | `reindex` 从磁盘文件重建，无原 PDF 也可 | lib/ingest/rebuild.js:31；lib/tools/index.js:1792 | 完成 |
| 5.4.2 导出包目录（manifest/README_IMPORT/config/catalog/sources/knowledge/learning-state/reports/indexes/original-books） | 主干齐全；`meta-learning/`、`epistemic/` 已在包内；`theories/methods/debates` 为空目录不随包 | lib/export/pack.js:51、124、181 | 完成 |
| 5.4.2 两种导出配置（knowledge_only / full_archive＋原书） | 有，full_archive 需 `include_originals=true` 且需授权台账 | lib/export/pack.js:79、145；lib/tools/index.js:1140 | 完成 |
| 5.4.2 凭据剔除（扫描＋剥离授权台账） | `SECRET_PATTERNS` 命中即剔除并记录；`grants` 剥离 | lib/export/pack.js:31、101 | 完成 |
| 5.4.2 未含原书时「清楚列出」缺失原书并给重关联流程 | 只有一条概括性 warning＋README 步骤，无逐文件清单 | lib/export/pack.js:160 | 部分 |
| 5.4.3 manifest 字段（格式/版本/kb 身份/时间/平台/profile/sections/files(sha256)/统计） | 全部具备 | lib/export/pack.js:172、181、187 | 完成 |
| 5.4.3 导出后回读校验，失败即判失败 | 写盘后 `verifyArchive`，不通过即 `EXPORT_FAILED` | lib/export/pack.js:218 | 完成 |
| 5.4.3 导入前校验格式/schema/路径/校验值 | 先 `verifyArchive`，再 `assertArchivePath`（拒绝对路径与 `..`） | lib/ingest/import-package.js:45、60 | 完成 |
| 5.4.4 预览 / 新建恢复 / 合并（冲突报告不静默覆盖）/ 索引重建 | 四项齐备；`knowledge/`、`meta-learning/`、`epistemic/` 差异均记冲突并另存归档副本 | lib/ingest/import-package.js:97、158、38、244 | 完成 |
| 5.4.4 恢复后验证（随机读条目/关系/元数据/章节状态/来源映射并出报告） | 只有数量比对＋卡文件存在性抽查，无随机内容抽样与来源映射核对 | lib/ingest/import-package.js:262 | 部分 |
| 5.4.4 原书按书名/ISBN/哈希/手选重关联 | 按 SHA-256 匹配，near-miss 只报告不采用 | lib/ingest/relink.js:25 | 完成 |
| 5.4.5 路径统一 `/`、拒绝穿越、不依赖绝对路径/硬件 ID | 归档内 POSIX 路径；导入双重防穿越 | lib/export/pack.js:58；lib/ingest/import-package.js:45；lib/core/paths.js:51 | 完成 |
| 5.4.5 SQLite 一致性快照 / 索引兼容声明 | 索引不随包，改为包内 `indexes/README.md` 声明「重建」并注明依赖（Ollama/bge-m3）由 README 说明——规避而非实现快照 | lib/export/pack.js:124 | 部分 |
| 5.4.6 schema/包版本＋可重复迁移脚本＋迁移前备份＋迁移结果报告 | 有 `PACKAGE_VERSION`/`SCHEMA_VERSION` 与「版本过高即拒」；无迁移脚本、无迁移前备份、无迁移报告 | lib/export/pack.js:27 | 部分 |
| 5.4.7 迁移验收（两个工作目录端到端＋8 项核对） | 能力齐备但仓库内无独立目录的实测产物；`reports/acceptance-report*.md` 为叙述且与代码不一致 | lib/ingest/import-package.js:158；README.md:312 | 部分 |

---

## 三、验收测试 A–R（§10）

判定依据是实现能力，不采信报告自述。

| 测试 | 实现能否支撑 | 证据（文件:行） | 判定 |
|---|---|---|---|
| A 书籍登记与目录识别 | PDF 目录/元数据/章节层级/页映射/解析报告；未识别字段列 `unconfirmed` | lib/ingest/import.js:197、306、354；lib/ingest/toc.js:231 | 完成 |
| B 概念深度理解 | 概念卡强制 4 个必填小节（语境定义/边界/功能/适用范围）；理论来源、内涵、论证位置为可选字段，不强制 | lib/knowledge/schema.js:56、236 | 部分 |
| C 论证重建 | 论证卡强制 5 小节（中心命题/前提/推理步骤/证据/未解决问题）；「作者回应的反驳」未设为必填 | lib/knowledge/schema.js:62 | 完成 |
| D 学科协议差异 | 协议按学科注入，哲学/文学两套内容实质不同（概念-论证 vs 细读-形式）；其余 4 学科走通用 5 条流程 | lib/tools/index.js:241、507；config-templates/protocols/philosophy.md:22 | 部分 |
| E 跨书比较 | 逐书取卡字段＋原文片段并排，明确不做同一性判定 | lib/tools/index.js:1212；lib/knowledge/compare.js:57 | 完成 |
| F 来源追溯 | 逐条核对章节存在性、页区间、引文片段（NFKC 归一化前 80 字） | lib/knowledge/quality.js:38、60 | 完成 |
| G 断点续学 | 检查点历史＋`restoreProgress`；重导入不清空进度；`qa_passed` 章节不重复取 | lib/learning/state.js:50、153、179；lib/tools/index.js:521 | 完成 |
| H 检索问答 | 检索返回片段＋定位；但无组装回答的工具，也无「书中直接陈述/跨书综合/外部补充」区分机制 | lib/tools/index.js:709；lib/tools/index.js:773 | 部分 |
| I 持久化 | 权威数据为文件，进度落 `progress.json`，索引可重建 | lib/learning/state.js:126；lib/ingest/rebuild.js:31 | 完成 |
| J 错误处理 | 结构化失败码；非 PDF 返回 `UNSUPPORTED_FORMAT`；损坏归档拒绝；导入失败逐文件报告 | lib/core/errors.js；lib/ingest/import.js:87、93；lib/tools/index.js:1137 | 完成 |
| K 跨设备迁移与恢复 | 导出/校验/预览/新建/合并/冲突报告/重建索引/重关联全链齐备；缺「独立目录实测」产物 | lib/export/pack.js:73；lib/ingest/import-package.js:158 | 部分 |
| L 整体化观念图式 | 10 层结构＋十项质量维度＋竞争观点/反例/开放问题＋Markdown 概览＋版本历史 | lib/schema/model.js:17、155、307；lib/schema/build.js:69 | 完成 |
| M 思想谱系 | E1–E5 证据等级硬约束：E5 禁写影响边、E1 需定位、E3 需二手出处、E4/E5 需≥20 字说明 | lib/genealogy/edges.js:20、74、88、94、100 | 完成 |
| N 动态知识调用 | 路由→层选择→关系扩展→谱系扩展→冲突扫描→预算裁剪，并记录被排除与截断项 | lib/schema/compile.js:48、220 | 完成 |
| O 理论应用与实践迁移 | frame→fit→design→log→review 强制顺序；≥2 候选含替代；学科机械套用检测 | lib/practice/store.js:19、22、53、122 | 完成 |
| P Agent.md 与底层逻辑保护 | 插件不读写 `Agent.md`；人格通过 preset 的 persona 配置注入，属官方扩展点；但无「创建前后哈希记录」的审计产物 | cordis.patch.yml:58、66；index.js:88 | 部分 |
| Q 自适应学习策略重构与审批 | 默认 `draft`→`pending_user_approval`；批准需逐字确认串；候选被改则批准失效；发布失败自动回退指针；审计 append-only | lib/meta/store.js:39、349、360、413、421；lib/meta/strategy.js:126、144 | 完成 |
| R 现象/证据/主张/真理状态辨析 | 观察与主张分表；13 类主张×6 学科配置；`forbiddenInference` 拦截升格；不确定性登记簿；模态强约束 | lib/epistemic/store.js:113、154、193、285；lib/epistemic/profiles.js:21、89 | 完成 |
| §10 最低完成条件（A/B/C/F/G/H/I/K/L/M/N/P/Q/R 全过） | 未全部满足：B、H、K、P 为「部分」 | 见上表 | 部分 |

---

## 四、§13 最终交付清单（885–912 行，28 项）

| # | 交付项 | 证据（文件:行） | 判定 |
|---|---|---|---|
| 1 | 自定义 Agent preset 已创建、可选 | cordis.patch.yml:58、12、22；index.js:88 | 完成 |
| 2 | 已检查运行时与开发 Skills，API 有实际依据 | 仅代码注释/README 与 `engines.dsh` 约束，无检查报告产物 | 部分 |
| 3 | 书籍导入与解析流程可运行 | lib/ingest/import.js:75；test/smoke.mjs:9 | 完成 |
| 4 | 学科专属阅读协议已接入 | 仅哲学/文学 2 套（规格 6 类学科） | 部分 |
| 5 | 概念深描、论证重建、文学细读流程已接入 | lib/knowledge/schema.js:56、62、69 | 完成 |
| 6 | 统一 schema、唯一 ID、来源定位 | lib/knowledge/schema.js:22；lib/core/ids.js:32；lib/knowledge/schema.js:158 | 完成 |
| 7 | 持久化＋备份恢复 | 文件权威存储＋导出/导入即备份恢复 | lib/knowledge/store.js:74；lib/export/pack.js:73 | 完成 |
| 8 | 知识库与本机环境分离、不依赖唯一绝对路径 | 根可配（参数/env/配置）；`source_path` 仅本机定位 | lib/core/paths.js:32 | 部分 |
| 9 | 开放格式迁移包＋manifest＋SHA-256 | lib/export/pack.js:51、172、218 | 完成 |
| 10 | 另一设备恢复条目/关系/来源/审核状态/进度 | 导入后重建索引并比对数量；进度由文件恢复 | lib/ingest/import-package.js:244、262；lib/learning/state.js:153 | 完成 |
| 11 | 预览/恢复/合并冲突报告/重建索引/原书重关联 | lib/ingest/import-package.js:97、158；lib/tools/index.js:1784、1792 | 完成 |
| 12 | 导出清理凭据；原书是否包含由用户选择 | lib/export/pack.js:31、101；lib/tools/index.js:1140 | 完成 |
| 13 | 阅读队列、进度状态、断点续学 | 检查点与进度有；无队列/暂停 | lib/learning/state.js:50、106 声明未用 | 部分 |
| 14 | 知识检索与证据型问答 | 检索有；问答无专用工具与区分机制 | lib/tools/index.js:709 | 部分 |
| 15 | 整体化图式可跨书形成，有结构说明/来源/版本 | lib/schema/model.js:155、307 | 完成 |
| 16 | 思想谱系区分六类关系并记证据等级 | lib/genealogy/edges.js:20、29、49 | 完成 |
| 17 | 动态调用生成有边界上下文包 | lib/schema/compile.js:48、220 | 完成 |
| 18 | 理论应用：框定/适配/机制/边界/反馈 | lib/practice/store.js:19、22、53 | 完成 |
| 19 | 自适应策略提案＋沙盒＋审批 | lib/meta/store.js:192、281、349 | 完成 |
| 20 | 策略历史/版本差异/来源/理由/测试/批准/回滚 | 历史与审计有；无任意两版本对比 | lib/meta/strategy.js:201；lib/meta/store.js:142 | 部分 |
| 21 | 区分现象/观察/经验/统计/因果/模型/阐释/规范 | lib/epistemic/profiles.js:21；lib/knowledge/schema.js:37 | 完成 |
| 22 | 不把局部/偶然/相关/单例/模型假设升级为必然 | lib/epistemic/store.js:172、184、193 | 完成 |
| 23 | 证据不足时保留「区分不清/尚不能判定」 | lib/epistemic/store.js:178、285；lib/knowledge/schema.js:149 | 完成 |
| 24 | 认识论配置可查看、可版本化、可迁移、留适用范围 | profile 有 `version`，claim 记 `profile_id`；但覆盖规则仅存 patch+理由，无版本号 | lib/epistemic/profiles.js:92；lib/epistemic/store.js:88、247 | 部分 |
| 25 | 不修改 Agent.md；无法自动调用已如实交代 | 全部状态在插件目录；工具可被 agent 发现；persona 走 preset | cordis.patch.yml:66；lib/core/paths.js:66 | 完成 |
| 26 | 质量审查及待复核队列可用 | lib/knowledge/quality.js:73；lib/tools/index.js:952 | 完成 |
| 27 | 已执行 §10 测试并逐项报告 | 报告文件存在但自述与代码不符（README.md:312-318 仍称 L/M/N/O/Q 未实现、迁移包只能导出） | 部分 |
| 28 | 提供普通用户可直接使用的操作说明 | README.md:24、39（工具级手册，335 行） | 完成 |

---

## 五、§19.10 与 §20.12 的验收标准

### 5.1 §19.10 自适应学习策略治理（9 条）

| 条目 | 证据（文件:行） | 判定 |
|---|---|---|
| 新知识与方法层知识能够区分 | 观察记录 `layer:'method-level'`，独立 `meta-learning/` 存储，不入知识卡 | lib/meta/store.js:111、124；lib/meta/strategy.js:64 | 完成 |
| 新知识可触发反思但不自动改 active | 提案默认 `draft`；仅 `release` 改指针，且须 `approved`＋哈希一致 | lib/meta/store.js:238、413、421 | 完成 |
| 候选策略可隔离测试并生成可读差异 | 回归集沙盒回放（`runSuite`）＋点路径 diff | lib/meta/store.js:281、142 | 完成 |
| 审批绑定具体提案版本，候选改变后审批失效 | 逐字比对 `approve:<id>:<hash12>`；发布前重算哈希 | lib/meta/store.js:349、360、421 | 完成 |
| 未批准/拒绝/暂缓提案不影响正常学习 | 只改提案文件，不改 `active-strategy.json` | lib/meta/store.js:398 | 完成 |
| 已批准策略可发布、查看历史、比较版本、回滚 | 发布/历史/回滚有；「比较任意两版本」无（仅提案 vs 生效） | lib/meta/store.js:413、466；lib/meta/strategy.js:201 | 部分 |
| 审计日志可重建完整提案—审批—发布—回滚时间线 | append-only JSONL，含被拒尝试；提案内另有 audit 数组 | lib/meta/strategy.js:214；lib/tools/index.js:1683 | 完成 |
| 迁移包能完整迁移当前策略/历史/提案/审批记录 | `meta-learning` 已在导出 section；合并时按冲突处理不覆盖 | lib/export/pack.js:51；lib/ingest/import-package.js:38 | 完成 |
| 全程不修改 Agent.md/全局提示词/模型底层 | 改动域白名单 5 类；禁止目标显式列出并拒写 | lib/meta/store.js:52、55、206 | 完成 |

### 5.2 §20.12 学科化认识论判断（9 条）

| 条目 | 证据（文件:行） | 判定 |
|---|---|---|
| 区分现象/观察记录与关于现象的主张 | 观察与主张分文件分字段存储，主张可挂 `observation_links` | lib/epistemic/store.js:113、214 | 完成 |
| 按学科识别主张类型并采用适当证据标准 | 6 学科 profile：recognises／needs／checklist／forbiddenInference | lib/epistemic/profiles.js:89、21 | 完成 |
| 区分经验/统计/因果/模型/历史/文本/规范 | 13 类 `CLAIM_TYPES`，`needs-evidence` 类型缺证据即拒 | lib/epistemic/store.js:172、193 | 完成 |
| 重要主张记录范围/条件/反例/替代解释/模态 | 字段齐全（`scope`/`counterevidence_links`/`alternative_explanations`/`modality`）；`scope` 非必填、无范围校验 | lib/epistemic/store.js:227-241、181 | 完成 |
| 不把单例/偶然/局部/相关/模型假设升级为普遍必然 | necessary 需依据、necessary＋反证互斥、跨类型升格拦截 | lib/epistemic/store.js:181、184、193 | 完成 |
| 允许多种认识论框架并记录实际采用版本 | profile 带 `version`，claim 记 `epistemic_profile_id`；用户覆盖只有 id+理由 | lib/epistemic/profiles.js:92；lib/epistemic/store.js:247、88 | 部分 |
| 证据不足或不可判定时写「区分不清/尚不能判定」 | 两状态强制写 `uncertainty_reason` 并进登记簿 | lib/epistemic/store.js:178、285 | 完成 |
| 认识论状态带入图式/动态调用/实践迁移/跨设备导出恢复 | 导出恢复有（`epistemic/` 在包内）；但图式层、上下文包、实践案例**均不引用 claim** | lib/export/pack.js:51；lib/schema/model.js:97（layer entry 仅 item_ids/evidence） | 部分 |
| 不把置信度误写为真理概率、不把无法判定误写为假 | 置信度与状态分列；未知状态保留为「未判定」而非否定 | lib/epistemic/store.js:245-246、38-47 | 完成 |

---

## 六、汇总统计与建议

### 6.1 计数

| 部分 | 完成 | 等效 | 部分 | 未实现 | 小计 |
|---|---|---|---|---|---|
| §6 模块工具（80 条建议名） | 13 | 53 | 10 | 4 | 80 |
| §6 模块 8（面板，无工具） | 0 | 0 | 1 | 0 | 1 |
| §5.1 目录结构 | 5 | 2 | 9 | 0 | 16 |
| §5.2 条目字段 | 29 | 0 | 2 | 0 | 31 |
| §5.3 来源定位 | 5 | 0 | 0 | 1 | 6 |
| §5.4 迁移与可移植 | 11 | 0 | 6 | 0 | 17 |
| §10 验收 A–R ＋最低条件 | 13 | 0 | 6 | 0 | 19 |
| §13 交付清单 | 20 | 0 | 8 | 0 | 28 |
| §19.10 策略治理 | 8 | 0 | 1 | 0 | 9 |
| §20.12 认识论 | 7 | 0 | 2 | 0 | 9 |
| **合计** | **111** | **55** | **45** | **5** | **216** |

一句话结论：**骨架完成度很高**——80 个建议工具名里 66 个（82.5%）有完成/等效实现；知识卡字段、图式、谱系、认识论、策略治理四块与规格对齐得相当紧。但**5 个「未实现」＋45 个「部分」集中在三类要害**：书级综合与学习队列这类「流程闭环」、跨模块连接（认识论状态进不了图式/上下文/实践）、以及只有 PDF＋两套学科协议造成的输入/协议窄口。

### 6.2 我认为最该补的 5 个缺口（按影响排序）

1. **认识论状态与图式/上下文包/实践案例完全脱钩**（§20.11、§20.12-8、§6 模块 11）。`hkb_epistemic` 的 claim 是孤岛：schema layer entry 只有 `item_ids`/`evidence`（lib/schema/model.js:97），`compilePacket` 不读 claim 库（lib/schema/compile.js:56），practice case 也无 claim 链接。结果是「图式里的命题」无法携带 `epistemic_status`/`modality`，等于规格最核心的纪律没有贯通到产出层。证据：lib/schema/model.js:97、lib/schema/compile.js:48、lib/practice/store.js:22。
2. **书级综合（`book_synthesize`）缺位**（§4 阶段 E、§6 模块 3）。`knowledge/books/<id>/overview.md` 路径只声明、代码从不写入（lib/core/paths.js:82），`CARD_TYPES` 也没有「全书综合」类型（lib/knowledge/schema.js:22）。于是「逐章→全书综合」这条主链断在最后一环，`book_synthesize` 是四个未实现之一。
3. **学习队列与暂停缺失**（§6 模块 2、§7「用户随时暂停」）。`learning-state/queue.json` 只声明不写（lib/core/paths.js:106），无 `learning_pause`，`hkb_status` 只给状态计数（lib/tools/index.js:984）——用户拿不到「待学清单」，也没法把一次批处理显式挂起。
4. **关系「只写不读」**（§6 模块 6、§14.4）。`relations.jsonl` 无任何查询工具（`graph_query` 部分、`relation_review` 未实现），关系证据只在校验写入时用一次（lib/knowledge/store.js:183、195）。概念关系一旦入库就再也取不出来，`schema_compare` 也缺（`schema_compare` 未实现），跨图式「比较严格程度」只能靠人读 JSON。
5. **输入格式与学科协议过窄**（§3.1、§2）。只支持 PDF（`SUPPORTED = new Set(['.pdf'])`，lib/ingest/import.js:24），EPUB/DOCX/TXT/Markdown 未实现；协议只有哲学、文学两套（lib/tools/index.js:241），政治学/经济学/社会科学/跨学科导入后落到 5 行通用流程（lib/tools/index.js:507）。这直接压低 §2 与测试 D 的合规度。

**次优先（同一批里也值得提）**：`research_answer` 无工具、缺「书中陈述/跨书综合/外部补充」区分（§6 模块 5）；`§5.3` 缺「版本」维度（`edition` 硬编码 null，lib/ingest/import.js:274）；迁移缺 schema 迁移脚本与迁移前备份（§5.4.6）；迁移验收无独立目录实测产物、既有验收报告与代码不符（§5.4.7、§13-27）；`config/disciplines.json`、`catalog/topics.json`、`reports/quality/`、`backups/`、`learning-state/queue.json`、`knowledge/books/*/overview.md` 六处「路径声明了但没有写入方」；`theories/methods/debates` 三个知识域只有空目录（lib/core/paths.js:131-133）；章节状态缺「待解析」（lib/learning/state.js:17 只有 6 态）；策略缺任意两版本对比（§19.5）。

---

## 附 A：本次审计的边界

- 只读审计：除本报告外未修改任何文件；未执行 `hkb_*` 工具、未跑 OCR/导出，因此**运行期行为**（真实 PDF 的成绩、Ollama 可用性、Windows OCR 可用性）不在结论内。
- 判定基于「代码是否具备该能力」，不代表内容质量达标；例如 B/C/L 三项的结构强制存在，但生成内容是否真的达到规格的学术标准，必须靠人工阅读样本判断。
- 审计期间实现文件被并发修改（见 §0）；若之后代码继续变动，请按同一批「文件:行号」重核，或先固定快照哈希再复核。
- `reports/acceptance-report*.md` 未被采信；本报告与其冲突处一律以代码为准。
