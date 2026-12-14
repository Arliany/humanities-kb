# humanities-kb 模块自检与修复报告（2026-11-28）

> 触发：用户要求按 `superpowers-dsh` 的方法论给 `humanities-kb` 做插件模块自检，确认各版块可正常运行、不存在运行逻辑冲突。
> 口径：只认本机、本版本、本轮重新跑出来的证据；历史测试报告不作为通过依据。

## 一、方法与边界

| 环节 | 做法 | 约束 |
|---|---|---|
| 根因调查 | `systematic-debugging` 四阶段：先复现、读错误、查证据，再动代码 | 未定位根因不改代码 |
| 现场证据 | 面板 `/api/health`、`/api/status`，DSH 宿主工具表（`hkb_*` 已注册）、写入锁 pid 校验 | 只读探测 |
| 真实浏览器 | 用 CDP 浏览器打开面板，注入 `window.onerror` / `unhandledrejection` / `console.error` 采集器，读取 DOM 实际渲染结果 | 不点删除、导入等破坏性按钮 |
| 回归 | `node scripts/run-tests.mjs`（54 个测试文件，逐个独立进程） | 失败必须给根因，不靠改测试通过 |
| 变更保护 | 改动前整文件备份到 `backups/self-check-20261128-112616/` | 可回滚 |

## 二、结论

- 本轮实测 **54/54 个测试文件通过**（`reports/selfcheck-final-*.json`）。
- 发现并修复 **2 个运行级缺陷 + 1 个竞态缺陷**，均为“界面看起来有、实际不能用”的类型：
  1. **面板内联脚本语法错误 → 整个前端 JS 从未执行**（P0，所有版块动态数据与按钮全失效）；
  2. **面板 OCR 路由把请求级 SQLite 连接交给后台任务 → 任务一启动就崩**（P1，`database is not open`）；
  3. **取消/开始竞态**：任务排队时按“停止”会被启动流程清掉标志，OCR 继续跑；控制动作与运行状态写回不在同一把锁内，终态可被覆盖成永不结束的 `cancel_requested`（P1）。
- 用真实浏览器复核：修复后的面板对**现有书库**（26 本书 / 1364 章 / 4702 张卡 / 完成度 75%）正确渲染，控制台零报错。截图：`reports/self-check-panel-fixed.png`。

## 三、缺陷详情

### 3.1 【P0】面板整段前端脚本编译失败，所有版块退化为静态骨架

- **现象**：打开面板，标题下方是 `本机运行 · — · 模型 —`，统计卡为空，“待解锁：— 章 · — 页”，各表格只有表头；点“刷新”“开始自动学习”等按钮没有任何反应。
- **证据**：
  - 浏览器内 `typeof refresh === 'undefined'`（整段脚本的函数声明都不存在）；
  - `performance.getEntriesByType('resource')` 里没有任何 `/api/*` 请求，说明脚本从未发出数据请求；
  - 注入的 `error` 监听为空 —— 因为普通 inline script 的**解析期** SyntaxError 不进入已注册的运行时监听视野，必须主动编译才能发现；
  - 把服务端返回的 inline script 抽出来交给 Node：`SyntaxError: Invalid or unexpected token`，位置在 `marks.map(stamp).join('`。
- **根因**：`panel/server.mjs` 的 `const HTML = \`…\`` 是**普通模板字符串**。第 1507 行写成单反斜杠 `'\n'`，服务端渲染时被展开成真实换行，塞进单引号字符串 → 浏览器解析整段脚本失败。同文件 1333/1337/1989 行都正确写成 `\\n`，只有这一处漏写。
- **修复**：`panel/server.mjs:1507` 改成 `\\n`，服务端输出 `'\n'` 字面量。
- **验证**：
  - `test/panel-ui-check.mjs` 新增断言：抓取服务端 `'/'` 的 inline script 并用 `new Function` 编译（浏览器同款解析），当前 `61972 chars` 通过；
  - 浏览器实测：`kbroot` / 模型 / 7 张统计卡（26 书籍、1364 章节、4702 知识卡、75%）全部填充，`window.__hkbErrs` 为空。

### 3.2 【P1】面板 OCR 任务一启动就崩：请求级索引被提前关闭

- **现象**：点“OCR 解锁”能拿到 job id，但任务很快失败；记录里 `last_error = "OCR 运行异常：database is not open"`。`test/panel-api-check` 偶发失败在“任务落到明确终态”。
- **证据**：任务记录 `last_error` 原文；`panel/server.mjs:620` 打开索引，`:622` 启动后台任务，`:655-656` 在请求返回时 `index.close()`；后台 runner 继续持有同一个连接，首次写索引即抛错。
- **根因**：后台任务的生命周期长于 HTTP 请求，却复用了请求作用域的 SQLite 连接。
- **修复**：`lib/ocr/runner.js#startOcrJob` 为后台运行单独打开连接（`openIndex(root)`），运行结束在 `finally` 里关闭；请求自己的连接照旧关闭。
- **验证**：`test/panel-api-check.mjs` 新增“OCR 任务经面板路由启动后没有内部崩溃”（`last_error === null`），并通过；该套件 33/33。

### 3.3 【P1】取消竞态：排队时取消被启动流程清除；终态被控制动作覆盖

- **现象**：任务在 `cancel_requested` 上永远停住（面板显示“正在跑”）；日志里已出现 `failed` 的错误，但状态又被改回 `cancel_requested`。
- **证据**：`test/panel-api-check` 失败记录里 `status=cancel_requested` 且带 `last_error`；`setOcrControl` 是“先读后写”两次加锁，中间可被 runner 的终态写回插入；`runOcrJob` 启动时无条件把 `cancel_requested` 清成 `false`。
- **根因**：控制标志与运行状态是两把锁、两条写路径；启动转换会把“刚按下的停止”抹掉。
- **修复**：
  - `lib/ocr/job-store.js#setOcrControl`：读-判-写放进同一把文件锁（新增 `writeControl`），终态不会再被改成非终态；
  - 新增 `beginOcrRun`：启动转换在同一把锁里先看 `cancel_requested` / `pause_requested`，有则让控制请求胜出；
  - `lib/ocr/runner.js#controlOcrJob`：没有本进程执行器时，取消直接落 `cancelled` 终态，不再留下无人消费的 `cancel_requested`；`resume` 也注册 AbortController，取消能立即中断续跑。
- **验证**：`test/ocr-job-check.mjs` 新增两条断言（排队时取消不调用 OCR、留下 `cancelled` 终态），48/48 通过；`ocr-learning-contention-check` 16/16、`panel-api-check` 33/33。

## 四、变更清单

| 文件 | 变更 |
|---|---|
| `panel/server.mjs` | 第 1507 行 `\n` → `\\n`（唯一运行级修复） |
| `lib/ocr/runner.js` | 后台任务自持索引连接；取消/续跑的控制器注册；启动改为 `beginOcrRun` |
| `lib/ocr/job-store.js` | `setOcrControl` 单锁原子化；新增 `beginOcrRun` |
| `test/panel-ui-check.mjs` | 新增“面板内联脚本可编译”断言（防止整页静默失效） |
| `test/panel-api-check.mjs` | 新增“经路由启动的 OCR 任务不崩溃”断言 |
| `test/ocr-job-check.mjs` | 新增两条取消竞态断言 |
| `package.json` | 新增 `npm test` / `npm run check` |
| `backups/self-check-20261128-112616/` | 改动前整文件备份 |

## 五、如何复跑自检

```powershell
# 全量（54 个文件，约 2–3 分钟）
node scripts/run-tests.mjs

# 关键路径快速自检
node scripts/run-tests.mjs --only self-check,panel-ui-check,panel-api-check,ocr-job-check
```

## 六、已知限制（本轮未改，避免越权改架构）

1. **DSH 设置页的 iframe 地址写死 `http://127.0.0.1:7860/`**（`client.js:20`）。若把 `panelPort` 改成别的端口，设置页会显示“面板没有响应”。默认端口 7860 下正常；如需可配置，需要宿主向客户端下半部下发配置（或在客户端做端口发现），属于接口层改造。
2. **`@napi-rs/canvas` 未安装**：pdfjs 加载时打印 `DOMMatrix/ImageData/Path2D` polyfill 警告。当前只做文本层提取，不做页面渲染，警告不影响功能；若将来用 pdfjs 渲染页面需补依赖。
3. **宿主进程仍加载旧模块（需要重启 DSH 生效）**：本机 DSH 主进程在启动时已把 `panel/server.mjs` 载入内存，ESM 不会热更新。实测当前 `7860` 返回的仍是 61969 字符的旧脚本，`node --check` 在第 364 行报 `SyntaxError`；磁盘上的修复版返回 61972 字符且编译通过。因此：**重启 DSH 后**，`7860` 上的面板才会返回修复后的 HTML。本轮已用“同代码、独立进程、真实书库”的方式验证修复效果（26 本书 / 1364 章 / 4702 张卡 / 75% 完成度，控制台零报错）。

## 七、复跑记录

| 轮次 | 范围 | 结果 |
|---|---|---|
| 基线（修复前） | 54 个测试文件 | 53/54（`panel-api-check` OCR 终态失败） |
| 修复后第一轮 | 54 个测试文件 | 54/54 |
| 竞态修复后 | OCR + 面板 3 个套件 | 3/3（48 / 16 / 33 条断言） |
| 最终全量 | 54 个测试文件 | 见 `reports/selfcheck-final-*.json` |
