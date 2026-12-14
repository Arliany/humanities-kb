# 迁移、Schema 变更与回滚说明

> 适用于 humanities-kb 专项修复（2026-11-26）。所有迁移都向前兼容，并在失败时保留原始数据。

---

## 1. 索引 schema

| 变更 | 触发方式 | 兼容性 |
|---|---|---|
| `embeddings.profile_fingerprint` 列 | `openIndex` 打开旧库时执行 `ALTER TABLE embeddings ADD COLUMN profile_fingerprint TEXT` | 旧行该列为 NULL，`vectorSearch` 只比较当前指纹，NULL 行不参与查询 |
| embeddings v1 → v2 表 | 旧版本缺少按 chunk 向量所需列时，`DROP TABLE embeddings` 并重建 | 只丢派生向量；卡片/章节/主张不受影响，重新嵌入即可 |

**回滚**：索引是派生数据。停止写入后删除 `<知识库>/indexes/hkb.sqlite`（及 `-wal`/`-shm`），重新打开即按 Markdown/JSON 权威数据重建。不要删除 `knowledge/`、`sources/`、`metadata/`。

---

## 2. 嵌入模型 profile

- 文件：`<知识库>/config/embedding-profile.json`（schema v2）。
- 内容：provider/model、实际 tag、digest、维度、能力、探测时间、chunking 参数、索引指纹。
- 写入：面板 `POST /api/embedding/probe` 或首次嵌入时 `ensureProfile`。
- 换模型/维度/分块 → 新指纹；旧向量保留但不参与查询，状态报 `profile_state=stale`。

**回滚模型**：换回原模型后重新探测；同指纹索引可直接复用。删除 profile 文件只会让下次探测重建，不删除向量。

---

## 3. 配置迁移

| 字段 | 默认 | 非法值行为 |
|---|---|---|
| `panelPort` | 7860 | 回落 7860，`normalizeConfig().warnings` 记录 |
| `ocr.unlockDpi` | 300 | 回落 300，同上 |
| `retrieval.fusion` / `weights` | weighted / 0.6·0.4 | 未知模式回落 weighted |
| `rerank.enabled` | false | 未配置时不调用，返回「未启用」 |

**回滚**：字段都可缺省；删除对应配置即回到默认。配置不写回知识库数据文件。

---

## 4. API Key（Windows DPAPI）

**迁移（自动）**：面板加载时若 `config/panel.json` 含明文 `cloud.apiKey`：

1. 用 PowerShell DPAPI（`Protect`，CurrentUser）加密；
2. 写入 `%APPDATA%\humanities-kb\credentials\<root哈希>-cloud.bin`；
3. 重写 `panel.json` 为 `has_key/key_ref`，删除明文；
4. 失败时不删除旧值，标记 `legacy_plain_key`，导出被拦截并提示重存。

**回滚/撤销**：

```text
POST /api/credentials/revoke     # 删除凭据文件并清 has_key
```

或手动删除 `%APPDATA%\humanities-kb\credentials\<root哈希>-cloud.bin`，在面板重新填写。

**注意**：DPAPI 绑定当前 Windows 用户；换用户/换机需重填。不要尝试把凭据文件拷进知识库。

---

## 5. 跨进程写锁

- 文件：`<知识库>/.hkb-writer.lock`，JSON `{pid,host,process_started_at,acquired_at,heartbeat_at,kb_id,token}`。
- 获取：`fs.open(..., 'wx')` 原子创建；同进程重入；第二进程拒绝并返回 holder。
- 恢复：同主机且 pid 已不存在 → 自动删除残留锁并记录旧持有者；异主机、PID 复用（启动时间不匹配）、锁文件损坏 → 拒绝，需人工确认。

**人工恢复步骤**：

1. 确认没有该库的 Node/DSH 面板进程在运行（`Get-Process node`、检查端口）；
2. 核对 `.hkb-writer.lock` 的 pid/host；
3. 确认无进程后删除该文件；
4. 重新加载插件。

不要在进程仍在运行时删除锁文件。

---

## 6. 整体回滚到修复前

1. 关闭插件（`plugin_manager set_bundle enabled=false`）或停止面板；
2. 备份当前库（导出或整目录复制）；
3. 用 `backups/special-fix-20261126-171604/` 中的 KB 与插件副本覆盖（该备份的 `panel.json` 已脱敏，不含明文密钥；manifest 已更新）；
4. 删除 `<知识库>/.hkb-writer.lock`（若备份带入）与 `<知识库>/indexes/*`，让索引重建；
5. 重新加载插件，重新探测嵌入模型并重填云端密钥。

**回滚不会丢失权威数据**：卡片、章节、主张、图式、谱系、审批与回收站都在 `knowledge/`、`sources/`、`config/`、`.trash/` 中；索引与向量是派生数据。

---

## 7. Phase 1 Follow-up v2.0：页状态、OCR 任务与来源版本（2026-11-27）

本节是新增内容，**不改动**上面 §1—§6 的既有迁移；下面每个新数据都有缺省值，旧库不需要重导入。

### 7.1 页状态（权威数据，新增目录）

| 文件 | 内容 | 缺省行为 |
|---|---|---|
| `sources/<book_id>/page-state/classification.jsonl` | 每页当前五维状态（追加式，后写覆盖） | 文件不存在 = 所有页 unknown/
ot_required |
| `sources/<book_id>/page-state/audit.jsonl` | 分类/确认/恢复/移除事件（追加式） | 不存在则无历史 |
| `sources/<book_id>/page-state/meta.json` | schema_version 与分类版本号 | 不存在按 0 处理 |

- 记录字段：`schema_version`、`page_id`（`<book_id>:<物理页码>`）、`content_classification`、`ocr_status`、`source_sync_status`、`learning_status`、`index_status`、`source_version`、`text_hash`、`classification_reason/source/confidence`、`updated_at` 等。
- 非法值会被规范化到安全默认值（`normalizePageState`）；迁移前请先跑 `scripts/12-noise-migration-preview.mjs` 的只读预览。
- **不要**把历史 `unparsable` / `skipped` / `<200 字` 批量写成 `noise_confirmed`：确认需要强证据或用户操作。

### 7.2 OCR 任务（运行态，可重建）

| 路径 | 内容 | 删除影响 |
|---|---|---|
| `learning-state/ocr-jobs/<ocr_job_id>.json` | 任务记录（状态、快照、计数、游标、问题清单） | 丢任务进度，不丢已 OCR 的页工件 |
| `learning-state/ocr-jobs/<ocr_job_id>.manifest.jsonl` | 页级尝试记录（后写覆盖当前状态） | 丢“哪些页做过”的进度 |
| `learning-state/ocr-jobs/active.json` | 单活动任务守卫 | 会让重复任务守卫失效一次 |
| `reports/ocr/ocr-all-<ocr_job_id>.md` | 覆盖报告（账本等式 + 明细） | 可重新生成 |

### 7.3 章节来源版本

- `chapter-map.json` 新增：`chapter.source_version`（正文 SHA-256）、`chapter.source_updated_at`、`chapter.page_text_map`（页 → 正文字符区间）。
- 旧库缺这些字段时：版本校验回退为“对当前正文重算 SHA-256”（旧数据无需迁移即受保护）；没有 `page_text_map` 时派生学习视图声明不安全并保留原文。

### 7.4 派生视图缓存

- `learning-state/derived/<book_id>/<chapter_id>.json`：带 `source_hash` 与 `classification_version`；分类或正文变化会自动重建。可随时删除。

### 7.5 回滚

1. 停止学习任务与 OCR 任务（面板按钮）。
2. 回滚代码到改动前版本：旧代码忽略上述新目录与字段，不会报错。
3. 需要彻底恢复旧行为时：删除 `learning-state/ocr-jobs/`、`learning-state/derived/`（纯运行态）。
4. `sources/<book>/page-state/` **不要轻易删除**：它保存用户的噪音分类决定；删除前先导出。
5. 原始 PDF、OCR 工件、章节正文、知识卡在本次改动中从未被删除或覆盖。

> 本次交付的验收脚本全部在临时知识库执行；用户的正式知识库未被写入。

---

## 8. Phase 1 Follow-up v2.1：锁管理器、派发状态与运行态恢复（2026-11-28）

本节是新增内容，**不改动** §1—§7 的既有迁移。**没有任何权威文件 schema 变更**。

### 8.1 新增的诊断文件（可忽略、可删除）

| 路径 | 内容 | 缺省 / 删除影响 |
|---|---|---|
| `learning-state/dispatch/<job_id>.json` | 派发状态快照：`dispatch_health`、`waiting_reason`、等待 owner/时长、`claim_*` 计数、`workers_*`、`eligible_chapters`、进度 | 旧版本完全不读这个文件；删除只丢「历史任务的等待说明」，不影响任务与数据 |

- 写入方式：`writeAtomic` + 2 s 节流；只由 runner 写，面板只读。
- **不会**写入 Prompt、章节正文、模型回复或密钥；`waiting_resource_key` 已脱敏为 `标签:文件名#短哈希`。
- 旧 Job / OCR Job / 页状态文件**不需要迁移**：新字段都是派生值或在上面这个独立文件里。

### 8.2 运行接口收紧（代码层，不是数据迁移）

| 变更 | 影响 | 处理 |
|---|---|---|
| `claimNextChapter()` 返回码：`no_work` → `no_eligible_work` / `waiting_for_lease` / `waiting_for_lock` / `retryable_error` / `stopped` | 仅影响直接调用该函数的外部代码 | 按新码分支；`lib/` 内无生产调用点依赖旧码 |
| `withFileLock(key, fn, opts)` 新增 `signal` / `timeoutMs` / `owner` / `label` / `reentrancy` | 两参数调用完全兼容 | 无需修改既有调用 |
| 新增 `LockError`（`LOCK_WAIT_TIMEOUT` / `LOCK_WAIT_ABORTED` / `LOCK_REENTRANT`） | 捕获「任意错误」的旧代码仍可用 | 建议按 `error.code` 分支 |
| `readJson()` 抛 `JsonFileError`（带 `file/line/column`） | 仍是抛出，不是返回空 | 既有 `.catch(() => undefined)` 行为不变 |
| `emptyTrash(root, confirm, { busy })` | 第三参数可选 | 面板已传；脚本调用保持两参数即旧行为 |
| `withChapterSourceLocks()` 支持第四参数 `{ owner, signal }` | 可选 | 旧三参数调用不变 |

### 8.3 运行态恢复（宿主重启 / 崩溃后）

推荐顺序（与 §5 的写锁恢复配合）：

1. 确认没有第二进程在写该库（`GET /api/health`；`.hkb-writer.lock` 的 pid/host/启动时间）。
2. 打开面板/插件：`recoverJobs()` 把心跳过期的 `running` 任务标 `interrupted` + `needs_recovery`；`recoverOcrJobs()` 同理处理 OCR 任务（`paused` 不视为过期）。
3. 读 `learning-state/outbox/` 与 commit marker：staged 结果会被提交，**不会再调一次模型**。
4. 过期 `leased` 租约可回收；`staged` 租约**永不回收**；旧 token 的迟到结果会被 fencing 拒绝。
5. OCR 从最后一个完整 manifest 检查点继续；撕裂尾行被隔离，不会让整份 manifest 不可读。
6. 只有在 pid 已死、租约/心跳过期、outbox 对账完成后，才允许处理残留的 `.hkb-writer.lock`。

### 8.4 回滚到 v2.0 代码

1. 先停止新任务，让在跑任务到达暂停/中断检查点（面板「暂停/停止」或等当前章结束）。
2. 确认无写进程，记录 `.hkb-writer.lock` 的持有者。
3. 用 `backups/lock-contention-20261128-093950/` 覆盖 `lib/`、`panel/`、`test/`、`docs/`、`index.js`、`package.json`（该备份不含任何密钥）。
4. 可选：删除 `learning-state/dispatch/`（纯诊断，旧代码不读）。
5. 重新加载插件。索引如异常再删 `indexes/hkb.sqlite*` 让它从权威数据重建。

**回滚不会丢数据**：卡片、章节正文、OCR 工件、页状态、租约、outbox、知识库配置都在原处；本次没有删除或改写任何权威字段。

### 8.5 回滚后需要注意

- 旧的 `withFileLock` 没有超时/取消/重入检测，且 `claim` 指标恒为 0：回滚后无法从面板区分「没活」与「被挡住」。
- 旧的 `claimNextChapter` 只返回 `no_work`：回滚后任何依赖新返回码的外部脚本需要同步回退。
- 旧的 `storeChapterText` 会在章节锁内做 Embedding：回滚后 OCR 与学习在同一章节上的等待会重新变长。
