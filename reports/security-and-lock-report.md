# 配置、密钥与多进程边界报告

> 对应任务书 §6 与 §8.7；时间 2026-11-26 17:40（Asia/Shanghai）。

---

## 1. 基线取证（修复前）

| 项 | 实测 |
|---|---|
| 明文密钥位置 | `humanities-kb-live/config/panel.json` 的 `cloud.apiKey`（长度 35，**已确认明文**） |
| 导出包 | 4 个历史 ZIP 均为 `no config/panel.json`（旧导出用正则把含密钥的文件整体剔除；但知识库目录本身仍明文） |
| 日志/文本文件 | `sk-…` / `Bearer …` 模式命中 **0** |
| 备份 | `backups/special-fix-20261126-171604/.../panel.json` 同样含明文（阶段一基线备份） |
| 多进程 | `lib/core/lock.js` 明确 in-process only；无跨进程写锁 |

---

## 2. 修复后（FIX-008 / 009 / 010 / 011）

### 2.1 `panelPort` 与 `ocr.unlockDpi`

| 项 | 结果 |
|---|---|
| 默认配置声明 | `DEFAULT_CONFIG.panelPort = 7860`、`ocr.unlockDpi = 300` |
| 规范化校验 | 端口 1024–65535、DPI 72–600；非法值回落并写入 `warnings`（含字段/值/原因） |
| 运行路径 | `index.startPanel` 使用 `config.panelPort`；`ocr/unlock.js` 使用 `resolveUnlockDpi(config, override)` |
| 证据 | `node test/config-check.mjs` **11/11**：端口 7899/250 保留；80→7860、10→300 且告警；真实面板在指定端口监听 |

### 2.2 API Key 移出知识库

| 项 | 实现 |
|---|---|
| 凭据存储 | Windows DPAPI（PowerShell `ProtectedData.Protect`，`CurrentUser`）→ `%APPDATA%\humanities-kb\credentials\<root哈希>-cloud.bin` |
| 知识库文件 | 只保留 `cloud.has_key / key_ref`；**不再写 apiKey** |
| 旧明文迁移 | 加载时尝试 `Protect`；成功→重写 panel.json 并清除明文；失败→保留旧值、标记 `legacy_plain_key`、状态接口报告错误，**不静默丢弃** |
| 接口 | `/api/models`、`/api/status` 只返回 `cloud_configured` / `has_key`；未返回密钥内容 |
| 撤销 | `POST /api/credentials/revoke` 删除凭据文件并清 `has_key` |
| 导出 | 结构化检查 `config/panel.json.cloud.apiKey`：非空直接 `EXPORT_FAILED`；不依赖正则 |
| 明文泄漏扫描 | 工作区复扫 **0 个** 含 `"apiKey": "<8+>"` 的文件 |
| 真实库迁移 | panel.json 已脱敏；DPAPI 加载成功；导出 ZIP 中搜索密钥字节 **false**、`apiKey` 字样 **false**；导出 panel.json 仅 `has_key/key_ref` |

**备份处置**：阶段一备份中的明文已在原位置脱敏（manifest 中该文件 SHA-256 同步更新），并写入 `SECURITY-NOTE.md`；密钥已迁入 DPAPI，不影响回滚后的可用性。

### 2.3 多进程写锁

- 新增 `lib/core/process-lock.js`：`.hkb-writer.lock` 原子独占创建，记录 pid/host/进程启动时间/kb_id/heartbeat/token。
- 宿主 `apply` 先取锁再启动面板；独立面板启动时自行取锁；宿主卸载/服务器关闭释放。
- 恢复规则：同主机且 pid 已不存在 → 自动恢复并记录旧持有者；其他主机、PID 复用（启动时间不匹配）、锁文件损坏 → **拒绝并提示人工处理**。
- 同进程重复获取 → reentrant；同进程文件锁继续保护多工具并发写。

**证据（`node test/security-check.mjs` 24/24）**

| 场景 | 结果 |
|---|---|
| DPAPI 写入/读取/删除 | PASS（凭据文件不含明文） |
| 旧明文迁移成功 | panel.json 无 key、凭据可读、导出无泄漏、撤销生效 |
| 迁移失败（模拟 DPAPI 禁用） | 状态报告 `legacy_plain_key`、导出 `EXPORT_FAILED`、旧值未被静默丢弃 |
| 首进程取锁 / 同进程重入 / 释放 | PASS |
| 第二个进程 | 拒绝并返回 holder（pid） |
| 子进程被杀死后 | 自动恢复（`recovered=true`） |
| 损坏锁文件 | 拒绝（`LOCK_UNREADABLE`），不删除 |
| PID 复用（启动时间不匹配） | 拒绝（`LOCK_PID_REUSE`） |

**真实库运行态**：`.hkb-writer.lock` 存在（pid/host/kb_id 正确）；同机第二个面板进程启动被拒（提示持有者 pid）。

---

## 3. 残留风险（如实披露）

1. **密钥曾以明文存在于工作区**（面板 config 与阶段一备份），若该目录被复制、同步或做过其它备份，应按已泄漏处理 → **建议在 DeepSeek 控制台轮换密钥**；
2. DPAPI 保护的是「当前 Windows 用户」范围；同一用户下的其它程序仍可解密，不是跨用户隔离；
3. 非 Windows 平台没有受支持的安全存储：模块明确拒绝保存密钥，要求每次会话重填，不写明文；
4. 跨进程锁覆盖宿主/面板写入服务；直接调用 lib 的脚本（如测试）不取锁——生产入口只有宿主与面板；
5. 历史导出 ZIP 未包含 panel.json（已核实），无需逐包清理；但不要让旧明文配置进入新的迁移包（导出已强制拦截）。

---

## 4. 复现命令

```bash
node test/config-check.mjs
node test/security-check.mjs
node test/retrieval-benchmark.mjs   # 阶段五回归
```
