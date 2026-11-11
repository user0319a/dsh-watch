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

// ---------- 1. npm dist-tags ----------
// 用 registry 的 /-/package/<name>/dist-tags 端点，返回 { latest, next, alpha, ... }
let npmTags = null;
let npmOk = false;
try {
  npmTags = await fetchJson('https://registry.npmjs.org/-/package/@deepseek-ai/dsh/dist-tags');
  if (npmTags && npmTags.alpha) {
    npmOk = true;
    log('[npm] 可达');
    for (const [k, v] of Object.entries(npmTags)) log(`  ${k} = ${v}`);
  } else {
    log('[npm] 异常: 返回内容无法解析出 dist-tags，本次不参与比对');
  }
} catch (e) {
  log(`[npm] 失败: ${e.message}`);
  log('[npm] 本次 npm 数据不可用，将不参与比对、不覆盖上次状态');
}

// ---------- 2. npm 版本列表 ----------
// 注意：这个列表是【比 dist-tags 更早的信号】。
// 官方发新版时先让包上线到 npm，之后才把 dist-tag 指过去。
// 2026-10-15 实测：alpha.4 的包已上线，但 dist-tag 仍指 alpha.3。
let npmVersions = [];
let npmVerOk = false;
try {
  const packument = await fetchJson('https://registry.npmjs.org/@deepseek-ai/dsh');
  if (packument && packument.versions) {
    npmVersions = Object.keys(packument.versions);
    if (npmVersions.length > 0) {
      npmVerOk = true;
      log(`[npm] 版本总数: ${npmVersions.length}  最新三个: ${npmVersions.slice(-3).join(', ')}`);
    } else {
      log('[npm] 版本列表为空，本次不参与比对');
    }
  } else {
    log('[npm] 版本列表解析失败，本次不参与比对');
  }
} catch (e) {
  log(`[npm] versions 获取失败: ${e.message}`);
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
let ghMasterOk = false;
try {
  const commits = await fetchJson(
    'https://api.github.com/repos/deepseek-ai/deepseek-harness/commits?sha=master&per_page=1'
  );
  if (Array.isArray(commits) && commits.length > 0) {
    ghMasterSha = commits[0].sha.slice(0, 8);
    ghMasterMsg = commits[0].commit.message.split('\n')[0];
    ghMasterOk = true;
    log(`[gh] master 最新提交: ${commits[0].commit.author.date}  ${ghMasterSha}  ${ghMasterMsg}`);
  }
} catch (e) {
  log(`[gh] commits 失败: ${e.message}`);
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
  const re = /\b(\d+\.\d+\.\d+(?:-[a-z]+\.\d+)?)\b/g;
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

// 只在「检测到变化」且「本次数据完整」时才通知，避免网络故障造成误报
const shouldNotify = changes.length > 0 && runOk === 'full';

setOutput('has_change', shouldNotify ? 'true' : 'false');
setOutput('run_ok', runOk);
setOutput('notify_version', notifyVersion || '');
setOutput('latest_alpha', latestAlpha || '');
setOutput('latest_next', latestNext || '');
setOutput('latest_stable', latestAny || '');
setOutput('changes', changes.join(' | ').replace(/\n/g, ' '));

log('');
log(`[output] notify_version = ${notifyVersion}（来源：${changeVersion ? '本次变化' : '通道最新值'}）`);
log(
  `>>> 判定: changes=${changes.length}, runOk=${runOk}, 是否通知=${shouldNotify}`
);
