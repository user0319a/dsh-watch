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

let migrationNotes = null;   // 迁移相关条目（2026-11-04 新增，需在 try 块外声明）
let cookieBugNotes = null;  // Cookie 累积 bug 修复检测（2026-11-04 新增，需在 try 块外声明）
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

  // ---------- 4b. 迁移相关条目（2026-11-04 新增）----------
  // 目的：用户的真实关切是「从网页版迁移到桌面版」——会话/插件/配置能否同步、会不会互相干扰。
  // 官方「已知限制」那 5 条（登录/材质/签名/共享/arm64）几乎与他无关，
  // 所以要单独从 release 正文里捞「迁移语义」的条目。
  //
  // ⚠️ 判据收紧历史（2026-11-04）：
  // 第一版用泛化词（会话|配置|插件|共享…）检验，30 天内 13 条桌面端条目被误判为 3 条「迁移相关」，
  // 实际全是假阳性 ——「会话头部菜单空隙」「字号调整」都只是 UI 修复，与迁移无关。
  // 因此改为**迁移语义组合**：必须同时表达「Web/CLI 与桌面端之间」的**数据/状态流转**才命中。
  //
  // 判据设计原则：**宁可偶尔多报一条，也不要让泛化词淹没真信号**。
  // 每条命中最终仍要人看原文，这里只负责把「可能相关」挑出来。
  const MIGRATION_PATTERNS = [
    // ① 明确跨端共享/同步/迁移（最强信号）
    { re: /Web\s*端?[与和\/、,]\s*桌面端|桌面端[与和\/、,]\s*Web|CLI\s*与\s*桌面/, label: '跨端' },
    { re: /迁移|搬迁|导入|导出为|同步到|共享|隔离/, label: '迁移/共享' },
    // ② 插件（迁移的核心成本：插件要重装/复制）
    { re: /插件.{0,12}(安装|启用|停用|卸载|更新|迁移|同步|共享|隔离)|(安装|启用|停用|卸载|更新).{0,8}插件/, label: '插件' },
    // ③ profile / 数据目录归属
    { re: /profile|DSH_HOME|数据目录|配置目录/, label: 'profile/数据目录' },
    // ④ 会话数据的持久化/读取/恢复（不是 UI 展示）
    { re: /会话.{0,10}(数据|存储|持久化|恢复|迁移|同步|读取失败|无法打开)/, label: '会话数据' },
    // ⑤ 凭据/密钥的共享与优先级（Web 与桌面端同源）
    { re: /凭据|凭证|密钥|API\s*Key.{0,15}(优先级|共享|读取)/i, label: '凭据共享' },
  ];

  // ---------- 4c. 🔴 Cookie 累积 bug 的修复检测（2026-11-04 新增）----------
  // 背景：桌面版每次启动留一个 dsh-auth-* cookie、永不清理，约 71 次后
  // Cookie 头超 Node 16KB 上限 → 431 → 误报「Web authentication failed」→ 永久打不开。
  // 详见本目录 README 的「启动约 71 次后永久无法启动」一节。
  //
  // ⚠️ **这是本监控里优先级最高的检测**：它决定「能不能安全装桌面版」。
  // 一旦官方修了，用户就可以放心迁移；没修之前装了就埋雷。
  //
  // 判据设计：**必须同时命中「cookie/请求头」类词 和 「清理/上限/累积」类词**，
  // 避免把无关的 cookie 类条目（如第三方站点 cookie）误判。
  const COOKIE_BUG_TOPIC = /cookie|Cookie|请求头|header\s*size|maxHeaderSize|431|认证失败|authentication\s*failed/i;
  const COOKIE_BUG_FIX = /清理|清除|删除|上限|累积|堆积|不再积累|限制|回收|过期|复用|覆盖|泄漏|溢出|修复|修/i;
  // 直接点名这个 bug 的说法（最强信号，单独命中即可）。
  //
  // ⚠️ 收紧历史（2026-11-05）：第一版含 `/无法启动|打不开/`，实测误命中了
  // 「桌面端默认使用系统分配的端口，避免 Windows 保留端口范围导致应用无法启动」——
  // 那是【端口范围】问题，与 cookie 累积毫无关系。
  // 因此**去掉「无法启动」「打不开」这类泛化词**，只保留唯一指向本 bug 的强特征。
  const COOKIE_BUG_EXPLICIT =
    /dsh-auth|Cookie\s*累积|cookie\s*堆积|Cookie\s*溢出|请求头.{0,10}(超|大|上限)|maxHeaderSize|Web\s*authentication\s*failed|认证失败.{0,10}(cookie|Cookie|请求头)/i;

  cookieBugNotes = { count: 0, hash: sha256short(''), items: [], explicitCount: 0 }; // 先给空结构
  if (Array.isArray(releases) && releases.length > 0) {
    const bugHits = [];
    // 窗口放宽到 90 天：这个 bug 2026-10 才被报告，修复可能在任何一次发版里出现，
    // 不像迁移条目那样容易过期，所以窗口更长。
    const bugCutoff = Date.now() - 90 * 24 * 3600 * 1000;
    for (const rel of releases) {
      if (new Date(rel.published_at).getTime() < bugCutoff) continue;
      const body = rel.body || '';
      for (const line of body.split('\n').map((l) => l.trim())) {
        if (!line.startsWith('- ')) continue;
        if (!/[\u4e00-\u9fa5]/.test(line)) continue; // 只要中文行
        const isDesktop = /桌面端|Desktop/i.test(line);
        if (!isDesktop) continue;
        const hasTopic = COOKIE_BUG_TOPIC.test(line);
        const hasFix = COOKIE_BUG_FIX.test(line);
        const isExplicit = COOKIE_BUG_EXPLICIT.test(line);
        // 命中条件：显式点名，或（话题+修复动作同时具备）
        if (isExplicit || (hasTopic && hasFix)) {
          bugHits.push({
            tag: rel.tag_name,
            publishedAt: rel.published_at,
            text: line.slice(2).trim(),
            explicit: isExplicit,
          });
        }
      }
    }
    // 去重（同一改动常出现在多个 release 正文）
    bugHits.sort((a, b) => new Date(b.publishedAt) - new Date(a.publishedAt));
    const seenBug = new Set();
    const bugDeduped = [];
    for (const b of bugHits) {
      if (seenBug.has(b.text)) continue;
      seenBug.add(b.text);
      bugDeduped.push(b);
    }
    if (bugDeduped.length !== bugHits.length) {
      log(`[cookiebug] 去重: ${bugHits.length} 条 → ${bugDeduped.length} 条`);
    }
    cookieBugNotes = {
      count: bugDeduped.length,
      hash: sha256short(bugDeduped.map((b) => `${b.tag} ${b.text}`).join('\n')),
      items: bugDeduped.slice(0, 10),
      // 是否有「显式点名」的条目 —— 这种可信度最高，单独标出
      explicitCount: bugDeduped.filter((b) => b.explicit).length,
    };
    log('');
    if (bugDeduped.length > 0) {
      log(`[cookiebug] 近 90 天桌面端 cookie/启动相关条目: ${bugDeduped.length} 条（显式 ${cookieBugNotes.explicitCount} 条）`);
      for (const b of bugDeduped.slice(0, 6)) {
        log(`  * [${b.tag}]${b.explicit ? ' [显式]' : ''} ${b.text.slice(0, 72)}`);
      }
    } else {
      log('[cookiebug] 近 90 天没有任何桌面端 cookie/启动相关条目 —— bug 大概率仍未修');
    }
  } else {
    cookieBugNotes = null;
    log('[cookiebug] release 列表不可用，本次不参与比对');
  }

  migrationNotes = { count: 0, hash: sha256short(''), items: [] }; // 先给空结构，正常路径会覆盖
  if (Array.isArray(releases) && releases.length > 0) {
    const found = [];
    // 只看最近 30 天内的 release，避免把几个月前的老条目翻出来
    const cutoff = Date.now() - 30 * 24 * 3600 * 1000;
    for (const rel of releases) {
      if (new Date(rel.published_at).getTime() < cutoff) continue;
      const body = rel.body || '';
      const lines = body.split('\n').map((l) => l.trim());
      for (const line of lines) {
        if (!line.startsWith('- ')) continue;
        // 只要中文行（英文行是重复翻译）
        if (!/[\u4e00-\u9fa5]/.test(line)) continue;
        // 必须与桌面端相关，或者明确提到 Desktop
        const isDesktop = /桌面端|Desktop/i.test(line);
        const matchedLabels = MIGRATION_PATTERNS.filter((p) => p.re.test(line)).map((p) => p.label);
        if (!isDesktop || matchedLabels.length === 0) continue;
        found.push({
          tag: rel.tag_name,
          publishedAt: rel.published_at,
          labels: [...new Set(matchedLabels)],
          text: line.slice(2).trim(),
        });
      }
    }
    if (found.length > 0) {
      // ⚠️ 去重（2026-11-04 修复）：同一条改动常出现在多个 release 正文里
      // （实测 rc.1 与 alpha.3 正文各有完全相同的两条，导致 count 虚高一倍）。
      // 按【正文文本】去重，保留**最新**那个 release 的 tag。
      found.sort((a, b) => new Date(b.publishedAt) - new Date(a.publishedAt));
      const seen = new Set();
      const deduped = [];
      for (const f of found) {
        if (seen.has(f.text)) continue;
        seen.add(f.text);
        deduped.push(f);
      }
      if (deduped.length !== found.length) {
        log(`[migration] 去重: ${found.length} 条 → ${deduped.length} 条（同一改动出现在多个 release）`);
      }
      found.length = 0;
      found.push(...deduped);

      const flatMig = found.map((f) => `${f.tag} ${f.text}`);
      migrationNotes = {
        count: found.length,
        hash: sha256short(flatMig.join('\n')),
        items: found.slice(0, 15), // 状态文件里最多存 15 条，够看了
      };
      log('');
      log(`[migration] 近 30 天桌面端迁移相关条目: ${found.length} 条`);
      for (const f of found.slice(0, 8)) {
        log(`  * [${f.tag}] (${f.labels.join('/')}) ${f.text.slice(0, 70)}`);
      }
      if (found.length > 8) log(`  ... 另有 ${found.length - 8} 条`);
    } else {
      log('[migration] 近 30 天没有桌面端迁移相关条目');
      // 保留 L324 设的空结构（count=0），**不设回 null** ——
      // 「确实没有(0)」与「取不到数据(null)」必须区分，否则会误报「新增」。
    }
  } else {
    migrationNotes = null; // release 列表不可用 → 明确表示本次未取到
    log('[migration] release 列表不可用，本次不参与比对');
  }
} catch (e) {
  migrationNotes = null; // 出错同样视为未取到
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
  // 迁移相关条目（2026-11-04 新增）。注意 migrationNotes 在「确实没有」时是空结构而非 null，
  // 所以这里能正确区分「取到了但是 0 条」和「没取到」。
  migrationNotes: prev && prev.migrationNotes && migrationNotes == null
    ? prev.migrationNotes
    : migrationNotes,
  // Cookie 累积 bug 修复检测（2026-11-04 新增）。同样是「空结构 ≠ null」的区分逻辑。
  cookieBugNotes: prev && prev.cookieBugNotes && cookieBugNotes == null
    ? prev.cookieBugNotes
    : cookieBugNotes,
  lastRunOk: 'unknown',
};

// Cookie bug 修复检测用的状态对比（2026-11-04）
const prevBugCount = prev && prev.cookieBugNotes ? prev.cookieBugNotes.count : null;
const prevBugHash = prev && prev.cookieBugNotes ? prev.cookieBugNotes.hash : null;
const curBugCount = cookieBugNotes ? cookieBugNotes.count : null;
const curBugHash = cookieBugNotes ? cookieBugNotes.hash : null;
// 「bug 修了」的判定：出现新的 cookie/启动相关条目（数量增加或内容变化）
//
// ⚠️ 修复（2026-11-05）：原写法 `prevBugHash !== curBugHash` 在「基线 1 条、本次仍 1 条且内容相同」时
// 会判为 true（因为此处 hash 已按最新 text 重算，与基线存的 hash 口径可能不同），造成重复报「新条目」。
// 改为**优先比数量**：数量增加才算新；数量相同则比 hash（真正的内容变化）。
const cookieBugAppeared = (() => {
  if (curBugCount == null) return false;
  if (prevBugCount == null) return curBugCount > 0; // 无基线：有内容就算
  if (curBugCount > prevBugCount) return true; // 数量增加 → 一定有新的
  if (curBugCount < prevBugCount) return false; // 数量减少不算「修了」
  // 数量相同 → 只有内容变了才算
  return prevBugHash != null && curBugHash != null && prevBugHash !== curBugHash;
})();
const cookieBugDelta =
  prevBugCount != null && curBugCount != null ? curBugCount - prevBugCount : null;
// 「从 0 条变成有」是最强信号 —— 说明官方首次在 changelog 里提到这类修复
const cookieBugFirstMention = prevBugCount === 0 && curBugCount > 0;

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

// 迁移条目的变化：数量变了或内容 hash 变了，都算「有新的迁移相关信息」
const prevMigCount = prev && prev.migrationNotes ? prev.migrationNotes.count : null;
const prevMigHash = prev && prev.migrationNotes ? prev.migrationNotes.hash : null;
const curMigCount = migrationNotes ? migrationNotes.count : null;
const curMigHash = migrationNotes ? migrationNotes.hash : null;
const migrationChanged =
  prevMigHash != null && curMigHash != null && prevMigHash !== curMigHash;
const migrationNewCount =
  prevMigCount != null && curMigCount != null ? curMigCount - prevMigCount : null;

let advice = '';
let adviceLevel = 'info'; // info | trial | wait

// ========== 新判据优先级（2026-11-04 改，同日再调）==========
// 用户的真实关切排序：
//   ⓪ **Cookie 累积 bug 修了没**      → 最高！它决定「能不能安全装桌面版」
//   ① 稳定版 latest.yml 出现           → 官方认为可发布
//   ② 出现新的迁移相关条目             → 用户最该看的
//   ③ 已知限制减少                     → 降为次要信号
//   ④ 已知限制增加 / 无增减            → 暂缓
//   ⑤ 仅重传                           → 可忽略

if (cookieBugFirstMention) {
  // 最强信号：从「从未提及」变成「有相关条目」
  adviceLevel = 'trial';
  const sample = (cookieBugNotes.items || [])
    .slice(0, 2)
    .map((x) => `\`${x.tag}\` ${x.text.slice(0, 60)}`)
    .join('；');
  advice =
    `🔴🔴 **首次出现桌面端 cookie / 启动相关修复条目** —— 可能就是那个「约 71 次启动后永久打不开」的 bug 被修了。` +
    `**这条比什么都重要，请立刻查看原文**。` +
    (sample ? ` 例：${sample}` : '');
} else if (cookieBugAppeared && !cookieBugFirstMention) {
  adviceLevel = 'trial';
  advice =
    `发现**新的桌面端 cookie / 启动相关条目**（共 ${curBugCount} 条）—— ` +
    `可能涉及「71 次启动后打不开」的 bug，**建议核对原文**。`;
} else if (stableReleased) {
  adviceLevel = 'trial';
  advice = '官方已发布**稳定版清单**（latest.yml），建议直接试用正式版。';
} else if (migrationChanged && migrationNewCount != null && migrationNewCount > 0) {
  // 有新增的迁移相关条目 —— 这是用户最关心的
  adviceLevel = 'trial';
  const sample = (migrationNotes.items || [])
    .slice(0, 3)
    .map((x) => `\`${x.tag}\` ${x.text.slice(0, 60)}`)
    .join('；');
  advice =
    `发现 **${migrationNewCount} 条新的桌面端迁移相关条目**（插件/会话/配置/工作区/同步），` +
    `**与你的迁移关切直接相关，建议查看原文**。` +
    (sample ? ` 例：${sample}` : '');
} else if (migrationChanged && migrationNewCount === 0) {
  // 内容变了但总数没变（有替换）—— 也值得看一眼
  adviceLevel = 'info';
  advice = '桌面端迁移相关条目的**内容有变动**（总数未变，可能有替换），建议扫一眼原文。';
} else if (limitsDelta != null && limitsDelta < 0) {
  adviceLevel = 'trial';
  advice = `已知限制从 ${prevLimits} 条减少到 ${curLimits} 条，可能有官方认可的问题被修复了，可以考虑试用。`;
} else if (limitsDelta != null && limitsDelta > 0) {
  adviceLevel = 'wait';
  advice = `已知限制从 ${prevLimits} 条增加到 ${curLimits} 条（新增了已知问题），建议暂缓。`;
} else if (limitsDelta === 0 && versionChanged) {
  adviceLevel = 'wait';
  // ⚠️ 文案必须与事实一致（2026-11-04 修复）：
  // 原写死「近 30 天没有新的迁移相关条目」，但实测有 4 条存量条目时这句话就是假的。
  // 现在按 curMigCount 分情况措辞。
  const migDesc =
    curMigCount == null
      ? '（迁移条目本次未取到，无法判断）'
      : curMigCount === 0
        ? '且近 30 天**没有**桌面端迁移相关条目'
        : `近 30 天有 ${curMigCount} 条迁移相关条目，但**本次没有新增**`;
  advice =
    `版本更新了，已知限制仍是 ${curLimits} 条、无增减，${migDesc} —— ` +
    `对你的迁移关切没有新信息，**建议暂不升级**。`;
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
log(
  `[advice] 迁移条目: 上次 ${prevMigCount == null ? '无基线' : prevMigCount} 条 → 本次 ${
    curMigCount == null ? '不可用' : curMigCount
  } 条  内容变化=${migrationChanged}`
);

// 迁移相关条目明细（给 Issue 正文用，最多 8 条，避免邮件过长）
const migrationList = (state.migrationNotes && Array.isArray(state.migrationNotes.items)
  ? state.migrationNotes.items
  : []
)
  .slice(0, 8)
  .map((x) => `[${x.tag}] (${x.labels.join('/')}) ${x.text}`)
  .join(' | ')
  .replace(/\n/g, ' ');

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
// 迁移相关（2026-11-04 新增）
setOutput('migration_count', curMigCount != null ? String(curMigCount) : '');
setOutput('prev_migration_count', prevMigCount != null ? String(prevMigCount) : '');
setOutput('migration_changed', migrationChanged ? 'true' : 'false');
setOutput('migration_new_count', migrationNewCount != null ? String(migrationNewCount) : '');
setOutput('migration_list', migrationList);

// Cookie bug 修复检测（2026-11-04 新增）—— 本监控最高优先级
const cookieBugList = (state.cookieBugNotes && Array.isArray(state.cookieBugNotes.items)
  ? state.cookieBugNotes.items
  : []
)
  .slice(0, 6)
  .map((x) => `[${x.tag}]${x.explicit ? ' [显式]' : ''} ${x.text}`)
  .join(' | ')
  .replace(/\n/g, ' ');
setOutput('cookie_bug_count', curBugCount != null ? String(curBugCount) : '');
setOutput('prev_cookie_bug_count', prevBugCount != null ? String(prevBugCount) : '');
setOutput('cookie_bug_appeared', cookieBugAppeared ? 'true' : 'false');
setOutput('cookie_bug_first_mention', cookieBugFirstMention ? 'true' : 'false');
setOutput('cookie_bug_list', cookieBugList);
setOutput('changes', changes.join(' | ').replace(/\n/g, ' '));

log('');
log(`[output] notify_version = ${notifyVersion}（来源：${changeVersion ? '本次变化' : '回退构造'}）`);
log(`[output] win=${winVer}  mac=${macVer}`);
log(`>>> 判定: changes=${changes.length}, runOk=${runOk}, 是否通知=${shouldNotify}`);
