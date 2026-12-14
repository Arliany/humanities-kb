# 向量检索改造报告（vec0 / sqlite-vec）

> 生成时间：2026-12-02 ｜ 代码：`humanities-kb` v0.1.0（工作区仓库）｜ 活库：`humanities-kb-live`（`kb_af13d914884c`）
> 关联：`docs/PLAN-humanities-kb-原生SQLite向量索引.md`（施工规格）、`humanities-kb/backups/vec-index-20261202-183255/`（改造前备份）

---

## 1. 结论摘要

- 向量检索从「每查询把 148 MB 向量读进 JS 再逐条算」改为「`vec0` 在 SQLite 的 C 层精确扫描」。
- 真实库 37,801 条：单次向量召回 **p50 111–135 ms**（改造前约 3.7 s，含 3.6 s BLOB 读取），召回与精确扫描**逐条一致**。
- 过滤语义（`model` / `profile_fingerprint` / `ownerKind` / `bookId`）全部保留；按书过滤在真实库上实测 10/10 一致。
- `sqlite-vec` 0.1.9 的 `vec0` 是**精确暴力扫描**，不是近似索引：查询耗时随行数线性增长（约 2.9 µs/行）。计划 §8.2 的「30 万 < 200 ms、100 万 < 500 ms」两条按现方案**不可达**，已记录为明确偏差。
- 扩展加载失败、vec 表未同步、扩展缺失时自动回退 `vectorSearchExact`，不报错、不丢数据。

---

## 2. Gate 0：施工前验证

运行环境：`E:\Deepseek Harness\DeepSeek Harness.exe`（Electron 44.7.0），以 `ELECTRON_RUN_AS_NODE=1` 启动同一二进制验证——Node 24.21.0、SQLite 3.53.4、V8 15.2.124.28-electron.0。

| 项 | 结果 |
| --- | --- |
| `allowExtension` + `enableLoadExtension()` + `loadExtension()` | 全部可用；`:memory:` 库加载成功 |
| `vec_version()` | `v0.1.9` |
| 元数据列过滤（`model` / `fingerprint` / `owner_kind` / `book_id`） | 支持，过滤下推到扫描 |
| `distance_metric=cosine` | 支持；`score = 1 - distance` 与 JS 余弦一致 |
| 删除 / 事务回滚 | 正常 |
| `INSERT OR REPLACE` | 不支持（主键冲突），实现改为「先删后插」 |
| vec0 rowid 绑定 | 必须是整数（实现统一用 `BigInt`） |

> 施工规格 §3 的探针写法有一处错误：`new DatabaseSync(':memory:')` 之后再 `enableLoadExtension(true)` 会报 `Cannot enable loading extension because it was disabled at database creation`；必须在构造时传 `{ allowExtension: true }`。

---

## 3. 改动清单

| 文件 | 改动 |
| --- | --- |
| `lib/search/index.js` | 新增 `enableVectors` / `ensureVecTables` / `syncVectorIndex` / `rebuildVectorIndex` / `vectorSearchVec` / 删除同步；`vectorSearch` 改为分发器（`auto`/`bruteforce`/`ann`），原实现保留为 `vectorSearchExact`；`upsertEmbedding` 双写同事务 |
| `lib/core/config.js` | 新增 `retrieval.vectorBackend`（默认 `auto`）、`retrieval.vectorAnnMinRows`（默认 5,000）；接上 `vectorTopK`；删除无人读取的 `maxVectorChunks` |
| `lib/search/hybrid.js` | 把 `backend` / `annMinRows` / `vectorTopK` 传给 `vectorSearch`（不动融合算法与权重） |
| `lib/tools/index.js` | `hkb_maintenance reindex` 后重建向量表（工具名/参数/返回结构未改） |
| `vendor/sqlite-vec/vec0.dll` + `PROVENANCE.md` | 本地内置 0.1.9 扩展与来源/许可/SHA-256 |
| `test/vector-ann-check.mjs` | 新增 18 项检查（过滤、删除、降级、回填） |
| `test/retrieval-benchmark.mjs` | 增加 vec0 vs 精确扫描的 recall/p50/p95 对照输出（不改原断言） |

未触碰：`lib/epistemic/`、`lib/meta/`、`lib/learn/`、`lib/ocr/`、`lib/pages/`、`lib/schema/`、`panel/`，以及 `index.js` 的三张工具名单。

---

## 4. 改造前后对照（规格 §8.2）

| 场景 | 指标 | 改造前 | 改造后 | 通过线 | 结果 |
| --- | --- | --- | --- | --- | --- |
| 真实库 37,801 条 | 单次向量召回 p50 / p95 | ~3.7 s（3,597 ms 读 + 80 ms 算） | **111 ms / 116 ms**（无过滤）；**135 ms / 142 ms**（带 fingerprint 过滤） | 不劣于改造前 | ✅ |
| 真实库 | recall@10 对精确扫描 | — | **1.000**（8 个查询全对，顺序 0 差异） | ≥ 0.98 | ✅ |
| 真实库 | 按书过滤（bookId） | — | 2/2 本书 10/10 命中一致 | 与精确扫描完全一致 | ✅ |
| 合成 300,000 | 单次召回 p95 | — | **912 ms** | < 200 ms | ❌ 不可达（见 §8） |
| 合成 1,000,000 | 单次召回 p95（外推） | — | **~3.0 s**（线性 ~2.9 µs/行） | < 500 ms | ❌ 不可达（见 §8） |
| 合成 1,000,000 | 进程内存增量 | — | 未测（`vec0` 扫描走 SQLite 页缓存，不整表进 JS 堆） | < 500 MB | `not-run` |
| 全部场景 | 过滤结果与精确扫描一致 | — | 单元测试 + 真实库彩排均一致 | 同集合 | ✅ |

### 规模曲线（本机实测，k = 60，cosine）

| 行数 | 索引文件 | 建索引 | 查询 p50 | 查询 p95 | 行均耗时 |
| --- | --- | --- | --- | --- | --- |
| 37,801（真实库） | 149 MB | 15.6 s | 111 ms | 116 ms | 2.94 µs |
| 100,000（合成） | 395 MB | 41.9 s | 299 ms | 300 ms | 2.99 µs |
| 300,000（合成） | 1.18 GB | 125.3 s | 890 ms | 912 ms | 2.97 µs |
| 1,000,000（外推） | ~3.9 GB | — | ~3.0 s | — | — |

---

## 5. 降级路径实测

| 场景 | 行为 |
| --- | --- |
| 扩展 DLL 缺失 / 加载失败 | `enableVectors()` 返回 false，`vectorSearch` 走 `vectorSearchExact`；不抛错 |
| `vec_data` 与 `embeddings` 计数不一致 | `vectorSearchVec` 返回 null → 本次查询退回精确扫描；下一次打开索引增量补齐 |
| `retrieval.vectorBackend = 'bruteforce'` | 强制精确扫描（回退档 1） |
| JSON 后端（`forceJson: true`） | 完全不受影响，`index-parity-check` 8/8 通过 |

单元测试 `test/vector-ann-check.mjs`（18/18）覆盖：vec 与精确的 id/分数一致、四种过滤、向量替换不重复、删除后不召回、reset、扩展缺失降级、重开索引回填。

---

## 6. 测试结果

| 测试 | 结果 |
| --- | --- |
| `test/index-parity-check.mjs` | INDEX-PARITY OK (8/8) |
| `test/hybrid-check.mjs` | HYBRID OK (9/9) |
| `test/embedding-check.mjs` | EMBEDDING OK (31/31 simulated + 1 real) |
| `test/ask-check.mjs` | ASK OK (14/14) |
| `test/config-check.mjs` | CONFIG OK (17/17) |
| `test/vector-ann-check.mjs` | VECTOR-INDEX OK (18/18) |
| `test/self-check.mjs` | SELF-CHECK OK (16/16) |
| `test/chain-check.mjs` | CHAIN OK (14/14) |
| `scripts/run-tests.mjs --only learning-lease-check,dispatch-check,ocr-job-check,page-state-check,panel-api-check` | 5/5 passed（pass=169，fail=0） |
| `test/retrieval-benchmark.mjs` | BENCH OK (5/5)；vec0 recall@10 = 1.000，夹具库 p50 3.2 ms vs 精确 0.096 ms（小库精确更快，符合预期） |

---

## 7. 迁移与回填

- 活库已回填：`vec_data` 37,801 行，`vec_map` 37,801 行，`meta.vec_schema_dim = 1024`；`hkb.sqlite` 从 500 MB 增至 660.7 MB。
- 回填耗时：活库首次（含并发读写）140 s；优化后的纯重建在副本上实测 **27.3 s**（37,801 条，约 0.72 ms/行）。
- 打开时增量：每次 `openIndex` 最多补 2,000 行（约 1.4 s），未补齐期间查询自动走精确扫描。
- 迁移不需要重新请求 Ollama：向量从 `embeddings.vec` 直接搬运。

---

## 8. 已知偏差与限制

1. **`vec0` 是精确扫描，不是 ANN**：查询耗时线性增长。计划 §8.2 的 30 万/100 万两条验收线不可达；用户知情并接受。到 30 万段左右需要重新决策（纯 JS HNSW 或原生 ANN 库）。
2. **30 万/100 万段时每次查询仍要扫约 1.2 GB / 4 GB**：对磁盘压力大；当前 37,801 条（149 MB）在缓存下表现良好。
3. **阈值默认 5,000 而非计划建议的 50,000**：因为 `vec0` 是精确的，低于 5,000 走精确只为稳定并行测试与避免零分排序抖动；50,000 会让当前库失去改造收益。
4. **`embeddings_schema` 保持 v2**：计划要求升 v3，但该 meta 键没有任何读取点，向量层版本改由 `meta.vec_schema_dim` 表达。
5. **元学习基线不漂移**：核对源码后，回归套件是纯策略配置求值（不读取检索结果）。重启后实测 `runSuite(active, active)` 15/15 通过，无需重记基线（详见 §10）。
6. **1M 段内存增量未测**：标 `not-run`，不宣称通过。

---

## 9. 回退

| 档 | 操作 |
| --- | --- |
| 1 | 配置 `retrieval.vectorBackend: 'bruteforce'` |
| 2 | 删除 `vec_data` / `vec_map`（代码保留，下次打开自动重建） |
| 3 | 还原 `backups/vec-index-20261202-183255/` |

---

## 10. 重启后验收（2026-12-02 19:00）

DSH 重启后（面板进程 pid 28848，19:00 启动），运行中的插件已加载新代码：

| 项 | 结果 |
| --- | --- |
| 面板 `GET /api/health` | `ok:true`，`kb_id=kb_af13d914884c`，`root_source=plugin-default` |
| 面板 `GET /api/learning/perf` | 正常返回上一轮学习任务（20 章完成，无错误） |
| 新代码探针 | 手动删除 1 行 `vec_map`/`vec_data` → 请求 `GET /api/library` → 两表自动补回 **37,801 / 37,801**，证明运行中的 `openIndex` 已执行增量同步 |
| 实时检索（经插件代码路径 + 真实 Ollama） | 查询「限定摹状词 指称 罗素」：向量可用、贡献 60 条候选，总耗时 2.6 s（含首次查询嵌入）；查询「隐喻 替代解释 语言哲学」：456 ms |
| 运行态后端 | `vectorBackend=auto`、`vectorAnnMinRows=5000`、`vecReady=true`、`vecTotal=37801` |
| 元学习回归套件 | 生效策略 `1.0.0`；`runSuite(REGRESSION_SUITE, active, active)` **15/15 通过** |

### 对规格 §8.3 的更正

规格说「换了召回层，同一策略的分数会漂移（`test-cases.js:49` 用 `strategy.retrieval.weights` 回放打分）」。核对源码后：回归套件是**纯策略配置求值**（weights 求和、阈值区间、卡片小节、语言学候选上限），**不读取检索结果，也不调用索引**，因此召回层更换不会让分数漂移。活库也没有任何提案与 `meta-learning/test-cases/regression.json`，`hkb_meta_learning { action:"simulate" }` 因缺少 `proposal_id` 无法直接运行；本次用等价的 `runSuite(active, active)` 记录了基线（15/15）。**结论：无需重记基线，也不存在假警报风险。**

