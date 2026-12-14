# 嵌入模型与向量索引身份报告

> 对应任务书 §4 与 §8.5；时间 2026-11-26 17:30（Asia/Shanghai）。
> 本报告区分 **模拟（mock Ollama）** 与 **真实（本机 bge-m3）** 证据。

---

## 1. 结论

- 插件现在能明确回答「当前索引由哪个嵌入模型、什么 tag/digest、多少维、覆盖多少 chunk」；
- 指定模型不可用 / 未安装 / 能力不符 / 请求失败 / 维度不符 / 空向量或非有限值，分别返回独立状态，**不会**再把「机器上有任意模型」当成可用；
- 每条向量带 `profile_fingerprint`，查询只与同指纹向量比较；换模型/维度/分块会得到新指纹，旧向量报告为不同代际，不混查；
- 迁移包携带 `config/embedding-profile.json`；无 Ollama 的目标设备全文检索可用，语义检索如实报不可用；
- **向量 sidecar 导出未实现**（任务书 §4.5.2 为“如实现”）：迁移包只带 profile，不携带向量数据；详见 §5 的策略声明。

---

## 2. 真实模型探测（REAL）

| 项 | 值 |
|---|---|
| 端点 | `http://127.0.0.1:11434` |
| 配置模型 | `bge-m3` |
| 实际 tag | `bge-m3:latest` |
| digest | `7907646426070047a77226ac3e684fbbe8410524f7b4a474d02837e43f2146bab` |
| 实际维度 | **1024** |
| 探测方式 | `/api/tags` → `/api/show` → 真实 `/api/embed`（固定测试文本） |
| 结果 | `ready` |
| 证据 | `node test/embedding-check.mjs` 末尾 `PASS [REAL] real Ollama bge-m3 returns a 1024-dim vector` |

**真实 DSH 账号模型**：本阶段不涉及（阶段三已用 fake chat 验证任务链；真实 DSH 模型长任务列入阶段七）。

---

## 3. 状态矩阵（模拟测试，31/31 通过）

| 场景 | 期望状态 | 实际 |
|---|---|---|
| 指定模型已安装、真实向量 1024/8 维 | `ready` | PASS |
| 只安装聊天模型 | `model_missing` | PASS |
| 模型存在但能力为 completion | `capability_unverified` | PASS |
| `/api/embed` HTTP 500 | `probe_failed` | PASS |
| 空向量 | `probe_failed` | PASS |
| 含 null/NaN 的向量 | `probe_failed` | PASS |
| 维度不符（期望 8，返回 3） | `dimension_mismatch` | PASS |
| 返回模型与请求不一致 | `capability_unverified` | PASS |
| Ollama 不可连接 | `runtime_unavailable` | PASS |
| 索引存在但当前模型不可用 | `runtime_missing_but_index_present` + `fulltext_only` | PASS |
| 向量覆盖 50% | `index_partial` | PASS |
| 覆盖 100% | `index_ready` + `semantic` | PASS |
| 换模型/维度后旧向量 | `profile_state=stale`，旧指纹向量不参与查询 | PASS |

---

## 4. 向量身份与覆盖率

| 项 | 实现 |
|---|---|
| profile 文件 | `config/embedding-profile.json`，schema v2 |
| fingerprint 输入 | provider / model / dim / chunkChars / chunkOverlap / chunker 版本 / normalization / schema |
| 向量行 | `embeddings.profile_fingerprint`（SQLite 自动 `ALTER TABLE` 迁移旧库） |
| 查询过滤 | `vectorSearch(..., fingerprint)`：只比较同指纹行；无指纹的旧行计入 `legacy`，不参与当前查询 |
| 统计 | `index.embeddingStats()` → 总行数、chunk 数、按模型、按指纹、legacy 行数 |
| 覆盖率 | 当前指纹向量数 / chunk 总数 |
| 100 chunk 批量 | `embedOwner` 写 100 行全部带指纹（模拟验证） |

**真实库现状**：库已被用户重置为 0 书/0 卡，当前 `model=ready`、`index=missing`、`retrieval=fulltext_only`；执行 `/api/embedding/probe` 后写入 profile（model `bge-m3`、dim 1024、fingerprint `72d8b9718e25ce6e…`）。

---

## 5. 迁移策略（任务书 §4.5）

| 情况 | 行为 | 验证 |
|---|---|---|
| A. 目标设备有相同模型+兼容 digest | 读取迁移包内 profile，真探测；指纹一致可复用向量；不一致则重建 | 状态机已实现；真实跨设备测试列入阶段七 |
| B. 目标设备无 Ollama/模型 | 书、卡、关系、主张、学习记录全可用；自动降级全文检索；面板/状态显示 `runtime_missing_but_index_present` 与历史模型身份 | 模拟 `runtime_unavailable + vectors` 通过；真实无 Ollama 环境待阶段七 |
| C. 不同模型或 digest | 不混查：查询只用当前指纹；旧向量报告 legacy/stale；提示安装原模型或重建新代索引 | 指纹隔离测试通过 |

**迁移包内容**：默认轻量包包含权威 `embedding-profile.json`（随 `config/` 一起导出），**不包含**向量数据；`indexes/` 仍是派生数据。已实测：导出 ZIP 中存在 `config/embedding-profile.json`（model bge-m3 / dim 1024）。

**向量 sidecar**：**未实现**。若未来实现，需在 manifest 记录指纹、维度、chunk 映射、条数与 SHA-256，并在导入时验证；当前明确不宣称支持。

**模型权重**：不进入知识库 ZIP（体积/许可/来源问题），继续由用户在目标设备自行安装。

---

## 6. 复现命令

```bash
node test/embedding-check.mjs          # 模拟 31 项 + 真实 Ollama 1 项（可用时）
POST /api/embedding/probe               # 面板：强制重探并写 profile
curl http://127.0.0.1:7860/api/status   # embedding 状态块
```
