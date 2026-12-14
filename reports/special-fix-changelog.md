# humanities-kb 专项修复 · 变更记录

> 按任务书阶段顺序记录。每阶段写明：改了什么、为什么、对应缺陷、验证命令与结果。
> 基线：`reports/special-fix-baseline.md`（2026-11-26 17:20，141/141 通过，缺陷 11 条）。

---

## 阶段二：统一知识库根目录（FIX-001）— 完成

**问题**：工具用 `lib/core/paths.js:32 resolveRoot`（override → `HKB_ROOT` → 配置 → 会话工作区/cwd），面板在 `index.js:102 startPanel` 另写一套（配置非 `workspace` 否则 `插件目录/../humanities-kb-live`），忽略 `HKB_ROOT` 与会话；同一实体目录的大小写/Junction/相对路径未规范化；没有"一个插件实例一个库"的约束。

**改动**

| 文件 | 函数 / 结构 | 改动 |
|---|---|---|
| `lib/core/root.js` | **新增** `canonicalPath` / `sameRoot` / `resolveDeploymentRoot` / `bindRoot` / `boundRoot` / `unbindRoot` / `assertRootCompatible` / `rootIdentity` / `assertSameLibrary` | 单一解析与身份服务：realpath（Junction/符号链接/Windows 大小写）、显式来源标签、单库绑定与不一致拒绝、`kb_id` 身份 |
| `lib/core/errors.js` | `CODES` | 新增 `ROOT_UNRESOLVED`、`ROOT_MISMATCH` |
| `lib/core/paths.js` | `resolveRoot` | 委托 `resolveDeploymentRoot` 并做规范化；保留库消费者 `<cwd>/humanities-kb` 兜底 |
| `lib/tools/index.js` | `openBase`、`hkb_status` | 有宿主绑定时强制使用绑定根目录；`root` 参数不一致抛 `ROOT_MISMATCH`；状态输出 `root_canonical` / `root_source` / `kb_id` |
| `index.js` | `apply`、`startPanel` | 插件加载时解析并绑定唯一库（来源 `env:HKB_ROOT` / `config:root` / `plugin-default`）；面板复用同一绑定，旧面板根目录不一致则报错；`kb_id` 回填到绑定 |
| `panel/server.mjs` | `parseArgs`、`startPanelServer`、`/api/health`、`/api/status` | 根目录 canonical 化；来源记录；健康与状态返回 `kb_id` / `root_canonical` / `root_source`；独立启动优先 `--kb` / `HKB_ROOT`，兜底显式标记 `cli-default` |
| `test/root-check.mjs` | **新增** 15 项 | 相对/绝对/大小写/Junction 同根；优先级；未解析报错；绑定拒绝；同库同 `kb_id`；异库异 `kb_id`；同名不同根不合并；`resolveRoot` 兜底 |

**验证证据**

| 命令 / 操作 | 结果 |
|---|---|
| `node test/root-check.mjs` | **ROOT OK 15/15** |
| 插件重载后 `GET /api/health` | `kb_root=…\humanities-kb-live`、`canonical` 同值、`kb_id=kb_af13d914884c`、`source=plugin-default` |
| `GET /api/status` | `books=0 cards=0 root_source=plugin-default kb_id=kb_af13d914884c` |
| `hkb_ask { root: "C:\Users\lenovo\AppData\Local\Temp\hkb-other-library" }` | **拒绝**：`code=ROOT_MISMATCH`，返回已绑定根与 `kb_id` |
| `hkb_ask { question: … }`（不带 root） | 正常返回，`kb_id` 与面板一致；空库返回 `coverage=none` 与缺口说明 |
| 全量回归（8 套） | ROOT 15 + SMOKE 35 + SELF 16 + CHAIN 14 + MODELS 18 + ASK 14 + OCR 8 + PURGE 36 = **156/156 通过**（静态/模拟） |
| 语法检查 | 0 错误 |
| 备份 | `backups/special-fix-20261126-171604`（KB 361.09 MB + 插件 111 文件，manifest 13,740 条，SHA-256 `34CFAB92…`） |

**设计取舍（任务书 §2.2.8 允许）**

- 配置 `root: workspace` 且未设 `HKB_ROOT` 时，宿主进程显式绑定 `插件目录/../humanities-kb-live`，来源标记 `plugin-default`，工具与面板共用该绑定；不再按会话工作区解析，避免同一进程出现两个库。要换库必须显式设 `HKB_ROOT` 或绝对 `root`。
- 未绑定的库消费者（测试、脚本直接调 lib）仍可传任意 `root`，行为兼容。
- 独立面板（不经宿主）没有工具可对齐，按 `--kb` → `HKB_ROOT` → `cli-default` 解析并在日志/健康接口标明来源。

**残留风险**

- `plugin-default` 依赖插件安装位置；迁移安装目录后绑定会变化，需用 `HKB_ROOT` 固定（阶段七补文档与迁移说明）。
- 阶段七还需要补"DSH 工具写入后面板/检索立即读到同一 `kb_id`"的端到端场景 A；本阶段已用绑定拒绝与健康身份做前置验证。

---

## 阶段三：`hkb_auto_learn` 后台任务、超时与恢复（FIX-002 / FIX-003）— 完成

**问题**：工具同步 `await` 整轮学习；注册超时 120s；`callModel` 的 300s 被提供方忽略；任务状态只在面板内存；无 job_id、无检查点、无取消、重启即丢。

**改动**

| 文件 | 结构 | 改动 |
|---|---|---|
| `lib/learn/job-store.js` | **新增**：`createJob` / `readJob` / `listJobs` / `updateJob` / `patchChapter` / `logJob` / `claimJob` / `requestCancel` / `recoverJobs` / `markActiveInterrupted` / `jobSummary` / `waitForJob` / `latestJob` | 任务写入 `learning-state/jobs/<id>.json`；`active.json` 单写者标记（PID/主机/心跳）；原子写 + 文件锁；重启把无主任务标 `interrupted/needs_recovery` |
| `lib/learn/job-runner.js` | **新增**：`submitAutoLearn` / `resumeAutoLearn` / `cancelAutoLearn` / `autoLearnStatus` / `resumableJobs` | 提交立即返回 `job_id`；后台开自己的索引；逐章更新检查点；总预算与取消；失败/取消/中断都保留已完成章节；runner 异常不抛进宿主 |
| `lib/learn/worker.js` | `learnChapter` / `runAutoLearn` | 章节指纹（kb+书+章+正文哈希+协议+模型）→ 重复学习返回 `already_learned` 不重复产卡；卡片带 `fingerprint:` 标签；`callModelWithDeadline` 硬超时（记录 `request_may_still_run`）；支持 `signal` 取消；失败章节不推进 `analyzed` |
| `lib/learn/providers.js` | `buildChat` / `chatOllama` / `chatOpenAI` / `dshChat` | `buildChat` 合并每次调用的 `timeoutMs`/`signal`（此前第二参被丢弃）；Ollama/OpenAI 接受外部取消信号；DSH 流增加超时/取消，超时会 `iterator.return()` 并标记请求可能仍在运行 |
| `lib/tools/index.js` | `hkb_auto_learn` / `hkb_learning` / `TIMEOUTS` | `hkb_auto_learn` 默认后台提交，新增 `wait`/`wait_ms`/`ocr`；`hkb_learning` 增加 `job_status`/`job_list`/`job_cancel`/`job_resume`；工具超时显式声明（auto_learn 120s、ocr_book 1h） |
| `index.js` | `TIMEOUTS`、卸载 effect | 插件卸载时把运行中的任务标 `interrupted`，避免重启后误报完成 |
| `panel/server.mjs` | `startLearn` / `panelJob` / `/api/learn` / `/api/status` | 面板改为提交持久任务；状态从 `learning-state/jobs` 读取（内存 JOB 不再是真相）；重复提交返回 409 + 现有任务 |

**验证证据**

| 命令 / 场景 | 结果 |
|---|---|
| `node test/job-check.mjs` | **JOB OK 24/24**：提交即返 job_id；并发提交返回已有任务；逐章完成；失败章节记录且不推进；超时记录风险；取消保留已完成章；重启恢复 `interrupted→resume→completed`；指纹幂等；状态读盘 |
| `node test/model-timeout-check.mjs` | **7/7**：真实本地挂起 HTTP 上 Ollama 307ms abort、OpenAI 312ms abort；DSH 挂起流 306ms 超时并调用 `return()`、标记 `request_may_still_run`；外部取消 → `CANCELLED` |
| 面板真实提交（空库） | `/api/learn` 返回 `job_id=job_…`，任务落盘 `learning-state/jobs/job_….json`，`active.json` 完成后释放；`/api/status.job` 读同一记录 |
| 全量回归（10 套） | ROOT 15 + JOB 24 + MODEL-TIMEOUT 7 + SMOKE 35 + SELF 16 + CHAIN 14 + MODELS 18 + ASK 14 + OCR 8 + PURGE 36 = **187/187 通过**（静态/模拟） |
| 语法 | 0 错误 |

**期间失败与修复（已确认失败 2 次 → L1）**

1. `cancel_requested` 未计入活动状态，`waitForJob` 提前返回“已结束” → 加入 `ACTIVE_STATUSES`；
2. 测试夹具引文低于核对门槛、且失败章节选错目标 → 改为长引文与真实待学章节（夹具问题，不隐藏）。

**边界与残留**

- 真实 DSH 账号模型与真实 Ollama 模型的长任务**尚未执行**（库已清空，阶段四/七补真实模型场景），不标 PASS；
- 取消是协作式：同进程立即 abort，跨进程靠文件标记 + 章间检查；阶段六会加跨进程独占锁；
- 面板 UI 仍显示“学习日志/当前章节”，数据源已换成持久任务，`OCR` 进度仍为内存态（不在本阶段范围）。

---

## 阶段四：嵌入模型探测、向量身份与迁移策略（FIX-004 / FIX-005）— 完成（sidecar 明确未实现）

**问题**：探测只看 `/api/tags`（capabilities 缺失即放行）；`embedText` 不校验维度/NaN/模型回显；`embeddings` 只存模型短名，无 profile；导出无模型身份；换模型可能混用旧向量。

**改动**

| 文件 | 结构 | 改动 |
|---|---|---|
| `lib/infra/ollama.js` | `probeOllama` / `probeEmbedding` / `validateVector` / `embedText` / `embedBatch` | 廉价探测（指定模型 + 能力）与权威探测（tags → show → 真实 embed）分离；状态 `not_configured/runtime_unavailable/model_missing/capability_unverified/probe_failed/dimension_mismatch/ready`；写入前拒绝空向量、NaN/Infinity、维度不符、模型回显不一致 |
| `lib/search/embedding-profile.js` | **新增** `specFingerprint` / `readProfile` / `writeProfile` / `buildProfile` / `ensureProfile` / `detectEmbeddingState` | `config/embedding-profile.json`（schema v2）：模型 tag/digest/维度/能力/探测时间/chunking/指纹；状态含 `index_missing/index_partial/index_ready/runtime_missing_but_index_present` 与检索模式 |
| `lib/search/index.js` | embeddings 表、`upsertEmbedding`、`vectorSearch`、`embeddingStats`、`hasEmbedding` | 新增 `profile_fingerprint` 列（旧库自动 `ALTER TABLE`）；查询按指纹过滤；统计按模型/指纹/legacy/chunk 数 |
| `lib/search/vectors.js` | `embedOwner` / `backfillOwner` | 写入携带指纹；补建按指纹判断缺失 |
| `lib/ingest/import.js`、`lib/ingest/rebuild.js`、`lib/knowledge/store.js`、`lib/ocr/unlock.js` | 各向量写入点 | 传入 `specFingerprint(config)` |
| `lib/knowledge/ask.js`、`lib/tools/index.js` | 向量查询 | 只查当前指纹，避免旧模型向量混入 |
| `lib/tools/index.js` | `probeCapabilities` / `hkb_status` | `capabilities.embedding` 状态块（模型/tag/digest/维度/覆盖率/检索模式） |
| `panel/server.mjs` | `/api/status`、`/api/embedding/probe`、状态区 | 面板显示嵌入状态；显式探测写 profile |
| `test/embedding-check.mjs` | **新增** 31 项 + 1 真实 | 状态矩阵、向量校验、指纹隔离、覆盖率、100 chunk 批量、真实 bge-m3 |
| `reports/embedding-profile-report.md` | **新增** | 模型身份、状态矩阵、迁移策略与“sidecar 未实现”声明 |

**验证证据**

| 命令 / 场景 | 结果 |
|---|---|
| `node test/embedding-check.mjs` | **31/31 模拟**：missing/chat-only/500/空/null/维度/回显/不可达/DOWN-NO-OLLAMA 历史索引、指纹隔离、覆盖率、100 chunk |
| 真实 Ollama | **PASS [REAL]**：`bge-m3:latest`，digest `7907…6bab`，真实向量 **1024 维** |
| 面板 | `/api/status.embedding`：`model=ready`、tag、digest、dim 1024、`index_missing`、`retrieval=fulltext_only`；`POST /api/embedding/probe` 写入 profile（schema 2、fingerprint `72d8b971…`） |
| 导出 | 迁移包 ZIP 内实测存在 `config/embedding-profile.json`（model bge-m3 / dim 1024） |
| 全量回归（11 套） | EMBEDDING 31 + ROOT 15 + JOB 24 + MODEL-TIMEOUT 7 + SMOKE 35 + SELF 16 + CHAIN 14 + MODELS 18 + ASK 14 + OCR 8 + PURGE 36 = **218/218 模拟通过 + 1 真实通过**；语法 0 错误 |

**明确的未实现（不宣称完成）**

- 向量 sidecar 导出/导入（任务书 §4.5.2 可选）：未实现；迁移包仅带 profile，不携带向量数据；
- 无 Ollama 真实目标机迁移、相同模型不同 digest 的真实跨机场景：列入阶段七；
- 模型权重不打包。

---

## 阶段五：统一混合检索、可选 Reranker 与基准集（FIX-006 / FIX-007）— 完成（Reranker 为测试替身）

**问题**：`ask.js` 的 FTS 初始分 1 加原始余弦，`tools/index.js mergeHits` 用归一化 ×0.6/×0.4，同一问题两个入口排序不同；无基准集；无 Reranker；权重不来自配置。

**改动**

| 文件 | 结构 | 改动 |
|---|---|---|
| `lib/search/hybrid.js` | **新增**：`searchKnowledge` / `mergeHybridHits` / `resolveWeights` / `DEFAULT_FUSION` | 单一检索实现：FTS + 稠密向量 → 归一化加权或 RRF；每条命中保留 `matched` / `fts_score` / `vector_score` / `score` / `why`；权重优先级「显式配置 > 已批准策略 > 默认」；向量相似度下限 + 词面覆盖门槛（防止无材料问题硬凑证据） |
| `lib/search/rerank.js` | **新增**：`rerankHits` | 可选 `POST /rerank` 二阶段重排；未启用/未配置/失败/超时均安全退回并返回原因；只重排候选，不改写文本、不生成引用 |
| `lib/knowledge/ask.js` | `askKnowledge` | 删除自带融合，改调 `searchKnowledge`；返回 `fusion` / `weights` / `rerank` / 每条证据的原始分与理由 |
| `lib/tools/index.js` | `hkb_knowledge_search` | 删除本地 `mergeHits` 与 `activeRetrievalWeights`，改调共享实现；输出同上 |
| `lib/core/config.js` | `retrieval` / `rerank` | 新增 `fusion`（weighted/rrf）、`weights`（含 `weights_explicit`）、`rrfK`、`candidates`、`minVectorSimilarity`、`minFtsMatches`、`rerank` 配置 |
| `test/fixtures/retrieval-benchmark/` | **新增** | 14 篇人文社科夹具文档 + 14 个问题（同义改写、跨语言、近义概念、同名异义、精确引文、无材料等） |
| `test/retrieval-benchmark.mjs` | **新增** | 四模式对照（全文/向量/融合/融合+Reranker）；Recall@5/@10、MRR、nDCG@10、易混淆率；生成报告 |
| `test/hybrid-check.mjs` | **新增** 9 项 | 权重真的改变排序、RRF 可选、provenance 完整、无向量降级、权重来源优先级 |
| `reports/retrieval-benchmark-report.md` | **新增**（自动生成 + 人工分析） | 指标、逐例、误命中分析、BGE-M3 dense-only 声明 |

**验证证据（REAL = 本机 bge-m3 真实嵌入；Reranker 为测试替身）**

| 方法 | Recall@5 | MRR | nDCG@10 | 易混淆@5 |
|---|---|---|---|---|
| fulltext | 0.846 | 0.846 | 0.846 | 0.273 |
| vector | 1.000 | 1.000 | 1.000 | 0.545 |
| hybrid | 1.000 | 1.000 | 1.000 | 0.545 |

| 断言 | 结果 |
|---|---|
| `hkb_ask` 与 `hkb_knowledge_search` 同序 | PASS（c1/c5/c9） |
| 无材料问题返回缺口 | PASS（`coverage=none`） |
| Reranker 失败安全退回且状态诚实 | PASS（`enabled=true, applied=false`，顺序不变） |
| hybrid Recall@5 / nDCG@10 ≥ 全文基线 | PASS（1.000 vs 0.846） |
| `test/hybrid-check.mjs` | **9/9** |
| 全量 13 套 | **232 项模拟 + 1 真实通过**；语法 0 错误 |

**期间失败（累计 4 次 → L3，附 7 项清单）**

1. 无材料问题首轮 `coverage=sufficient`：仅调相似度阈值 0.3→0.45 后仍 `thin`；根因是全文命中一个偶然词。最小复现（c14 单独查询 + FTS 探针）后改为「至少匹配 2 个不同查询词」的证据门槛；
2. Reranker 回退断言失败：`options.rerankConfig` 被旧的 `context.config.rerank.enabled` 条件短路；改为显式以 `rerankConfig` 优先。

7 项检查：逐字读信号 ✓；工具搜索/探针 ✓；读失败位置源码 ✓；假设工具确认（cosine 分布 0.38 vs 0.516）✓；反向假设（放宽/收紧阈值）✓；最小复现 ✓；换方法（阈值→词面覆盖门槛）✓。

**明确的未实现/未评估**

- 真实 Reranker 未安装，仅验证接口、回退与排序位置；真实重排效果未评估；
- BGE-M3 sparse / multi-vector 未使用（只有 dense），不宣称支持；
- 基准为 14 篇夹具，不代表完整知识库语义能力。

---

## 阶段六：配置、密钥与多进程边界（FIX-008 / 009 / 010 / 011）— 完成

**问题**：`normalizeConfig` 丢弃 `panelPort` 与 `ocr.unlockDpi`；`config/panel.json` 明文保存云端 API Key；`lock.js` 仅进程内锁。

**改动**

| 文件 | 结构 | 改动 |
|---|---|---|
| `lib/core/config.js` | `DEFAULT_CONFIG` / `normalizeConfig` | 声明并校验 `panelPort`（1024–65535）与 `ocr.unlockDpi`（72–600），非法值回落并写 `warnings` |
| `lib/ocr/unlock.js` | `resolveUnlockDpi` | 配置值真正进入渲染路径（显式覆盖优先） |
| `lib/security/credentials.js` | **新增** `storeSecret/loadSecret/deleteSecret/hasSecret` | Windows DPAPI（CurrentUser）保护密钥，存放于 `%APPDATA%\humanities-kb\credentials`；非 Windows 明确拒绝而非自制加密 |
| `panel/server.mjs` | `loadPanelConfig/savePanelConfig/persistPanel`、`/api/credentials/revoke`、状态 | 知识库只存 `has_key/key_ref`；旧明文自动迁移（失败保留并告警）；撤销凭据；状态只报布尔 |
| `lib/export/pack.js` | 导出条目检查 | 结构化检查 panel.json 的 `cloud.apiKey`，非空直接 `EXPORT_FAILED` |
| `lib/core/process-lock.js` | **新增** `acquireProcessLock/releaseProcessLock/inspectProcessLock` | `.hkb-writer.lock` 原子独占；pid/host/进程启动时间/kb_id/心跳；死进程自动恢复；异主机、PID 复用、损坏锁拒绝 |
| `index.js` | `startPanel` | 宿主启动面板前取写锁，卸载释放；第二个进程被拒并显示持有者 |
| `test/config-check.mjs` | **新增** 11 项 | 端口/DPI 规范化、告警、真实监听端口 |
| `test/security-check.mjs` | **新增** 24 项 | DPAPI 往返、迁移成功/失败、导出拦截、撤销、跨进程锁/恢复/PID 复用/损坏锁 |
| `reports/security-and-lock-report.md` | **新增** | 污染面取证、修复证据、残留风险 |

**验证**

| 命令 / 场景 | 结果 |
|---|---|
| `test/config-check.mjs` | **11/11**（7899/250 保留；80→7860、10→300 + 警告；真实端口监听） |
| `test/security-check.mjs` | **24/24**（DPAPI 文件无明文；迁移成功导出无泄漏；失败导出被拦截；锁持有/拒绝/恢复/PID 复用） |
| 真实库迁移 | panel.json 已无 apiKey；DPAPI 可读；导出 ZIP 内密钥字节与 `apiKey` 字样均为 false |
| 真实写锁 | `.hkb-writer.lock` 存在（pid/host/kb_id）；第二个面板进程被拒绝并显示持有者 |
| 备份处置 | 阶段一备份中明文已脱敏，manifest SHA 更新，`SECURITY-NOTE.md` 记录 |
| 全量回归 | 十五套 **267 项模拟 + 1 真实通过**；语法 0 错误 |

**期间失败（累计 5 次 → L4）**：迁移失败分支被「自动选择本地模型」的保存覆盖，导致旧明文被静默清除——测试捕获后改为「非密钥保存不得清除 legacy/error 状态」。另修正 job-check 取消测试的时序抖动（夹具问题）。

**残留风险**：明文曾存在于工作区，建议轮换 DeepSeek 密钥；DPAPI 为当前用户范围；非 Windows 平台不落盘密钥；直接调用 lib 的脚本不取锁。

---

## 阶段七：全量回归、压力、迁移与故障注入 — 完成

**新增证据套件**

| 文件 | 覆盖 |
|---|---|
| `test/stress-check.mjs` | 12 章任务、并发拒绝、幂等重跑、卡片指纹、任务文件/堆增长 |
| `test/migration-no-ollama-check.mjs` | 导出→无 Ollama 恢复→全文降级→旧索引诚实标注→兼容运行时复用 |
| `test/fault-check.mjs` | 子进程被杀、`interrupted` 恢复、剩余配额续跑、卡片已写/状态丢失的指纹幂等 |
| `test/real-model-check.mjs` | 真实云端模型学习 1 章 + 带引用回答（密钥来自 DPAPI） |

**本阶段修出的缺陷**

1. `resumeAutoLearn` 用原始 `count` 续跑：崩溃后 1/5 已完成会再学 5 章 → 多学一章。改为 `total − done − failed`，配额为 0 时直接完成；
2. `already_learned`（指纹命中）不推进章节状态：卡片已写但状态丢失时会无限重试。改为命中后 `pending→reading→analyzed` 并持久化。

**验证**

| 套件 | 结果 |
|---|---|
| 全量 19 套 | **313 项模拟/确定性断言 + 1 真实嵌入 + 7 真实模型调用，全部通过**；语法 0 错误 |
| STRESS | 13/13：done=12、卡片 12、任务文件 8.4 KB、堆 +5 MB |
| MIGRATION | 14/14：kb_id 稳定；无模型全文可用；`runtime_missing_but_index_present`；同指纹 `index_ready` |
| FAULT | 12/12：杀进程后恢复、不重复卡、状态推进 |
| REAL-MODEL | 7/7：真实 `deepseek-flash` 学习 + 带 `[E]` 引用回答 |

**报告**：`reports/special-fix-test-report.md`、`reports/migration-no-ollama-report.md`。

**未执行（如实）**：DSH 账号 `ctx.llm` 路由（独立进程无 humanities 预设上下文）→ NOT RUN；100+ 章/多小时压测；真实扫描 PDF 的整章 OCR；第二台真实设备迁移。

---

## 阶段八：交付物与逐项验收 — 完成

**新增/更新**

| 文件 | 内容 |
|---|---|
| `reports/special-fix-acceptance.md` | FIX-001–011 逐项证据表、§8 交付物、场景 A–E、§8.2 判定 |
| `reports/special-fix-test-report.md` | 21 套测试矩阵、压力/故障/真实模型、真实 OCR dpi 证据 |
| `docs/MIGRATION-AND-ROLLBACK.md` | schema/配置/凭据/锁迁移与整体回滚步骤 |
| `test/index-parity-check.mjs` | **新增** SQLite 与 JSON 后端 8 项等效检查 |
| `test/import-check.mjs` | **新增** 58 个模块导入检查 |
| `README.md` | §8.1 按当前实现重写；新增 §8.2 配置/运维入口 |

**E2E 身份（场景 A）**

- 面板 `/api/import?mode=merge` 写入迁移包 → 重建索引 → `hkb_ask` 读到同一卡；
- `hkb_ask.kb_id = kb_af13d914884c`，与面板 `/api/health`、`/api/card`、`/api/library` 一致；
- 测试数据已通过面板 purge + `trash/empty` 清除，库恢复 0 书/0 卡。

**判定**：P0 全部 PASS；P1 全部实现；受限项（DSH 工具入口自动学习、真实第二台设备、真实 Reranker、真实整章 OCR、真实断网）明确 NOT RUN，不冒充通过。详见验收表。

---

## 后续阶段

- 阶段三：`hkb_auto_learn` 后台任务/超时/恢复（FIX-002/003）— 完成
- 阶段四：嵌入模型探测与向量 profile（FIX-004/005）— 完成；sidecar 未实现
- 阶段五：检索融合与基准集（FIX-006/007）— 完成；真实 Reranker 未安装
- 阶段六：`panelPort` / `ocr.unlockDpi` / API Key / 多进程锁（FIX-008/009/010/011）— 完成
- 阶段七：全量回归、压力、迁移、故障注入 — 完成（DSH 路由 NOT RUN）
- 阶段八：交付物与逐项验收 — 完成；专项修复判定完成（受限项已列明）
