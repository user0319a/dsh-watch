// DSH 官方动向 RSS 监测（GitHub Actions 版）
//
// 数据源：deepseek-watch.pages.dev（第三方非官方观测站，MIT 许可）
//   https://deepseek-watch.pages.dev/feed/harness.xml  ← DSH release + 仓库提交
//   https://deepseek-watch.pages.dev/feed/docs.xml     ← 官方 API 文档逐页 diff
//
// 为什么要它：现有两个监测只盯「npm 版本 + CDN 清单」，看不到
//   ① 仓库 commit（发版前就能知道官方动没动某块代码）
//   ② 官方文档正文变化
//   本脚本补这两个盲区。
//
// ⚠️ 该站点的「定级」（3重要 / 2值得看 / 1轻微）**不可信** ——
//    它按「日志条数」定级，条数少不等于影响小（例：0.2.3-alpha.2 只有
//    1 条日志却是修启动失败的关键补丁）。本脚本只取「有没有新条目 +
//    标题」，不采信它的级别。
//
// 输入（环境变量）：
//   GITHUB_OUTPUT  Actions 提供，用于传 has_change / notify_subject
//   DRY_RUN=1      只打印，不写 state（本地调试）
//
// 输出：state-rss.json（记录已见过的 GUID，防止重复通知）

import { readFileSync, writeFileSync, appendFileSync, existsSync } from 'node:fs';

const STATE_FILE = 'state-rss.json';
const UA = 'dsh-watch/1.0 (+https://github.com/user0319a/dsh-watch)';
const MAX_SEEN = 400;          // 已见 GUID 上限，防止 state 无限膨胀
const MAX_PER_RUN = 12;        // 单次最多上报条目，避免刷屏

const FEEDS = [
  { id: 'harness', name: 'Harness（release + 提交）', url: 'https://deepseek-watch.pages.dev/feed/harness.xml' },
  { id: 'docs',    name: '官方文档',                   url: 'https://deepseek-watch.pages.dev/feed/docs.xml' },
];

// ---------- 工具 ----------
function log(m) { console.log(m); }

function setOutput(k, v) {
  const out = process.env.GITHUB_OUTPUT;
  if (out) appendFileSync(out, `${k}=${v}\n`, 'utf8');
}

function loadState() {
  if (!existsSync(STATE_FILE)) return { seen: [], lastRun: null };
  try {
    const s = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
    return { seen: Array.isArray(s.seen) ? s.seen : [], lastRun: s.lastRun ?? null };
  } catch (e) {
    log(`⚠️ state 解析失败（${e.message}），当作首次运行`);
    return { seen: [], lastRun: null };
  }
}

function saveState(st) {
  if (process.env.DRY_RUN === '1') { log('DRY_RUN=1，不写 state'); return; }
  writeFileSync(STATE_FILE, JSON.stringify(st, null, 2) + '\n', 'utf8');
  log(`state 已写入：${st.seen.length} 条已见 GUID`);
}

async function fetchText(url) {
  const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return await r.text();
}

// 极简 RSS 解析：只取 <item> 下的 title / link / guid / pubDate / description
function parseRss(xml) {
  const items = [];
  const blocks = xml.split(/<item[\s>]/).slice(1);
  for (const raw of blocks) {
    const body = raw.split('</item>')[0];
    const pick = (tag) => {
      const m = body.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i'));
      return m ? m[1].trim() : '';
    };
    const strip = (s) => s
      .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
      .replace(/<[^>]+>/g, '')
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
      .replace(/\s+/g, ' ')
      .trim();

    // 剥掉站点自带的定级前缀（[轻微] / [值得看] / [重要] / [未定级]）——
    // 它按「日志条数」定级，条数少不等于影响小，不采信
    const title = strip(pick('title')).replace(/^\[(?:重要|值得看|轻微|未定级|待核实)\]\s*/, '');
    const link = strip(pick('link'));
    const guid = strip(pick('guid')) || link || title;
    const pub = strip(pick('pubDate'));
    const desc = strip(pick('description')).slice(0, 220);
    if (title || link) items.push({ title, link, guid, pub, desc });
  }
  return items;
}

// ---------- 平台条目合并（2026-12-16 新增） ----------
// 为什么要合并：
//   站点对「桌面版发版」是**按平台各发一条**的，标题形如
//     mac-arm64/stable 版本 0.3.0-rc.2 → 0.3.0-rc.3
//     win-x64/stable 版本 0.3.0-rc.2 → 0.3.0-rc.3
//   除平台名外完全相同 —— 一次发版占两条，Issue 里写两遍。
//   现把「同一通道、同一版本变化」的多平台条目合成一条。
//
// 规则：
//   ① 标题匹配 `^<platform>/<channel> 版本 <from> → <to>` 的条目才参与合并
//   ② 分组键 = channel + from + to（版本变化完全一致才能合）
//   ③ 合并后 title = `<平台列表>/<channel> 版本 <from> → <to>`
//      例：`win-x64, mac-arm64/stable 版本 0.3.0-rc.2 → 0.3.0-rc.3`
//   ④ desc / link 取第一条（同版本变化，内容一致）；guid 用各 guid 拼接（防重复判定丢失）
//   ⑤ 不匹配该格式的条目原样保留（不参与合并、不丢）
const PLATFORM_TITLE_RE = /^([a-z0-9]+(?:-[a-z0-9]+)*)\/([a-z]+)\s+版本\s+(.+?)\s*→\s*(.+)$/;

function parsePlatformTitle(title) {
  const m = String(title || '').match(PLATFORM_TITLE_RE);
  if (!m) return null;
  return { platform: m[1], channel: m[2], from: m[3].trim(), to: m[4].trim() };
}

function mergePlatformItems(items) {
  const merged = [];
  const groups = new Map(); // key → { rep, platforms:Set, guids:[] }

  for (const it of items) {
    const p = parsePlatformTitle(it.title);
    if (!p) {
      merged.push(it); // 非平台格式，原样保留
      continue;
    }
    const key = `${it.feed}|${p.channel}|${p.from}|${p.to}`;
    if (!groups.has(key)) {
      groups.set(key, { rep: it, platforms: [], guids: [] });
    }
    const g = groups.get(key);
    if (!g.platforms.includes(p.platform)) g.platforms.push(p.platform);
    g.guids.push(it.guid);
    // desc / link 取更完整的那条（避免第一条恰好为空）
    if (!g.rep.desc && it.desc) g.rep = { ...g.rep, desc: it.desc, link: g.rep.link || it.link };
    if (!g.rep.link && it.link) g.rep = { ...g.rep, link: it.link };
  }

  for (const [, g] of groups) {
    if (g.platforms.length <= 1) {
      merged.push(g.rep); // 单平台，原样
      continue;
    }
    // 平台排序：win 在前（用户习惯），其余按字母
    const order = (p) => (p.startsWith('win') ? '0' : '1') + p;
    const plats = [...g.platforms].sort((a, b) => order(a).localeCompare(order(b)));
    const p0 = parsePlatformTitle(g.rep.title);
    const newTitle = `${plats.join(', ')}/${p0.channel} 版本 ${p0.from} → ${p0.to}`;
    merged.push({
      ...g.rep,
      title: newTitle,
      guid: g.guids.join('|'), // 防止只记住一个 guid 导致下轮重复
      _merged: plats.length,
    });
  }
  return merged;
}

// ---------- 主流程 ----------
const state = loadState();
const seen = new Set(state.seen);
const firstRun = state.seen.length === 0;
const fresh = [];

for (const feed of FEEDS) {
  try {
    log(`拉取 ${feed.name} …`);
    const xml = await fetchText(feed.url);
    const items = parseRss(xml);
    log(`  ${items.length} 条条目`);

    for (const it of items) {
      if (seen.has(it.guid)) continue;
      fresh.push({ ...it, feed: feed.id, feedName: feed.name });
    }
  } catch (e) {
    log(`  ⚠️ 拉取失败：${e.message}（跳过该源，不影响另一源）`);
  }
}

log(`本轮新条目：${fresh.length}`);

// 首次运行只建基线，不通知（否则会把历史全倒出来）
if (firstRun) {
  log('首次运行：只建基线，不通知');
  for (const f of fresh) seen.add(f.guid);
  saveState({ seen: [...seen].slice(-MAX_SEEN), lastRun: new Date().toISOString() });
  setOutput('has_change', 'false');
  process.exit(0);
}

if (fresh.length === 0) {
  saveState({ seen: [...seen].slice(-MAX_SEEN), lastRun: new Date().toISOString() });
  setOutput('has_change', 'false');
  log('无变化');
  process.exit(0);
}

// 有新条目：按 feed 分组，写进 GITHUB_OUTPUT 供 workflow 拼 Issue
// 🔴 2026-12-16：先做「同版本多平台合并」，再去截断（否则 MAX_PER_RUN 会把同一版本的
//    两个平台条目算成两条，合并后数量就少了对不上）。
const mergedFresh = mergePlatformItems(fresh);
if (mergedFresh.length !== fresh.length) {
  log(`平台条目已合并：${fresh.length} → ${mergedFresh.length} 条`);
}
const shown = mergedFresh.slice(0, MAX_PER_RUN);
log('\n=== 本轮新条目 ===');
for (const f of shown) {
  log(`[${f.feed}] ${f.title}${f._merged ? `（合并 ${f._merged} 个平台）` : ''}`);
  if (f.desc) log(`      ${f.desc}`);
}
if (mergedFresh.length > shown.length) log(`…另有 ${mergedFresh.length - shown.length} 条未列出`);

// 供 workflow 使用：用 \n 分隔的多行文本（GITHUB_OUTPUT 支持多行需用 heredoc，
// 这里改用 base64，workflow 侧解码，避免换行被截断）
const payload = shown.map(f => ({
  feed: f.feed, title: f.title, link: f.link, pub: f.pub, desc: f.desc,
}));
setOutput('has_change', 'true');
setOutput('count', String(mergedFresh.length));
setOutput('payload_b64', Buffer.from(JSON.stringify(payload), 'utf8').toString('base64'));
setOutput('subject', `${mergedFresh.length} 条（${[...new Set(mergedFresh.map(f => f.feedName))].join(' / ')}）`);

for (const f of fresh) seen.add(f.guid);
saveState({ seen: [...seen].slice(-MAX_SEEN), lastRun: new Date().toISOString() });
log('\n完成');
