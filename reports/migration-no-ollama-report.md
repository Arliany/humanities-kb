# 无 Ollama 迁移与索引复用报告

> 对应任务书 §4.5 与 §7 场景 C；时间 2026-11-26 17:47。
> 证据套件：`node test/migration-no-ollama-check.mjs`（**14/14**）。

---

## 1. 场景与结果

| 场景 | 操作 | 结果 |
|---|---|---|
| 导出 | 源库 1 本书/1 章/1 卡/1 主张 + profile + 向量 → `knowledge_only` 包 | 13 个文件，校验通过 |
| 恢复到无 Ollama 设备 | 新根目录，embedding 指向不可达端口，`mode: new` | 恢复成功；kb_id 稳定；卡片与主张完整 |
| 身份 | 读取包内 `config/embedding-profile.json` | 模型 `bge-m3`、tag `bge-m3:latest`、digest `sha256:mock`、1024 维 |
| 运行探测 | 真实探测不可达端口 | `runtime_unavailable` |
| 检索 | `hkb_ask`（无向量） | 全文证据 2 条，`vector.available=false`，正常回答 |
| 文件夹式迁移 | 复制派生索引（含旧向量）到目标 | 状态 `runtime_missing_but_index_present`，`retrieval=fulltext_only`，不谎报语义可用 |
| 兼容运行时出现 | 启动 mock bge-m3（同 tag/digest/维度） | 探测 `ready`；同指纹 → `index_ready`、`retrieval=semantic`；语义证据返回 |

---

## 2. 关键机制

- **稳定身份**：迁移包携带原 `kb.json`，恢复后 `kb_id` 不变；面板/工具/检索共享同一身份。
- **profile 随包**：`config/embedding-profile.json` 在 `config/` 段导出，目标端可判断「历史索引由哪个模型生成」。
- **不混查**：查询只和当前指纹向量比较；旧库/旧模型向量只报告为 legacy，不加进结果。
- **诚实降级**：无模型时全文可用、语义不可用；有旧向量也不假装可查。
- **可复用**：同 fingerprint 时直接复用迁移索引，不重复嵌入。

---

## 3. 边界

- 本测试用 mock Ollama 模拟「兼容运行时」；真实 bge-m3 跨设备复用未在第二台机器执行（本机只有一台 Windows）。
- 迁移包不携带向量；文件夹式复制才带索引。两条路径都已覆盖。
- 模型权重不随包携带，目标端需自行安装。
