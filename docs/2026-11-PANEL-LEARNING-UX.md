# 面板学习/DX 优化（2026-11）

本轮只改「用户看得到、点得到」的部分，不动学习算法与卡片质量门控。所有结论以 `test/panel-learning-ux-check.mjs`、`test/panel-ui-check.mjs`、`test/learning-panel-performance-check.mjs`、`test/ocr-unlock.mjs`、`test/job-check.mjs` 的实际输出为准。

## 1. §3 自动学习

### 1.1 手动停止
- 新增 `POST /api/learn/cancel`，复用既有 `cancelAutoLearn`（durable `cancel_requested`）。
- 面板新增「停止学习」按钮：仅任务运行中可点；停止是**当前章读完后**生效，已产出章节保留，可 `job_resume` 续跑。任务已结束时返回 409 并说明原因，不会假装停成功。

### 1.2 待解锁章节的归属书目
- `GET /api/status` 的 `counts.scanned_list` 现在返回 `{ book_id, title, chapters }`（按章数降序）。
- 面板在「扫描待解锁」下显示「归属：《书 A》12 章 · 《书 B》3 章」，超过 6 本折叠为「等 N 本」。
- 与 `listShortChapterBooks()` 共用同一套筛选：面板数字、书目清单、真正执行的批量解锁不会各算一套。

### 1.3 OCR 连续批量 + dsh-vision-router 分支
- `unlockAllPending()`：一次走完**所有**书的全部待解锁章节，不再按「每本 40 页」切多次。每章仍有 120 页上限（可续做），但没有 per-book 预算把中途截断。
- 面板「解锁范围」：`全部待解锁章节（一次连续跑完）` / `分批（每本 40 页）`；前者为默认。
- 「OCR 引擎」：`自动（本地）` / `本地 Windows OCR` / `视觉 OCR（借道 dsh-vision-router）`。
- 分支判定在 `lib/ocr/engine.js`：只做文件系统探测（`HKB_VISION_ROUTER`、`~/.dsh/profiles/*/node_modules/dsh-vision-router`、pnpm store 布局），并要求包内 `name === "dsh-vision-router"`。
- 为什么视觉分支是「计划」而不是面板内直接执行：`vision_ocr` 是 DSH 会话里的工具，独立 Node 面板进程无法调用；假装能调只会得到虚假的成功。真实路径是：
  1. 面板或 `hkb_ocr_book { action: "plan_vision" }` 把页面渲染成 PNG，写入 `<kb>/ocr/vision-plan.json`；
  2. 会话智能体对每页调用 `vision_ocr`；
  3. `hkb_ocr_book { action: "write_pages", pages: [{book_id, chapter_id, page, text}] }` 写回，页面成为普通 OCR 产物（`engine: vision-router`），后续本地 OCR 直接复用。
- 未安装插件时：`vision` 选择会**明确回退**本地 Windows OCR，并在界面/返回值里给出原因；不会静默改道。

### 1.4 学习完成度
- `learning.completion`：按章节状态加权的整库完成度（待阅读 0、阅读中 0.25、需复核 0.5、已分析 0.75、复核通过 1），分母只含可学习章节。
- 面板同时给出「按章节计 已学/可学（百分比）」和「待学习 N 章」，避免加权算法让用户看不懂。

### 1.5 正在学习 / 等待学习
- `learning.running_chapters`：来自 durable job 的 `chapters[].status === "running"`（带书名/章名）。
- `learning.queued_chapters`：本轮 `planned` 中尚未开始/完成的章节。
- `learning.waiting_books`：仍有可学未学章节的书，按剩余章数降序。
- 面板 §3 的「正在学习 / 等待学习 / 本轮排队」三块直接读这些字段，刷新周期仍为 2 秒。

## 2. §1 上传
- 上传结果改为高亮条：`✓ 成功上传 N 本书`，只报数量，不列书名；失败与「已在库中」各给数量。
- 失败时用红色高亮条给出原因，不再把 JSON 塞给用户。

## 3. §8 学习性能监控
- 「任务」卡：`自动学习 · 进行中（已处理 2/5 章）· 11-27 21:30 开始` 这类自然语言；任务编号改为卡片 tooltip + 下方小字。
- 每章耗时表：章节列显示 `《书名》· 章名`，结果列翻译为「已产出/失败/跳过/已取消/已学过」；服务端从 job 的 `planned` 取标题，不额外查索引。

## 4. 已知边界
- 面板代码在 DSH 宿主进程内加载；改完需要重载插件（或重启 DSH）才会在已开着的 7860 面板上生效。
- 视觉 OCR 的转写质量取决于会话里的 `vision_ocr` 与所选视觉模型；`write_pages` 只做页范围校验与落盘，不替代人工复核。
- `unlockAllPending` 仍是单进程串行（与现有 OCR 管线一致），"连续"指不再按 40 页分批，而不是并行识别。
