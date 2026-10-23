# dsh-version-watch

DSH（DeepSeek Harness）官方版本监测。每天三次自动检查，**检测到新版本就开 Issue 并 @ 你发邮件通知**。

> 不依赖本机开机状态 —— 跑在 GitHub Actions 上，机器关着也照常监测。

---

## 监测什么

本仓库跑**两套完全独立的监测**，互不干扰：

| 套         | 监测对象                               | 判断依据                      | 状态文件             | 工作流                      |
| ---------- | -------------------------------------- | ----------------------------- | -------------------- | --------------------------- |
| **内核版** | `@deepseek-ai/dsh`（CLI / Web 运行时） | npm registry + GitHub Release | `state.json`         | `dsh-version-check.yml`     |
| **桌面版** | DSH 桌面客户端                         | CDN 更新清单 + 安装包         | `state-desktop.json` | `desktop-version-check.yml` |

两者用不同的 Issue 标题前缀、不同的并发组，**可以同时跑、不会互相阻塞**。

---

## 运行节奏

| 项          | 值                                         |
| ----------- | ------------------------------------------ |
| 频率        | 每天 **3 次**                              |
| 北京时间    | **09:00 / 15:00 / 21:00**                  |
| cron（UTC） | `0 1,7,13 * * *`                           |
| 手动触发    | Actions 页面 → 选工作流 → **Run workflow** |

> ⚠️ GitHub 的 cron **不保证准点**，高峰期可能延迟几分钟到几十分钟，属官方行为。
> 检测「官方是否发新版」不受影响。

---

## 内核版：四重判据

只盯 `dist-tags` 会**漏报** —— 实测见过包已上线、tag 还没切的情况。所以四条判据并行，按**灵敏度**排列：

| #    | 判据                             | 数据源                                                       | 灵敏度                               |
| ---- | -------------------------------- | ------------------------------------------------------------ | ------------------------------------ |
| 1    | **npm 版本列表出现新版本号**     | `registry.npmjs.org/@deepseek-ai/dsh` 的 `versions`          | **最早**（包一上线就发现，不等 tag） |
| 2    | **master 出现 `release-*` 提交** | `api.github.com/repos/deepseek-ai/deepseek-harness/commits?sha=master` | 次早（官方发版前会并分支）           |
| 3    | npm dist-tags 变化               | `registry.npmjs.org/-/package/@deepseek-ai/dsh/dist-tags`    | 较晚（等官方切 tag）                 |
| 4    | GitHub Release 建立              | `api.github.com/.../releases?per_page=100`                   | 较晚（等官方建 release）             |

**实测案例**：`0.2.1-alpha.4` 的包先上线，dist-tag 到稍后才切，Release 建得更晚。
只靠旧判据那次报了「无变化」—— 这就是扩充判据的原因。

---

## 桌面版：四重信号

桌面版**不走 npm、也没有独立 GitHub tag**：

- `@deepseek-ai/dsh-desktop` 请求 npm registry 返回 **404**（从未发布到 npm）
- 仓库 31 条 release 里含 `desktop` 的 tag 为 **0 条**

**它唯一的真实发布渠道是 CDN 更新清单**，所以监测 `download.deepseek.com`：

| #    | 信号                           | 数据源                                                       | 回答什么问题                               |
| ---- | ------------------------------ | ------------------------------------------------------------ | ------------------------------------------ |
| 1    | 清单 `version` + `releaseDate` | `dsh-desk/feeds/win-x64/nightly.yml`<br>`dsh-desk/feeds/mac-arm64/nightly-mac.yml` | **有没有新版**（核心）                     |
| 2    | 安装包 `Last-Modified` + 大小  | `desktop/dsh-latest-windows-x64.exe`<br>`desktop/dsh-latest-macos-arm64.dmg` 的 HEAD | 包是否重新上传（能抓「清单没变但包重传」） |
| 3    | 「已知限制」条目数与哈希       | `apps/desktop/README.zh.md` 的 `## 已知限制` 小节            | **已报告的 bug 修没修**                    |
| 4    | release 正文里的桌面端条目     | GitHub releases API，筛含「桌面端 / Desktop」的行            | 这次具体改了什么                           |

> ⚠️ **`latest.yml` / `latest-mac.yml` 实测 404** —— 官方至今**只发 Nightly 通道，没有稳定版**。
> 清单文件名固定带 `nightly`，**不要改成 latest**。

所有请求带 **3 次重试**（官方 CDN 和 GitHub 都实测出现过 502 / 超时）。

---

## 通知方式

两个工作流的行为一致：

1. 用**变化内容**算一个 sha256 前 12 位当**去重指纹**
2. 若已存在**同标题的未关闭 Issue** → **追加评论**，不重复开
3. 否则新建 Issue，并 **`@user0319a` + assign**（机器人自己开的 Issue 默认不通知仓库主，必须显式 @ 或 assign 才能触发邮件）

| 套     | Issue 标题格式               |
| ------ | ---------------------------- |
| 内核版 | `[DSH 新版本] <版本> 已发布` |
| 桌面版 | `[DSH 桌面版] <版本>`        |

> 📌 **版本号来源**：从「本次变化内容」里提取，**不是**取 `alpha` 通道的值。
> 原因：切 `next` 通道时 `alpha` 可能仍停在旧版，用它当标题会让**不同版本被判为同一个 Issue** 而挤在一起。

### 数据不完整时不通知

网络抖动是常态，**只有「检测到变化」且「本次数据完整」时才通知**：

- 任一数据源不可达 → 该项**不参与比对**，且**不用空值覆盖上次成功值**
- `state.json` / `state-desktop.json` 的 `lastRunOk` 字段：`full` / `partial` / `failed`
- **只有 `full`** 才允许通知，避免网络故障造成误报

> 曾经的实际事故：GitHub 查询失败被当成「版本变化」，写入假变更并清空状态，
> 导致下次成功运行时**又比对出一次假变化**。这就是加这条规则的原因。

---

## 文件说明

| 文件                                          | 作用                                               |
| --------------------------------------------- | -------------------------------------------------- |
| `check-dsh-release.mjs`                       | 内核版检测脚本                                     |
| `check-dsh-desktop.mjs`                       | 桌面版检测脚本                                     |
| `state.json`                                  | 内核版状态快照，**由 workflow 自动 commit 回仓库** |
| `state-desktop.json`                          | 桌面版状态快照，同上                               |
| `.github/workflows/dsh-version-check.yml`     | 内核版工作流                                       |
| `.github/workflows/desktop-version-check.yml` | 桌面版工作流                                       |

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
