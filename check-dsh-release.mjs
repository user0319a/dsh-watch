// DSH 官方版本检测（GitHub Actions 版）
//
// 与本地版 check-dsh-release.ps1 的区别：
//   - 本地版触达 npm registry 用 `npm view`；云端无 npm CLI，直接请求 registry HTTP API
//   - 状态存放在仓库根目录的 state.json，每次跑完由 workflow commit 回去
//   - 有变化时向 GITHUB_OUTPUT 写 has_change=true，由 workflow 决定开 Issue

import { readFileSync, writeFileSync, appendFileSync, existsSync } from 'node:fs';

const STATE_FILE = 'state.json';
const UA = 'dsh-version-watch/1.0 (+https://github.com/user0319a/dsh-version-watch)';

function log(msg) { console.log(msg); }

function setOutput(key, value) {
  const out = process.env.GITHUB_OUTPUT;
  if (out) { appendFileSync(out, `${key}=${value}\n`, 'utf8'); }
  else { log(`[output] ${key}=${value}`); }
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
  } finally { clearTimeout(timer); }
}

// ---------- 1. npm dist-tags ----------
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

// ---------- 2. npm 版本总数 ----------
let npmVersionCount = null;
if (npmOk) {
  try {
    const packument = await fetchJson('https://registry.npmjs.org/@deepseek-ai/dsh');
    if (packument && packument.versions) {
      const all = Object.keys(packument.versions);
      npmVersionCount = all.length;
      log(`[npm] 版本总数: ${all.length}  最新三个: ${all.slice(-3).join(', ')}`);
    }
  } catch (e) { log(`[npm] versions 获取失败: ${e.message}`); }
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
    } else { log('[gh] 异常: 无法解析出最新 tag，本次不参与比对'); }
  } else { log('[gh] 异常: 返回空列表，本次不参与比对'); }
} catch (e) {
  log(`[gh] 失败: ${e.message}`);
  log('[gh] 本次 GitHub 数据不可用，将不参与比对、不覆盖上次状态');
}

// ---------- 4. 读取上次状态 ----------
let prev = null;
if (existsSync(STATE_FILE)) {
  try { prev = JSON.parse(readFileSync(STATE_FILE, 'utf8')); }
  catch (e) { log(`  读取上次状态失败: ${e.message}`); }
}

// ---------- 5. 比对 ----------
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
  } else { log('  (npm 本次不可用，跳过 dist-tag 比对)'); }

  if (ghOk) {
    if (prev.ghLatestTag && prev.ghLatestTag !== ghLatestTag) {
      const m = `GitHub release: ${prev.ghLatestTag} -> ${ghLatestTag}  (${ghLatestAt})`;
      log(`  * 变化: ${m}`);
      changes.push(m);
    } else if (!prev.ghLatestTag) {
      log('  (上次 gh 状态为空，本次仅记录基线，不报变化)');
    }
  } else { log('  (GitHub 本次不可用，跳过 release 比对)'); }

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
  npmVersionCount: npmOk ? npmVersionCount : (prev ? prev.npmVersionCount : null),
  ghLatestTag: ghOk ? ghLatestTag : (prev ? prev.ghLatestTag : null),
  ghLatestAt: ghOk ? ghLatestAt : (prev ? prev.ghLatestAt : null),
  ghReleaseCount: ghOk ? ghReleaseCount : (prev ? prev.ghReleaseCount : null),
  lastRunOk: npmOk && ghOk ? 'full' : npmOk || ghOk ? 'partial' : 'failed',
};

const runOk = state.lastRunOk;
log('');
log(`[state] 本次数据完整性: ${runOk}`);

if (process.env.DRY_RUN === '1') { log('[state] DRY_RUN=1，不写 state.json'); }
else { writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + '\n', 'utf8'); }

// ---------- 7. 输出给 workflow ----------
const latestAlpha = state.npmTags ? state.npmTags.alpha : null;
const latestAny = state.npmTags ? state.npmTags.latest : null;

const shouldNotify = changes.length > 0 && runOk === 'full';

setOutput('has_change', shouldNotify ? 'true' : 'false');
setOutput('run_ok', runOk);
setOutput('latest_alpha', latestAlpha || '');
setOutput('latest_stable', latestAny || '');
setOutput('changes', changes.join(' | ').replace(/\n/g, ' '));

log('');
log(`>>> 判定: changes=${changes.length}, runOk=${runOk}, 是否通知=${shouldNotify}`);
