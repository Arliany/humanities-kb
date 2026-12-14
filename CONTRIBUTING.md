# 参与（Contributing）

这是一个给人文社科研究者用的工具，所以**读书方法上的意见和代码一样重要**。
不必先把技术学全再说话——说不清"哪里不对"也可以先描述你读书时的实际动作。

## 可以开 issue 的事

| 类型 | 例子 |
| --- | --- |
| 读法不对 | "我按章节做细读，但卡片只抓到了概念，没有抓住论证的转折" |
| 结果不可信 | "质量门说通过了，但我核对原文发现引文被改写了" |
| 用不下去 | "OCR 卡在第 120 页不再继续"、"面板打不开" |
| 想要的能力 | "能不能按主题跨书检索同一概念的用法差异" |

开 issue 时请附：你做了什么 → 期望什么 → 实际什么 → 截图/日志片段。
**不要**贴 API Key、整本书、知识库压缩包。

## 本地跑起来

```bash
# 1. 克隆
git clone https://github.com/<你的用户名>/humanities-kb.git
cd humanities-kb

# 2. 本项目没有运行时依赖，不需要 npm install
#    只要 Node ≥ 22.19（含 node:sqlite）

# 3. 接到 DSH 的 profile 里：在 profile 的 package.json 依赖中加一行
#    "humanities-kb": "link:file:///<你克隆到的绝对路径>/humanities-kb"
#    然后重启 DSH
```

## 跑测试

```bash
node scripts/run-tests.mjs                 # 全量
node scripts/run-tests.mjs --only self-check,panel-api-check   # 单套
```

注意：`self-check.mjs` 依赖本机固定的 PDF 路径，换机器失败不是代码坏了，跳过即可。

## 改代码的纪律

0. **先装提交钩子**（一次性，每个克隆都要做）：

   ```bash
   git config core.hooksPath .githooks
   ```

   之后每次 `git commit` / `git push` 都会自动拦下密钥、私钥、`.env`、`panel.json`、
   书籍数据与超大文件。GitHub Desktop 里点提交同样生效。

1. **数据不许入库**。书籍、卡片、`indexes/*.sqlite`、`panel.json` 都在 `.gitignore` 里，
   不要用 `git add -f` 强推。推之前跑 `node scripts/preflight-release.mjs`。
2. **写权限只有两个入口**：章节正文写入必须走 `withChapterSourceLock` + `writeChapterBody`
   （要盖 `source_version`），面板写操作要 `try/finally` 关索引。新增写入者照做，否则来源校验会失效。
3. **新增工具要同步三张名单**：`index.js` 的 `READ_ONLY` / `TIMEOUTS` / `GLOBAL_TOOLS`。
   只读工具才进 `READ_ONLY`；带写 `action` 的不要进。
4. **锁不要在锁内做重活**：模型调用、OCR、embedding、整书循环都不许在锁里。
5. **文档跟着改**：行为变了就更新对应 `docs/` 下的说明，没用的话删掉。

## 提交与发版

- 提交信息用中文，一句话说清"改了什么、为什么"，例如
  `修复：面板编辑卡片时 status 字段被清空`。
- 版本号遵循**语义化版本**：修 bug 升末位（2.0.4 → 2.0.5），加功能升中间（→ 2.1.0），
  不兼容改动升首位（→ 3.0.0）。
- 完整发版流程见 [docs/发布到GitHub-操作手册.md](docs/发布到GitHub-操作手册.md)。
