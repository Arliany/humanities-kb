# humanities-kb 专项修复 · 阶段一基线报告

> 生成时间：2026-11-26 17:20（Asia/Shanghai）
> 依据：任务书 §1；本报告只记录**当前源码真实运行结果**，不引用历史总结。
> 状态：阶段一完成，尚未修改任何产品代码。

---

## 0. 环境与备份

| 项 | 值 |
|---|---|
| 插件版本 | `humanities-kb 0.1.0`（`package.json`） |
| 工作区 | `C:\Users\lenovo\Documents\deepseek-harness\default-workspace` |
| Node | 24.21.0（DSH 内置运行时） |
| 知识库 | `humanities-kb-live`，kb_id `kb_af13d914884c`（刚按用户要求重置为 0 书/0 卡/0 向量） |
| 备份目录 | `backups/special-fix-20261126-171604/` |
| 备份内容 | `kb/humanities-kb-live`（361.09 MB，含回收站）+ `plugin/humanities-kb`（111 个源文件，排除 vendor/tmp/_*.mjs） |
| 清单 | `manifest.json`，13,740 条（路径 + SHA-256 + 字节数），manifest SHA-256 `34CFAB92F06E08BA4A7993D39F99CDA90AD42B0B5F9F47FF3487CC6093010BEB` |
| 恢复方式 | 停止面板 → 用备份目录覆盖回 `humanities-kb` 与 `humanities-kb-live` → 重载插件 |

**基线测试（修改前，全部可复跑）**

| 套件 | 结果 |
|---|---|
| `test/smoke.mjs` | PASS 35/35 |
| `test/self-check.mjs` | PASS 16/16 |
| `test/chain-check.mjs` | PASS 14/14 |
| `test/models-check.mjs` | PASS 18/18（模拟） |
| `test/ask-check.mjs` | PASS 14/14 |
| `test/ocr-unlock.mjs` | PASS 8/8 |
| `test/purge-check.mjs` | PASS 36/36 |
| 合计 | **141/141 通过**（均为静态/模拟；真实 Ollama 与真实 DSH 模型测试在后续阶段单独标注） |

---

## 1. 任务书 §1.1 十一条事实的源码核查

| # | 事实 | 当前实现（文件:行） | 结论 |
|---|---|---|---|
| 1 | 工具如何解析根目录 | `lib/tools/index.js:134 openBase` → `lib/core/paths.js:32 resolveRoot`：override → `HKB_ROOT` → 配置 `root`（非 `workspace`）→ 会话工作区/cwd + `humanities-kb` | 可解析，但**无 realpath/身份校验** |
| 2 | 面板如何确定根目录 | `index.js:102 startPanel`：配置非 `workspace` 用配置值，否则 `插件目录/../humanities-kb-live`；`panel/server.mjs:1484 authPath` 同样回退到 `ROOT_DIR/../humanities-kb-live` | **与工具侧不同解析器**，忽略 `HKB_ROOT` 与会话工作区 |
| 3 | `hkb_auto_learn` 注册超时 | `index.js:43 const TIMEOUTS` 无 `hkb_auto_learn` 条目 → 落到 `default: 120000` | **工具超时 120 秒**，与内部 300 秒无关 |
| 4 | 内部 `timeoutMs` 是否到达提供方 | `lib/learn/worker.js:149 callModel` 把 `{timeoutMs}` 作为第二参传给 `context.chat`；但 `providers.js:164 buildChat` 产出的函数是 `prompt => chatOllama(spec, prompt, spec)`（ollama/openai）与 `dshChat(...)`，**第二参被丢弃** | **300 秒未生效**；`dshChat`（providers.js:135）完全没有超时/取消 |
| 5 | 前台同步还是后台任务 | `lib/tools/index.js:2131` `await runAutoLearn(...)` 在工具调用内同步等待；面板 `JOB` 仅存进程内存 | **同步等待**，无 job_id、无持久化、无重启恢复 |
| 6 | Ollama 探测是否确认指定模型 | `lib/infra/ollama.js:19 probeOllama` 只请求 `/api/tags`，`capabilities` 缺失时默认当嵌入模型；不检查 `settings.model` | **任意模型存在即可能误报可用** |
| 7 | 向量建立/保存/删除/查询/重建 | 建立：`import.js:390`、`store.js:114`、`rebuild.js:73/106`；查询：`tools/index.js:788`、`ask.js:65`；删除：`index.deleteEmbeddings`（本轮补）；重建：`rebuildIndex(embed:true)` | 路径存在；**无 profile、无维度校验、无覆盖率状态** |
| 8 | 导出包是否带向量/模型标识 | `lib/export/pack.js:51 SECTIONS` 只含 config/catalog/sources/knowledge/learning-state/meta-learning/epistemic/reports | **不含 indexes、不含 embedding profile** |
| 9 | `panelPort` / `ocr.unlockDpi` 是否到运行位置 | `lib/core/config.js:64 normalizeConfig` 不保留这两个字段；`index.js:105` 读 `config.panelPort` 恒为 undefined → 7860；`lib/ocr/unlock.js:92` 读 `config.ocr.unlockDpi` 恒为 undefined → 300 | **配置写了也不生效** |
| 10 | API Key 是否明文落知识库 | `panel/server.mjs:54` `PANEL.data.cloud.apiKey`；`loadPanelConfig` 直接读 `stored.cloud.apiKey`；`/api/config` 保存到 `config/panel.json` | **明文写入可迁移目录**；导出 ZIP 会带上 `config/` |
| 11 | 多进程能否同时写同一库 | `lib/core/lock.js:17 const tails = new Map()`，注释明确「in-process only」 | **无跨进程锁**，两个进程可并发写 |

---

## 2. 缺陷追踪表

> 严重程度：P0 = 阻塞交付；P1 = 任务书明确要求且影响可信度；P2 = 一致性/体验问题。
> 「实际结果」均为本次在源码与运行环境中复核到的行为。

| 编号 | 问题描述 | 影响模块 | 调用链 | 复现方式 | 预期结果 | 实际结果 | 严重程度 | 修复计划 |
|---|---|---|---|---|---|---|---|---|
| FIX-001 | 工具与面板解析出不同知识库根目录 | `lib/core/paths.js`、`lib/tools/index.js`、`index.js`、`panel/server.mjs` | 工具 `openBase → resolveRoot`；面板 `startPanel`/`authPath` 各自回退 | 配置 `root: workspace` 且不设 `HKB_ROOT`，启动插件；工具写卡后面板读 | 两侧同一规范化路径与同一 `kb_id`；无法确定时明确报错，不新建空库 | 工具落 `<workspace>/humanities-kb`，面板落 `插件目录/../humanities-kb-live`；`HKB_ROOT` 只影响工具 | P0 | 新增统一解析服务（含 realpath/kb_id/绑定校验）；面板启动复用；加 `test/root-check.mjs` |
| FIX-002 | `hkb_auto_learn` 工具超时 120 秒，内部 300 秒未传递 | `index.js:43`、`lib/tools/index.js:2131`、`lib/learn/worker.js:149`、`lib/learn/providers.js:164` | 工具注册超时 → `runAutoLearn` → `learnChapter` → `callModel` → `chat(prompt, {timeoutMs})` → 提供方忽略第二参 | 对长章执行 `hkb_auto_learn` | 工具超时只覆盖提交（后台任务），或同步超时覆盖最坏情况；模型请求有硬超时与取消 | 120 秒先于内部 300 秒触发；Ollama/OpenAI 用 `spec.timeoutMs`（常为空）→ 300000 默认；DSH 流无超时无取消 | P0 | 超时白名单 + 后台任务化（阶段三） |
| FIX-003 | 自动学习无后台任务、无持久化状态、无恢复 | `lib/learn/worker.js`、`panel/server.mjs` `JOB`、`lib/learning/state.js` | 工具同步 `await`；面板内存 `JOB` | 提交多章学习后重启宿主 | 返回 job_id；状态写 `learning-state`；重启标记 `interrupted/needs_recovery` 并可续跑；单库单写任务 | 调用线程一直占用；重启后状态丢失；无 job_id/取消接口；并发提交只靠内存标志 | P0 | 任务记录 + 单写者 + 恢复扫描 + 取消（阶段三） |
| FIX-004 | 嵌入模型探测不验证指定模型与真实向量 | `lib/infra/ollama.js:19/43`、`lib/learn/providers.js` | `probeOllama` → `/api/tags`；`embedText` → `/api/embed` | 只安装聊天模型，或配置不存在的 `bge-m3`，执行 `hkb_status`/面板模型页 | 明确区分 `model_missing` / `probe_failed` / `dimension_mismatch` / `ready`；真实调用 `/api/embed` 校验维度与模型 | `capabilities` 缺失时把任意模型当嵌入模型；`embedText` 不校验维度/NaN/模型回显 | P0 | 能力探测重写 + 状态机（阶段四） |
| FIX-005 | 向量无 profile/manifest，导出不含模型身份 | `lib/export/pack.js:51`、`lib/search/vectors.js`、`lib/search/index.js` | 导出 `SECTIONS`；向量写入 `upsertEmbedding` | 导出后检查 ZIP；换模型后查看索引 | 记录 profile fingerprint、模型/tag/digest/维度/覆盖率；导出带 profile；无兼容模型时明确降级 | 包内无任何嵌入模型标识；数据库只存模型短名；无覆盖率/失败数 | P0 | embedding-profile + 索引 manifest + 迁移策略（阶段四） |
| FIX-006 | `hkb_ask` 与 `hkb_knowledge_search` 融合方式不一致 | `lib/knowledge/ask.js:58`、`lib/tools/index.js:2242 mergeHits` | ask：FTS 初始化 `score:1` 后直接加余弦；search：FTS 归一化 ×0.6 + 向量 ×0.4 | 同一问题分别走两个入口，比较排序 | 共享同一融合实现；权重配置化且真实影响排序；返回 matched/原始分/融合分 | ask 的量纲混合（1 + 0.6~0.7）压过全文分；search 用 0.6/0.4 | P1 | 提取共享融合模块（RRF 或归一化加权），双入口接入 + 基准测试（阶段五） |
| FIX-007 | 无 Reranker 接口 | `lib/knowledge/ask.js`、`lib/tools/index.js` | 检索后直接返回 | 配置 reranker 不存在 | 可插拔接口；缺失/超时安全退回；显示「未启用」 | 无该概念 | P1 | 可选接口 + 安全退回 + 状态展示（阶段五，未配置则明确「未启用」） |
| FIX-008 | `panelPort` 配置无效 | `lib/core/config.js`、`index.js:105` | 配置 → normalizeConfig（丢弃）→ `startPanel` | bundle config 设 `panelPort: 7891`，启动后访问 7891 | 7891 生效；非法值有明确反馈 | 恒为 7860 | P1 | 加入 DEFAULT_CONFIG + 校验 + 测试（阶段六） |
| FIX-009 | `ocr.unlockDpi` 配置无效 | `lib/core/config.js`、`lib/ocr/unlock.js:92` | 配置 → normalizeConfig（丢弃）→ unlock | 设 `ocr.unlockDpi: 250`，OCR 后查工件 | 250 生效并记录 | 恒回退 300 | P1 | 加入 DEFAULT_CONFIG + 校验 + 测试（阶段六） |
| FIX-010 | 云端 API Key 明文存于知识库 | `panel/server.mjs:54/66/77`、`lib/export/pack.js` | 保存 → `config/panel.json` → 导出进 ZIP | 保存 key 后搜索库目录与导出 ZIP | 仅保存凭据引用；接口只回 `has_key`；导出不含密钥；旧明文可迁移或提示重填 | 明文出现在 `config/panel.json` 与导出包 | P0 | 凭据适配层（Windows DPAPI/凭据管理器优先）+ 迁移 + 导出过滤 + 泄漏测试（阶段六） |
| FIX-011 | 无跨进程写锁 | `lib/core/lock.js:17` | 面板/工具/CLI 各自打开同一根目录 | 两个 Node 进程同时 `hkb_note_save` | 单写者：第二个进程明确拒绝并给出持有者信息；异常退出可安全恢复 | 两个进程都可写，后写覆盖 | P0 | 跨进程独占锁 + stale 检查 + 测试（阶段六） |

---

## 3. 与任务书「交付基线」的差异说明

| 任务书描述 | 当前工作区实际 | 处理 |
|---|---|---|
| `humanities-kb 0.1.0` | 同 | — |
| 测试清单 7 个套件 | 实际存在 7 个：smoke / self-check / chain / models / ask / ocr-unlock / purge | 全部纳入回归 |
| 面板/删除/OCR 等历史能力 | 已有面板、侧栏、删除/回收站、OCR 解锁、多模型、`hkb_ask` 等 | 保留，不回退 |
| 知识库现状 | 用户已按上轮要求重置为 0 书 / 0 卡 / 0 向量；回收站保留 13,868+2 文件 | 阶段二只做只读/临时库测试，不破坏回收站 |
| 任务书未列文件 | `lib/maintenance/purge.js`、`lib/ocr/unlock.js`、`lib/knowledge/ask.js`、`client.js` 等为本轮新增 | 一并纳入安全检查（尤其 purge 的写路径与 ask 的检索） |

---

## 4. 阶段一结论

- 11 条事实全部在**当前源码**复核完毕，未使用历史总结替代；
- 缺陷表 11 条：**P0 7 条（FIX-001/002/003/004/005/010/011），P1 4 条（FIX-006/007/008/009）**；
- 基线测试 141/141 通过（静态/模拟），真实 Ollama、真实 DSH 模型、无 Ollama 迁移、多进程场景尚未执行，将在对应阶段执行并单独标注；
- 备份与校验值已记录，可回滚。

**下一步：阶段二——统一根目录解析。**
