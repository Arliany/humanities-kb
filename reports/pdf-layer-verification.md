# humanities-kb · PDF 文本层抽取验证报告

- 验证日期：2026-11-25（Asia/Shanghai）
- 运行环境：Windows 10/11；Node **v24.21.0**
  （`C:\Users\lenovo\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe`）
- PDF 引擎：**pdf.js（pdfjs-dist）4.10.38**，已复制进
  `humanities-kb/vendor/pdfjs`（被复制的 188 个文件，5,106,488 字节，与源包逐字节一致，
  见 `vendor/pdfjs/PROVENANCE.md`）
- 被测模块：`humanities-kb/lib/pdf-text.mjs`，导出 `extractPdfText(pdfPath, options)`
- 约束遵守情况：无 `npm install` / 无网络下载；仅使用 Node 内置模块
  （`fs` / `crypto` / `path` / `url`），无 canvas、无原生模块；三个源 PDF
  只读（只做 `stat` + `readFile`，未修改、未移动、未重命名，文件大小与 SHA-256
  与任务给定事实一致）。

**一句话结论**：文字版 PDF（中文 / 英文）的文本层可以完整、正确地抽出来，
CJK 无乱码、无丢字；扫描版 PDF 只能判定「无文字层」并给出提示，不做 OCR；
双栏页面在合成样本上验证通过（左栏读完再右栏），但三个真实样本里没有双栏页，
真实双栏文献尚未验证；旋转页、竖排文本、3 栏以上、加密 PDF 为明确未完成/未验证区。

---

## 1. 交付物

| 交付物 | 路径 | 说明 |
|---|---|---|
| vendored pdf.js | `humanities-kb/vendor/pdfjs/` | `legacy/build/pdf.mjs`、`legacy/build/pdf.worker.mjs`、`cmaps/`（169）、`standard_fonts/`（16）、`LICENSE`、`PROVENANCE.md`；188 个被复制文件 / 5,106,488 字节（另有本任务写的 PROVENANCE.md）；全部与 `~/.dsh/.../pdfjs-dist@4.10.38` 逐字节相同 |
| 抽取模块 | `humanities-kb/lib/pdf-text.mjs` | 返回结构严格按约定字段；纯 ESM |
| 验证脚本 | `humanities-kb/scripts/01..09-*.mjs` | 冒烟、探针、主运行、合成 PDF、双栏检查、字符交叉校验、选项/错误、差异取证 |
| 机器可读证据 | `humanities-kb/reports/runs/*.json` | 三个真实文件的完整抽取结果（前 4 页） |
| 合成测试文件 | `humanities-kb/tmp/synthetic-layout.pdf` | 5 页：双栏、单栏、/Rotate 90、空页、极少字页；由 `scripts/05-make-synthetic.mjs` 生成 |

## 2. 测试方法

1. 三个真实 PDF 各只抽 **前 4 页**（按要求抽样，未全书跑）。
2. 一次 `extractPdfText` 的 `stats.ms` 包含：`stat` + 读整文件 + SHA-256 +
   pdf.js 初始化/加载 + 逐页 `getTextContent` 与行重建；单进程顺序执行。
3. 用本机 DSH corpus 插件自带的 **xpdf `pdftotext` 4.06**
   （`C:\Users\lenovo\.dsh\profiles\desktop\node_modules\dsh-plugin-corpus\vendor\pdftotext\pdftotext.exe`，
   只读调用）做独立实现的交叉校验：比较每页「非空白字符多重集」，用于证明
   没有丢字、没有解码乱码（顺序另由行重建结果检查）。
4. 双栏、旋转、空页、极少字页在三个真实样本里不存在，因此用工作区内生成的
   合成 PDF 验证；合成 PDF 是合法 PDF 1.4，xpdf 也能正常读。
5. 结构断言（`scripts/04-run.mjs`）：必填字段齐全、`file.sha256` 为 64 位十六进制、
   `order` 严格递增、`col ∈ {1,2}`、`columns ∈ {1,2}`、bbox 为 4 个有限数。

## 3. 结果总表

| 文件 | 实际页数 | 抽样 | 有文字层页 | 总字符数 | 耗时 ms | 平均 ms/页 | 结论 |
|---|---:|---:|---:|---:|---:|---:|---|
| `当代叙事学当代世界学术名著7521-复制_拆分.pdf`（4.49 MB，中文） | 26 | p1–p4 | **0** | **0** | 50 | 12.5 | 扫描/图片版，无可抽文本 |
| `《世说新语》中的行走与士人心态.pdf`（7.68 MB，中文） | 18 | p1–p4 | **4** | **4,232** | 86 | 21.5 | 文字层完整可用 |
| `EJAET-12-9-37-52.pdf`（0.69 MB，英文） | 16 | p1–p4 | **4** | **17,244** | 58 | 14.5 | 文字层完整可用 |

（`pdf.numPages` 是文件总页数；`stats` 只统计本次抽样的页，两者不要混用。
英文文件期刊页码是 37–52，但 PDF 物理页数是 16 页。）

逐页明细：

| 文件 | 页 | 页面尺寸（PDF 用户单位） | 字符数 | 行数 | columns | notes |
|---|---:|---|---:|---:|---:|---|
| 当代叙事学 | 1–4 | 1230 × 2034，rot=0 | 0 | 0 | 1 | `["no-text-layer","likely-scanned-page"]` |
| 世说新语 | 1 | 456.95 × 710.4 | 1127 | 24 | 1 | `[]` |
| 世说新语 | 2 | 456.95 × 707.05 | 1161 | 29 | 1 | `[]` |
| 世说新语 | 3 | 459.85 × 707.05 | 1062 | 30 | 1 | `[]` |
| 世说新语 | 4 | 448.55 × 705.1 | 882 | 27 | 1 | `[]` |
| EJAET | 1 | 595.32 × 841.92 | 4156 | 50 | 1 | `[]` |
| EJAET | 2 | 595.32 × 841.92 | 5041 | 61 | 1 | `[]` |
| EJAET | 3 | 595.32 × 841.92 | 3794 | 52 | 1 | `[]` |
| EJAET | 4 | 595.32 × 841.92 | 4253 | 58 | 1 | `[]` |

三个文件均为 `pdfVersion=1.7`、`encrypted=false`。

源文件 SHA-256（供只读校验/去重，运行前后未变化）：

- 当代叙事学：`88764a5950898b5bba54a656277ee716a637e3b30af70c41069515717637c28a`
- 世说新语：`30d06621de7713a8c542cf4680b6cb364992aad4100a0b62a4569c947f8c8075`
- EJAET：`9626103bd32602f596e856b5ab111c64cfeefdb130908aec9d42d36fc7ebdba0`

## 4. 前 15 行原始样例

### 4.1 中文文字版《世说新语》（p1，原文照抄，含 PDF 自带的全角/词间空格）

```
p1 #0  col1 fs17    | 《世说新语》 中的行走与士人心态
p1 #1  col1 fs8     | ◊ 杨 颖 *
p1 #2  col1 fs8     | 内 容 摘 要 ：《世 说 新 语 》 笔 墨 简 劲 ，对 生 活 场 景 的 刻 両 生 动 而 富 有 内 涵 ，但过往
p1 #3  col1 fs8     | 研 究 对 稳 定 状 态 、室 内 空 间 的 关 注 较 多 。事 实 上 ，以 行 走 为 代 表的流动性的生活状态
p1 #4  col1 fs8     | 在 书 中 也 有 相 当 丰 富 的 体 现 ，百 余 行 走 相 关 条 目 ，记录了魏晋士人 在 广 阔 空 间 中 形 形
p1 #5  col1 fs8     | 色 色 的 邂 逅 、探 访 、选 择 、应 对 。 耐 人 寻 味 的 是 ，恰 恰 是 在 变 动 不 居 的 环 境 、场景
p1 #6  col1 fs8     | 中 ，士 人 群 体 的 稳 定 性 不 断 显 现 。行 走 活 动 ，拓 展 了 空 间 的 范 围 ，扩 大 了 审 美 的 视
p1 #7  col1 fs8     | 野 ，也 在 典 型 姿 态 背 后 凸 显 出 魏 晋 特 有 的 士 人 群 体 心 态 ，反 映 出 《世 说 新 语 》 将价
p1 #8  col1 fs8     | 值 和兴 趣 寄托 于生 活 本 身 的 审 美 取 向 。
p1 #9  col1 fs8     | 关 键 词 ：《世 说 新 语 》 行 走 士 人 心 态
p1 #10 col1 fs10    | 魏 晋 士 人 的 心 态 ，是 文 化 史 的 经 典 问 题 ，前 人 论 之 甚 夥 。鲁迅
p1 #11 col1 fs10    | 先 生 以 降 ，宗 白 华 、冯 友 兰 、汤 用 彤 等 著 名 学 者 对 此 都 有 精 彩 论 述 ，
p1 #12 col1 fs10    | 讫 于 当 下 ，各 界 学 人 对 此 也 津 津 乐 道 。其 实 ，魏 晋 风 度 之 所 以 令 众
p1 #13 col1 fs10    | 人 向 往 ，除 了 其 背 后 的 哲 学 思 考 之 外 ，也 是 因 为 它 往 往 以 极 具 内 涵
p1 #14 col1 fs10    | 的 生 活 细 节 和 情 态 —— 饮 酒 、服 药 、清 谈 、长 啸 ，乃 至 麈 尾 之 用 、
```

说明：行内空格（如「内 容 摘 要」）是 PDF 文本层里**本来就有**的排版字符，不是我们加的；
我们的空格补插逻辑对 CJK 两侧直接跳过，所以不会把中文拆成乱空格。

### 4.2 英文文字版 EJAET（p1）

```
p1 #0  col1 fs12    | Available online www.ejaet.com
p1 #1  col1 fs12    | European Journal of Advances in Engineering and Technology, 2025, 12(9):37-52
p1 #2  col1 fs14.04 | Research Article ISSN: 2394 - 658X
p1 #3  col1 fs15.96 | From Attention to Generative AI: A Decade of Architectural
p1 #4  col1 fs15.96 | Innovations in Large Language Models
p1 #5  col1 fs12    | Tharakesavulu Vangalapat
p1 #6  col1 fs9.96  | AI Leader — Sr. Principle Data Scientist
p1 #7  col1 fs9.96  | Broadridge, Austin, Texas, USA
p1 #8  col1 fs9.96  | Email:（原文含第三方邮箱，已隐去）
p1 #9  col1 fs9.96  | _____________________________________________________________________________________________
p1 #10 col1 fs9.96  | ABSTRACT
p1 #11 col1 fs9.96  | Over the past decade, artificial intelligence has undergone a remarkable transformation, particularly in natural
p1 #12 col1 fs9.96  | language processing (NLP). The field has progressed from recurrent and convolutional models with limited
p1 #13 col1 fs9.96  | sequence capacity to the attention based Transformer architecture that revolutionized scalability and context
p1 #14 col1 fs9.96  | modeling. This breakthrough enabled the emergence of foundation models such as BERT, GPT, and T5, which
```

### 4.3 扫描版《当代叙事学》（p1–p4）

**没有任何行**（4 页全部 `textCharCount=0`、`lines=[]`）。这不是解析失败：

- pdf.js 的 `getTextContent()` 在这些页返回 **0 个文本 item**（页面只有图像）；
- 独立实现 xpdf `pdftotext -f 1 -l 4` 对同一文件输出 **4 字节（只有换页符，无文本）**；
- 页面尺寸 1230 × 2034 pt（约 43 × 72 cm，明显是扫描/复制版的大页面）。

结论：该文件前 4 页是纯扫描页，需要 OCR 才能得到文字；本模块只负责判定并提示
（`textLayerPresent=false` + `likely-scanned-page`），不做 OCR。

## 5. 双栏识别验证

### 5.1 算法（简述）

1. 把每个文本 item 分别投影到页面阅读方向坐标系；`getTextContent()` 的
   `transform` 给出基线方向，`width` 给出推进宽度，`height`/styles 给出字号与 ascent/descent。
2. 先按基线 y 聚类成「视觉行」（同行左右栏若基线恰好对齐，会先被聚成一行）。
3. 用 **item 级占用直方图** 找栏缝：在页面中央 28%–72% 范围内找一条没有任何正文
   item 覆盖的竖条（空缝），并验证缝两侧都有足够宽度、垂直范围重叠的正文内容；
   满足条件才判双栏。这里不用「整行包围盒」，否则左右栏基线对齐的页面会误判成整行。
4. 对跨缝的行做切分：只有当行内两个相邻 item 的间隙真正包住栏缝时才切成左右两行
   （跨栏标题、通栏表格不会被切）。
5. 阅读顺序：栏缝以上的通栏行 → 左栏自上而下 → 页中通栏行 → 右栏自上而下 → 栏缝以下通栏行。
   `col`：左栏/通栏 = 1，右栏 = 2；以 `order` 为准。

### 5.2 双栏页实际输出（合成 PDF 第 1 页，`columns=2`）

`notes = ["double-column-split","full-width-lines:2"]`，`textCharCount=458`，行序：

```
order=0  col=1 fs=12 bbox=[72, 26.137, 372.048, 39.543] | SYNTHETIC DOUBLE COLUMN VERIFICATION PAGE
order=1  col=1 fs=10 bbox=[72, 62.947, 255.36, 74.119]  | L1 LEFT COLUMN QUICK BROWN FOX
order=2  col=1 fs=10 bbox=[72, 84.947, 240.93, 96.119]  | L2 LEFT COLUMN OVER LAZY DOG
order=3  col=1 fs=10 bbox=[72, 106.947, 253.16, 118.119]| L3 LEFT COLUMN PACK MY BOX FIVE
order=4  col=1 fs=10 bbox=[72, 128.947, 264.81, 140.119]| L4 LEFT COLUMN DOZEN LIQUOR JUGS
order=5  col=1 fs=10 bbox=[72, 150.947, 265.37, 162.119]| L5 LEFT COLUMN HOW VEXINGLY DAFT
order=6  col=1 fs=10 bbox=[72, 172.947, 268.7, 184.119] | L6 LEFT COLUMN ZEBRAS JUMP FROLIC
order=7  col=2 fs=10 bbox=[340, 62.947, 515.03, 74.119] | R1 RIGHT COLUMN SIX BIG JUDGES
order=8  col=2 fs=10 bbox=[340, 84.947, 531.7, 96.119] | R2 RIGHT COLUMN BACK PUBLIC PARK
order=9  col=2 fs=10 bbox=[340, 106.947, 538.91, 118.119]| R3 RIGHT COLUMN FOUR SCORE SEVEN
order=10 col=2 fs=10 bbox=[340, 128.947, 535.01, 140.119]| R4 RIGHT COLUMN FATHERS BROUGHT
order=11 col=2 fs=10 bbox=[340, 150.947, 539.46, 162.119]| R5 RIGHT COLUMN A NEW NATION HERE
order=12 col=2 fs=10 bbox=[340, 172.947, 543.36, 184.119]| R6 RIGHT COLUMN IN LIBERTY DEDICATE
order=13 col=1 fs=11 bbox=[190, 722.042, 374.679, 734.331]| Page 1 of 3 footer spanning the gutter
```

即：通栏标题 → 左栏 L1…L6（从上到下）→ 右栏 R1…R6（从上到下）→ 通栏页脚，
符合「左栏读完再右栏」。同一份合成 PDF 的第 2 页是通栏单栏版式，判定 `columns=1`，
没有把单栏误判成双栏；第 3 页 `/Rotate 90`，判定 `columns=1` 并输出
`column-detection-skipped:non-horizontal-text`。

### 5.3 真实样本的双栏情况（必须明说）

**三个真实 PDF 的前 4 页里没有双栏页**：EJAET 是通栏模板（每行 x 覆盖 64–531），
《世说新语》是单栏（正文 x 覆盖 67–422），《当代叙事学》是扫描页（无文本）。
所以「双栏识别正确」这一结论，**只有合成样本的证据，没有真实期刊双栏页的证据**。
`cmaps` 这类中文期刊常见的 CNKI 双栏版式尚未用真实文件验证（见第 8 节）。

## 6. 字符保真（CJK 无乱码、无丢字）

### 6.1 替换字符检查

三个文件抽出的全部文本中 **U+FFFD（�）出现 0 次**；《世说新语》抽样 4 页共抽出
2468 个 CJK 汉字（`cjkChars`），总字符 4341（含空格/标点/换行）。

### 6.2 与独立实现 xpdf pdftotext 4.06 的逐页比对

比较「非空白字符多重集」（只看字符是否出现、出现几次，避免两套读取顺序差异）：

| 页 | 本模块非空白字符数 | xpdf 非空白字符数 | 仅本模块有 | 仅 xpdf 有 |
|---|---:|---:|---|---|
| 当代叙事 p1–p4 | 0 | 0 | — | — |
| 世说新语 p1 | 630 | 628 | `—` ×2 | 无 |
| 世说新语 p2 | 868 | 868 | 无 | 无 |
| 世说新语 p3 | 861 | 861 | 无 | 无 |
| 世说新语 p4 | 707 | 706 | `•` ×1 | 无 |
| EJAET p1 | 3675 | 3673 | `-` ×2 | 无 |
| EJAET p2 | 4451 | 4449 | `-` ×2 | 无 |
| EJAET p3 | 3327 | 3325 | `-` ×2 | 无 |
| EJAET p4 | 3729 | 3727 | `-` ×2 | 无 |

**没有任何一页出现「仅 xpdf 有、本模块没有」的字符**，即没有丢字。
多出来的差异已定位为 xpdf 的清理行为，不是本模块重复输出：

- EJAET 每页多 2 个 `-`：xpdf 默认把行末断词连起来并**吃掉连字符**
  （PDF 里是 `few-` + 换行 `shot…`、`web-` + `scale…`；本模块按原样保留 `few-` / `web-`，
  xpdf 输出成 `fewshot` / `webscale`）。本模块连字符与换行分行更贴近原始文本层。
- 世说新语 p1 多 2 个 `—`：PDF 原文是「情 态 ——」，xpdf 合并成一个 `—`；本模块保留两个。
- 世说新语 p4 多 1 个 `•`：原文「阐 述 ••」，xpdf 只保留一个。

### 6.3 一个容易误判成 bug 的字

《世说新语》p1 抽出「刻 **両** 生 动」，而同一页后面正常出现「刻 画 见 长」。
起初怀疑是 pdf.js 解码错误，用 xpdf 交叉验证：**xpdf 也输出「刻 両」**。
结论：这是 PDF 字体/ToUnicode 映射本身的结果（源文件那一处文本层就是 U+4E21
「両」），不是本模块的乱码；本层无法修复，也不应擅自替换成「两」。
另有「◊ 杨 颖 *」的 `◊`，同样是文本层原字（xpdf 输出相同）。

## 7. 坐标与字段语义（实现约定）

- `pages[].width / height`：`page.getViewport({scale:1})` 的尺寸，单位 PDF 用户单位
  （1 = 1/72 英寸），**已应用 `/Rotate`**；rot=0 时等于 MediaBox 宽高。
- `lines[].bbox = [x0,y0,x1,y1]`：同一显示坐标系，**原点左上、y 向下**；
  `y_top = pageHeight - y_pdf`（rot=0 时）。bbox 纵向从基线 − ascent×fontSize
  到基线 − descent×fontSize（descent 为负），横向从 item 起点到起点+推进宽度。
  例：合成 PDF 通栏标题写在 `y_pdf=755`、页面高 792，则基线 y=37，
  bbox `[72, 26.137, 372.048, 39.543]`（12 pt，ascent≈0.891）。
- `lines[].fontSize`：该行文本 item 的平均字号（PDF 用户单位，不含旋转缩放）。
- `lines[].order`：**0 基**页内阅读序号；`lines` 数组本身已按 `order` 排好。
- `lines[].col`：1 = 单栏/左栏/通栏行，2 = 右栏；阅读顺序请用 `order`，`col` 只是标签。
- `pages[].notes`：提示性字符串（非稳定枚举），本模块会产生的值：
  `no-text-layer`、`likely-scanned-page`、`few-chars`、`double-column-split`、
  `full-width-lines:<n>`、`rotated-page:<deg>`、`rotated-text-basis`、
  `column-detection-skipped:non-horizontal-text`、`vertical-text`、
  `vertical-text-items:<n>`、`page-error: <message>`。
- `pages[].textCharCount`：该页所有行 `text.length` 之和（含行内空格）。
- `stats`：只统计本次抽出的页；`totalChars` = 各页 `textCharCount` 之和；
  `ms` = 整个调用墙钟时间。

## 8. 明确做不到 / 不确定的地方

1. **扫描页不做 OCR。** `textLayerPresent=false` 只能说明「没有可抽文本」，
   本模块无法区分「扫描图片页」与「纯图形页（封面/插页/图版）」，也不读取图像内容；
   `likely-scanned-page` 是根据页内无文本推断的提示，不是事实判定。
2. **加密 PDF 未实测。** 检测路径有三条：加载时抛 `PasswordException`、
   `getMetadata().info.EncryptFilterName` 非空、原始字节里出现 `/Encrypt` 记号。
   本机没有加密 PDF 样本，**没有实际跑过加密文件**，因此：
   - 需要打开密码的 PDF 会返回 `ok:false` 并在 `error` 里带 pdf.js 的 PasswordException 文本，
     `pdf.encrypted` 会在加载前根据 `/Encrypt` 置为 true；但这条分支未经实测。
   - 只有 owner 密码（用户密码为空）的 PDF 通常能直接打开，**未验证**。
   - 模块没有 `password` 选项，无法处理需要密码的文件。
   - `/Encrypt` 字节扫描是启发式：理论上正文流里恰好出现该字符串会误报。
3. **双栏只在合成样本上验证过。** 真实样本无双栏页；但合成页是我按「左栏 x=72–268、
   右栏 x=340–543、标题通栏、页脚通栏」构造的理想版式。对真实中文期刊常见的
   CNKI 两栏（有时带通栏图注、栏间竖线、页眉跨栏）**尚未验证**；判定阈值
   （中央 28%–72% 找空缝、两侧中位宽度 ≥ 12% 页宽、跨缝行数 ≤ max(2, 15%)）是按原理设的，
   没有在真实双栏文献上校准过。
4. **只支持 1 栏或 2 栏。** 三栏及以上会被当成 2 栏处理（找到一条缝就把内容分左右），
   阅读顺序会错；本模块没有检测第三栏的能力，也未验证。
5. **双栏页中的「页中通栏块」顺序是按固定策略排的**：通栏标题→左栏→页中通栏行→右栏→页脚。
   如果真实的通栏小节标题出现在左栏中段，语义上它应把左栏内容切成两段，但本模块会把它
   整体放在左栏之后、右栏之前；这是已知策略性偏差，未在真实版式上校准。
6. **旋转页（`/Rotate 90/180/270`）只保证坐标系正确、能出字、不崩。** 列检测被跳过
   （`column-detection-skipped:non-horizontal-text`），行序是几何排序；合成 `/Rotate 90`
   单栏页顺序符合预期，但**没有真实旋转文档**验证，旋转页里的双栏/表格顺序不可信。
7. **竖排中文（`dir=ttb`）没有专门实现。** 目前只会在 notes 里给
   `vertical-text*` 提示，可能变成「一字一行」；没有测试样本，不能承诺顺序。
   （`vertical-text` 只用于阻止双栏误判。）
8. **RTL（阿拉伯文/希伯来文）未测试**：行内排序按「u 坐标升序」、补齐空格按 LTR 假设，
   RTL 文本顺序不可靠。
9. **字体缺少 ToUnicode 时，pdf.js 的兜底映射可能给出错误码位**；第 6.3 节的
   「両」证明文本层本身就可能“错字”，这一层无法修复。我们只能保证“pdf.js 抽到什么，
   本模块就保留什么”。
10. **脚注、页眉、图注、表格** 只做几何行重建：不还原表格单元格，不区分正文/脚注；
    单栏页里脚注因为位置在页面下部，通常自然排在最后，但没有语义保证。
11. **性能只在 4 页/文件上测过**：约 12–22 ms/页（含文件读取与哈希），大页面
    （1230×2034 扫描页）因为无文本反而约 10 ms/页。**没有**测几百页的书、
    文本量极大的整页表格或数百 MB 的 PDF；实现会把整个文件读进内存，
    且 Node 下 pdf.js 用主线程 fake worker，单页解析会阻塞事件循环（页面之间是异步的）。
12. **没有整本书验证。** 按任务要求每个文件只抽 4 页；《当代叙事学》26 页中只确认前 4 页
    无文字层，不能据此断言全书每一页都没有（虽然 4/4 都是 0 字符）。
13. **`pdfVersion`** 优先取元数据 `PDFFormatVersion`，缺失时回退到文件头 `%PDF-x.y`；
    极端损坏文件可能为 `null`。
14. **stderr 警告是正常的**：vendored pdf.js 在 import 时会打印
    `Cannot load "@napi-rs/canvas"`、`Cannot polyfill DOMMatrix/ImageData/Path2D`。
    这是因为本模块不需要渲染、也没有原生 canvas；文本抽取不受影响，调用方不应把它当失败。
15. **默认 `maxPages` 是“从 firstPage 到文件末尾”**；对大书务必显式传 `maxPages`，
    否则一次调用会读完整本的文本层（内存与时间都线性增长）。

## 9. 调用方需要注意

- 先看 `ok`；`ok:false` 时 `error` 是原因字符串（文件不存在 / 非 PDF / 损坏 / 空文件 / aborted）。
  单页级失败不会让整个调用失败，而是该页 `width:null`、`notes` 含 `page-error: …`，
  并按「无文字层」计入 stats。
- 判扫描：`page.textLayerPresent === false`（或 `page.textCharCount === 0`）即需要 OCR；
  `few-chars` 是 0 < 字符数 < `ocrHintThreshold`（默认 20）的弱提示，不能替代 OCR 判断。
- `pages[]` 只包含请求的范围（`firstPage`/`maxPages`）；页号用 `pdfPage`（1 基）。
- `order` 是页内 0 基阅读序号，跨页请按 `pdfPage` + `order` 排序。
- 文本里保留了 PDF 原有的行内空格、连字符和标点；不要假设「行=段落」，
  也不要假设英文断词已合并。
- `signal` 只在页与页之间检查：传入已 abort 的 signal 会立刻返回 `ok:false, error:"aborted"`；
  运行中 abort 会返回已抽到的页（部分结果）+ `ok:false`。
- 并发调用同一个模块是安全的（共享同一个 pdf.js 实例；测试里两个文件并发抽取均成功），
  但每个调用都会完整读取一次文件。
- `file.sha256` 可直接用于缓存键/去重；源文件全程只读。

## 10. 复现命令

```powershell
$node = 'C:\Users\lenovo\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'
$root = 'C:\Users\lenovo\Documents\deepseek-harness\default-workspace\humanities-kb'

# 1) 三个真实文件，各抽前 4 页，输出摘要 + JSON 证据到 reports/runs/
& $node "$root\scripts\04-run.mjs" 4

# 2) 合成版式：双栏 / 单栏 / 旋转 / 空页 / 极少字
& $node "$root\scripts\05-make-synthetic.mjs"
& $node "$root\scripts\06-synthetic-check.mjs"

# 3) 与 xpdf 的字符多重集交叉校验（需先有 tmp/xpdf-*.txt，见下方生成命令）
& $node "$root\scripts\07-crosscheck.mjs"

# 4) 选项 / 错误 / abort / 并发 / bbox 断言（34 项全部 PASS）
& $node "$root\scripts\08-options-errors.mjs"

# 生成 xpdf 参照文本（只读源 PDF）
$pt = 'C:\Users\lenovo\.dsh\profiles\desktop\node_modules\dsh-plugin-corpus\vendor\pdftotext\pdftotext.exe'
& $pt -f 1 -l 4 -enc UTF-8 'C:\Users\lenovo\Documents\LightPDF Editor\当代叙事学当代世界学术名著7521-复制_拆分.pdf' "$root\tmp\xpdf-dangdai.txt"
& $pt -f 1 -l 4 -enc UTF-8 'C:\Users\lenovo\Downloads\《世说新语》中的行走与士人心态.pdf' "$root\tmp\xpdf-shishuo.txt"
& $pt -f 1 -l 4 -enc UTF-8 'C:\Users\lenovo\Downloads\EJAET-12-9-37-52.pdf' "$root\tmp\xpdf-ejaet.txt"
```

测试脚本清单：`01-smoke.mjs`（pdf.js 能否在 Node 24 import 并抽一页）、
`02-probe.mjs`（items/styles/元数据探针）、`03-find.mjs`（词间空隙/水平占用探针）、
`04-run.mjs`（主验证 + 结构断言）、`05-make-synthetic.mjs`（合成 PDF 生成）、
`06-synthetic-check.mjs`（合成版式行序）、`07-crosscheck.mjs`（字符多重集校验）、
`08-options-errors.mjs`（34 项断言，全部 PASS）、`09-diff-investigate.mjs`（差异取证）。

## 附录 A：关键实现细节（供维护者）

- 加载方式：`import(pathToFileURL(vendor/legacy/build/pdf.mjs))`，然后
  `GlobalWorkerOptions.workerSrc = pathToFileURL(vendor/legacy/build/pdf.worker.mjs)`。
  必须设 `workerSrc`（Node 下 pdf.js 默认 `./pdf.worker.mjs` 会按 CWD 解析而失败）；
  Node 没有全局 `Worker`，pdf.js 改走 fake worker，用动态 `import()` 加载该 URL，
  所以必须是 `file://` URL。已从 `C:\Users\lenovo` 作为 CWD 运行验证过与 CWD 无关。
- `cMapUrl` / `standardFontDataUrl` 传**普通绝对路径**（末尾带路径分隔符）：
  Node 版 `NodeCMapReaderFactory` 用 `fs.promises.readFile` 直接读路径，不是 URL。
- 数据以 `new Uint8Array(rawBuffer)` 复制后交给 pdf.js（fake worker 的
  structuredClone transfer 可能 detach 原 buffer；SHA-256 在传入前算好）。
- 每个页面 `getTextContent()` 后立即 `page.cleanup()`；结束时
  `loadingTask.destroy()` + `pdfDocument.destroy()`。
- 行聚类按基线投影分桶，容差 `max(1.2, 0.4 × 中位字号)`；行内按阅读方向坐标排序，
  英文 item 间断缝 > 0.28×字号时补一个空格（中文两侧不补）。

## 附录 B：验证运行留档

- `scripts/08-options-errors.mjs` 输出 34 项 `PASS`、0 项 `FAIL`（缺文件、空文件、
  非 PDF、截断 PDF、页范围、maxPages=0、firstPage 越界、`ocrHintThreshold`、
  abort、bbox 断言、CJK 断言、并发抽取）。
- 完整输出留档：`humanities-kb/tmp/final-run.txt`、`humanities-kb/tmp/synthetic-run.txt`。
- 调用方集成实测：用项目内现有的 `lib/ingest/import.js#extractText(file, {maxPages})`
  （它会 `import('../pdf-text.mjs')`）跑通：EJAET 取 2 页 → `ok=true`、`pages=2`、
  `page1.lines=50`、`textCharCount=4156`；《世说新语》取 1 页 → 1127 字符，首行
  `《世说新语》 中的行走与士人心态`。`metadata.js` / `toc.js` / `import.js` 使用的
  `page.pdfPage`、`page.lines[].text/fontSize`、`textLayerPresent`、`textCharCount`、
  `pdf.numPages` 字段均与返回结构一致。
- 本报告中的所有数字来自 2026-11-25 的最终一次运行；`ms` 会随机器负载波动
  （同一命令多次运行数字会有差异，属正常波动）。
