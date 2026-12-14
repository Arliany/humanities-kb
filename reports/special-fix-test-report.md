# 全量回归、压力与故障注入报告

> 对应任务书 §7 与 §8.2/§8.6；时间 2026-11-26 17:48（Asia/Shanghai）。
> 环境：Windows / Node（DSH runtime）/ 本机 Ollama bge-m3 / 云端 deepseek-flash（真实调用 1 次学习 + 1 次回答）。

---

## 1. 全量回归（19 套）

| 套件 | 结果 | 说明 |
|---|---|---|
| CONFIG | **11/11** | 端口/DPI 规范化与真实监听 |
| SECURITY | **24/24** | DPAPI、迁移成功/失败、导出拦截、撤销、跨进程锁 |
| STRESS | **13/13** | 12 章任务、并发拒绝、幂等重跑、资源 |
| MIGRATION-NO-OLLAMA | **14/14** | 导出→无 Ollama 恢复→索引复用 |
| FAULT | **12/12** | 进程被杀后的恢复与指纹幂等 |
| REAL-MODEL | **7/7** | 真实云端学习 + 带引用回答 |
| EMBEDDING | **31/31 + 1 真实** | 探测状态机、向量校验、指纹隔离 |
| HYBRID | **9/9** | 权重/模式/provenance/降级 |
| BENCH | **5/5** | 真实 bge-m3 检索基线对照 |
| ROOT | **15/15** | 根目录解析与绑定 |
| JOB | **24/24** | 后台任务/超时/取消/恢复 |
| MODEL-TIMEOUT | **7/7** | 模型截止与中断 |
| SMOKE | **35** | 基础工具面 |
| SELF-CHECK | **16/16** | 自检/修复 |
| CHAIN | **14/14** | 导入→学习→回答链路 |
| MODELS | **18/18** | 模型选择 |
| ASK | **14/14** | 证据回答与引用 |
| OCR-UNLOCK | **8/8** | 章节 OCR 解锁（模拟管线） |
| PURGE | **36/36** | 清空/删除/回收站 |
| INDEX-PARITY | **8/8** | SQLite 与 JSON 后端结果一致 |
| IMPORT | **58 模块 / 0 失败** | 关键模块导入检查（非断言计数） |

合计 **321 项模拟/确定性断言 + 1 项真实嵌入 + 7 项真实模型调用**；另有 58 个模块导入检查、1 次真实 OCR 的 `unlockDpi` 工件检查。语法 0 错误。

### 真实 OCR dpi 工件（人工证据，非自动套件）

用真实扫描 PDF（《倦怠社会》第一章第 1 页）执行 `unlockChapter`，`ocr.unlockDpi: 250`：

```
RESOLVED_DPI=250 ARTIFACT_DPI=250 CHARS=56 STATUS=low_quality
```

说明 `ocr.unlockDpi` 真的传到了渲染/OCR 工件，而不是恒回退 300。该页字符少（56）被标 `low_quality`，属于内容判断，不影响 dpi 证据。

---

## 2. 压力（12 章任务）

| 指标 | 实测 |
|---|---|
| 任务结果 | `completed`，done=12，failed=0，skipped=0 |
| 卡片 | 12 张，fingerprint 全不同 |
| 章节状态 | 12/12 `analyzed` |
| 并发提交 | 第二次提交被拒，返回既有 job_id |
| 再次学习已完成章节 | `already_learned`，卡片数不变（12） |
| 对已完成队列再跑 | `completed`，done=0，无新卡 |
| 任务文件 | 8,369 bytes（有界） |
| 堆增长 | 5 MB（阈值 300 MB 内） |
| active 标记 | 结束后释放 |

未做：100+ 章、多小时连续跑、低内存机器。当前证据只覆盖 12 章与单进程。

---

## 3. 故障注入

| 场景 | 结果 |
|---|---|
| 子进程学习到第 1 章后被 `kill` | 重启后 `recoverJobs` → `interrupted`，`done=1` 保留 |
| 恢复任务 | `resumeAutoLearn` 按**剩余配额**续跑（5 总 − 1 已完成 = 4），未多学第 6 章 |
| 恢复完成 | `completed`，5 章 analyzed，卡片 5 张无重复 |
| 卡片已写入但章节状态丢失 | 指纹命中 `already_learned`，章节推进为 `analyzed`，卡片仍 5 张 |
| 合成中断任务续跑 | 同上，无重复卡 |

**本阶段修出的真实缺陷**：
1. `resumeAutoLearn` 原先用原始 `count` 续跑，崩溃后会把「剩余 4 章」当成「再学 5 章」→ 多学一章；改为 `total − done − failed`；
2. `already_learned` 原先不推进章节状态，卡在 pending 会无限重试；改为指纹命中后推进到 `analyzed`。

---

## 4. 真实模型（REAL）

| 项 | 值 |
|---|---|
| 提供方 | 云端 OpenAI 兼容（`deepseek-flash`，`https://api.deepseek.com`） |
| 密钥来源 | Windows DPAPI 凭据存储（阶段六迁移后的真实密钥） |
| 学习 | 1 章完成，卡片 1 张，`model:openai:deepseek-flash` 标签，evidence/confidence 完整 |
| 回答 | 生成带 `[E2][E3]` 引用的答案，引用来自检索证据 |
| 结论 | 云端真实调用链路可用 |

**DSH 账号路由（`ctx.llm`）：NOT RUN**——独立进程没有 humanities 预设工具上下文；没有用云端调用冒充。阶段八若可在预设会话中运行，应补一次真实 `hkb_auto_learn`/`hkb_ask` 工具级验证。

---

## 5. 边界与未执行

- 未做 100+ 章、并发多进程学习（锁已覆盖，未做长时压测）；
- 未做真实扫描 PDF 的章节 OCR 全流程（阶段一已有单页 OCR 真实证据；unlock 管线为模拟）；
- 未在低配/无 GPU 机器上测 1024 维批量嵌入的吞吐；
- DSH 账号路由未执行（原因见上）；
- 真实 Reranker 未安装（阶段五已声明）。

---

## 6. 复现

```bash
node test/stress-check.mjs
node test/migration-no-ollama-check.mjs
node test/fault-check.mjs
node test/real-model-check.mjs
# 以及本报告第 1 节的全部套件
```
