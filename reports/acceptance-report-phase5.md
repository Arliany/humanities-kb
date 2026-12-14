# 阶段五验收报告：元学习策略治理（提案 · 沙盒 · 审批 · 发布 · 回滚）

> 环境：Windows / DSH profile `desktop` / 知识库 `humanities-kb-p2`
> 判定：**通过**＝真实调用过且可核对；**受限**＝机制在但验证不充分；**未实现**＝本阶段没做

---

## 一、新增能力（工具 25 → 26）

`hkb_meta_learning`，15 个动作：

| 类别 | 动作 |
|---|---|
| 只读 | `status` / `observations` / `proposals` / `versions` / `audit` / `diff` |
| 只改提案 | `observe` / `propose` / `simulate` / `request_approval` / `reject` / `defer` |
| 改变生效状态 | `approve`（需确认串） / `release`（需已批准） / `rollback`（需可验证批准） |

---

## 二、规格测试 Q：未批准提案绝不改变生效策略 — **通过**

### 完整链路（全部实测）

| 步骤 | 结果 |
|---|---|
| 基线 | `1.0.0`，`source: approved-version`，批准人 `shipped-baseline`，`bootstrap: true`（出厂基线，审计单列） |
| 方法层观察 | `obs_ml_0c6523da652b`：概念卡「概念边界」在 24 字阈值下过短 → 返回 `active_strategy_changed: false` |
| 候选提案 | `mlp_e5587bfb2f54`，候选版本 `1.1.0-rc1`，哈希 `a45096b53c29`，diff：`cards.min_section_chars 24 → 30` |
| 沙盒回放 | 12 项：5 条不变式通过；边界探针 `section_chars_28` 从 **pass 翻成 fail**（24→30 生效）；元检查「改动可观测」通过 → `passed: true` |
| 请求审批 | 状态 `pending_user_approval`，返回确认串 `approve:mlp_e5587bfb2f54:a45096b53c29` 与三个用户操作入口 |
| **生效策略** | **仍是 1.0.0，`cards_min_section_chars = 24`** |

### 门控实测（逐条被拒）

| 尝试 | 结果 |
|---|---|
| 不带确认串批准 | ❌ `GRANT_REQUIRED`：「confirmation 必须逐字匹配「提案 ID + 候选哈希」；任何宽泛同意都不算批准」 |
| 跳过批准直接发布 | ❌ 「只有已批准的提案可以发布；当前状态 pending_user_approval」 |
| 提案改 `agent_md` | ❌ 「触及了本模块不允许修改的范围」，并列出允许域（cards/quality/schema/retrieval/epistemic）与禁止对象清单 |
| 回滚到不存在的 9.9.9 | ❌ `ITEM_NOT_FOUND` |

### 审计日志（6 条，append-only）

```
bootstrap → meta_observation → proposal_created → proposal_simulated
          → approval_requested → denied_or_failed(approve, GRANT_REQUIRED)
```

被拒绝的批准尝试也留痕——这是治理模块的必要条件，首版遗漏，已补。

---

## 三、策略已真正接入行为（不是摆设）

| 接入点 | 生效方式 |
|---|---|
| 知识卡校验 | 必填小节与最小长度取自生效策略 |
| 质量审查 | `verified_ratio_pass` 阈值取自策略 |
| 图式校验 | `min_why_chars` / `min_layers` 取自策略 |
| 混合检索 | fulltext / vector 权重取自策略 |

因此「发布一个已批准的策略」会**真实改变**模块接受什么、如何检索；沙盒里的探针翻转正是这一点的证据。

---

## 四、本阶段发现并修复的缺陷（6 个）

| # | 缺陷 | 现象 | 修法 |
|---|---|---|---|
| 1 | 基线被自己的哈希拒绝 | 版本文件带 `notes`，而哈希计算未排除它 | `canonicalStrategy` 排除易变字段（version/origin/notes/package_hash/released_from） |
| 2 | 加载器拿 sha256 与 JSON 字符串比较 | 永远不相等，每次回落内置基线 | 统一用 `strategyHash()`，加载器与存储层共用同一函数 |
| 3 | `strategyPaths().root` 未定义 | `observe` 直接抛 `ERR_INVALID_ARG_TYPE` | 补上 meta-learning 根路径 |
| 4 | diff 混入无关字段 | 显示 `base_version: null → "1.0.0"` | diff 时排除 provenance 字段 |
| 5 | 被拒绝的尝试不入审计 | 审批失败在日志里看不到 | 工具层统一 try/catch 记录 `denied_or_failed` |
| 6 | 重构后残留悬空代码块 | `dispatchMetaAction` 抽取时旧链未删 | 语法扫描拦下，重排为独立函数 |

---

## 五、已知限制

1. ~~发布与回滚的「成功路径」未经真机走通~~ → **已补验（2026-11-26）**：使用者明确批准后，`approve` 与 `release` 已真实执行，生效版本从 `1.0.0` 切到 `1.1.0`，`cards_min_section_chars` 由 24 变为 30。详见 §七。
2. **「批准后内容被改」的失效检查**已实现（approve 与 release 都会重算哈希比对），但仍未真机触发过。
3. **策略缓存**：每次读取都重新校验文件与批准记录（正确性优先，未做缓存）。
4. **回滚点**只记录被替换的版本号，不自动清理更早的快照。
5. **审计日志只增不改**，没有轮转与压缩；长期使用需要归档策略。
6. **scope 仅记录不生效**：提案可以声明 `scope: ["philosophy"]`，但当前生效策略是全局的，没有按学科分别生效。

---

## 六、产物位置

| 路径 | 内容 |
|---|---|
| `meta-learning/active-strategy.json` | 生效指针（版本 + 哈希） |
| `meta-learning/strategy-versions/1.0.0.json` | 出厂基线版本文件 |
| `meta-learning/approvals/` | 批准记录（当前仅 bootstrap） |
| `meta-learning/proposals/mlp_e5587bfb2f54.json` | 待批提案（含 diff、沙盒结果、审计） |
| `meta-learning/observations.jsonl` | 方法层观察 |
| `meta-learning/audit-log.jsonl` | 6 条审计记录 |
| `meta-learning/test-cases/regression.json` | 回归测试集 |

---

## 七、待办（若要真正走完一次发布）

> **2026-11-26 更新：本节待办已完成。**
> 使用者回复「阶段五提案通过」后执行：
> `approve`（确认串 `approve:mlp_e5587bfb2f54:a45096b53c29`，批准人记为「user（对话批准：阶段五提案通过）」）→ `release`。
>
> 结果：生效版本 `1.1.0`，`verified: true`，`source: approved-version`，`cards_min_section_chars = 30`。
>
> **发布过程中抓到并修复两个缺陷**：
> 1. **批准按版本号匹配导致发布会自检失败**：批准记录存的是候选版本 `1.1.0-rc1`，发布后版本叫 `1.1.0`，`findApproval` 按 `version` 相等去查，于是找不到自己的批准。改为**按哈希匹配**——`-rc` 后缀是记账不是内容，哈希相同即同一份策略。
> 2. **发布自检失败时没有恢复生效指针**：`release` 会先写 `active-strategy.json` 再自检，失败时只抛错，指针已指向未验证版本，靠加载器回落兜底。改为失败时**把指针写回旧版本**并记一条 `release_failed_rolled_back_pointer` 审计。
>
> 如需撤回：`hkb_meta_learning { action: "rollback", version: "1.0.0", reason: "…" }`。
