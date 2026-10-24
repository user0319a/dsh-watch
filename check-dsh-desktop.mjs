// DSH 官方【桌面版】版本检测（GitHub Actions 版）
//
// 与 check-dsh-release.mjs（内核版）的关系：
//   - 完全独立的一套，状态存 state-desktop.json，互不干扰
//   - 输出接口保持一致（GITHUB_OUTPUT），便于复用同一套 workflow 写法
//
// ⚠️ 为什么内核版那套信号对桌面版【不适用】：
//   内核版盯的是 npm registry + GitHub Release。
//   桌面版两条都不走——它没有独立的 GitHub tag（实测 31 条 release 里 0 条含 desktop），
//   也没发布到 npm（@deepseek-ai/dsh-desktop 请求 registry 返回 404）。
//   桌面版唯一真实的发布渠道是 CDN 上的更新清单，所以本脚本盯的是 CDN。
//
// 输入（环境变量）：
//   GITHUB_OUTPUT  由 Actions 提供，用于传递输出
//   DRY_RUN=1      只打印，不写 state-desktop.json（本地调试用）

import { readFileSync, writeFileSync, appendFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';

const STATE_FILE = 'state-desktop.json';
const UA = 'dsh-version-watch/1.0 (+https://github.com/user0319a/dsh-version-watch)';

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

function sha256short(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 12);
}

/** 统一重试：网络抖动是常态，官方 CDN 和 GitHub 都出现过间歇性失败。 */
async function withRetry(fn, attempts = 3, label = '') {
  let lastErr = null;
  for (let i = 1; i <= attempts; i++) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      if (i < attempts) {
        const wait = i * 2000;
        log(`  [retry] ${label} 第 ${i} 次失败(${e.message})，${wait}ms 后重试`);
        await new Promise((r) => setTimeout(r, wait));
      }
    }
  }
  throw lastErr;
}

async function fetchText(url, timeoutMs = 30000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': UA },
      signal: ctl.signal,
      redirect: 'follow',
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchHead(url, timeoutMs = 30000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'HEAD',
      headers: { 'User-Agent': UA },
      signal: ctl.signal,
      redirect: 'follow',
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return {
      lastModified: res.headers.get('last-modified'),
      contentLength: res.headers.get('content-length'),
    };
  } finally {
    clearTimeout(timer);
  }
}

// ---------- 1. CDN 更新清单（核心信号）----------
// 这是桌面版更新机制的真实数据源，官方一发版这里必变。
// 实测路径（2026-10-23 验证均返回 200）：
//   /dsh-desk/feeds/win-x64/nightly.yml
//   /dsh-desk/feeds/mac-arm64/nightly-mac.yml
// 注意：latest.yml / latest-mac.yml 实测 404 —— 官方至今只发 Nightly 通道。
const FEEDS = [
  {
    key: 'win',
    label: 'Windows x64',
    url: 'https://download.deepseek.com/dsh-desk/feeds/win-x64/nightly.yml',
  },
  {
    key: 'mac',
    label: 'macOS arm64',
    url: 'https://download.deepseek.com/dsh-desk/feeds/mac-arm64/nightly-mac.yml',
  },
];

/** 从清单文本里抽 version 和 releaseDate。只做这两个字段的轻量解析，不引 YAML 依赖。 */
function parseFeed(text) {
  const version = (text.match(/^version:\s*(.+)$/m) || [])[1];
  const releaseDate = (text.match(/^releaseDate:\s*'?([^'\n]+)'?$/m) || [])[1];
  if (!version) return null;
  return {
    version: version.trim(),
    releaseDate: releaseDate ? releaseDate.trim() : null,
  };
}

const feeds = {};
for (const f of FEEDS) {
  try {
    const text = await fetchText(f.url);
    const parsed = parseFeed(text);
    if (parsed) {
      feeds[f.key] = parsed;
      log(`[feed:${f.key}] ${parsed.version}  releaseDate=${parsed.releaseDate}`);
    } else {
      log(`[feed:${f.key}] 解析失败：清单里没有 version 字段，本次不参与比对`);
    }
  } catch (e) {
    log(`[feed:${f.key}] 失败: ${e.message}`);
    log(`[feed:${f.key}] 本次不可用，将不参与比对、不覆盖上次状态`);
  }
}

// ---------- 2. 安装包实文件（HEAD）----------
// 能发现「清单没变但安装包被重新上传」这种情况。
// 注意：这里拿的是【固定下载别名】desktop/dsh-latest-*，不是清单里那个带版本号的路径。
const INSTALLERS = [
  {
    key: 'win',
    label: 'Windows x64 .exe',
    url: 'https://download.deepseek.com/desktop/dsh-latest-windows-x64.exe',
  },
  {
    key: 'mac',
    label: 'macOS arm64 .dmg',
    url: 'https://download.deepseek.com/desktop/dsh-latest-macos-arm64.dmg',
  },
];

const installers = {};
for (const it of INSTALLERS) {
  try {
    const h = await fetchHead(it.url);
    installers[it.key] = {
      lastModified: h.lastModified,
      size: h.contentLength ? Number(h.contentLength) : null,
    };
    log(
      `[pkg:${it.key}] ${h.lastModified}  ${h.contentLength} bytes`
    );
  } catch (e) {
    log(`[pkg:${it.key}] 失败: ${e.message}`);
  }
}

// ---------- 3. 官方「已知限制」清单 ----------
// 来源：官方仓库 apps/desktop/README.zh.md 的「## 已知限制」小节。
// 用户关心的 bug/兼容问题是否修完，看这里增减。
// 取 README 正文。⚠️ 实测经验（2026-10-23）：
//   raw.githubusercontent.com 很不稳定 —— 出现过 502 Bad Gateway 和 40 秒超时。
//   而 api.github.com 的 contents 端点稳定得多。
//   所以这里【优先走 API 拿 base64】，失败才回退到 raw，两边都带重试。
const README_API =
  'https://api.github.com/repos/deepseek-ai/DeepSeek-Harness/contents/apps/desktop/README.zh.md';
const README_RAW =
  'https://raw.githubusercontent.com/deepseek-ai/DeepSeek-Harness/master/apps/desktop/README.zh.md';

async function fetchReadmeText() {
  // 1) 优先 API + base64
  try {
    return await withRetry(async () => {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 30000);
      try {
        const res = await fetch(README_API, {
          headers: { 'User-Agent': UA, Accept: 'application/vnd.github+json' },
          signal: ctl.signal,
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const j = await res.json();
        if (!j || typeof j.content !== 'string' || j.content.length === 0) {
          throw new Error('API 未返回 content 字段');
        }
        const b64 = j.content.replace(/\s/g, '');
        return Buffer.from(b64, 'base64').toString('utf8');
      } finally {
        clearTimeout(timer);
      }
    }, 3, 'README(api)');
  } catch (e) {
    log(`[limits] API 取 README 失败(${e.message})，回退到 raw`);
  }
  // 2) 回退 raw
  return await withRetry(() => fetchText(README_RAW, 30000), 3, 'README(raw)');
}

let knownLimits = null;
try {
  const md = await fetchReadmeText();
  const start = md.indexOf('## 已知限制');
  if (start >= 0) {
    // 截到下一个同级 ## 标题为止
    const rest = md.slice(start + '## 已知限制'.length);
    const nextH2 = rest.search(/\n##\s/);
    const section = (nextH2 >= 0 ? rest.slice(0, nextH2) : rest).trim();
    // 只留以 "- " 开头的条目行，避免正文段落干扰
    const items = section
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.startsWith('- '))
      .map((l) => l.slice(2).trim());
    if (items.length > 0) {
      knownLimits = {
        count: items.length,
        hash: sha256short(items.join('\n')),
        items,
      };
      log(`[limits] 已知限制 ${items.length} 条，hash=${knownLimits.hash}`);
    } else {
      log('[limits] 章节内没有条目行，本次不参与比对');
    }
  } else {
    log('[limits] 未找到「## 已知限制」章节，本次不参与比对');
  }
} catch (e) {
  log(`[limits] 失败: ${e.message}`);
}

// ---------- 4. release notes 里的桌面端条目 ----------
// 桌面版没有独立 changelog，改动混在内核 release 正文里。
// 这里扫最近 N 条 release，抽出正文中含「桌面端」或「Desktop」的行。
const GITHUB_RELEASES_URL =
  'https://api.github.com/repos/deepseek-ai/DeepSeek-Harness/releases?per_page=100';

let desktopNotes = null;
try {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 30000);
  let releases;
  try {
    const res = await fetch(GITHUB_RELEASES_URL, {
      headers: { 'User-Agent': UA, Accept: 'application/vnd.github+json' },
      signal: ctl.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    releases = await res.json();
  } finally {
    clearTimeout(timer);
  }

  if (Array.isArray(releases) && releases.length > 0) {
    const perRelease = [];
    for (const rel of releases) {
      const body = rel.body || '';
      const hits = body
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l.startsWith('- ') && /桌面端|Desktop/i.test(l))
        // 只要中文条目就够了，英文重复行跳过
        .filter((l) => /[\u4e00-\u9fa5]/.test(l));
      if (hits.length > 0) {
        perRelease.push({ tag: rel.tag_name, publishedAt: rel.published_at, hits });
      }
    }
    // 只保留最近的 5 个含桌面条目的 release，避免状态文件无限膨胀
    perRelease.sort((a, b) => new Date(b.publishedAt) - new Date(a.publishedAt));
    const recent = perRelease.slice(0, 5);
    const flat = recent.flatMap((r) => r.hits.map((h) => `${r.tag} ${h}`));
    desktopNotes = {
      releaseCount: perRelease.length,
      hash: sha256short(flat.join('\n')),
      recent: recent.map((r) => ({ tag: r.tag, count: r.hits.length })),
    };
    log(
      `[notes] 含桌面端条目的 release 共 ${perRelease.length} 个；` +
        `最近 5 个: ${recent.map((r) => `${r.tag}(${r.hits.length})`).join(', ')}`
    );
  } else {
    log('[notes] release 列表为空，本次不参与比对');
  }
} catch (e) {
  log(`[notes] 失败: ${e.message}`);
}

// ---------- 5. 读取上次状态 ----------
let prev = null;
if (existsSync(STATE_FILE)) {
  try {
    prev = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
  } catch (e) {
    log(`  读取上次状态失败: ${e.message}`);
  }
}

// ---------- 6. 比对 ----------
// 原则（与内核版一致）：某项数据本次不可用时不参与比对，也绝不用空值覆盖上次成功值
const changes = [];

if (prev) {
  log('');
  log(`----- 与上次比对（上次: ${prev.checkedAt}）-----`);

  const prevFeeds = prev.feeds || {};
  for (const f of FEEDS) {
    const cur = feeds[f.key];
    const old = prevFeeds[f.key];
    if (!cur) {
      log(`  (${f.key} 清单本次不可用，跳过)`);
      continue;
    }
    if (!old) {
      log(`  (${f.key} 上次无基线，本次仅记录，不报变化)`);
      continue;
    }
    if (old.version !== cur.version) {
      const m = `${f.label} 桌面版: ${old.version} -> ${cur.version}  (${cur.releaseDate})`;
      log(`  * 变化: ${m}`);
      changes.push(m);
    } else if (old.releaseDate !== cur.releaseDate) {
      // 版本号没变但发布日期变了 —— 同版本重传，值得报
      const m = `${f.label} 桌面版重传: 版本仍为 ${cur.version}，但 releaseDate ${old.releaseDate} -> ${cur.releaseDate}`;
      log(`  * 变化: ${m}`);
      changes.push(m);
    }
  }

  const prevPkg = prev.installers || {};
  for (const it of INSTALLERS) {
    const cur = installers[it.key];
    const old = prevPkg[it.key];
    if (!cur || !old) {
      if (!cur) log(`  (${it.key} 安装包本次不可用，跳过)`);
      continue;
    }
    if (old.lastModified !== cur.lastModified) {
      const m = `${it.label} 安装包更新: ${old.lastModified} -> ${cur.lastModified}  (${cur.size} bytes)`;
      log(`  * 变化: ${m}`);
      changes.push(m);
    } else if (old.size != null && cur.size != null && old.size !== cur.size) {
      const m = `${it.label} 安装包大小变化: ${old.size} -> ${cur.size} bytes`;
      log(`  * 变化: ${m}`);
      changes.push(m);
    }
  }

  if (knownLimits) {
    const oldHash = prev.knownLimits ? prev.knownLimits.hash : null;
    if (oldHash && oldHash !== knownLimits.hash) {
      const m = `官方「已知限制」清单有变动（${prev.knownLimits.count} 条 -> ${knownLimits.count} 条）`;
      log(`  * 变化: ${m}`);
      changes.push(m);
    } else if (!oldHash) {
      log('  (上次无已知限制基线，本次仅记录)');
    }
  } else {
    log('  (已知限制本次不可用，跳过)');
  }

  if (desktopNotes) {
    const oldHash = prev.desktopNotes ? prev.desktopNotes.hash : null;
    if (oldHash && oldHash !== desktopNotes.hash) {
      const recentStr = desktopNotes.recent.map((r) => `${r.tag}(${r.count})`).join(', ');
      const m = `release notes 里的桌面端条目有更新（涉及 release: ${recentStr}）`;
      log(`  * 变化: ${m}`);
      changes.push(m);
    } else if (!oldHash) {
      log('  (上次无 release notes 基线，本次仅记录)');
    }
  } else {
    log('  (release notes 本次不可用，跳过)');
  }

  if (changes.length === 0) log('  无变化');
} else {
  log('');
  log('----- 首次运行，建立基线 -----');
}

// ---------- 7. 保存状态 ----------
const now = new Date();
const merge = (cur, old) => (cur != null ? cur : (old != null ? old : null));

const state = {
  checkedAt: now.toISOString(),
  feeds: {
    win: merge(feeds.win, prev && prev.feeds ? prev.feeds.win : null),
    mac: merge(feeds.mac, prev && prev.feeds ? prev.feeds.mac : null),
  },
  installers: {
    win: merge(installers.win, prev && prev.installers ? prev.installers.win : null),
    mac: merge(installers.mac, prev && prev.installers ? prev.installers.mac : null),
  },
  knownLimits: merge(knownLimits, prev ? prev.knownLimits : null),
  desktopNotes: merge(desktopNotes, prev ? prev.desktopNotes : null),
  lastRunOk: 'unknown',
};

// 数据完整性：4 组信号各自是否拿到
const gotFeed = Object.keys(feeds).length === FEEDS.length;
const gotPkg = Object.keys(installers).length === INSTALLERS.length;
const gotLimits = knownLimits != null;
const gotNotes = desktopNotes != null;
const okCount = [gotFeed, gotPkg, gotLimits, gotNotes].filter(Boolean).length;

state.lastRunOk = okCount === 4 ? 'full' : okCount > 0 ? 'partial' : 'failed';
const runOk = state.lastRunOk;

log('');
log(`[state] 本次数据完整性: ${runOk}`);
log(
  `  feed=${gotFeed ? 'ok' : 'fail'}  pkg=${gotPkg ? 'ok' : 'fail'}  ` +
    `limits=${gotLimits ? 'ok' : 'fail'}  notes=${gotNotes ? 'ok' : 'fail'}`
);

if (process.env.DRY_RUN === '1') {
  log('[state] DRY_RUN=1，不写 state-desktop.json');
} else {
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + '\n', 'utf8');
}

// ---------- 8. 输出给 workflow ----------
// 版本号取清单里的值（两个平台应一致，不一致时分别列出）
const winVer = state.feeds.win ? state.feeds.win.version : null;
const macVer = state.feeds.mac ? state.feeds.mac.version : null;

// ⚠️ 标题版本号必须从【本次变化内容】里提取，而不是直接拿当前版本。
// 原因（内核版 2026-10-17 踩过的坑）：直接拿"当前最新版本"作标题，
// 当只重传安装包而版本号没变时，标题会和上一个 Issue 一模一样，
// 于是被去重逻辑判定为同一个 Issue 而追加评论
// —— 不同事件挤进同一个 Issue。这里改为优先取变化内容里的版本号。

function pickVersionFromChanges(lines) {
  const re = /\b(\d+\.\d+\.\d+(?:-[a-z]+\.\d+)?)\b/g;
  const found = [];
  for (const line of lines) {
    const arrow = line.indexOf('->');
    for (const m of line.matchAll(re)) {
      if (arrow >= 0 && m.index < arrow) continue; // 箭头左侧旧版本跳过
      found.push(m[1]);
    }
  }
  if (found.length === 0) return null;
  const rank = (v) => {
    const [core, pre] = v.split('-');
    const [maj, min, pat] = core.split('.').map(Number);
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

// 变化里提取不到版本（例如只改了已知限制清单）时，用「原版本 + 事件类型」区分
const changeVersion = pickVersionFromChanges(changes);
const fallbackVersion = winVer || macVer || '未知版本';
let titleSuffix = '';
if (!changeVersion) {
  if (changes.some((c) => c.includes('已知限制'))) titleSuffix = '已知限制更新';
  else if (changes.some((c) => c.includes('release notes'))) titleSuffix = '更新日志更新';
  else titleSuffix = '安装包或清单更新';
}
const notifyVersion = changeVersion || `${fallbackVersion} ${titleSuffix}`;

// 只在「检测到变化」且「本次数据完整」时才通知，避免网络故障造成误报
const shouldNotify = changes.length > 0 && runOk === 'full';

// ---------- 8b. 升级建议（自动判断要不要动手）----------
// 目的：收到邮件时不用逐条读变化，先看结论。
// 判断依据（按优先级）：
//   ① 已知限制条数减少        → 用户抱怨的问题有可能真修了 → 建议试
//   ② 出现 latest*.yml（稳定版）→ 官方认为可发布      → 建议试
//   ③ 已知限制条数不变/增加    → 老问题没动            → 建议再等
//   ④ 只有安装包/清单重传      → 与体验无关            → 可以忽略
const prevLimits = prev && prev.knownLimits ? prev.knownLimits.count : null;
const curLimits = state.knownLimits ? state.knownLimits.count : null;
const limitsDelta =
  prevLimits != null && curLimits != null ? curLimits - prevLimits : null;

// 本次新增/消除的已知限制条目（按文本比对，给出具体是哪条）
let limitsAdded = [];
let limitsRemoved = [];
if (prev && prev.knownLimits && Array.isArray(prev.knownLimits.items) && state.knownLimits) {
  const oldItems = prev.knownLimits.items;
  const newItems = state.knownLimits.items;
  limitsAdded = newItems.filter((x) => !oldItems.includes(x));
  limitsRemoved = oldItems.filter((x) => !newItems.includes(x));
}

// 是否出现稳定版清单（官方至今只发 nightly，出现 latest 说明发了正式版）
let stableReleased = false;
for (const t of ['win', 'mac']) {
  try {
    const url =
      t === 'win'
        ? 'https://download.deepseek.com/dsh-desk/feeds/win-x64/latest.yml'
        : 'https://download.deepseek.com/dsh-desk/feeds/mac-arm64/latest-mac.yml';
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 15000);
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: ctl.signal });
      if (res.ok) {
        const txt = await res.text();
        if (/^version:/m.test(txt)) {
          stableReleased = true;
          log(`[stable] 发现稳定版清单 ${t}: ${(txt.match(/^version:\s*(.+)$/m) || [])[1]}`);
        }
      }
    } finally {
      clearTimeout(timer);
    }
  } catch (e) {
    log(`[stable] ${t} 探测失败(不影响判定): ${e.message}`);
  }
}

const versionChanged = changes.some((c) => /->/.test(c) && !/安装包|releaseDate/.test(c));

let advice = '';
let adviceLevel = 'info'; // info | trial | wait
if (stableReleased) {
  adviceLevel = 'trial';
  advice = '官方已发布**稳定版清单**（latest.yml），建议直接试用正式版。';
} else if (limitsDelta != null && limitsDelta < 0) {
  adviceLevel = 'trial';
  advice = `已知限制从 ${prevLimits} 条减少到 ${curLimits} 条，**可能有你关心的问题被修复了**，建议试用。`;
} else if (limitsDelta != null && limitsDelta > 0) {
  adviceLevel = 'wait';
  advice = `已知限制从 ${prevLimits} 条增加到 ${curLimits} 条（新增了已知问题），建议暂缓。`;
} else if (limitsDelta === 0 && versionChanged) {
  adviceLevel = 'wait';
  advice = `版本更新了，但已知限制仍是 ${curLimits} 条、无增减 —— 老问题没动，**建议暂不升级**。`;
} else if (!versionChanged) {
  adviceLevel = 'info';
  advice = '仅检测到安装包或清单重传，版本号未变，一般与功能无关，可忽略。';
} else {
  adviceLevel = 'info';
  advice = '无足够信息判断影响，建议自行查看下方变化内容。';
}

log('');
log(`[advice] 等级=${adviceLevel}`);
log(`[advice] ${advice.replace(/\*\*/g, '')}`);
if (limitsAdded.length) limitsAdded.forEach((x) => log(`[advice] + 新增已知限制: ${x}`));
if (limitsRemoved.length) limitsRemoved.forEach((x) => log(`[advice] - 已消除已知限制: ${x}`));

setOutput('has_change', shouldNotify ? 'true' : 'false');
setOutput('run_ok', runOk);
setOutput('notify_version', notifyVersion || '');
setOutput('win_version', winVer || '');
setOutput('mac_version', macVer || '');
setOutput('win_release_date', state.feeds.win ? (state.feeds.win.releaseDate || '') : '');
setOutput('mac_release_date', state.feeds.mac ? (state.feeds.mac.releaseDate || '') : '');
setOutput('known_limits_count', state.knownLimits ? String(state.knownLimits.count) : '');
setOutput('prev_limits_count', prevLimits != null ? String(prevLimits) : '');
setOutput('advice_level', adviceLevel);
setOutput('advice', advice.replace(/[\r\n]/g, ' '));
setOutput('limits_added', limitsAdded.join(' | ').replace(/\n/g, ' '));
setOutput('limits_removed', limitsRemoved.join(' | ').replace(/\n/g, ' '));
setOutput('stable_released', stableReleased ? 'true' : 'false');
setOutput('changes', changes.join(' | ').replace(/\n/g, ' '));

log('');
log(`[output] notify_version = ${notifyVersion}（来源：${changeVersion ? '本次变化' : '回退构造'}）`);
log(`[output] win=${winVer}  mac=${macVer}`);
log(`>>> 判定: changes=${changes.length}, runOk=${runOk}, 是否通知=${shouldNotify}`);
