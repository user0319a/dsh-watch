# dsh-watch

DSH（DeepSeek Harness）官方版本监测。每天四次自动检查，**检测到新版本就开 Issue 并 @ 你发邮件通知**。

> 不依赖本机开机状态 —— 跑在 GitHub Actions 上，机器关着也照常监测。

---

## 监测什么

本仓库跑**两套完全独立的监测**，互不干扰：

| 套 | 监测对象 | 判断依据 | 状态文件 | 工作流 |
|---|---|---|---|---|
| **内核版** | `@deepseek-ai/dsh`（CLI / Web 运行时） | npm registry + GitHub Release | `state.json` | `dsh-version-check.yml` |
| **桌面版** | DSH 桌面客户端 | CDN 更新清单 + 安装包 | `state-desktop.json` | `desktop-version-check.yml` |

两者用不同的 Issue 标题前缀、不同的并发组，**可以同时跑、不会互相阻塞**。

---

## 运行节奏

| 项 | 值 |
|---|---|
| 频率 | 每天 **4 次** |
| 北京时间 | **09:17 / 15:17 / 18:17 / 21:17** |
| cron（UTC） | `17 1,7,10,13 * * *` |
| 手动触发 | Actions 页面 → 选工作流 → **Run workflow** |

> ⚠️ GitHub 的 cron **不保证准点**，高峰期可能延迟几分钟到几十分钟，属官方行为。
> 检测「官方是否发新版」不受影响。

> 🔴 **2026-11-14 改动：分钟 `:00` → `:17`。** GitHub 官方文档写明：`schedule` 在高负载时会延迟，
> 负载足够高时**排队任务会被丢弃**，而**高负载时段正是每个整点**。实测遇到过极端情况——
> 2026-11-13 那班槽位为 UTC 13:00，实际 **17:24** 才执行（拖了 **4h24m**），Issue 正文里因此出现了「凌晨」时间。
> 错开整点可降低此类概率。**注意：GitHub 不保证准点，这只能降低概率、不能根除。**

> 📌 **Issue 正文新增两行诊断**：`触发槽位`（= `github.event.schedule`，计划触发时的原始 cron）
> 与 `实际执行`（= `github.run_started_at`）。两者一对比即可区分「调度延迟」还是「槽位异常」。
> 这两行**走 env 传递而非直接写模板**——反引号在未加引号的 heredoc 里会触发命令替换，直接写会让该行变空。

---

## 内核版：五重判据

只盯 `dist-tags` 会**漏报** —— 实测见过包已上线、tag 还没切的情况。所以五条判据并行，按**灵敏度**排列：

| # | 判据 | 数据源 | 灵敏度 |
|---|---|---|---|
| 1 | **npm 版本列表出现新版本号** | `registry.npmjs.org/@deepseek-ai/dsh` 的 `versions` | **最早**（包一上线就发现，不等 tag） |
| 2 | **master 出现 `release-*` 提交** | `api.github.com/repos/deepseek-ai/deepseek-harness/commits?sha=master` | 次早（官方发版前会并分支） |
| 3 | npm dist-tags 变化 | `registry.npmjs.org/-/package/@deepseek-ai/dsh/dist-tags` | 较晚（等官方切 tag） |
| 4 | GitHub Release 建立 | `api.github.com/.../releases?per_page=100` | 较晚（等官方建 release） |
| 5 | **release 已发但 npm 无包** | 用判据 4 的 tag 版本号去撞判据 1 的 `versions` 列表 | **状态提示**（不是新版本信号，是「能不能装」的判断） |

> ⚠️ **第 5 条是 2026-11-11 新增**：官方有时**先建 release、后上 npm 包**（`0.2.2-rc.2` 实测：release 已发，npm 仍 E404）。
> 前四条只会说「有新版本」，不看第 5 条会误以为能装。命中时输出：
> `⚠️ GitHub release dsh-v0.2.2-rc.2 已发布，但 npm 尚无 0.2.2-rc.2 包（暂时无法安装，需等待发包）`

**实测案例**：`0.2.1-alpha.4` 的包先上线，dist-tag 到稍后才切，Release 建得更晚。
只靠旧判据那次报了「无变化」—— 这就是扩充判据的原因。

---

## 桌面版：四重信号

桌面版**不走 npm、也没有独立 GitHub tag**：

- `@deepseek-ai/dsh-desktop` 请求 npm registry 返回 **404**（从未发布到 npm）
- 仓库 31 条 release 里含 `desktop` 的 tag 为 **0 条**

**它唯一的真实发布渠道是 CDN 更新清单**，所以监测 `download.deepseek.com`：

| # | 信号 | 数据源 | 回答什么问题 |
|---|---|---|---|
| 1 | 清单 `version` + `releaseDate` | `dsh-desk/feeds/win-x64/nightly.yml`<br>`dsh-desk/feeds/mac-arm64/nightly-mac.yml` | **有没有新版**（核心） |
| 2 | 安装包 `Last-Modified` + 大小 | `desktop/dsh-latest-windows-x64.exe`<br>`desktop/dsh-latest-macos-arm64.dmg` 的 HEAD | 包是否重新上传（能抓「清单没变但包重传」） |
| 3 | 「已知限制」条目数与哈希 | `apps/desktop/README.zh.md` 的 `## 已知限制` 小节 | **已报告的 bug 修没修** |
| 4 | release 正文里的桌面端条目 | GitHub releases API，筛含「桌面端 / Desktop」的行 | 这次具体改了什么 |

> ⚠️ **`latest.yml` / `latest-mac.yml` 实测 404** —— 官方至今**只发 Nightly 通道，没有稳定版**。
> 清单文件名固定带 `nightly`，**不要改成 latest**。

所有请求带 **3 次重试**（官方 CDN 和 GitHub 都实测出现过 502 / 超时）。

---

## 通知方式

两个工作流的行为一致：

1. 用**变化内容**算一个 sha256 前 12 位当**去重指纹**
2. 若已存在**同标题的未关闭 Issue** → **追加评论**，不重复开
3. 否则新建 Issue，正文开头 `@user0319a` 触发邮件

> 📌 **2026-10-28 变更：去掉了 `--assignee`。**
> 原先同时用 `@` 和 `assign` 做"双保险"，实测发现一次发版会收到**两封邮件**：
> 第一封是 `@` 触发的完整正文，第二封是 assign 触发的、只有一句 `Assigned #N to @user0319a` 的空通知 —— 纯噪音。
> 现在只保留正文 `@`。
>
> ✅ **2026-10-30 已实测验证（rc.5）**：两套各发一封完整正文邮件 ——
> 内核版 #11（11:03）、桌面版 #12（11:12），**均无 `Assigned` 空通知**，`@` 单独足以送达。
>
> ⚠️ **判据澄清**：通过标准是「**没有**那封 `Assigned #N` 空邮件」，
> **不是**「总共只来一封」。两套监测各开自己的 Issue、各发一封完整正文属**设计如此**。

| 套 | Issue 标题格式 | 去重搜索键 |
|---|---|---|
| 内核版 | `0.2.2-rc.2🧠🆕` | `0.2.2-rc.2🧠` |
| 桌面版 | `0.2.2-rc.2🖥️🔴` | `0.2.2-rc.2🖥️` |

> 🔴 **2026-11-11 修正**：此前两套的标题格式**都是「版本号+图标」**、去重搜索键**都只用版本号** ——
> 导致桌面版检测到同一版本时，**搜到了内核版的 Issue 并追加评论**（Issue #18 实测），
> 表现为「标题是内核版图标、最新评论却是桌面版内容」，且桌面版变化因「不带 @」**不触发邮件**。
> **现在两套各带端标识（`🧠` 内核 / `🖥️` 桌面），标题与搜索键都分开**，四项交叉检测确认无撞车。

> 📌 **版本号来源**：从「本次变化内容」里提取，**不是**取 `alpha` 通道的值。

- 任一数据源不可达 → 该项**不参与比对**，且**不用空值覆盖上次成功值**
- `state.json` / `state-desktop.json` 的 `lastRunOk` 字段：`full` / `partial` / `failed`
- **只有 `full`** 才允许通知，避免网络故障造成误报

> 曾经的实际事故：GitHub 查询失败被当成「版本变化」，写入假变更并清空状态，
> 导致下次成功运行时**又比对出一次假变化**。这就是加这条规则的原因。

### 桌面版的「升级建议」结论

桌面版 Issue 正文开头会先给一句结论，不用逐条读变化：

| 等级 | 图标 | 触发条件 |
|---|---|---|
| `trial` | 🟢 | 出现稳定版清单 `latest*.yml`，**或**「已知限制」条数**减少** |
| `wait` | 🔴 | 已知限制条数**增加**，**或**版本变了但条数不变 |
| `info` | ℹ️ | 仅安装包/清单重传（版本号未变），或信息不足 |

依据：桌面版长期是 rc 预发布，官方把没修完的问题写在 README 的「已知限制」里。
**该清单条数减少，才说明用户能感知的问题真的被修了**；条数不变通常只是功能增补。

正文还会列出 `旧条数 → 新条数`、**🆕 新增的已知限制**、**✅ 已消除的已知限制**（逐条文本比对）、是否已发布稳定版。

> 📌 2026-10-24 已用真实 Issue 验证通过（#6）。

### 关于 Issue 编号

**Issue 编号是仓库级全局递增、永不复用**，且 **Issue 与 PR 共用同一序列**。

所以会出现「Open 只有 9 条、最新却是 #10」的情况 —— 中间消耗掉的编号来自已删除的 Issue 或创建过的 PR。
**这不是 bug**，无需处理。

---

## 文件说明

| 文件 | 作用 |
|---|---|
| `check-dsh-release.mjs` | 内核版检测脚本 |
| `check-dsh-desktop.mjs` | 桌面版检测脚本 |
| `state.json` | 内核版状态快照，**由 workflow 自动 commit 回仓库** |
| `state-desktop.json` | 桌面版状态快照，同上 |
| `.github/workflows/dsh-version-check.yml` | 内核版工作流 |
| `.github/workflows/desktop-version-check.yml` | 桌面版工作流 |

---

## ⚠️ 手工提交注意

**本仓库有两条每次运行都会自动 `git push` 的流程** —— 内核版和桌面版各一条，它们会在每天四次的计划任务里，
把 `state.json` / `state-desktop.json` 提交回 `main`。

**所以你手工提交其他文件（比如改这个 README）时，可能和它们撞车。**

### 撞车是什么样

```
! [rejected]        main -> main (fetch first)
error: failed to push some refs to 'https://github.com/user0319a/dsh-version-watch'
hint: Updates were rejected because the remote contains work that you do not
hint: have locally.
```

Git 拒绝**非快进推送** —— 你基于的 `main` 已经落后于远端了。

### 手工侧怎么处理

**在网页上编辑不会遇到这个问题**（GitHub 页面每次都是基于最新提交）。
**只有在本地 `git push` 时才需要**：

> 💡 **2026-11-14 补记：本目录 `云端\` 只是留档副本，不是 git 仓库**（无 `.git`）。
> 之前「只能网页手工覆盖」的说法已被取代——实际可以用 GitHub Contents API 直接推送
> （`PUT /repos/{owner}/{repo}/contents/{path}`，带上当前 `sha` 即可）。
> 本次两份 workflow 就是这样推上去的（commit `d1b9f39` / `ab93d30`），无需手工粘贴。

**网页上编辑同样可以**（GitHub 页面每次基于最新提交，不会撞车）。

```bash
git pull --rebase --autostash
git push
```

`--autostash` 会把未提交的改动先搁起来、rebase 完再放回，**避免"工作区不干净"再失败一次**。

### 工作流侧已经容错

两个 workflow 的「提交状态快照」步骤都是：

1. 先直接 `git push`
2. **被拒则 `git pull --rebase --autostash` 后重试一次**
3. 仍失败只打印警告并 `exit 0` —— **job 不标红**，因为状态快照没存上只损失一次基线，
   下次运行会重新比对并自动纠正，**不影响「是否发现新版本」这个核心功能**

> 📌 **为什么不把 `git push` 失败当 job 失败**：2026-10-23 实际发生过一次 ——
> 手工提交 README 与 17:38 那次检测同时写 `main`，状态推送被拒，整个 job 标红。
> 但那次检测本身是成功的，标红属于**代价不对等的误报**。

### 错开时间的小建议

计划任务在**北京时间 09:17 / 15:17 / 18:17 / 21:17** 附近运行（GitHub cron 可能延迟几分钟到几十分钟）。
需要手工 commit 时，**避开这四个时间点前后半小时**，撞车概率会低很多。

---

## 本地调试

脚本支持 `DRY_RUN=1`：**只打印，不写状态文件**。

```bash
# 内核版
DRY_RUN=1 node check-dsh-release.mjs

# 桌面版
DRY_RUN=1 node check-dsh-desktop.mjs
```

Windows 本机调试桌面版时需加 `--use-system-ca`：

```powershell
$env:DRY_RUN="1"; node --use-system-ca check-dsh-desktop.mjs
```

> ⚠️ 原因：本机 Node 对 `api.github.com` / `raw.githubusercontent.com` 报
> `UNABLE_TO_VERIFY_LEAF_SIGNATURE`（证书链验不过），而系统证书库能通 ——
> 属**本机环境问题，不是脚本 bug**。
> **GitHub Actions 的 Ubuntu runner 不受影响**，所以云端不需要这个参数（脚本里也刻意保留严格 TLS 校验）。

---

## 设计取舍

**为什么用 GitHub Actions 而不是本机计划任务**
本机计划任务依赖开机。实测有过**连续 6 天一次都没跑成**的情况（机器在触发时刻一直关着），
而 GitHub Actions 不依赖本机状态，还能直接发邮件。

**为什么两套状态文件分开**
两套监测的判据、数据源、频率都不同。共用状态文件会让两边的基线互相干扰，
出问题时也无法判断是哪一套的基线坏了。

**为什么状态文件要 commit 回仓库**
GitHub 的 runner 是**无状态**的，每次都是全新容器。不把上次状态提交回去，就**没有基线可比对**，
每天只会反复报「首次运行」。

---

## 许可

个人自用项目，无授权声明。
