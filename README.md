# dsh-watch

DSH（DeepSeek Harness）官方版本监测。GitHub Actions 每天四次，检测到新版本就开 Issue 并 @ 你发邮件。

> 不依赖本机开机 —— 机器关着也照常监测。

---

## 监测什么

**三套完全独立的监测**，互不干扰：

| 套         | 监测对象                                | 判据                         | 状态文件             | 工作流                      | 频率        |
| ---------- | --------------------------------------- | ---------------------------- | -------------------- | --------------------------- | ----------- |
| **内核版** | `@deepseek-ai/dsh`（CLI / Web 运行时）  | npm + GitHub Release         | `state.json`         | `dsh-version-check.yml`     | 每天 4 次   |
| **桌面版** | DSH 桌面客户端                          | CDN 更新清单 + 安装包        | `state-desktop.json` | `desktop-version-check.yml` | 每天 4 次   |
| **RSS 源** | 第三方观测站的 release / 提交 / 文档变化 | 比对已见 GUID                | `state-rss.json`     | `rss-watch.yml`             | 每天 2 次   |

> 📌 **RSS 那套是「独立 workflow」而非并进前两者** —— 因为拉取逻辑完全不同（RSS XML vs npm registry / CDN 清单），
> 且一个源失败不该拖累另一个。详见后文「第三方源」一节。

**运行节奏**：每天 4 次（北京 **09:17 / 15:17 / 18:17 / 21:17**），cron `17 1,7,10,13 * * *`。

> 🔴 **2026-11-14 改动：分钟 `:00` → `:17`**。原因见官方文档：`schedule` 在高负载时会延迟，
> 负载足够高时**排队任务会被丢弃**，而**高负载时段正是每个整点**。实测遇到过个别 run 被拖很久
> （2026-11-13 那班槽位 UTC 13:00，实际 17:24 才执行，拖了 4h24m）。错开整点可降低此类概率。
>
> 📌 **Issue 正文新增两行诊断**：`触发槽位`（= `github.event.schedule`，计划触发时的原始 cron）
> 与 `实际执行`（= `github.run_started_at`）。两者一对比，就能区分「调度延迟」还是「槽位异常」，
> 不必再靠猜。这两行**走 env 传递而非直接写模板**——因为反引号在未加引号的 heredoc 里会触发命令替换，
> 直接写会让该行变空。
> GitHub 的 cron 不保证准点，高峰期延迟几分钟到数十分钟属正常。

### 内核版：五重判据

官方**先发包、后切 tag**，只盯 dist-tags 会漏报：

| #    | 判据                         | 灵敏度   |
| ---- | ---------------------------- | -------- |
| 1    | npm 版本列表出现新版本号     | 最早     |
| 2    | master 出现 `release-*` 提交 | 次早     |
| 3    | npm dist-tags 变化           | 较晚     |
| 4    | GitHub Release 建立          | 较晚     |
| 5    | **release 已发但 npm 无包**  | 状态提示 |

> **第 5 条**：官方有时先建 release、后上 npm 包（`0.2.2-rc.2` 实测：release 已发，npm 仍 E404）。前四条只说「有新版本」，不看第 5 条会误以为能装。

### 桌面版：四重信号

桌面版**不走 npm、没有独立 GitHub tag**（`@deepseek-ai/dsh-desktop` 在 registry 返回 404，31 条 release 里 desktop tag 为 0）。唯一真实渠道是 **CDN 更新清单**：

| #    | 信号                           | 数据源                                           |
| ---- | ------------------------------ | ------------------------------------------------ |
| 1    | 清单 `version` + `releaseDate` | `dsh-desk/feeds/{win-x64,mac-arm64}/nightly.yml` |
| 2    | 安装包 `Last-Modified` + 大小  | `desktop/dsh-latest-*.exe` / `.dmg` 的 HEAD      |
| 3    | 「已知限制」条目与哈希         | `apps/desktop/README.zh.md` 的 `## 已知限制`     |
| 4    | release 正文的桌面端条目       | GitHub releases API                              |

> ⚠️ `latest.yml` / `latest-mac.yml` **返回 404** —— 官方至今只发 Nightly，无稳定版。清单名固定带 `nightly`。

所有请求带 3 次重试（CDN 和 GitHub 都出现过 502 / 超时）。

---

## 升级建议（桌面版 Issue 开头直接给结论）

| 优先级 | 等级      | 触发条件                           |
| ------ | --------- | ---------------------------------- |
| 1      | 🟢 `trial` | **有新的桌面端「严重问题修复」**   |
| 2      | 🟢 `trial` | 出现稳定版 `latest*.yml`           |
| 3      | 🟢 `trial` | 新增桌面端「迁移相关」条目         |
| 4      | ℹ️ `info`  | 迁移条目内容变了但总数未变         |
| 5      | 🟢 `trial` | 「已知限制」条数减少               |
| 6      | 🔴 `wait`  | 「已知限制」条数增加               |
| 7      | 🔴 `wait`  | 版本变了 + 限制不变 + 无新迁移条目 |
| 8      | ℹ️ `info`  | 仅安装包/清单重传                  |

**严重问题修复**（三条同时满足）：含 `桌面端|Desktop` + 含修复动词 + 命中严重类别（启动崩溃 / 数据安全 / 权限 / 资源泄漏 / 性能）。实测 9 条真实条目只捕获 1 条，其余全部正确跳过。

**迁移相关**：必须表达「Web/CLI 与桌面端之间」的数据/状态流转（跨端、迁移共享、插件、profile、会话数据、凭据共享）。

**去重**：同一条改动常出现在多个 release 正文，按文本去重保留最新 tag。不去重会误报。

---

## 通知方式

**每个新版本只发一封邮件。**

| 场景                       | 发邮件                      |
| -------------------------- | --------------------------- |
| 新建 Issue（新版本）       | ✅ 一封                      |
| 追加评论（同版本后续变化） | ❌ 不发，记录保留在 Issue 里 |
| 定时运行无变化             | ❌ 不发                      |

**Issue 标题**（版本号打头 + 端标识 + 结论图标）：

| 套     | 格式           | 去重搜索键    |
| ------ | -------------- | ------------- |
| 内核版 | `0.2.2-rc.2🧠🆕` | `0.2.2-rc.2🧠` |
| 桌面版 | `0.2.2-rc.2🖥️🔴` | `0.2.2-rc.2🖥️` |

> 图标：🆕 新包 / 🔀 切通道 / 🏷️ Release　　🟢 可试 / 🔴 不必升 / ℹ️ 待查
>
> **两套必须带端标识**：否则桌面版可能搜到内核版的 Issue 并追加评论（Issue #18 实测过）。

**两个已修的坑**：

- 去掉 `--assignee`（GitHub 把「创建」和「指派」当两个事件，各发一封）
- 评论不带 `@`（曾与创建共用含 `@` 的正文，每评一条再发一封）

**数据不完整时不通知**：任一数据源不可达 → 该项不参与比对、不用空值覆盖；只有 `lastRunOk=full` 才发邮件，避免网络故障误报。

---

## 文件

| 文件                                | 作用                                       |
| ----------------------------------- | ------------------------------------------ |
| `check-dsh-release.mjs`             | 内核版检测                                 |
| `check-dsh-desktop.mjs`             | 桌面版检测                                 |
| **`check-dsh-rss.mjs`**             | **第三方 RSS 补充检测**（2026-11-27 新增） |
| `state.json` / `state-desktop.json` | 状态快照（workflow 自动 commit 回仓库）    |
| **`state-rss.json`**                | **RSS 已见 GUID（同上自动 commit）**       |
| `.github/workflows/*.yml`           | **三个**工作流                             |

---

## 🔴 第三方源：`deepseek-watch.pages.dev`

**`check-dsh-rss.mjs` + `rss-watch.yml`** 拉取第三方站点 RSS，补两个现有监测的盲区：

| 盲区             | 现有监测       | RSS 源                                              |
| ---------------- | -------------- | --------------------------------------------------- |
| **仓库 commit**  | ❌ 只盯 release | ✅ `feat(ui-conversation): …` 这类**发版前**就能看到 |
| **官方文档正文** | ❌ 完全不看     | ✅ 逐页 diff（如 `create-message` 参数说明变化）     |

**订阅的源**（只用这两个，不订全量）：

- `https://deepseek-watch.pages.dev/feed/harness.xml` —— DSH release + 仓库提交（51 条）
- `https://deepseek-watch.pages.dev/feed/docs.xml` —— 官方 API 文档（16 条）

**排期**：`37 2,10 * * *`（UTC）= 北京 **10:37 / 18:37**，与另两个监测的 `:17` 错开，避免同一时刻抢 GitHub 排队。

### ⚠️ 它的定级**不可采信**

该站点给每条打 `[重要]/[值得看]/[轻微]/[未定级]`，**按「日志条数」定级**。实测反例：

> `0.2.3-alpha.2` 只有 **1 条**日志 → 它定为 `[轻微]`，
> 但那是**修 `cordis-plugin-loader` 启动失败的关键补丁**，而且桌面版跟进后又撤回。

**脚本已把这些前缀剥掉**，Issue 正文里也写了提示 —— 只报「有什么新条目」，影响自行判断。

### 为什么是独立 workflow 而不是并进现有两个

RSS 拉取逻辑和现有「npm registry + CDN 清单」完全不同；混在一起会让已有流程变复杂，且一个源失败会拖累另一个。独立后：

- 三个 workflow **互不影响**，任一失败不波及其他
- `state-rss.json` 独立，不和 `state.json` 抢提交
- 首次运行**只建基线不通知**，避免把 67 条历史全倒出来

---

## ⚠️ 手工提交注意

两个 workflow **每次运行都会自动 `git push`** 状态文件，所以你手工提交其他文件时可能撞车：

```
! [rejected] main -> main (fetch first)
```

**网页上编辑不会遇到**（GitHub 页面总基于最新提交）。**本地 `git push` 才需要**：

```bash
git pull --rebase --autostash
git push
```

`--autostash` 会先把未提交改动搁起、rebase 完再放回。

**工作流侧已容错**：直接 push 失败 → `git pull --rebase --autostash` 后重试一次 → 仍失败只告警不标红（状态没存上只损失一次基线，下次自动纠正）。

---

## 本地调试

```bash
# 内核版
DRY_RUN=1 node check-dsh-release.mjs

# 桌面版
DRY_RUN=1 node check-dsh-desktop.mjs
```

Windows 本机调试桌面版需加 `--use-system-ca`（本机 Node 对 `api.github.com` / `raw.githubusercontent.com` 报 `UNABLE_TO_VERIFY_LEAF_SIGNATURE`，属本机环境问题；Actions 的 Ubuntu runner 不受影响）。

---

## 其他

- **Issue 编号**：仓库级全局递增、永不复用，且与 PR 共用序列。「Open 4 条但最新是 #17」属正常。
- **去重只看 `--state open`**：已关闭的不参与去重，新版本照常开新 Issue。
- **仓库改名**：`dsh-version-watch` → `dsh-watch`（2026-11-05），旧链接自动跳转。
