# humanities-kb 「PDF 页面 → 图像 → OCR 文字」本地链路验证报告

- 验证时间：2026-11-25
- 宿主：Windows 10.0.26200（Windows 11 24H2+），Node 24.21.0
- 结论先行：**链路可用**，全流程在本机真实跑通，中文（`zh-Hans-CN`）与英文（`en-US`）均生效。单页端到端约 **1.1–1.5 s**（其中约 0.5 s 是每次新起 PowerShell 进程的固定开销），纯 OCR 阶段平均 0.25 s。**但版式复杂页（表格、多栏、公式）不可用**，详见第 6 节。

---

## 1. 环境事实与任务书的两处偏差（重要）

任务书给的 5 条环境事实里有 2 条与本机实测不符，直接影响实现方式，先说清楚：

### 1.1 本机没有 PowerShell 7，只有 Windows PowerShell 5.1

```
$PSVersionTable.PSVersion  = 5.1.26100.9818
$PSVersionTable.PSEdition  = Desktop
(Get-Process -Id $PID).Path = C:\WINDOWS\System32\WindowsPowerShell\v1.0\powershell.exe
```

`where pwsh` 无结果；`C:\Program Files\PowerShell\7\pwsh.exe`、WindowsApps 别名、scoop/choco 路径全部 `Test-Path = False`。也就是说 **`pwsh` 这个命令在本机不存在**。

这反而是好事：PowerShell 7（.NET Core）**没有** `System.Runtime.WindowsRuntime`，跑 WinRT 需要额外的 Microsoft.Windows.SDK.NET 投影包（本机不可安装）；而 **.NET Framework 4.x 自带该程序集**：

```
C:\Windows\Microsoft.NET\Framework64\v4.0.30319\System.Runtime.WindowsRuntime.dll   → 存在
```

所以 WinRT 这条路 **在 5.1 上比在 7 上更顺**。交付脚本按 5.1 实现，并且不假设 `pwsh` 存在。

### 1.2 脚本执行策略禁止运行 .ps1

```
Get-ExecutionPolicy -List  → 全部 Undefined（默认 Restricted 生效）
直接 & .\ocr-page.ps1  →  "在此系统上禁止运行脚本" (PSSecurityException, exit 1)
```

不是 GPO 强制（`HKLM\...\Policies\Microsoft\Windows\PowerShell` 下无 ExecutionPolicy 值），因此命令行 `-ExecutionPolicy Bypass` 有效。**`ocr.mjs` 每次都带这个参数**，否则调用 100% 失败。

### 1.3 文件读取：平文件可读，WinRT `StorageFile` 被拒

任务书要求用 `PdfDocument.LoadFromFileAsync`。这条路在本机**跑不通**：

```
[Windows.Storage.StorageFile]::GetFileFromPathAsync($pdf)
→ E_ACCESSDENIED (0x80070005)
→ 拒绝访问。无法访问指定的文件或文件夹。该项目没有位于应用程序可以访问的位置
  （包括应用程序数据文件夹、可通过许可范围进行访问的文件夹以及保存在
   StorageApplicationPermissions 列表中的项目）中。
```

同一进程用普通 .NET 读同一文件完全正常（`[System.IO.File]::Open` → 719248 字节 OK），所以不是权限问题，是 **UWP StorageFile broker 拒绝该进程**（本会话处于受限/沙箱进程上下文）。

**替代方案（已验证可用，且不修改源 PDF）**：

```powershell
$fs  = [System.IO.File]::Open($PdfPath,'Open','Read',[System.IO.FileShare]::ReadWrite)
$ras = [System.IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($fs)
$doc = Await ([Windows.Data.Pdf.PdfDocument]::LoadFromStreamAsync($ras)) ([Windows.Data.Pdf.PdfDocument])
```

`LoadFromStreamAsync` + `AsRandomAccessStream` 绕开了 StorageFile，代价是 PDF 走内存流（实测 EJAET 0.69 MB / 16 页打开 **41–108 ms**；4.49 MB / 26 页的扫描书、7.68 MB / 18 页的论文同样正常打开，未单独计时）。**这是对任务书方案唯一的功能性偏离，属于被迫，非偷懒。**

---

## 2. 渲染 PNG 单独验证（先确认这步能落盘）

先只做「渲染」不做 OCR，确认能落一张真图再叠加 OCR。落盘结果为真实 PNG（用 `read_image` 打开确认是正确页面，不是白图/黑图）：

| PDF | 页 | 页尺寸(DIP) | 200 DPI 目标 | 实际落盘 PNG |
|---|---|---|---|---|
| EJAET (EN) | 1 | 793.76 × 1122.56 | 1654 × 2339 | 1655 × 2339，795 823 B |
| EJAET (EN) | 4 | 793.76 × 1122.56 | 1654 × 2339 | 1655 × 2339，506 367 B |
| 当代叙事学 | 6 | 1640 × 2712 | 3417 × 5650 | 3023 × 5000（MaxSide 5000） |
| 世说新语 | 1 | 609 × 947 | 1269 × 1973 | 1269 × 1972，1 138 290 B |

> 注意 1655 而非 1654：见 §3.2 的 1.5× 缩放量化问题。

---

## 3. WinRT 互操作实测结论

### 3.1 路线选择：AsTask + GetAwaiter().GetResult() 成功（路线 a）

任务书提的两条路线里，**(a) 跑通了，(b) 没用上**：

- `AsTask(IAsyncOperation<T>)`：反射取泛型方法 → `MakeGenericMethod(T)` → `Invoke` → `$task.GetAwaiter().GetResult()` ✅
- `AsTask(IAsyncAction)`（`PdfPage.RenderToStreamAsync` 返回这个）：**直接调用会失败**
  ```
  [System.WindowsRuntimeSystemExtensions]::AsTask($action)
  → Cannot find an overload for "AsTask" and the argument count: "1".  (MethodCountCouldNotFindBest)
  ```
  必须同样反射取 `AsTask(IAsyncAction)` 再 `Invoke` ✅（`ocr-page.ps1` 里就是这么做的）
- 因此 **没有写 C# 桥接**。`Add-Type -TypeDefinition` 本身可用（我编译过一个查询 DPI 的 P/Invoke 小类，成功），但主链路不需要它，少一层编译更稳。
- 踩到的坑：`Add-Type -AssemblyName System.Runtime.WindowsRuntime` 必须最先执行；`[System.IO.WindowsRuntimeStreamExtensions, ..., ContentType=WindowsRuntime]` **不能**按 WinRT 类型预加载（它是普通 .NET Framework 类型，会报 `Unable to find type`）。

### 3.2 `RenderToStreamAsync` 会把 Destination 尺寸放大 1.5 倍

这是个真坑，不处理会得到比目标大一倍的图：

```
要求 100  → 得到 150x211   (×1.5)
要求 400  → 得到 600x849   (×1.5)
要求 1000 → 得到 1500x2121 (×1.5)
```

- 系统 DPI 查出来是 96（`GetDpiForSystem` / `GetDeviceCaps(LOGPIXELSX)`），把进程 DPI-awareness 设成 per-monitor-v2 也**没有改变** 1.5 这个系数，所以它不是「系统 DPI 96 vs 144」这么简单，无法靠 API 关掉。
- 处理方式：**不写死 1.5**。先按 1.5 猜一次渲染，用 `BitmapDecoder.PixelWidth / DestinationWidth` 反推真实系数；若解码尺寸与目标差 >2 px 就用实测系数重渲染一次。本机恒为 1.5，所以正常情况只渲染一次；换台机子（比如 100% 缩放）也能自适应。
- **量化副作用**：输出像素 ≈ `round(DestinationWidth × 1.5)`，而 `DestinationWidth` 必须是整数，所以 **1654 这个值在数学上取不到**（1102→1653，1103→1655）。这就是上表出现 1655 的原因。JSON 里 `image.width/height` 一律报**解码后的真实像素**，不撒谎。要绝对值精确，只能在渲染后重采样（多一次 encode，没做，见 §7「已知局限」）。

### 3.3 PowerShell 5.1 的 WinRT 集合坑：`.Count` 不可用

`OcrResult.Lines` / `OcrLine.Words` 是 `IVectorView<T>`，在 PS 5.1 里访问 `.Count` **不会报错**，而是悄悄做「成员枚举」，返回每个元素的 `.Count`（都等于 1）：

```
$res.Lines.Count  →  1 1 1 1 1 1 ... （52 个 1，而不是 52）
```

同理 `$line.Words[0]` 会退化成返回数组。**必须以 `@($res.Lines)` 物化成 .NET 数组再用**，脚本里所有 WinRT 集合都这么处理了。

---

## 4. `detectOcrCapabilities()` 的真实返回

实测 JSON（Node 24.21.0 调用，原样）：

```json
{
  "available": true,
  "languages": ["en-US", "zh-Hans-CN"],
  "engineVersion": "Windows.Media.Ocr / Windows 10.0.26200",
  "maxImageDimension": 10000,
  "host": {
    "powershell": "C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    "edition": "Desktop",
    "version": "5.1.26100.9818"
  },
  "details": [
    { "tag": "en-US", "displayName": "English (United States)", "nativeName": "English (United States)" },
    { "tag": "zh-Hans-CN", "displayName": "Chinese (Simplified, Mainland China)", "nativeName": "中文(中华人民共和国)" }
  ]
}
```

说明：`Windows.Media.Ocr` **没有**暴露引擎版本属性，`engineVersion` 是由 OS 版本号合成的标识（`10.0.26200`），不是 Microsoft OCR 的语义版本号——这一点不要误解为「OCR 引擎有版本 API」。`maxImageDimension` 是 `OcrEngine.MaxImageDimension` 的真实值 **10000**。

---

## 5. 三个测试文件的逐页实测

均为 `dpi=200`、`MaxSide=4000`（默认）、Node 侧 `ocrPdfPage()` 调用，`wall` 含 Node + PowerShell 进程启动。

| 文件 | 页 | lang | 渲染尺寸 | render(ms) | ocr(ms) | total(ms) | wall(ms) | 行 | 词 |
|---|---|---|---|---|---|---|---|---|---|
| EJAET (EN) | 1/16 | en-US | 1655×2339 | 336 | 172 | 608 | 1126 | 49 | 531 |
| EJAET (EN) | 2/16 | en-US | 1655×2339 | 316 | 202 | 620 | 1135 | 62 | 652 |
| EJAET (EN) | 4/16 | en-US | 1655×2339 | 328 | 180 | 610 | 1097 | 83 | 580 |
| 当代叙事学 | 6/26 | zh-Hans-CN | 2420×4001 | 453 | 382 | 935 | 1431 | 32 | 780 |
| 当代叙事学 | 7/26 | zh-Hans-CN | 2420×4001 | 459 | 431 | 1009 | 1523 | 50 | 929 |
| 世说新语 | 1/18 | zh-Hans-CN | 1269×1972 | 388 | 165 | 652 | 1144 | 25 | 621 |
| 世说新语 | 2/18 | zh-Hans-CN | 1269×1964 | 412 | 232 | 747 | 1249 | 30 | 835 |

**平均**：render 385 ms、ocr 252 ms、total **740 ms**、进程级 wall **1244 ms**（固定启动开销约 **503 ms**）。

补充数据点（同一页不同分辨率，当代叙事学 p6）：

| 设置 | 渲染尺寸 | render | ocr | total | 有效 DPI |
|---|---|---|---|---|---|
| dpi=200, MaxSide=4000（实际被截断） | 2420×4001 | 453 | 382 | 935 | ≈142 |
| dpi=200, MaxSide=默认不限（探针直接渲染） | 3417×5650 | 556 | 503 | 1059 | 200 |
| dpi=300, MaxSide=9000 | 5126×8475 | 999 | 1080 | 2195 | 300 |

> 当代叙事学是**扫描页原生尺寸很大**（1640×2712 DIP），默认 `MaxSide=4000` 会把 200 DPI 的 5650 px 长边压到 4000，等于实际只有 ≈142 DPI。这是默认参数下的**性能/质量取舍**，见 §6.3。

---

## 6. 识别质量的主观评估

### 6.1 真实中文原文片段（证明 zh-Hans-CN 生效）

**当代叙事学 p6**（`zh-Hans-CN`，原始输出，注意 Windows OCR 会在每个汉字之间插空格）：

```
为 ， 它 会 破 坏 现 实 主 义 者 致 力 于 创 造 的 魅 力 ： 真 实 性 。 对 于 这 个 问 题 似
乎 只 有 一 种 可 行 的 解 决 办 法 ： 对 意 识 做 戏 剧 式 呈 现 就 必 须 转 向 第 一 人
称 叙 述 。 小 说 史 肯 定 了 这 个 技 巧 方 面 的 结 论 。 19 世 纪 末 20 世 纪 初 特
有 的 形 象 叙 述 摇 摆 于 两 种 统 治 势 力 之 间 ： 先 于 它 的 较 不 戏 剧 式 的 作 者
```

去掉汉字间空格后（下游可做的归一化）：

> 为，它会破坏现实主义者致力于创造的魅力：真实性。对于这个问题似乎只有一种可行的解决办法：对意识做戏剧式呈现就必须转向第一人称叙述。小说史肯定了这个技巧方面的结论。19 世纪末 20 世纪初特有的形象叙述摇摆于两种统治势力之间：先于它的较不戏剧式的作者叙述……

**世说新语 p1**（`zh-Hans-CN`，数字/生僻字也确实识别对了）：

```
内 容 摘 要 ： 《 世 说 新 语 》 笔 墨 简 劲 ， 对 生 活 场 景 的 刻 画 生 动 而 富 有 内 涵 ， 但 过 往
研 究 对 稳 定 状 态 、 室 内 空 间 的 关 注 较 多 。
```

> 内容摘要：《世说新语》笔墨简劲，对生活场景的刻画生动而富有内涵，但过往研究对稳定状态、室内空间的关注较多。

连「前人论之甚**夥**」的「夥」、德语引文「Er-Erzählung」「Ich-Erzählung」都能出来（后者有错，见下），说明确实走的是中文识别器而不是把中文当图块。

**EJAET p1**（`en-US`）原文片段：

> Over the past decade, artificial intelligence has undergone a remarkable transformation, particularly in natural language processing (NLP). The field has progressed from recurrent and convolutional models with limited sequence capacity to the attention based Transformer architecture that revolutionized scalability and context modeling.

### 6.2 好在哪

- **正文级中文散文整体质量可用**：当代叙事学 p6 这一页 1628 字，通读下来只有零星错字，语义连贯度适合做全文索引、检索、粗读摘要。
- **生僻字/专名**表现不错：夥、詹（詹姆斯）、鼹鼠、邂逅、麈尾、栖逸、嵇…这类字基本没错。
- **数字、年份、百分比**多数正确（1960、1978、1807、72.2%、11%）。
- **英文页**正文几乎无误，49 行 / 531 词全出，段落顺序正确（`monotonicY=true`）。
- **词级 bbox 精确**，可以拿来做高亮、定位、双栏重排（bbox 可用性见 6.4）。

### 6.3 不好在哪（明确逐项，这是本链路的真实边界）

**(1) 汉字之间被插入空格 —— 每个字一个「word」**
`zh-Hans-CN` 下 Windows OCR 把每个汉字当作独立 word（`words.length` 因此暴涨，p6 有 780 个词但只有 1628 字）。下游必须自己去空格，且**不能简单 `replace(/\s+/g,'')`**，否则会把英文单词粘连（「MelvinFriedman」）。需要按 bbox 判断语言/字体段。

**(2) 标点系统性崩坏**
- 破折号 `——` 几乎必错，被拆成 `一 一`（p6 一页里有 **10 处** `一 一`）；中文引号 `“…”` 常变成 `"` 或 `'`；`①` 变成 `0` 或 `(1)`。
- p6 页脚 `《杂烩》①` → 识别成 `《 杂 烩 》 0 ，`。
- 结果：**不能拿 OCR 结果直接做引用/引文核对**，标点必须回原 PDF 校对。

**(3) 丢行（真的会丢）**
当代叙事学 p6 顶部有书名眉批「当代叙事学」，**2420 px（≈142 DPI）下整行丢失**，OCR 文本里完全没有。把同一页提到 **300 DPI（5126×8475）后，这一行被找回来了**：

```
dpi=300 → 首行 "0 当 代 叙 事 学"（"0" 是左边的花形 logo 误识）
dpi=200 → 该行不存在
```

结论：**页眉/页脚等小字号边缘文本对分辨率敏感，默认 MaxSide=4000 会吃掉它们**。要留页眉页脚必须放大 MaxSide。

**(4) 表格必崩（最严重）**
EJAET p4 的 Table 1 是 6 列表格，OCR 把它按**列**横向打散，顺序完全错乱：

```
Model / Year / Params / 65M / 117M / 110M / 355M / 340M / 257M / Objective Context
/ Transformer (NMT) 2017 / GPT-I / BERT (base) ...
```

原本的「每行一个模型 + 年份 + 参数量 + 目标 + 上下文长度」对应关系**完全丢失**，无法恢复成表格，也无法可靠抽字段。

当代叙事学 p7 整页是一张 2 列表格（左列「术语」、右列「意义及同义词」），OCR 把左列术语**插进**右列释义的行里，产出的句子不可读：

> 即 使 在 那 **作 者 (author)/** 些 没 有 提 及 作 者 “ 我 ” 的 虚 构 作 品 中 … 讲 述 的 风 **作 家 (writer)** 格 和 方 式 形 成 …

即：**表格页、术语表页、双列表（甚至跨栏正文）出来的是语法上不通的乱序文本**，只能当「有这些词」的证据，不能当句子读。

**(5) 公式/符号：本链路没有验证到真实数学公式**
三个文件里没有独立公式块（只有行内变量与德语引文），所以我不声称公式可用。但已观察到同类问题的表现：
- `hetero-` → `heterc»`
- `Er-Erzählung` → `Er-Erzåhlung`、`Ich-Erzählung` → `lch-Erzåhlung`（ä→å、I→l）
- `extradiegetic①-homodiegetic` → `extradiegetic0-homodiegetic`
- `[Norman Friedman, 1955]` → `CNorman Friedman ， 195 到`（`[`→`C`，`]5`→`到`）
- 行尾连字符处理不一致：`attention-\nbased` → `attentionbased`（连字符丢了、词还粘住），但 `GPT-style` 又被识别成 `GPT-styIe`（l→I）

**符号码、上标、希腊字母、行内上下标一律不可信。**

**(6) 脚注：位置能出来，标记会坏**
世说新语 p1 的脚注块（`* 杨颖，淮阴师范学院…` 和 `① 宗白华：《美学散步》…`）正文都识别出来了，但：
- 作者名前的 `◇` → `0`（输出首行是 `0 杨 颖 *`）
- 脚注号 `①` → `工` / `(1)`
- 脚注与正文的**归属关系丢失**（只有 y 坐标，没有「哪条脚注属于谁」的语义）

**(7) 行顺序不是阅读顺序**
`lines` 数组的顺序**不能直接当阅读顺序**用。实测：
- EJAET p1/p2、世说新语 p1/p2：`monotonicY = true`（顺序正常）
- EJAET p4（表格页）、当代叙事学 p6/p7（表格页）：`monotonicY = false`

最典型的是当代叙事学 p6：页边行号 `135`/`136` 和页脚页码 `142` 被识别成 3 个独立行，并且**排在整个 lines 数组的最前面**：

```
[0] "7 5"     bbox = [129, 2483, 78, 38]   ← 页边行号 135
[1] "7 过 6"  bbox = [128, 2805, 79, 38]   ← 页边行号 136
[2] "142 一"  bbox = [156, 3707, 130, 44]  ← 页脚页码 142_
[3] "为 ， 它 会 破 坏 现 实 主 义 者 …"  bbox = [294, 433, 2006, 63]  ← 真正的第一行
```

下游若要得到正确阅读顺序，**必须按 `bbox[1]`（y）再按 `bbox[0]`（x）自己排序**，并考虑剔除页边/页脚小文本。

**(8) 样式信息全丢**
粗体标题、斜体、字号、颜色、下划线全部消失，只剩纯文本 + bbox。标题与正文无法自动区分（世说新语 p2 的「《世说新语》中的行走」小标题就被当成普通一行）。

**(9) 水印/装饰会混进正文**
当代叙事学每页底部有「仅供个人科研教学使用！」水印，被当作正常文本识别并拼进正文流末尾。

---

## 7. 已知局限与没做的事（如实说明）

1. **渲染尺寸无法精确等于 DPI×页宽/96**：受 §3.2 的 1.5× 量化影响，可能差 1–2 px（如 1655 vs 1654）。JSON 报真实值。若必须精确，需在 `BitmapEncoder` 里加 `BitmapTransform` 二次缩放，会多一次解码+编码（估计 +200–400 ms/页），本轮未做。
2. **公式/表格不解决**：本链路定位就是「文字层 OCR」，不是版面分析。表格请走 PDF 文字层（`pdftotext -layout` 类工具）或视觉模型，不要指望这里。
3. **中文去空格策略未内置**：`ocr.mjs` 只提供 `resultToText()`（用 `\n` 连接行），**不做**去空格归一化——因为需要按段/字体判断中英文混排，属于下游事。报告里给的正则仅供参考。
4. **未做多页批处理 API**：`ocrPdfPage` 一次一页。批量请用 `Promise.all`（实测 3 页并发 1212 ms vs 串行 3324 ms，**2.74×**），但每页一个 PowerShell 进程，注意别无限并发。
5. **未使用 rapidocr / pdftotext / officecli / tesseract**：按约束全部自建，仅依赖 OS 自带 WinRT（`Windows.Data.Pdf` + `Windows.Media.Ocr`）+ .NET Framework。

---

## 8. Node 侧调用要注意什么（踩过的坑）

1. **必须 `-NoProfile -NonInteractive -ExecutionPolicy Bypass -File`**，少一个 `-ExecutionPolicy Bypass` 就直接 exit 1。
2. **不要给 ps1 声明 `[Parameter(Mandatory)]`**：Node 少传参时 PowerShell 会**交互式提示**并挂住，直到超时。脚本里改成手动校验 → 输出 `{"ok":false,...}` + 非 0 退出码，Node 才能拿到结构化的错。
3. **stdout 必须当不可信数据处理**：脚本约定「只打一行 JSON」，实测确实是 1 行、`stderr` 为空；但仍实现了 `parseLooseJson()`（整体 → 最后一行 → 逐行倒序 → 花括号切片四级兜底），防止将来有杂散输出。
4. **中文路径走 argv 是安全的**：Node `spawn` 用 `CreateProcessW`（UTF-16），中文文件名/目录名（含空格，如 `LightPDF Editor`）实测无损。**但 .ps1 源码本身必须是纯 ASCII**——PowerShell 5.1 按 ANSI 读无 BOM 的 .ps1，源码里写死中文会变乱码并导致「Illegal characters in path」。所有中文一律走参数传入。
5. **本会话沙箱下 pipe 捕获会 EPERM**：`spawn(..., {stdio:['ignore','pipe','pipe']})` 同步抛 `spawn EPERM`（不是 error 事件，是 `spawn()` 直接 throw），因为受限上下文里不能给子进程建命名管道。`ocr.mjs` 因此实现了**自动降级**：先试 pipe，捕获到 `ESPAWN_PIPE` 就改用「stdout/stderr 重定向到临时文件，进程结束后读回并清理」。在本沙箱里实测走的是**文件降级路径**，输出完全一致。正常桌面环境下会走 pipe，一行都不用改。
6. **超时要连子进程树一起杀**：WinRT 调用卡住时 `child.kill()` 有时不够，代码里补了 `taskkill /PID <pid> /T /F`。实测 `timeoutMs=1` 时 21 ms 内抛 `OcrTimeout`（`stage:"timeout"`, `code:"OCR_TIMEOUT"`）。
7. **错误分级**：`stage` ∈ `render|ocr|lang`（来自 ps1）/ `spawn|timeout|parse|input`（Node 侧新增），`code` ∈ `OCR_FAILED|NONZERO_EXIT|BAD_JSON|OCR_TIMEOUT|EINVAL|ESPAWN...`，便于上层决定是「换语言」「降 DPI」还是「放弃这页」。
8. **进程启动开销约 0.5 s**：单页端到端 1.1–1.5 s，其中 render+ocr 只有 0.6–1.0 s。批量场景建议一次进程处理多页（当前 API 是一次一页，并发弥补）。
9. **可配置项**：`DSH_OCR_POWERSHELL` 环境变量可覆盖 PowerShell 路径（有 `pwsh` 的机器可指过去，但注意 §1.1 的 .NET Core 差异）。

---

## 9. 最终结论

**链路能用，且是纯 OS 自建（零第三方依赖、零下载）**：`Windows.Data.Pdf` 渲染 + `Windows.Media.Ocr` 识别，在 Windows PowerShell 5.1 上通过 `AsTask(...).GetAwaiter().GetResult()` 等待 WinRT 异步操作，全流程实测通，中文 `zh-Hans-CN` 真实生效。**单页平均耗时**：纯链路 740 ms（render 385 + ocr 252），端到端 1244 ms（含约 503 ms 的 PowerShell 进程启动）。

**适合的页**：单栏、字号 ≥ 小五、扫描或数字印制的**纯文字页**（中英文均可）——这类页可以拿来做全文检索、粗读摘要、关键词抽取，质量够用。

**不适合的页**：任何**表格/术语表/双列对比表**（顺序会崩成不可读串）、**双栏正文**（会串行）、**带公式/上下标/希腊字母**的页、**页眉页脚小字与页边行号**（默认 MaxSide 下会丢或混入正文）。这类页请改用 PDF 文字层或视觉模型，不要用本链路。另外中文输出**每个汉字一个空格**、标点系统性错误（`——`→`一 一`、`①`→`0`），**不能拿 OCR 结果直接当引文**。

**Node 侧三件必须注意**：① `-ExecutionPolicy Bypass` 不能省；② ps1 不能有 Mandatory 参数（会挂住）；③ stdio 要做 pipe→文件 的降级（本机沙箱下 pipe 必 EPERM），并且给子进程树级超时兜底。

---

## 10. 复现方式

```powershell
# 1) 能力探测
C:\Users\lenovo\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe -e "
import('file:///C:/Users/lenovo/Documents/deepseek-harness/default-workspace/humanities-kb/lib/ocr/ocr.mjs')
  .then(m => m.detectOcrCapabilities()).then(o => console.log(JSON.stringify(o,null,2)))"

# 2) 单页 OCR（中文扫描书 p6，200 DPI）
C:\Users\lenovo\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe -e "
import('file:///C:/Users/lenovo/Documents/deepseek-harness/default-workspace/humanities-kb/lib/ocr/ocr.mjs')
  .then(m => m.ocrPdfPage({pdfPath:'C:/Users/lenovo/Documents/LightPDF Editor/当代叙事学当代世界学术名著7521-复制_拆分.pdf', page:6, dpi:200}))
  .then(r => console.log(r.image, r.ms, r.lines.length))"

# 3) 直接调 ps1（观察 stdout 只有一行 JSON）
powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass `
  -File .\humanities-kb\lib\ocr\ocr-page.ps1 `
  -PdfPath "C:\Users\lenovo\Downloads\EJAET-12-9-37-52.pdf" -Page 1 -Dpi 200 -Lang en-US
```

---

## 11. 交付文件与验证证据

| 文件 | 说明 |
|---|---|
| `lib/ocr/ocr-page.ps1` | PDF 页 → PNG → OCR，stdout 单行 JSON |
| `lib/ocr/ocr-image.ps1` | 图片 → OCR（含超大图 `BitmapTransform` 降采样） |
| `lib/ocr/ocr.mjs` | Node ESM 封装：`ocrPdfPage` / `ocrImage` / `detectOcrCapabilities` / `OcrError` / `resultToText` |
| `reports/ocr-verification.md` | 本报告 |
| `reports/assets/en-paper-p4.png` | EJAET p4 渲染证据（表格崩塌页） |
| `reports/assets/cn-book-p6.png` | 当代叙事学 p6 渲染证据（页眉丢行、页边行号、破折号） |
| `reports/assets/cn-book-p7.png` | 当代叙事学 p7 渲染证据（2 列表格插序） |
| `reports/assets/cn-paper-p1.png` | 世说新语 p1 渲染证据（脚注、`◇`/`①` 崩坏） |
| `.verify/` | 验证脚本（`v1`–`v6` 集成/边界测试、`render-evidence.ps1`、`results.json` 原始数据） |

![当代叙事学 p6](assets/cn-book-p6.png)
