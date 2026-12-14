# 把 humanities-kb 发布到 GitHub：一位人文学者的操作手册

> 这份手册假设你**不需要懂 Git**。所有需要敲命令的地方，都已经替你做完；
> 剩下的是「注册账号 → 点几下鼠标 → 点发布」。全程约 30 分钟，其中 20 分钟是等邮箱验证。

---

## 0. 先看清：现在到哪一步了

| 事项 | 状态 |
| --- | --- |
| 插件源码目录 | ✅ `C:\Users\lenovo\Documents\deepseek-harness\default-workspace\humanities-kb` |
| 本地 Git 仓库（版本历史） | ✅ 已建好，首个提交 `v2.0.4: 首次公开发布`，707 个文件 |
| 许可证 / 安全策略 / 更新日志 / 贡献说明 | ✅ 已写好（`LICENSE`、`SECURITY.md`、`CHANGELOG.md`、`CONTRIBUTING.md`） |
| 发布前安全自检 | ✅ 通过，0 阻断项（报告见 `docs/发布前安全审查-2026-12-14.md`） |
| 书籍数据、卡片、索引、API Key | ✅ 全部不在仓库里 |
| GitHub 账号 | ✅ Arliany（已 API 核验） |
| 远程仓库地址 | ⏳ 待发布：目前**有意不设** remote——有 remote 时 GitHub Desktop 不显示「Publish repository」，只会报仓库不存在；发布后它会自动设成 `https://github.com/Arliany/humanities-kb.git` |
| 提交 / 推送拦截钩子 | ✅ 已装（`.githooks`），实测能拦住带密钥的提交 |
| 从本机推送到 GitHub | ⬜ 待你点「Publish」 |
| 发布 v2.0.4 版本页（Release） | ⬜ 待你点「Publish release」 |

**所以你只剩三件事：注册账号、登录 GitHub Desktop、点发布。** 下面一件件来。

---

## 1. 五个词，够用了

不必学 Git。只要知道这五个词在说什么，后面就不会慌。

| 词 | 书房里的对应 | 在你这里具体指 |
| --- | --- | --- |
| **仓库**（repository） | 一个书柜 | `humanities-kb` 这个文件夹 |
| **提交**（commit） | 给这一摞稿子拍一张快照，收进柜子，贴张便签写"今天改了什么" | 现在已经有一张：`v2.0.4: 首次公开发布` |
| **推送**（push） | 把柜子里的存档复印一份寄到 GitHub 的仓库 | 待做 |
| **标签**（tag） | 在某个快照上盖一个"v2.0.4"的戳 | 待做（建 Release 时会自动盖） |
| **发布**（Release） | 在书柜门口贴一张告示：这一版叫什么、改了什么、从哪下载 | 待做 |

关键认知：**GitHub 上的东西是"寄出去的复印件"，本地文件夹才是原件。**
以后所有修改都在本地做，改完再"提交 + 推送"。推错了不会毁掉原件。

---

## 2. 第一步：注册 GitHub 账号（约 15 分钟）

1. 打开 <https://github.com/signup>
2. 邮箱填你自己的邮箱（就是能收到验证信的那个），设置密码（**别用你在别处的密码**）。
3. **用户名**（username）要慎重，它会成为网址的一部分：`https://github.com/你的用户名/humanities-kb`。
   - 只能用字母、数字、连字符（`-`），不能有空格和中文；
   - 已定为 `Arliany`——短、好念；改名会让旧链接失效，就定这个；
   - 以后能改，但改了别人收藏的旧链接会失效（GitHub 会自动跳转，但尽量一次定好）。
4. 去邮箱点验证链接。
5. **开启两步验证**（现在 GitHub 强制要求）：
   右上头像 → Settings → Password and authentication → Two-factor authentication → 用手机上的
   验证器应用（Microsoft Authenticator / Google Authenticator）扫码。
   **把恢复码抄在纸上收好**——手机丢了就靠它。

> 用户名已核验：`Arliany`（GitHub id 353932018）。本手册与仓库里的地址均已指向它。
> 我会把仓库的远程地址、`package.json` 里的主页字段一次配好。

---

## 3. 第二步：安装并登录 GitHub Desktop（约 5 分钟）

GitHub Desktop 是 GitHub 官方的图形客户端。你不用敲命令，它替你管提交和推送。

**安装**：你已经装好了 GitHub Desktop（我试过用 winget 替你自动装，卡在下载，已中止；没装就点 <https://desktop.github.com/>，双击安装即可）。

**登录**：

1. 打开 GitHub Desktop；
2. 菜单 `File → Options → Accounts → Sign in to GitHub.com`；
3. 浏览器会弹出授权页 → 点 `Authorize desktop` → 回到桌面客户端，显示你的头像即成功。

**装不上怎么办**（网络/权限问题）：

- 换用命令行方式，见本文 [附录 A](#附录-a命令行方式);
- 或者：先在网页上建空仓库，再用"网页上传"（不推荐，会丢掉版本历史，见附录 B）。

---

## 4. 第三步：把本地仓库发布上去（约 2 分钟）

1. GitHub Desktop 菜单 `File → Add local repository…`；
2. 选择文件夹：
   `C:\Users\lenovo\Documents\deepseek-harness\default-workspace\humanities-kb`
3. 如果提示"这不是一个 Git 仓库"，说明选错了父目录，退回去重选 `humanities-kb` 本身；
4. 右上角点 **`Publish repository`**；
5. 弹窗里：
   - **Name**：`humanities-kb`（保持）
   - **Description**：`人文社科深度阅读与知识库：把书读成可追溯、可复核、可搬走的知识卡（DeepSeek Harness 插件）`
   - **Keep this code private**：**取消勾选**（你要公开）
6. 点 **`Publish repository`**，等进度条走完。

**验收信号**：打开 `https://github.com/Arliany/humanities-kb`，能看到 README、
LICENSE、704 个文件，以及一次提交。看不到 `tmp/`、`reports/` 子目录、任何 `.sqlite`——这就对了。

> 如果 GitHub 上出现了 `tmp/` 或 `docs/` 以外的杂项，先别慌，也不要自己删仓库。
> 把截图发我，我判断是 `.gitignore` 失效还是被强加了文件。

---

## 5. 第四步：发 v2.0.4 的 Release（约 3 分钟）

"Release"是给这一版盖戳的告示页，别人下载、引用都看它。

1. 打开 `https://github.com/Arliany/humanities-kb/releases/new`
2. **Choose a tag** → 输入 `v2.0.4` → 点 `Create new tag: v2.0.4 on publish`
3. **Target**：`main`
4. **Release title**：`v2.0.4 · 首次公开发布`
5. **Describe this release**：把下面这段粘进去（也可以直接从 `CHANGELOG.md` 复制）

   ```text
   首次公开发布。

   - 人文社科深度阅读：导入 PDF → 分章 → 影印本本地 OCR 解锁 → 按学科协议逐章精读
   - 五类知识卡（概念 / 论证 / 细读 / 章节笔记 / 全书概览），带出处与页状态
   - 证据与主张分开存，认识论状态显式记录；质量门只推进章节，不替你下结论
   - hkb_ask：任何会话直接向知识库提问，只依据检索到的证据作答，证据不足报缺口
   - 导出 zip 迁移；合并导入有冲突报告，不静默覆盖
   - 许可：MIT
   ```

6. 点 **`Publish release`**。

**验收信号**：仓库首页右侧出现 `Releases · v2.0.4`，点进去能看到 `Source code (zip)` 下载链接。

---

## 6. 以后改一次代码，怎么发新版（每次约 5 分钟）

这就是"版本管理"的全部。顺序不能颠倒：

| 步 | 做什么 | 在哪做 |
| --- | --- | --- |
| 1 | 改代码 / 改文档 | 本地（找我改，或你自己改） |
| 2 | 跑发布前自检 | 双击 `check-release.cmd`，看到"结论：通过"才继续 |
| 3 | 提交 | GitHub Desktop 左下角：`Summary` 写一句"修复：面板编辑卡片丢字段" → `Commit to main` |
| 4 | 改版本号 | `package.json` 的 `version` + `CHANGELOG.md` 加一节（这一步可以让我做） |
| 5 | 推送 | GitHub Desktop 顶部 `Push origin` |
| 6 | 发版 | 网页 `Releases → Draft a new release`，tag 填 `v2.0.5` |

**版本号怎么升**（语义化版本，别人靠它判断要不要升级）：

| 你改了什么 | 版本号 | 例 |
| --- | --- | --- |
| 修 bug、改文档、调措辞 | 末位 +1 | 2.0.4 → **2.0.5** |
| 加新功能、加新工具、加新学科协议 | 中间 +1，末位归零 | 2.0.5 → **2.1.0** |
| 改了数据结构、旧知识库要迁移才能用 | 首位 +1 | 2.1.0 → **3.0.0** |

---

## 7. 每次推送前的 5 分钟安全检查

脚本能查的：双击 `check-release.cmd`，它会告诉你版本库里有没有密钥、书籍数据、
超大文件、本机绝对路径。看到 `结论：通过。` 才推。

脚本查不出、必须人眼看的：

- [ ] 这次新加的文件里，有没有 `.env`、截图里的 Key、`config/panel.json`；
- [ ] 有没有把某本书的 PDF、`cards/` 目录、`humanities-kb-live/` 拖进仓库；
- [ ] README 新截图里，有没有露出他人文章页面、书页正文、邮箱；
- [ ] 有没有把**未发表的手稿**或**他人未刊论文的 OCR 全文**放进去（学术伦理，比技术问题更严重）。

一次全部打勾，再点 Push。

**另外，仓库里已经装好两道自动闸门**（`.githooks/`，不需要你操作）：

- 每次**提交**：只查你这次改动的文件，几秒出结果，含密钥就拒绝提交；
- 每次**推送**：把整个版本库再扫一遍，过了才允许发往 GitHub。

所以哪怕你忘了双击 `check-release.cmd`，带 `ghp_`、`sk-`、`.env`、`panel.json`、
书籍数据的内容也推不出去。它只认 `git` 和 `grep`，GitHub Desktop 自带的环境就能跑。

万一被拦：按提示把文件撤出暂存区（`git restore --staged 文件名`），确认没泄漏再提交。
确属测试样本、要强制放行，才用 `git commit --no-verify`——那一步等于明知故犯。

---

## 8. 出了事怎么办

| 症状 | 处置 |
| --- | --- |
| Publish 卡住 / 报 `443` / 超时 | 先在浏览器打开 github.com 确认能访问；能开就重试一次。仍失败 → GitHub Desktop `File → Options → Advanced` 里设置你本机的代理端口（如果有），或换网络（手机热点）再试 |
| 提示认证失败 / 一直让你登录 | `File → Options → Accounts → Sign out`，再 `Sign in` 一次 |
| 不小心推了不该推的文件 | **不要慌，也不要删仓库**。在 Desktop 的 `History` 里能看到那次提交；把文件从仓库移除需要一点 Git 操作，交给我做——原则是：已经推出去的历史不做"抹除"，用新的提交改正，并在 README 里说明 |
| 仓库名想改 | 网页 `Settings → Rename`，旧地址会自动跳转 |
| 想改成私有 / 再改回公开 | 网页 `Settings → Danger Zone → Change repository visibility` |
| 忘记密码 / 手机丢了 | 用注册时抄下的恢复码；所以第 2 步要你抄在纸上 |
| 想删掉整个仓库重来 | 网页 `Settings → Danger Zone → Delete this repository`（要输入仓库名确认）。本地文件夹不受影响，随时可以重新发布 |

---

## 9. 三件必须记住的事

1. **GitHub 不是备份。** 它是一份"寄出去的复印件"。完整的版本历史在本地
   `humanities-kb\.git` 里——建议把这个文件夹整个复制一份到移动硬盘，一学期一次。
   学者最怕的不是代码丢，是稿子丢。
2. **公开 = 永久。** fork、镜像、搜索引擎缓存都可能留下副本。发布前把"不该公开的"
   想清楚；`LICENSE`（MIT）意味着别人可以修改、商用，只需保留你的署名。
3. **面板不要暴露到公网。** 它没有登录，只该在 `127.0.0.1` 上跑。细节见 `SECURITY.md`。

---

## 附录 A：命令行方式

如果 GitHub Desktop 装不上，用命令行（需要先装 [Git for Windows](https://git-scm.com/download/win)）：

```bash
cd "C:/Users/lenovo/Documents/deepseek-harness/default-workspace/humanities-kb"

# 先自检
node scripts/preflight-release.mjs

# 关联远程仓库（已按你的用户名设好）
git remote add origin https://github.com/Arliany/humanities-kb.git

# 首次推送；浏览器会弹出登录窗口，授权即可
git push -u origin main

# 以后每次：自检 → 提交 → 推送
node scripts/preflight-release.mjs
git add -A
git commit -m "修复：一句话说明改了什么"
git push
```

前提：网页上已经建好**空的** `humanities-kb` 仓库（不要勾选 "Add a README file"，
否则会和你本地的历史打架）。

---

## 附录 B：一页纸速查

```text
仓库位置   C:\Users\lenovo\Documents\deepseek-harness\default-workspace\humanities-kb
网页地址   https://github.com/Arliany/humanities-kb
发版页     https://github.com/Arliany/humanities-kb/releases

发布前     双击 check-release.cmd → 看到"结论：通过"
提交       GitHub Desktop 左下角 Summary 写一句 → Commit to main
推送       顶部 Push origin
发新版     网页 Releases → Draft a new release → tag vX.Y.Z

不许入库   书籍 PDF / cards/ / humanities-kb-live/ / *.sqlite / panel.json / .env / 任何 Key
```
