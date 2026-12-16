// DSH 官方版本检测（GitHub Actions 版）
//
// 与本地版 check-dsh-release.ps1 的区别：
//   - 本地版触达 npm registry 用 `npm view`；云端无 npm CLI，直接请求 registry HTTP API
//   - 状态存放在仓库根目录的 state.json，每次跑完由 workflow commit 回去
//   - 有变化时向 GITHUB_OUTPUT 写 has_change=true，由 workflow 决定开 Issue
//
// 输入（环境变量）：
//   GITHUB_OUTPUT  由 Actions 提供，用于传递输出
//   DRY_RUN=1      只打印，不写 state.json（本地调试用）

import { readFileSync, writeFileSync, appendFileSync, existsSync } from 'node:fs';
// 2026-12-12：数迁移指南要读 npm tarball 的 tar 头，需要 gunzip。
import { gunzipSync } from 'node:zlib';

const STATE_FILE = 'state.json';
const UA = 'dsh-watch/1.0 (+https://github.com/user0319a/dsh-watch)';

// ---------- 工具 ----------
function log(msg) {
  console.log(msg);
}

function setOutput(key, value) {
  const out = process.env.GITHUB_OUTPUT;
  if (out) {
    appendFileSync(out, `${key}=${value}\n`, 'utf8');
  } else {
    log(`[output] ${key}=${value}`);
  }
}

async function fetchJson(url, timeoutMs = 30000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': UA, Accept: 'application/json' },
      signal: ctl.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/** 拉 XML/RSS 文本——第三方源响应不是 JSON。 */
async function fetchText(url, timeoutMs = 20000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': UA,
        Accept: 'application/rss+xml, application/xml, text/xml, */*',
      },
      signal: ctl.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

// ---------- 1. npm dist-tags ----------
// 用 registry 的 /-/package/<name>/dist-tags 端点，返回 { latest, next, alpha, ... }
//
// 🔴 2026-11-28 新增镜像兜底：16:55 那次运行，npm 与 GitHub 的数据同时停在旧版本
//   （npm 停在 alpha.2、gh master 停在 11-22），日志却判「无变化」—— 说明请求打到了
//   内容过期的缓存层，而脚本没有任何办法察觉。
//   借鉴 dshmarket 的做法（lib/catalog-npm.js 里就同时支持 npmmirror），
//   主源失败或数据可疑时自动改用镜像。
const NPM_REGISTRIES = [
  { id: 'npmjs', base: 'https://registry.npmjs.org' },
  { id: 'npmmirror', base: 'https://registry.npmmirror.com' },
];

// 依次尝试各 registry，返回第一个成功的结果
//
// 🔴 2026-12-05：每个 URL 都附加 cache-buster `?t=<毫秒时间戳>`。
//   起因：#159（09:07 UTC）运行时 alpha.4 已发布 2h46m，却仍拿到 49 个版本 / alpha.3；
//   同一天在 LAX 节点实测，诊断 workflow 拿到的是 50 / alpha.4。
//   npm registry 走 Cloudflare，`cache-control: public, max-age=300`，
//   个别边缘节点可能持有已过期但未及时回源的陈旧副本。
//   实测对比（本机）：无参数 → `cf-cache-status: HIT`；加 `?t=` → `MISS`（强制回源）。
//   时间戳每次运行都不同 ⇒ 缓存键必然不命中 ⇒ 一定拿到源站数据。
//   📌 npm registry 忽略未知 query 参数，行为与无参请求一致，不影响语义。
async function fetchFromRegistries(pathFn, what) {
  const tried = [];
  const bust = Date.now();
  for (const r of NPM_REGISTRIES) {
    const path = pathFn();
    const sep = path.includes('?') ? '&' : '?';
    const url = `${r.base}${path}${sep}t=${bust}`;
    try {
      const data = await fetchJson(url);
      if (tried.length > 0) log(`[npm] ${what}: 主源失败，已改用 ${r.id} ✅`);
      return { data, registry: r.id };
    } catch (e) {
      tried.push(`${r.id}=${e.message}`);
    }
  }
  log(`[npm] ${what}: 所有 registry 均失败（${tried.join('；')}）`);
  return { data: null, registry: null };
}

let npmTags = null;
let npmOk = false;
let npmTagRegistry = null;
{
  const { data, registry } = await fetchFromRegistries(
    () => '/-/package/@deepseek-ai/dsh/dist-tags',
    'dist-tags'
  );
  if (data && data.alpha) {
    npmTags = data;
    npmOk = true;
    npmTagRegistry = registry;
    log(`[npm] 可达（来源 ${registry}）`);
    for (const [k, v] of Object.entries(npmTags)) log(`  ${k} = ${v}`);
  } else if (data) {
    log('[npm] 异常: 返回内容无法解析出 dist-tags，本次不参与比对');
  } else {
    log('[npm] 本次 npm 数据不可用，将不参与比对、不覆盖上次状态');
  }
}

// ---------- 2. npm 版本列表 ----------
// 注意：这个列表是【比 dist-tags 更早的信号】。
// 官方发新版时先让包上线到 npm，之后才把 dist-tag 指过去。
// 2026-10-15 实测：alpha.4 的包已上线，但 dist-tag 仍指 alpha.3。
let npmVersions = [];
let npmVerOk = false;
{
  const { data, registry } = await fetchFromRegistries(
    () => '/@deepseek-ai/dsh',
    '版本列表'
  );
  if (data && data.versions) {
    npmVersions = Object.keys(data.versions);
    if (npmVersions.length > 0) {
      npmVerOk = true;
      log(
        `[npm] 版本总数: ${npmVersions.length}  最新三个: ${npmVersions.slice(-3).join(', ')}（来源 ${registry}）`
      );
    } else {
      log('[npm] 版本列表为空，本次不参与比对');
    }
  } else if (data) {
    log('[npm] 版本列表解析失败，本次不参与比对');
  } else {
    log('[npm] versions 获取失败');
  }
}

// ---------- 2b. 迁移指南覆盖度（2026-12-12 新增） ----------
// 为什么需要：
//   官方发版时常出现「release notes 说"需按升级指南适配"，但包里没几篇指南」的情况：
//     · v0.2.3-alpha.3 发布时缺 24 篇，直到 alpha.4 才补上
//     · v0.3.0-rc.1 有 50 条破坏性变更，但 upgrade-guide 里只有 1 篇
//   这类版本「能下载但没法安全升级」—— 只看版本号会误判成「可以升了」。
//
// 做法：下载 npm tarball（约 4.5 MB），读 tar 头统计 docs/upgrade-guide/<版本>/ 下的
//   子目录数。不解压到磁盘，只遍历 512 字节的头块。
// 成本：约 13 秒 / 4.5 MB。**只在检测到「有新版本」时才跑**，日常空转不下载。
function countUpgradeGuides(tarBuf) {
  const tar = gunzipSync(tarBuf);
  const byVer = new Map();
  let off = 0;
  while (off + 512 <= tar.length) {
    const name = tar.subarray(off, off + 100).toString('utf8').replace(/\0/g, '').trim();
    if (!name) {
      // 全零块 = 归档结束
      let allZero = true;
      for (let i = off; i < Math.min(off + 512, tar.length); i++) if (tar[i] !== 0) { allZero = false; break; }
      if (allZero) break;
      off += 512;
      continue;
    }
    const sizeStr = tar.subarray(off + 124, off + 136).toString('utf8').replace(/\0/g, '').trim();
    const size = parseInt(sizeStr, 8) || 0;
    const m = name.match(/^package\/docs\/upgrade-guide\/(v[^/]+)\/([^/]+)\//);
    if (m) {
      if (!byVer.has(m[1])) byVer.set(m[1], new Set());
      byVer.get(m[1]).add(m[2]);
    }
    off += 512 + Math.ceil(size / 512) * 512;
  }
  const out = {};
  for (const [v, set] of byVer) out[v] = set.size;
  return out;
}

async function fetchUpgradeGuideCounts(version) {
  const url = `https://registry.npmjs.org/@deepseek-ai/dsh/-/dsh-${version}.tgz`;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 120000);
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': UA, Accept: 'application/octet-stream' },
      signal: ctl.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    return { counts: countUpgradeGuides(buf), bytes: buf.length };
  } finally {
    clearTimeout(timer);
  }
}

let guideCounts = null;
let guideCountForLatest = null;
if (npmVerOk && npmVersions.length > 0) {
  const latest = npmVersions[npmVersions.length - 1];
  try {
    const { counts, bytes } = await fetchUpgradeGuideCounts(latest);
    guideCounts = counts;
    guideCountForLatest = counts[`v${latest}`] ?? 0;
    const dirsInPkg = Object.keys(counts).length;
    log(
      `[guide] ${latest} 的迁移指南: ${guideCountForLatest} 篇` +
        `（包内共 ${dirsInPkg} 个版本目录，tarball ${(bytes / 1048576).toFixed(1)} MB）`
    );
    if (guideCountForLatest <= 3) {
      log(`[guide] ⚠️ ${latest} 的迁移指南只有 ${guideCountForLatest} 篇 —— 可能「说需要适配却没给文档」，升级前务必核对 release notes`);
    }
  } catch (e) {
    log(`[guide] 获取迁移指南失败: ${e.message}（不影响其余检测）`);
  }
}

// ---------- 3. GitHub releases ----------
let ghLatestTag = null;
let ghLatestAt = null;
let ghReleaseCount = null;
let ghOk = false;
try {
  const releases = await fetchJson(
    'https://api.github.com/repos/deepseek-ai/deepseek-harness/releases?per_page=100'
  );
  if (Array.isArray(releases) && releases.length > 0) {
    const sorted = [...releases].sort(
      (a, b) => new Date(a.published_at) - new Date(b.published_at)
    );
    const latest = sorted[sorted.length - 1];
    if (latest && latest.tag_name) {
      ghOk = true;
      ghLatestTag = latest.tag_name;
      ghLatestAt = latest.published_at;
      ghReleaseCount = releases.length;
      log(`[gh] 可达，release 总数: ${releases.length}`);
      log(`[gh] 最新: ${ghLatestTag}  发布于 ${ghLatestAt}`);
    } else {
      log('[gh] 异常: 无法解析出最新 tag，本次不参与比对');
    }
  } else {
    log('[gh] 异常: 返回空列表，本次不参与比对');
  }
} catch (e) {
  log(`[gh] 失败: ${e.message}`);
  log('[gh] 本次 GitHub 数据不可用，将不参与比对、不覆盖上次状态');
}

// ---------- 3b. GitHub master 最新提交 ----------
// 这也是【release 之前的信号】：官方发版前会先合并 release-<版本> 分支到 master。
let ghMasterSha = null;
let ghMasterMsg = null;
let ghMasterAt = null;
let ghMasterOk = false;
try {
  const commits = await fetchJson(
    'https://api.github.com/repos/deepseek-ai/deepseek-harness/commits?sha=master&per_page=1'
  );
  if (Array.isArray(commits) && commits.length > 0) {
    ghMasterSha = commits[0].sha.slice(0, 8);
    ghMasterMsg = commits[0].commit.message.split('\n')[0];
    ghMasterAt = commits[0].commit.author.date || commits[0].commit.committer?.date || null;
    ghMasterOk = true;
    log(`[gh] master 最新提交: ${commits[0].commit.author.date}  ${ghMasterSha}  ${ghMasterMsg}`);
  }
} catch (e) {
  log(`[gh] commits 失败: ${e.message}`);
}

// ---------- 3c. 第三方 RSS 作为第三源（2026-12-05 新增） ----------
// 为什么需要：
//   12-05 17:07 那次（#159），npm 与 GitHub **同时**停在 11-28 的快照，
//   而 alpha.4（14:21 发布）就在眼前 —— 「双源一致性」判据因两者都旧而失效。
//   第三方站点 deepseek-watch.pages.dev 自己抓 GitHub，**不受 runner 侧缓存影响**，
//   可作为独立的第三源，兜住「两源同时变旧」这个盲区。
//
// 只取 RSS 里最新的 `dsh:release:*` 条目标题里的版本号，作为参照。
let rssLatest = null;
let rssOk = false;
try {
  const xml = await fetchText('https://deepseek-watch.pages.dev/feed/harness.xml');
  // 条目形如：<title>[重要] DSH 新版本 v0.2.3-alpha.4</title>
  // 取所有 vX.Y.Z[-pre.N] 形式的版本号，用 semver 排序取最高
  const found = [...xml.matchAll(/v(\d+\.\d+\.\d+(?:-[a-z]+\.\d+)?)/g)].map((m) => m[1]);
  if (found.length > 0) {
    const rank = (v) => {
      const [core, pre] = v.split('-');
      const [a, b, c] = core.split('.').map(Number);
      let pr = 3, pn = 0;
      if (pre) {
        const [n, k] = pre.split('.');
        pr = n === 'rc' ? 2 : n === 'alpha' ? 1 : 1.5;
        pn = Number(k) || 0;
      }
      return [a, b, c, pr, pn];
    };
    const cmp = (x, y) => {
      const rx = rank(x), ry = rank(y);
      for (let i = 0; i < rx.length; i++) if (rx[i] !== ry[i]) return rx[i] - ry[i];
      return 0;
    };
    rssLatest = found.reduce((best, v) => (cmp(v, best) > 0 ? v : best), found[0]);
    rssOk = true;
    log(`[rss] 第三方源最新版本: ${rssLatest}（共扫描 ${found.length} 个版本号）`);
  } else {
    log('[rss] 第三方源未解析出版本号，本次不参与比对');
  }
} catch (e) {
  log(`[rss] 第三方源不可用: ${e.message}（不参与比对，不影响其余两源）`);
}

// ---------- 4. 读取上次状态 ----------
let prev = null;
if (existsSync(STATE_FILE)) {
  try {
    prev = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
  } catch (e) {
    log(`  读取上次状态失败: ${e.message}`);
  }
}

// ---------- 5. 比对 ----------
// 原则：某项数据本次不可用时不参与比对，也绝不用空值覆盖上次成功值
const changes = [];

if (prev) {
  log('');
  log(`----- 与上次比对（上次: ${prev.checkedAt}）-----`);

  if (npmOk) {
    for (const t of ['latest', 'alpha', 'next']) {
      const oldV = prev.npmTags ? prev.npmTags[t] : undefined;
      const newV = npmTags[t];
      if (oldV !== newV) {
        const m = `npm dist-tag [${t}]: ${oldV} -> ${newV}`;
        log(`  * 变化: ${m}`);
        changes.push(m);
      }
    }
  } else {
    log('  (npm 本次不可用，跳过 dist-tag 比对)');
  }

  if (ghOk) {
    if (prev.ghLatestTag && prev.ghLatestTag !== ghLatestTag) {
      const m = `GitHub release: ${prev.ghLatestTag} -> ${ghLatestTag}  (${ghLatestAt})`;
      log(`  * 变化: ${m}`);
      changes.push(m);
    } else if (!prev.ghLatestTag) {
      log('  (上次 gh 状态为空，本次仅记录基线，不报变化)');
    }
  } else {
    log('  (GitHub 本次不可用，跳过 release 比对)');
  }

  // ---- 新增判据：npm 版本列表出现新版本（早于 dist-tag） ----
  // 2026-10-15 实测：官方发布了 alpha.4 的包，但 dist-tag 仍指 alpha.3，
  // 只看 tag 会误判「无变化」。这里直接看版本列表。
  if (npmVerOk && prev.npmVersionCount != null) {
    const prevCount = Number(prev.npmVersionCount);
    if (npmVersions.length > prevCount) {
      const added = npmVersions.slice(prevCount);
      const m = `npm 新版本发布: ${added.join(', ')}  (版本数 ${prevCount} -> ${npmVersions.length})`;
      log(`  * 变化: ${m}`);
      changes.push(m);
    } else if (npmVersions.length < prevCount) {
      log(`  (npm 版本数减少：${prevCount} -> ${npmVersions.length}，可能有版本被撤回，不报变化)`);
    }
  } else if (!npmVerOk) {
    log('  (npm 版本列表本次不可用，跳过新版本比对)');
  }

  // ---- 新增判据：GitHub master 出现 release 相关提交（早于建 release） ----
  if (ghMasterOk && prev.ghMasterSha && prev.ghMasterSha !== ghMasterSha) {
    if (/release[-/]/.test(ghMasterMsg || '')) {
      const m = `GitHub master 出现发布提交: ${ghMasterMsg}  (${ghMasterSha})`;
      log(`  * 变化: ${m}`);
      changes.push(m);
    } else {
      log(`  (master 有新提交但非发布相关，忽略: ${ghMasterSha})`);
    }
  }
  // ---- 新增判据：GitHub release 已发但 npm 尚无对应包（无法安装） ----
  // 场景：官方先建 release、后上 npm 包（2026-11-11 rc.2 实测）。
  // 只看「有新版本」会让人以为能装，实际上 npm 还是 E404。
  // 这里把「release 版本号」与「npm versions 列表」对撞，明确标出「包还没上」。
  if (ghOk && npmVerOk && ghLatestTag) {
    const tagVer = (String(ghLatestTag).match(/v(\d+\.\d+\.\d+[\w.-]*)$/) || [])[1];
    if (tagVer && !npmVersions.includes(tagVer)) {
      const m = `⚠️ GitHub release ${ghLatestTag} 已发布，但 npm 尚无 ${tagVer} 包（暂时无法安装，需等待发包）`;
      log(`  * 变化: ${m}`);
      changes.push(m);
    } else if (tagVer) {
      log(`  (release ${ghLatestTag} 对应的 npm 包 ${tagVer} 已存在，可安装)`);
    }
  } else if (!npmVerOk) {
    log('  (npm 版本列表本次不可用，跳过「release 已发但包未发」比对)');
  }

  if (changes.length === 0) log('  无变化');
} else {
  log('');
  log('----- 首次运行，建立基线 -----');
}

// ---------- 8. 🔴 数据一致性检查（2026-12-03 重写） ----------
// 历史：
//   11-28 16:55 那次，npm 与 GitHub 数据同时停在旧版本，脚本判「无变化」并成功退出，
//     而 alpha.3（12:35 发布）就在眼前 → 静默漏报。
//   当时加了「release 距今 > 72h 即告警」的判据。
//   🔴 12-01 / 12-02 连续两天误报：官方正常地 5 天没发版，也被判成「数据过期」。
//
// 为什么删掉时间老化判据：
//   「最新 release 距今多久」这个维度上，「官方没发版」与「数据源给了旧快照」
//   完全无法区分 —— 前者是正常状态，后者才是故障。用同一个条件判两件事，必然误报。
//
// 现在的判据（双源一致性 + 第三方参照）：
//  ① npm 的【最新通道版本】与 GitHub 最新 release tag 本应一致（去掉 `dsh-v` 前缀）。
//     🔴 2026-12-12 修正：原来只比 `alpha` 标签，12-12 官方把 `next` 指向 0.3.0-rc.1
//     而 `alpha` 仍停在 0.3.0-alpha.1 —— 于是判成「不一致，某一方是旧数据」，误报。
//     正确做法：alpha / next / latest 三个通道取版本最高的那个来比，
//     因为「最新 release」对应的是「最新通道」，不是某个固定标签。
//  ② 两者都要与第三方 RSS 的最新版本对齐 —— 这一条专治「两源同时变旧」：
//     12-05 #159 时 npm 与 GitHub 都停在 alpha.3，只因 RSS 已到 alpha.4 才暴露出问题。
//  ③ RSS 拉不到时只跳过 ②，不影响 ①，也不单独告警（避免第三方站故障造成误报）。
const stale = [];
let npmAlpha = null; // 保留变量名以兼容后续引用；语义已变为「npm 最新通道版本」
let ghTag = null;

// 通道取值：忽略空值与 'undefined'，取 semver 最高者
// semver 比较（数字段优先，预发布：正式 > rc > alpha）
const semverCmp = (a, b) => {
  const rank = (v) => {
    const [core, pre] = String(v).split('-');
    const [x, y, z] = core.split('.').map(Number);
    let pr = 3;
    let pn = 0;
    if (pre) {
      const [n, k] = pre.split('.');
      pr = n === 'rc' ? 2 : 1;
      pn = Number(k) || 0;
    }
    return [x || 0, y || 0, z || 0, pr, pn];
  };
  const ra = rank(a);
  const rb = rank(b);
  for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return ra[i] - rb[i];
  return 0;
};

function pickNewestTag(tags) {
  if (!tags) return null;
  const vals = ['alpha', 'next', 'latest']
    .map((k) => tags[k])
    .filter((v) => v && typeof v === 'string')
    .map((v) => v.trim());
  if (vals.length === 0) return null;
  return vals.reduce((best, v) => (semverCmp(v, best) > 0 ? v : best), vals[0]);
}

if (npmOk && ghOk && npmTags && ghLatestTag) {
  npmAlpha = pickNewestTag(npmTags);
  ghTag = String(ghLatestTag).trim().replace(/^dsh-v?/i, '');
  if (npmAlpha !== null && npmAlpha !== ghTag) {
    const all = ['alpha', 'next', 'latest']
      .map((k) => `${k}=${npmTags[k] ?? '—'}`)
      .join(' ');
    stale.push(
      `npm 最新通道版本（${npmAlpha}，各通道 ${all}）与 GitHub 最新 release（${ghTag}）不一致，可能某一方是旧数据`
    );
  }
} else {
  // 退回旧的 alpha-only 口径，保证在拿不到完整 tags 时仍能做基本比对
  if (npmOk && ghOk && npmTags && npmTags.alpha && ghLatestTag) {
    npmAlpha = String(npmTags.alpha).trim();
    ghTag = String(ghLatestTag).trim().replace(/^dsh-v?/i, '');
    if (npmAlpha !== ghTag) {
      stale.push(
        `npm alpha tag（${npmAlpha}）与 GitHub 最新 release（${ghTag}）不一致，可能某一方是旧数据`
      );
    }
  }
}

// ② 与第三方源交叉验证：只有【第三方更新、前两源落后】才告警
//
// 🔴 2026-12-12 修正：原判据是「不相等就告警」，方向反了。
//   12-10 起第三方站点 deepseek-watch.pages.dev 公告「RSS 暂停更新」，
//   于是 RSS 停在 0.3.0-alpha.1，而 npm/GitHub 已到 0.3.0-rc.1 ——
//   原判据把这判成「前两源疑似旧快照」，连续误报。
//   ⚠️ 正确语义：**只有在第三方比前两源更新时**，才说明前两源落后。
//   第三方比前两源旧 = 第三方停更/滞后，那是它的问题，不该污染我们的结论。

if (rssOk && rssLatest) {
  const behindNpm = npmAlpha && semverCmp(rssLatest, npmAlpha) > 0;
  const behindGh = ghTag && semverCmp(rssLatest, ghTag) > 0;
  if (behindNpm || behindGh) {
    const which = [];
    if (behindNpm) which.push(`npm=${npmAlpha}`);
    if (behindGh) which.push(`GitHub=${ghTag}`);
    stale.push(
      `第三方源已到 ${rssLatest}，但 ${which.join(' / ')} 仍是旧版 —— 前两源疑似拿到旧快照`
    );
  } else if (npmAlpha && semverCmp(npmAlpha, rssLatest) > 0) {
    // 第三方反而更旧：它停更了，只记日志不告警。
    log(`[rss] 第三方源(${rssLatest})落后于 npm(${npmAlpha})，判定为第三方停更，不告警`);
  }
}

// 两个数据源都拿不到时才算失败（runOk 已能反映，这里只补一条可读告警）
if (!npmOk && !ghOk) {
  stale.push('npm 与 GitHub 两个数据源均不可用，本次无法比对');
}

if (stale.length > 0) {
  log('');
  log('⚠️⚠️ 数据一致性告警 ⚠️⚠️');
  for (const s of stale) log(`  - ${s}`);
  log('  本次结果不可信，不建议据此判断「无变化」；请检查网络/缓存后重跑。');
  setOutput('stale_warning', stale.join('；'));
} else {
  setOutput('stale_warning', '');
}

// ---------- 6. 保存状态 ----------
const now = new Date();
const state = {
  checkedAt: now.toISOString(),
  npmTags: npmOk ? npmTags : (prev ? prev.npmTags : null),
  npmVersionCount: npmVerOk
    ? npmVersions.length
    : (prev ? prev.npmVersionCount : null),
  npmLatest: npmVerOk
    ? npmVersions[npmVersions.length - 1]
    : (prev ? prev.npmLatest : null),
  ghLatestTag: ghOk ? ghLatestTag : (prev ? prev.ghLatestTag : null),
  ghLatestAt: ghOk ? ghLatestAt : (prev ? prev.ghLatestAt : null),
  ghReleaseCount: ghOk
    ? ghReleaseCount
    : (prev ? prev.ghReleaseCount : null),
  ghMasterSha: ghMasterOk
    ? ghMasterSha
    : (prev ? prev.ghMasterSha : null),
  ghMasterMsg: ghMasterOk
    ? ghMasterMsg
    : (prev ? prev.ghMasterMsg : null),
  lastRunOk:
    npmOk && ghOk ? 'full' : npmOk || ghOk ? 'partial' : 'failed',
};

const runOk = state.lastRunOk;
log('');
log(`[state] 本次数据完整性: ${runOk}`);

if (process.env.DRY_RUN === '1') {
  log('[state] DRY_RUN=1，不写 state.json');
} else if (stale.length > 0) {
  // 🔴 数据已过期：绝不能写入 state —— 否则脏基线会污染下一次比对
  log('[state] ⚠️ 两源数据不一致，本次【不写 state.json】，保留上次基线');
} else {
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + '\n', 'utf8');
}

// ---------- 7. 输出给 workflow ----------
// ⚠️ 2026-10-17 修复：原先用 `npmTags.alpha` 作标题版本号，导致切到 next 通道时
// （如 rc.1：alpha 仍停在 alpha.5、只有 next 变了）算出的标题仍是 alpha.5，
// 于是新版本被「去重逻辑」判定为同一个 Issue 而追加评论 —— 不同版本挤进了同一个 Issue。
// 现改为：从【本次变化内容】里提取版本号；提取不到才回退到各通道的最新值。

/** 从变化文本中提取版本号，返回本次涉及的【最高】版本（semver 比较）。 */
function pickVersionFromChanges(lines) {
  // 🔴 2026-12-16 修复：负向前瞻 `(?!-(?:\d))` —— 排除「被截断的版本片段」
  //   事故：分支名 `worktree-sync-release-dsh-0.3.0-0.3.0-rc.3-to-main` 里
  //         旧正则同时匹配出 `0.3.0` 和 `0.3.0-rc.3` 两个值；
  //         而 rank() 把「无预发布的 0.3.0」判得比「0.3.0-rc.3」更高 →
  //         notify_version 取到错误的 `0.3.0`，Issue 标题变成 `0.3.0🧠🆕`。
  //   `(?!-(?:\d))` 的含义：后面若是「-数字」（另一个版本号的开始），则弃用该匹配。
  const re = /\b(\d+\.\d+\.\d+(?:-[a-z]+\.\d+)?)\b(?!-(?:\d))/g;
  const found = [];
  for (const line of lines) {
    // 「A -> B」形式：优先取箭头右侧的 B（目标版本）
    const arrow = line.indexOf('->');
    for (const m of line.matchAll(re)) {
      if (arrow >= 0 && m.index < arrow) continue; // 箭头左侧的旧版本跳过
      found.push(m[1]);
    }
  }
  if (found.length === 0) return null;
  // 用 semver 规则比较，取最高者（rc > alpha、数字大者优先）
  const rank = (v) => {
    const [core, pre] = v.split('-');
    const [maj, min, pat] = core.split('.').map(Number);
    // 预发布阶次：无预发布(正式) > rc > alpha
    let preRank = 3;
    let preNum = 0;
    if (pre) {
      const [name, num] = pre.split('.');
      preRank = name === 'rc' ? 2 : name === 'alpha' ? 1 : 1.5;
      preNum = Number(num) || 0;
    }
    return [maj, min, pat, preRank, preNum];
  };
  const cmp = (a, b) => {
    const ra = rank(a), rb = rank(b);
    for (let i = 0; i < ra.length; i++) {
      if (ra[i] !== rb[i]) return ra[i] - rb[i];
    }
    return 0;
  };
  return found.reduce((best, v) => (cmp(v, best) > 0 ? v : best), found[0]);
}

const changeVersion = pickVersionFromChanges(changes);
const latestAlpha = state.npmTags ? state.npmTags.alpha : null;
const latestNext = state.npmTags ? state.npmTags.next : null;
const latestAny = state.npmTags ? state.npmTags.latest : null;


// 标题用的版本：优先本次变化涉及的版本，其次 next，最后 alpha
const notifyVersion = changeVersion || latestNext || latestAlpha || latestAny || '未知版本';

// 只在「检测到变化」且「本次数据完整」时才通知，避免网络故障造成误报；
// 数据过期时不通知变化，但 stale_warning 会让 workflow 开一条告警 Issue。
const shouldNotify = changes.length > 0 && runOk === 'full' && stale.length === 0;

setOutput('has_change', shouldNotify ? 'true' : 'false');
setOutput('run_ok', runOk);
setOutput('notify_version', notifyVersion || '');
setOutput('latest_alpha', latestAlpha || '');
setOutput('latest_next', latestNext || '');
setOutput('latest_stable', latestAny || '');
setOutput('changes', changes.join(' | ').replace(/\n/g, ' '));
// 2026-12-12：迁移指南覆盖度。GuideCount 供 Issue 正文与日志展示；
// 值 < 0 表示「没取到」，不是「0 篇」，区分开避免误读。
setOutput('guide_count', guideCountForLatest === null ? '-1' : String(guideCountForLatest));
setOutput('guide_version', npmVerOk && npmVersions.length > 0 ? npmVersions[npmVersions.length - 1] : '');

log('');
log(`[output] notify_version = ${notifyVersion}（来源：${changeVersion ? '本次变化' : '通道最新值'}）`);
log(
  `>>> 判定: changes=${changes.length}, runOk=${runOk}, stale=${stale.length}, 是否通知=${shouldNotify}`
);
