# 缺陷审计（由子代理生成，待主代理复核）

## 0. 审计快照、方法与边界

- 审计对象：`C:\Users\lenovo\Documents\deepseek-harness\default-workspace\humanities-kb\`（入口 `index.js` + `lib/` 全部 43 个 `.js`/`.mjs`）。
- **重要：审计期间工作区被并发修改**。`lib/tools/index.js` 在 01:04:37 与 01:10:20 两次被改（被我发现时已与第一次读取的内容不同），`lib/knowledge/schema.js` 01:04:59、`lib/export/pack.js` 01:03:35、`lib/ingest/import-package.js` 01:03:37 也被改。因此本报告的行号与结论按下述快照锁定：
  - `lib/tools/index.js`：SHA-256 前 16 位 `b119e48eb1da8326`，1971 行，mtime 2026-11-26 01:10:20（报告引用行号以此为准）
  - 其余文件：01:07:35 快照，`index.js`=`f25997f6e8a9b0bf`、`lib/core/fsx.js`=`e78af73ff2743634`、`lib/core/lock.js`=`c7029df50bd1ce44`、`lib/knowledge/store.js`=`b8c8561aaf81359b`、`lib/knowledge/schema.js`=`bd154669b691aaaf`、`lib/knowledge/frontmatter.js`=`8cd63a1786c60bdb`、`lib/ingest/toc.js`=`8db0d8bd549aea23`、`lib/ingest/import.js`=`e6f6678c132efde0`、`lib/ingest/import-package.js`=`a4a6c06352ec8f29`、`lib/export/pack.js`=`7f7cf83d3c987617`、`lib/export/zip.js`=`4414796ec301b632`、`lib/ocr/pipeline.js`=`d3efdec7e8575e8b`、`lib/meta/store.js`=`a28448861bb8ad2c`、`lib/learning/state.js`=`a2a0bf6c4545ded1`、`lib/practice/store.js`=`45cc96c9dfbde55c`、`lib/epistemic/store.js`=`803b98a65017e617`、`lib/schema/compile.js`=`4d1fb51d7c52a257`、`lib/search/index.js`=`9209032051ed4dcb`。若这些文件之后又被改动，行号可能漂移，请按代码特征串复核。
- 方法：① `node --check` 全量语法扫描（Node v24.21.0 的 `dsh-primary-runtime`，43/43 通过，0 失败）；② 按文件精读（重点 `lib/tools/index.js`、`lib/core/`、`lib/ingest/`、`lib/meta/`、`lib/knowledge/`）；③ 用 `%TEMP%` 下的临时脚本调用纯函数/模块，对可执行验证的结论取证（脚本与命中输出见 §5），**未调用任何 `hkb_*` 工具、未修改任何源文件**，所有探测只写 `%TEMP%`。
- 严重度口径：**严重**=会丢数据/写坏状态/让宿主崩溃或挂死；**中等**=结果错误、行为与声明不一致、并发/一致性风险但通常可恢复；**轻微**=死代码、笔误、可维护性、极端边界。
- 标「疑似」的条目表示我未能取得证据（原因写在条内）；标「推理」的条目是代码阅读得出、但未执行并发复现的结论。
- **主代理已独立修复并验证的三类问题（本报告不重复分析，也不列为缺陷）**：① 导出漏目录（`lib/export/pack.js` 导出目录集合）；② 卡片必填小节名被逐字符拆开（`lib/knowledge/schema.js` 的 `requiredSections` 归一化，01:10:47 修复，该文件当前已变为 273 行 / `9ad2f2fd6e57daa7`）；③ 合并时覆盖策略数据（`lib/ingest/import-package.js` 冲突敏感区）。本报告的其余结论仍按下列快照行号成立。

---

## 1. 严重（会丢数据/写坏状态/崩溃）

| # | 文件:行 | 问题 | 触发条件 | 建议修法 |
|---|---|---|---|---|
| S1 | `lib/knowledge/store.js:41-44`、`76` | `hkb_note_save` 的显式 `id` 完全不校验，直接拼进文件路径；`saveCard` 也未调用 `safePath`。可写到知识库根目录**之外**（`versions/<id>/vNNNN.md` 同样越界）。 | `hkb_note_save { id: "../../../OUTSIDE", type, title, body, evidence }`（`additionalProperties:false` 不拦值）。已实测：`id="..\..\..\OUTSIDE-THE-KB"` 时卡片被写到了 KB 根目录的上一级（见 §5-C2）。 | `id` 必须匹配 `^k_[0-9a-f]{12}$`（或 `^k_[A-Za-z0-9_-]{1,64}$`），并让所有落盘路径经过 `safePath(root, rel)` + 断言 `path.dirname` 等于目标类型目录。 |
| S2 | `lib/core/fsx.js:38-45`＋`lib/knowledge/store.js:45-46`、`74-76`、`86-90` | ① `writeAtomic` 临时文件名 = `.${basename}.${pid}.${Date.now()}.tmp`，同一进程同一毫秒对同一目标路径的两次写会**共用临时文件**，第二次 `rename` 抛 `ENOENT`；② `saveCard` 没有 `withFileLock`，`version = previous.version + 1` 是典型的「读文件→改→写回」，两个并发保存都读到旧版本，写同一个 `vNNNN.md`，历史版本被覆盖；③ 文件先写、索引后写，索引失败时工具报错但卡片与版本已落盘。 | 同一张卡（同 `title`/同显式 `id`）在一次 step 内被两次 `hkb_note_save`（或任意两个写者并发写同一文件）。已实测：200 轮并发 `writeAtomic` 同文件有 37 次 `ENOENT`（§5-J）；并发两次 `saveCard` 直接抛 `ENOENT ... rename`（§5-P）。 | 临时名加随机后缀（`crypto.randomUUID()`）或进程内单调计数器；`saveCard` 的「读版本→写卡→写版本→写索引」整段放进 `withFileLock(file)`；索引更新失败时回滚/至少把已落盘路径回给调用方。 |
| S3 | `lib/ingest/toc.js:339-357`（`fixedBlocks`）＋`lib/ingest/import.js:148-179`（`splitOversizedChapters`）、`160`、`239-241` | 数值下界未校验：`fallbackPages=0` 时 `for (start=1; start<=totalPages; start+=0)` **死循环**；`fallbackPages<0` 时 `start` 反向递增同样死循环（两者都以堆 OOM 结束）；`maxChapterPages=0` 时 `parts=Math.ceil(span/0)=Infinity` → 死循环；`maxChapterPages<0` 时 `parts` 为负 → 该章被**静默丢弃**（最终 0 章仍算导入成功）。 | `hkb_book_import { path, fallback_pages: 0 }` 或 `fallback_pages: -5` 或 `max_chapter_pages: 0` / `-1`（schema 只声明 `integer`，无 `minimum`）。已实测：`fallbackPages=0`、`-5` 与 `maxSpan=0` 均在子进程中被 OOM 杀死；`maxSpan=-1` 返回 0 章（§5-F）。 | 在工具 schema 加 `minimum: 1`；在 `importOne` 里 `Math.max(1, ...)` 并显式拒绝非正数（`BAD_ARGUMENT`），`maxSpan`/`blockSize` 使用前断言 `Number.isSafeInteger(x) && x>=1`。 |
| S4 | `index.js:23-42`（`READ_ONLY`）＋`lib/practice/store.js:128-139`、`188-190`；`lib/meta/store.js:281-311`、`349-395`、`413-463`；`lib/review/plan.js:57-97` | 18 个「只读」工具里有 **9 个实际会写盘**：`hkb_chapter_read`（`:446`）、`hkb_review_queue` 的 `resolve`（`:971`）、`hkb_genealogy` 的 `add`（`:1405`）、`hkb_context_packet`（默认 `persist=true`，`:1450`）、`hkb_epistemic` 的 `override`/`observation_add`/`claim_add`（`:1521` 等）、`hkb_practice`（`:1621`）、`hkb_meta_learning` 的 `approve`/`release`/`rollback`/`simulate`、`hkb_review` 的 `grade`/`sync`、`hkb_maintenance` 的 `relink`/`reindex`/`dashboard`（`:1795`/`:1801`）。这些写路径中的 practice 案例 JSON、meta 提案 JSON、progress 等**没有加 `withFileLock`**，于是「模型一次发多个工具调用 → 执行器并发」时会发生丢失更新（例如 `frame` 与 `fit` 并发 → 其中一个阶段丢失；`approve` 与 `simulate` 并发 → 审批被写回 draft）。 | 同一 step 内并行调用任意两个上表工具。治理路径上尤其危险：`hkb_meta_learning approve` 与任何其它 meta 动作并发。（调度前提见 `lib/core/lock.js:5-11`：执行器允许同一 step 并发；未直接触发复现。） | `isConcurrencySafe` 只对真正的读（`hkb_book_list`/`inspect`/`knowledge_get`/`knowledge_search`/`source_trace`/`status`/`concept_compare`/`schema_get`/`schema_validate`/`genealogy` 的 `trace`+`list`/`review_queue` 的 `list`+`next` …）返回 true；按 action 无法再细分时，默认 false。同时把 §4 锁矩阵里的未加锁 RMW 全部包进 `withFileLock`。 |

---

## 2. 中等（结果错误/行为不一致/可恢复的一致性风险）

| # | 文件:行 | 问题 | 触发条件 | 建议修法 |
|---|---|---|---|---|
| M1 | `lib/tools/index.js:737`（`ownerKinds`）＋`lib/search/index.js:268-299` | `hkb_knowledge_search` 的 `type`（enum 为四种卡片类型）只把 `ownerKinds` 从 `['chapter','item']` 切成 `['item']`，**从未按 `items.type` 过滤**。 | 同一查询命中 concept 与 argument 卡时，传 `type: "concept"` 仍返回 argument 卡的片段。已实测：返回 `item_types_returned = ["concept","argument"]`（§5-B）。 | `searchFts` 增加 `ownerType` 过滤（join `items`/`chunks.meta`），或在 `mergeHits` 后用 `getItem(owner_id).type` 过滤；文档已按「只看某类卡」宣传。 |
| M2 | `lib/tools/index.js:1183`（声明 `mode`）＋`:1203`（`const mode = action === 'merge' ? ...`） | `hkb_import` 声明了 `mode`（enum new/merge）但实现从不读 `context.args.mode`，只由 `action` 决定。 | 调用 `hkb_import { action: "restore", mode: "merge" }`：语义上应合并，实际按 `new` 执行（目标已初始化时直接报错）；反之 `{action:"merge", mode:"new"}` 也按 merge 执行。 | 删掉 `mode` 声明，或改为 `const mode = action === 'merge' ? 'merge' : 'new'` 前先校验 `mode` 与 action 一致（不一致报 `BAD_ARGUMENT`）。 |
| M3 | `lib/tools/index.js:1484`（`scope` 声明为 **object**）＋`lib/epistemic/store.js:73`、`58` | `action:"override"` 读 `String(input.scope)`，而 schema 只允许对象 → 存成字面量 `"[object Object]"`；`effectiveProfile` 以 `entry.scope === disciplineOrId` 匹配，永远不命中。**用户覆盖功能实际不可用**，还会在 `overrides.json` 留下脏记录。 | `hkb_epistemic { action:"override", scope:{discipline:"history"}, patch:{...}, reason:"≥16 字" }`。已实测：`stored_scope="[object Object]"`、`effective_overridden=false`（§5-D）。 | override 需要一个真正的「作用域」参数（建议新增 `override_scope: {type:"string"}` 或复用 `discipline`），`setOverride` 读 `input.override_scope ?? input.discipline`；同时把 `effectiveProfile` 的匹配改为只按 `scope`/`profile_before`。 |
| M4 | `lib/tools/index.js:1651`（`candidate_hash` 声明「approve 时必填」）＋`lib/meta/store.js:349-368` | `approve` 从不读 `args.candidate_hash`，只用 `confirmation` 字符串里的哈希；即调用方按文档传了错误/过期的 `candidate_hash` 也照样通过。 | `hkb_meta_learning { action:"approve", proposal_id, candidate_hash:"000000000000", confirmation:"approve:<id>:<正确的hash12>" }` → 批准成功。 | 在 `approve` 中断言 `String(input.candidate_hash) === currentHash.slice(0,12)`，不匹配抛 `VALIDATION_FAILED`；或从 schema 删除该字段并明确「哈希只通过 confirmation 传递」。 |
| M5 | `lib/meta/store.js:297`、`398-410` | ① `simulate` 结束把 `status` 置为 `draft`/`testing_failed`，对已 `approved`（甚至 `released`）的提案重跑一次沙盒会**静默撤销审批状态**；② `decide` 不检查当前状态，可把 `released` 提案改成 `rejected`，审计链与 `active-strategy` 不一致。 | 先 `approve`，再 `simulate`（常见于复测）→ 状态回 `draft`，`release` 因「只有已批准」失败；或对 `released` 提案调 `reject`。 | `simulate` 只在 `draft`/`testing_failed` 时改状态，其余仅更新 `validation` 并记录；`decide` 加状态守卫（只允许 `draft`/`pending_user_approval`/`testing_failed`）。 |
| M6 | `lib/tools/index.js:615`（enum 含 `qa_passed`）＋`:677`＋`lib/learning/state.js:211-221` | `hkb_note_save` 的 `chapter_status` 直接交给 `transitionChapter`，非法转移只返回 `{ok:false}`，**被静默丢弃**（返回值不检查、`result.chapter_transition` 每轮被覆盖，只剩最后一组）；schema 宣传的 `qa_passed` 从 `reading` 不可达（只允许 `analyzed|needs_review → qa_passed`）。 | 章节尚为 `pending` 时传 `chapter_status:"analyzed"`（被拒：`pending→analyzed` 不允许）；章节为 `reading` 时传 `"qa_passed"`（被拒）；`book_ids`×`chapter_ids` 多组时只有最后一组成立却 `ok:true`。已实测前两种转移均为 `ok:false`（§5-state）。 | 收集全部转移结果，非法项报 `VALIDATION_FAILED` 并附 `from/to/reason`；或在工具里先 `localTransition` 校验并给出「先 reading→analyzed」的 how_to；`chapter_status` 枚举与实际可达转移保持一致。 |
| M7 | `lib/tools/index.js:520` | `chapter.status === 'reading' ? 'reading' : 'reading'` 恒真三元（永远 `'reading'`），且 `transitionChapter` 的返回值被丢弃；章节已是 `analyzed` 时 `nextTask` 仍会重选它（`analyzed` 非终态），工具照旧返回「阅读中」而状态机拒绝转移，`state_before` 与实际停留状态不符。 | 某章被标为 `analyzed`（尚未 `qa_passed`）后再调用 `hkb_learn_next`。 | 按实际意图选目标状态（例如 `pending→reading`，其余保持）；检查转移结果，失败时在返回里给 `state_transition_failed` 与 how_to。 |
| M8 | `lib/tools/index.js:494`、`1822-1833` | `book_id` 不存在时 `pickInBook` 返回 `undefined`，工具返回 `done:true`「队列中没有未完成的章节」，而不是 `SOURCE_NOT_FOUND`，会误导调用方以为全书读完。 | `hkb_learn_next { book_id: "bk_不存在" }`。 | `pickInBook` 区分「书不存在」与「无未完成章节」，前者抛结构化错误。 |
| M9 | `lib/tools/index.js:935` vs `946` | `hkb_quality_check` 两个分支的 `ok` 语义不一致：卡片分支 `ok:true`（即使 `verdict:"fail"`），章节分支 `ok = verdict==='pass'`。调用方按 `ok` 分支时，卡片质量问题会被当成成功。 | 对结构校验失败的卡片调 `hkb_quality_check { item_id }` → `ok:true, verdict:"fail"`。 | 两个分支统一：`ok` 表示「操作成功」，另给 `verdict`/`passed`；或统一为 `ok = verdict !== 'fail'`。 |
| M10 | `lib/report/dashboard.js:49-54`（注释称「read without mutating」）＋`lib/review/plan.js:57-97`（`syncPlan` 写盘）＋`lib/tools/index.js:1759`、`1801` | `hkb_review` 的 `stats`/`due` 与 `hkb_maintenance action=dashboard` 都会调用 `reviewStats` → `syncPlan`，即**只读/报表路径会重写 `learning-state/review-plan.json`**（`hkb_review` 还在 `READ_ONLY` 集合里）。 | 任意一次 `hkb_review action=stats` 或 `dashboard`。已实测：`reviewStats` 前 plan 文件不存在，调用后出现（§5-plan）。 | 只读路径使用 `readPlan`（不写）；`syncPlan` 只在 `action=sync`/`due` 前显式调用，或把 plan 同步做成幂等的后台派生步骤。 |
| M11 | `lib/tools/index.js:446-447` | `hkb_chapter_read` 在 `allow_ocr` 且正文为空时会写入 `sources/<book>/text/<chapter>.txt`，但随后只执行 `replaceChunks('chapter', id, [])`（清空而不是重建），**写入了正文却没有更新索引**；`book.parse.ocr_pages`/解析报告也不会更新，直到手工 `hkb_maintenance reindex` 才能检索到。 | 对无文字层章节调 `hkb_chapter_read { allow_ocr: true }`，随后 `hkb_knowledge_search` 查该章内容 → 查不到。 | 写入后 `chunkText` 并 `replaceChunks('chapter', id, chunks)`（可选 `embedOwner`），再从 `book.parse.ocr_pages` 移除已补齐页并重写 `metadata.json`。 |
| M12 | `lib/learning/state.js:126-142`＋`lib/ingest/rebuild.js:109-110`、`lib/ingest/import.js:404-406` | `persistProgress` 是整文件覆盖、未加锁；`hkb_maintenance action=reindex`（在 `READ_ONLY` 里，可与其它调用并发）会先 `restoreProgress` 再 `persistProgress`，与 `hkb_note_save`/`hkb_quality_check` 的进度写并发时可能用较旧的快照覆盖新状态。 | 一次 step 内同时发 `hkb_maintenance {action:"reindex"}` 与 `hkb_note_save {chapter_status}`。（推理，未执行并发复现） | `persistProgress` 的读改写放进 `withFileLock(layout.progress)`；或改为按章节增量 merge（读现有→只改本书）再写。 |
| M13 | `lib/ingest/import.js:424-444` | `appendCatalog` 对 `catalog/books.jsonl` 做「读→过滤→push→整写」且未加锁；同进程内 `hkb_book_import` 目前是串行工具，但跨进程（两个 DSH 实例）或未来并行化/脚本复用时会丢条目。 | 两个进程同时导入不同书，或脚本直接调用 `importBooks`。（推理，未执行） | 包 `withFileLock(layout.catalog)`；`writeJsonl` 也考虑加 `catalog` 级锁。 |
| M14 | `lib/search/index.js:637-651`（`new DatabaseSync` 未设 `busy_timeout`） | 每次工具调用都新开 SQLite 连接，未设置 busy timeout；只要另一个连接持写事务，本次写就抛原生 `ERR_SQLITE_ERROR: database is locked`（`toFailure` 会把它当 `{ok:false,code:'ERR_SQLITE_ERROR'}`），且 `openIndex` 本身在「读工具」里也会执行 DDL/PRAGMA（写索引文件）。 | 两个调用几乎同时写索引（`hkb_note_save` 与 `hkb_genealogy add`，或并行读工具首次创建索引）。已实测：连接 A `BEGIN IMMEDIATE` 后连接 B 写入 → `ERR_SQLITE_ERROR / database is locked`（§5-N）。 | 打开后 `PRAGMA busy_timeout = 5000`；索引写路径改为单连接串行队列（进程内），或对索引写也走 `withFileLock`。 |
| M15 | `lib/practice/store.js:83`、`128-139`、`188-190` | `case_id` 直接作为路径片段（`layout.applicationCase(id)`），无格式校验：可读到 `knowledge/application-cases/` 之外的任意 `.json`；若读到的对象没有 `stages/history`，`caseRecord.stages[action] = ...` 或 `history.push` 会抛原生 `TypeError`（`code:null` → 返回 `INTERNAL`）。案例 JSON 的读改写也未加锁。 | `hkb_practice { action:"frame", case_id:"../../meta-learning/active-strategy", frame:{...} }`。已实测：先读到 `active-strategy.json`，随后 `TypeError: Cannot set properties of undefined (setting 'frame')`（§5-practice）。 | `case_id` 校验 `^case_[0-9a-f]{12}$`；`getCase` 经 `safePath`；案例写路径加 `withFileLock`，并在读到的对象缺少 `stages` 时视为损坏记录报错而不是继续。 |
| M16 | `lib/ocr/pipeline.js:141-146`、`99-113`、`193-196` | ① 命中缓存时直接返回旧 artifact，**完全不看 `correct`**：先 `correct:false` OCR 过的页，之后再传 `correct:true` 也不会补校正（必须 `force:true`），与工具描述「correct=true 时……送校正」不一致；② 预算字段叫 `maxPagesPerRun`（描述「每批页数」），但 `budget.pages` 只在日期变化时清零，实际是**每自然日上限**，一天内第二次「批次」直接 `correction_skipped`。 | 同一页先 OCR（correct 省略）→ 再 `hkb_ocr_page { correct:true }`；或同一天做两次 `correct:true` 的批处理。 | 缓存命中且 `correct===true && !corrected` 时继续走校正分支；把预算拆成 `pages_today` 与 `pages_this_run`（后者按调用/批次参数重置）或改名为 `maxPagesPerDay` 并更新描述。 |
| M17 | `lib/export/zip.js:95`（`writeUInt16LE(entries.length,8)`）、`61-62`、`77`、`93-99` | ZIP 写入不支持 ZIP64：条目数 >65535 或单文件/偏移 >4 GiB 时 `Buffer.writeUInt16LE/writeUInt32LE` 抛 `RangeError`，`hkb_export` 以 `INTERNAL` 失败（没有结构化错误，也没有「包太大」的提示）。大库全量导出是可预期场景。 | 知识库文件数 >65535（`knowledge/versions/` 很容易累积到）或导出体积 >4 GiB。已实测：65536 条目 → `RangeError: value out of range...65535`（§5-I）。 | 预先统计条目数与总字节，超限抛 `EXPORT_FAILED` 并给出 how_to（分批导出/清理 versions）；或实现 ZIP64 字段。 |
| M18 | `lib/epistemic/store.js:280-294` | 每次 `saveClaim` 只要状态属于「不确定」就 `appendJsonl` 一条不确定性登记，**不按 `claim_id` 去重**：同一主张重复保存（哪怕内容不变）会不断追加，`listUncertainty` 出现重复条目，登记簿不再是「每条主张一行」。 | 连续两次以相同输入 `hkb_epistemic {action:"claim_add"}`（相同 `claim_text`）。已实测：`claim_id` 相同、登记 2 行（§5-claim）。 | 追加前按 `claim_id` 读回去除旧行（受 `withFileLock` 保护），或登记簿改为按 `claim_id` 覆盖的 JSONL 重写。 |
| M19 | `lib/schema/compile.js:78`、`153` | ① `excluded = scored.slice(2)` 硬编码 2，`max_schemas` 为 3 时选中的第 3 个同时出现在 `excluded_candidates`；为 1 时第 2 名不会被报告；② `via_schema: selected.map(...).find(id => selected[0].schema.schema_id === id)` 是恒等/无意义表达式（永远等于 `selected[0]` 或 null），每条谱系边都标同一个来源图式。 | `hkb_context_packet { question, max_schemas: 3 }`（排除清单重复）；任意多图式命中时谱系边 `via_schema` 全错误。 | `excluded = scored.slice(selected.length)`；`via_schema` 改为从「命中该 edge 的图式」显式传入（按 node 集合反查），或删除该字段。 |
| M20 | `lib/knowledge/frontmatter.js:111-114` | 关闭 `---` 位于文件末尾（没有结尾换行）时 `source.indexOf('\n', end + 1)` 返回 `-1`，`slice(0)` 使 `body` 变成**整个文件**（frontmatter 被当作正文）。手工编辑/截断的卡片会读到脏正文，`bodySections`/校验随之异常。 | 任何以 `---` 结尾且无换行的手写卡片文件。已实测：`body === 整个文件内容`（§5-G）。 | `end + 1 < source.length` 时取下一行，否则 `body = ''`；顺带把 `errors` 里加入「frontmatter 后有正文缺失」提示。 |
| M21 | `lib/ingest/rebuild.js:31-113` | `reindex` 只 upsert 不清理：磁盘上已删除的卡片/章节/关系、其 chunks 与 embeddings 不会被移除。`hkb_maintenance reindex` 后，已删除的卡仍出现在 `hkb_status` 计数与检索结果（snippet 为 null 时被 `mergeHits` 过滤，但 items 计数与 `knowledege_search` 的类型过滤仍会看到幽灵条目）。 | 手工删除/移动 `knowledge/concepts/*.md` 后 `hkb_maintenance {action:"reindex"}`；或合并冲突后人工删除冲突卡。 | rebuild 先收集磁盘上存在的 id 集合，`deleteChunks/删除 items 行的差集`；对书籍同理 `deleteBook` 未在磁盘出现者（谨慎：需保留 progress 的 restore 顺序）。 |

---

## 3. 轻微（死代码/笔误/可维护性）

| # | 文件:行 | 问题 | 触发条件 | 建议修法 |
|---|---|---|---|---|
| L1 | `lib/meta/store.js:421` | 条件 `currentHash !== hashOf(proposal.proposal.candidate)` 中两边都是同一表达式，恒为 false；真正生效的只有后半个比较。 | 纯死代码，无外部触发。 | 删除前半个比较，或改为「先重新读取原始文件再计算哈希」以检测落盘后被改。 |
| L2 | `lib/meta/store.js:217-218` | `const candidate = mergeDeep(...); delete candidate._strip` 之后 `candidate` 再未使用（下面重新构造了 `candidateBody`）。 | 无。 | 删除这两行。 |
| L3 | `lib/review/plan.js:163` | `item.ease = item.ease` 空操作（复制粘贴残留）。 | 无。 | 删除。 |
| L4 | `lib/ocr/pipeline.js:80` | `lines` 是第 66 行 `String(text).split('\n')` 得到的**字符串数组**，却按对象读 `line.text` → 宽度恒为 `''` 被过滤，`widths.length >= 5` 永不成立，「行宽离散度」可疑规则**永远不会触发**。 | 栏位错位/页眉混入的 OCR 页不会被标 `suspect`，也就不会被送去校正。已实测：手工构造宽度极差的行，算出的 deviation=1.853（本应 >0.85 命中）但 `reasons=[]`（§5-E）。 | `const widths = lines.map(line => line.trim().length).filter(n => n > 0)`。 |
| L5 | `lib/genealogy/edges.js:221-227` | `weakestGrade([])` 返回 `'E1_primary_explicit'`（**最强**等级）而不是空/未知；`order[0]` 作为初始值使空输入语义反向。 | 目前只有 `traceEdges` 调用且路径必非空，暂无外部触发；导出函数被复用时会出错。已实测（§5-H）。 | `let worst = null; for (...) {...}; return worst`。 |
| L6 | `lib/knowledge/compare.js:144-150` | `needle.includes(title)`：卡片 `title` 为空串时 `includes('')` 为真 → **任何**卡片都被当作命中；短标题（如「人」）也会匹配任何含该字的检索词。 | 存在无标题的卡片，或术语包含短标题时 `hkb_concept_compare` 结果被无关卡污染。 | 要求 `title !== ''` 且长度 ≥2 才参与 `needle.includes(title)` 的反向匹配。 |
| L7 | `lib/tools/index.js:21`、`23`、`26`、`33`；`lib/meta/store.js:19`；`lib/ingest/import.js:19`；`lib/export/pack.js:21`；`lib/report/dashboard.js:12-13`；`lib/epistemic/store.js:19` | 未使用的导入：`readJson`、`grantScopeFingerprint`、`pageText`、`writePendingReport`；`createHash`；`slug`；`readText`；`listDir`、`layout`；`writeJsonl`。 | 无（静态）。 | 删除。 |
| L8 | `lib/knowledge/quality.js:190`、`lib/ingest/relink.js:138`、`lib/knowledge/compare.js:153`、`lib/export/pack.js:347`/`369`/`377`/`387`、`lib/ingest/remap.js:44`、`lib/search/vectors.js:67`、`lib/core/lock.js:41`、`lib/ocr/pipeline.js:237` | 导出但全仓库无人引用的函数：`assertRelative`、`freshBook`、`chapterContext`、`peekArchive`、`readArchiveEntry`、`writeExportReport`、`totalBytes`、`hasMigrations`、`backfillOwner`、`lockCount`、`chapterOcrText`（`scripts/`、`test/` 也未使用）。 | 无。 | 删除或标注为 public API；`assertRelative` 与 `safePath` 重复，建议收敛成一个。 |
| L9 | `lib/knowledge/store.js:38`、`lib/ingest/relink.js:26` | 未使用局部变量：`saveCard` 里的 `const paths = layout(root)`；`relinkBooks` 里解构出的 `config`。 | 无。 | 删除。 |
| L10 | `lib/tools/index.js:333`、`976` | `limit` 只校验 `Number.isSafeInteger`，负数会走 `slice(0, -1)`（返回除最后一条外的全部）——`hkb_book_list`/`hkb_review_queue` 的「最多返回 N 条」在负值时语义反转。 | `{ limit: -1 }`。 | 统一 `Math.min(cap, Math.max(1, limit))`（其它工具已这样做，如 `:451`）。 |
| L11 | `lib/knowledge/schema.js:124` | 错误信息仍写「阶段一不允许的认识论状态」（该文件已扩展到完整 8 种状态，措辞过期），会误导用户以为状态表未升级。 | 传入非法 `epistemic_status` 时。 | 改为「未知认识论状态：…（允许：…）」。 |
| L12 | `lib/ingest/import.js:304` | `Math.max(...chapters.map(ch => ch.level), 1)`：章节数达约 10 万级时展开参数会 `RangeError`；`level` 缺失时结果为 `NaN` 并被写入 `book.toc.levels`。 | 极多章节的 PDF（合成/超长书）。 | 用 `reduce` 求最大值，`Number.isFinite(level)` 过滤。 |
| L13 | `lib/ocr/pipeline.js:149` | `CODES.NOT_FOUND ?? CODES.SOURCE_NOT_FOUND`——`CODES.NOT_FOUND` 不存在（恒 undefined），是从别处复制的死回退。 | 无（行为正确但误导）。 | 直接用 `CODES.SOURCE_NOT_FOUND`。 |
| L14 | `index.js:88-99` | 疑似：`presetGate` 用 `service.presetForSession(session) === presetId` 同步比较；若宿主实现返回 `Promise`，比较恒 false → **所有 hkb 工具静默不可见**（注释只兜底了异常，没有兜底 thenable）。 | 宿主 `agentPresets.presetForSession` 为 async 时。未能验证：DSH 实现打包在 `app.asar` 内，当前环境无法读取其源码/类型定义。 | `const preset = await service.presetForSession(session)`（`await` 对非 thenable 安全），并保留 try/catch。 |
| L15 | `lib/tools/index.js:1822`、`:1140` | 格式笔误：`/** ... */function pickInBook` 注释与函数同行；`return report    })` 多余空格。 | 无。 | 格式化。 |
| L16 | `lib/ingest/import-package.js:71` | `loadArchive` 里对 `manifest.json` 只做裸 `JSON.parse`（同文件 `verifyArchive` 里是 try/catch 的），损坏的 manifest 会抛原生 `SyntaxError` → 返回 `INTERNAL` 而不是「迁移包损坏」的结构化错误。 | 手工/损坏的迁移包。 | 包 try/catch，抛 `EXPORT_FAILED` 并附 `problems`。 |
| L17 | `lib/knowledge/frontmatter.js:90-96` | `scope` 等嵌套对象里的数组值在序列化时走 `encodeScalar(subValue)`（`String(array)`），读回变成 `"a,b"` 字符串，结构化字段往返有损（新增的 `scope.conditions` 等会受影响）。 | `hkb_note_save` 传 `scope: { conditions: ["a","b"] }` 后读回。（推理，未执行） | 嵌套层同样用 `JSON.stringify` 保存数组/对象，并在 `parseObject` 里对以 `[`/`{` 开头的值 `JSON.parse`。 |

---

## 4. 已验证无问题的点（查过并确认安全）

| 检查项 | 结论 |
|---|---|
| 语法 | 43/43 个 `.js`/`.mjs` 通过 `node --check`（Node v24.21.0），0 语法错误。 |
| `node:sqlite` + FTS5 | 可用：`openIndex` 返回 `backend:"sqlite"`，`setMeta/getMeta` 往返正常（§5-A）。 |
| `withFileLock` 实现 | 单键串行、按调用顺序排队、存储的 tail 吞掉 rejection（`lib/core/lock.js:26-38`），不会因前一个失败而跳过后续调用。 |
| 已正确加锁的共享文件 | `relations.jsonl`（`knowledge/store.js:209`）、`review-queue.json`（`:234`/`:246`）、`checkpoints/*.json`（`learning/state.js:53`）、`review-plan.json`（`review/plan.js:62`/`:144`）、`schema structure.json`（`schema/store.js:71`）、`active-strategy.json`（`meta/store.js:431`/`:485`）、`epistemic/user-overrides/overrides.json`（`epistemic/store.js:80`）、`genealogy.jsonl`（`genealogy/edges.js:149`）——读改写都在锁内。 |
| 未加锁的共享文件（已在 §1/§2 报告） | `progress.json`（M12）、`catalog/books.jsonl`（M13）、`knowledge/**.md` 与 `versions/`（S2）、`meta-learning/proposals/*.json` 与 `approvals/*`（S4/M5）、`application-cases/*.json`（S4/M15）、`config/kb.json`（`updateKb` 读改写，触发面窄）、`ocr-budget.json`（`ocrPage` 非并发安全工具，暂不构成实际风险）。 |
| `safePath` | 实现正确：拒绝 `..` 逃逸、绝对路径与凭据形态文件名（`lib/core/paths.js:51-63`）。迁移包导入对**每个条目**都调用 `safePath`（`import-package.js:200`），并先经 `assertArchivePath` 检查绝对路径/`..`（`:45-57`）。唯一有意为之的「写根目录外」是 `hkb_export` 的 `output_dir`（导出目的地，属于功能语义）。 |
| ENOENT 处理 | `readText`/`readJson` 只对 `ENOENT` 返回 `undefined`，其它错误照常抛出（`fsx.js:49-63`）；`readChapterText`/`sizeOf`/`listDir`/`walkFiles` 均有兜底。 |
| `readJsonl` | 坏行降级为 `{__unparsed}`，不会整文件解析失败（`fsx.js:76-91`）。 |
| `writeAtomic`（无并发同文件时） | 同目录临时文件 + `rename`，失败清理临时文件；`writeJson` 稳定 2 空格换行。 |
| `chunkText` 边界 | 游标每轮至少 +1（`cursor = Math.max(end-overlap, cursor+1)`），`overlap ≥ size` 也不会死循环；空文本返回 `[]`（`import.js:27-46`）。 |
| 检索合并 | `mergeHits` 对 `maxFts===0` 做了保护，`snippet===null` 的幽灵命中被过滤（`tools/index.js:1854-1921`）；`matchExpression` 把用户文本全部引号化，FTS 操作符失效，空 token 返回 `[]`（`tokenize.js:69-74`）。 |
| 向量 | `cosine` 零范数返回 0；长度不等直接跳过（`search/index.js:23-35`、`:396-420`）；`embedOwner` 在模型未配置/Ollama 不可用时降级为 `skipped` 而不抛（`vectors.js:24-34`）。 |
| 状态机 | `transitionChapter` 对未知状态/非法转移返回结构化 `{ok:false, reason}`，不会写脏状态（`learning/state.js:205-224`）；`coverage` 有除零保护（`:101`/`:108`）。 |
| 复习计划算术 | `gradeItem` 各分支间隔 ≥1、`ease` 有 1.3 下限，不会除零（`review/plan.js:151-172`）；`reviewStats` 的 `Math.min` 有 `items.length===0` 保护（`:213`）。 |
| 导出/校验 | 导出前剥离 `grants` 与 `library_roots`（`pack.js:98-108`），对文本文件做凭据模式扫描并剔除（`:110-118`），写盘后回读校验大小+SHA-256，失败即 `EXPORT_FAILED`（`:217-229`）；`verifyArchive` 校验 CRC、manifest 声明一致性与多余文件（`:237-301`）。 |
| 迁移包导入 | 拒绝含绝对路径/`..` 的条目；`knowledge/`、`meta-learning/`、`epistemic/` 冲突时**保留目标字节**、把归档版本另存到 `reports/ingestion/conflicts/<ts>/`（`import-package.js:196-231`）；导入后重建索引并与 manifest 比对数量（`:244-263`）。 |
| 谱系证据规则 | E5 不能用于影响类关系、E1 需定位、E2 需至少一条 evidence、E3 需 `secondary_source`、E4/E5 需 `note ≥20`、自环拒绝（`genealogy/edges.js:74-109`），且 add 路径按边去重并加锁（`:149-156`）。 |
| 实践阶段校验 | `fit` 至少 2 候选且必须有一个 `role:"alternative"`；年龄/领域禁用的机械套用规则在 `design` 阶段生效（`practice/store.js:98-115`、`166-176`）。 |
| 图式校验 | 十维校验把错误与警告分开、`Number.isFinite` 保护策略阈值、必需层/材料/竞争观点/证据逐项检查（`schema/model.js:155-304`）；保存路径要求 `change_reason` 且版本只增不减（`schema/store.js:71-135`）。 |
| 卡片校验 | `validateCard` 返回问题清单而非抛错；`review_status:"passed"` 在不通过时降级 `needs_review` 并写警告（`knowledge/store.js:63-71`）。 |
| 凭据/授权闸门 | `ocr_correction` 与 `export_originals` 均需 scope 指纹匹配的显式 grant；`approve` 绑定 `approve:<id>:<hash12>` 字面确认串；`release` 前复算哈希并自检生效指针（`tools/index.js:1008-1030`、`1118-1128`；`meta/store.js:349-463`）。 |
| OCR 页号 | `ocrPage` 先校验 `page` 为正整数再拼路径（`pipeline.js:137`），`layout.ocrPage` 的 `padStart` 不会接到非法值。 |
| 工具包装 | `run()` 对每个工具统一 `try/catch/finally`，错误转 `{ok:false,code,message}`，`closeBase` 吞掉关闭错误（`tools/index.js:158-171`、`:148-155`）；`requireBase` 在所有工具入口处校验初始化。 |
| 新增字段一致性（本轮并发修改后的快照） | `hkb_note_save` 声明的 27 个业务字段全部显式传给了 `saveCard`（`:642-671`），`normalizeCard` 能接收（`knowledge/schema.js:210-262`），`validateCard` 对 `epistemic_status`/`modality`/`phenomenon_status`/`genealogical_status` 有对应枚举校验（`:135-154`）；`CARD_TYPES`/`EPISTEMIC_STATUSES`/`MODALITIES`/`OBSERVATION_TYPES` 统一来源 `epistemic/profiles.js`，无重复词汇表。 |

---

## 5. 只读验证记录（临时脚本输出；脚本均在 `%TEMP%`，未改知识库）

验证脚本：`%TEMP%\hkb-audit-34420\{verify,verify2,verify3,hang,split-probe,practice-crash,schema-crosscheck,unused}.mjs`；快照目录 `%TEMP%\hkb-audit-34420\snapshot`（仅该快照副本被临时加过一个 `export`，用于直接调用私有函数；live 源文件未动）。**临时脚本与快照已按要求在收尾时删除，下表为运行时的原始输出摘录。**

| 编号 | 验证内容 | 原始输出（节选） |
|---|---|---|
| A | SQLite 后端与 FTS5 | `{backend:"sqlite", roundtrip:"ok", node:"v24.21.0"}` |
| B | `type` 不过滤卡片类型 | 传 `ownerKinds:['item']` 检索「异化」→ `hits:2`，`item_types_returned:["concept","argument"]` |
| C | `saveCard` 的 `id` 可越界写 | `id="../../escaped-card"` → 写到 `kbC/escaped-card.md`（已在 `knowledge/concepts/` 之外） |
| C2 | 深层越界（根目录之外） | `id="..\..\..\OUTSIDE-THE-KB"` → `written_outside_root: true`，文件落在 KB 根目录的上一级 |
| D | epistemic override | `stored_scope:"[object Object]"`，`effective_overridden:false`，`effective_profile_id:"ep_history_v1"` |
| E | OCR 行宽规则 | `suspect:false`，`reasons:[]`，手工重算 `would_be_deviation:1.853`、`would_have_fired:true`、`width_rule_present:false` |
| F | 导入数值边界 | `fallbackPages=0` → 子进程 OOM 崩溃（`FATAL ERROR: ...heap out of memory`）；`fallbackPages=-5` → 同样 OOM；`maxSpan=0` → OOM；`maxSpan=-1` → `RETURNED chapters=0`；`maxSpan=30` → `chapters=4`（正常） |
| G | frontmatter 末尾无换行 | `body_equals_whole_file:true`，`body_preview:"---\nid: k_x\ntype: concept\n---"` |
| H | `weakestGrade([])` | `empty:"E1_primary_explicit"`（最强），`one_E5:"E5_similarity_only"` |
| I | ZIP 条目上限 | 65536 条 → `RangeError: The value of "value" is out of range. It must be >= 0 and <= 65535. Received 65536` |
| J | 并发 `writeAtomic` 同文件 | 200 轮/400 次写 → `fulfilled:363, rejected:37`，错误全部 `ENOENT`（临时文件名撞车） |
| N | SQLite 并发写 | 连接 A `BEGIN IMMEDIATE` 后连接 B 写 → `ERR_SQLITE_ERROR / database is locked` |
| P | 并发 `saveCard` 同卡 | 两次并发保存 → `Error: ENOENT ... rename '.v0001.md.<pid>.<ms>.tmp' -> 'v0001.md'`（§5-J 的撞名机制） |
| state | 章节状态机 | `pending→qa_passed`: `ok:false, reason:"transition pending → qa_passed is not allowed"`；`pending→analyzed`: `ok:false` |
| plan | 「只读」路径写复习计划 | `reviewStats()`：`plan_existed_before:false → plan_written_by_stats:true` |
| claim | 不确定性登记重复 | 同输入两次 `saveClaim`：`same_id:true`，`register_rows:2` |
| practice | `case_id` 路径穿越 | `read_outside_cases_dir:true`，读到 `active-strategy.json`；随后 `TypeError: Cannot set properties of undefined (setting 'frame')` |

---

## 6. 汇总

- **严重 4 条**：显式 `id` 路径穿越写盘（S1）；`writeAtomic` 临时名撞车 + `saveCard` 无锁导致并发保存抛错/丢版本（S2）；`fallback_pages`/`max_chapter_pages` 非正值导致死循环 OOM 或静默零章（S3）；`READ_ONLY` 误标 9 个写工具、放大未加锁读改写（S4）。
- **中等 21 条**：检索类型过滤失效、`mode` 参数失效、epistemic override 不可用、meta 审批参数/状态机问题、章节状态推进被静默吞掉、OCR 缓存与预算语义、ZIP 容量上限、不确定性登记重复、上下文包排除清单错位、frontmatter EOF、reindex 不清理幽灵条目等。
- **轻微 17 条**：恒真条件、死变量、死导入/死导出、OCR 行宽规则永不触发、`weakestGrade([])` 语义反向、负 limit、过时错误文案、格式笔误等。
- **最该先修的 3 条**：
  1. **S1**（`hkb_note_save` 显式 `id` 穿越）：这是唯一能写到知识库之外、且用户/模型一个参数就能触发的缺陷，影响安全边界。
  2. **S3**（导入的 `fallback_pages` / `max_chapter_pages` 非正值）：一个参数就能让宿主进程 OOM 崩溃（且 `hkb_book_import` 是常规入口，不是边缘路径）。
  3. **S2**（`writeAtomic` 撞名 + `saveCard` 无锁）：并发保存同一张卡会直接抛 `ENOENT` 并覆盖历史版本，直接对应「丢数据/写坏状态」；修 S2 的同时应把 S4 的 `READ_ONLY` 名单收窄。
