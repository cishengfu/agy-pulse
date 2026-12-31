import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { parseRepoSlug } from '../store.mjs';

const execFileAsync = promisify(execFile);

/**
 * 清理 Markdown/HTML 噪音并截断摘要文本。
 * @param {string} raw
 * @param {number} [maxLen]
 * @returns {string}
 */
function summarizeBody(raw, maxLen = 450) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  const cleaned = raw
    .replace(/<!--[\s\S]*?(?:-->|$)/g, ' ')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen).trimEnd()}…`;
}

/**
 * 提取正文第一句有意义文本，用于合成零 Token 口语短摘要。
 * @param {string} raw
 * @param {number} [maxLen]
 * @returns {string}
 */
function extractFirstUsefulLine(raw, maxLen = 65) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  const lines = raw
    .split('\n')
    .map((l) =>
      l
        .replace(/^#+\s*/, '')
        .replace(/^[-*+]\s+/, '')
        .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
        .replace(/[*_~`]+/g, '')
        .trim()
    )
    .filter((l) => l && !/^[-=]{3,}$/.test(l));

  const first = lines[0] || '';
  if (!first) return '';
  return first.length <= maxLen ? first : `${first.slice(0, maxLen - 1).trimEnd()}…`;
}

/**
 * 格式化短日期（YYYY-MM-DD）。
 * @param {string | Date} input
 * @returns {string}
 */
function formatDateOnly(input) {
  const d = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(d.getTime())) return '';
  return d.toISOString().slice(0, 10);
}

/**
 * 默认 gh CLI 执行器（纯只读调用 gh api，禁止 shell: true）。
 * 自动将 ?query 参数拆分为 `-X GET -f k=v`，避免 Windows / gh CLI 对 URL 编码字符的兼容性问题。
 * @param {string} endpoint
 * @returns {Promise<any>}
 */
export async function defaultGhExec(endpoint) {
  if (typeof endpoint !== 'string') throw new Error('无效的 GitHub API 路径。');
  const qIdx = endpoint.indexOf('?');
  const apiPath = qIdx < 0 ? endpoint : endpoint.slice(0, qIdx);
  // gh accepts options and absolute URLs as well as REST paths. Keep the request on its configured host.
  if (!/^\/?[A-Za-z0-9][A-Za-z0-9_./-]*$/.test(apiPath) ||
      apiPath.split('/').some((segment) => segment === '..' || segment === '.')) {
    throw new Error('无效的 GitHub API 路径。');
  }
  const ghArgs = ['api', '-X', 'GET'];
  if (qIdx >= 0) {
    for (const [k, v] of new URLSearchParams(endpoint.slice(qIdx + 1))) {
      if (!/^[A-Za-z0-9_]+$/.test(k)) throw new Error('无效的 GitHub 查询字段。');
      ghArgs.push('-f', `${k}=${v}`);
    }
  }
  ghArgs.push('--', apiPath);

  try {
    const { stdout } = await execFileAsync('gh', ghArgs, {
      shell: false,
      timeout: 15000,
      killSignal: 'SIGKILL',
      env: { ...process.env, GH_PROMPT_DISABLED: '1' },
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    });
    const text = String(stdout || '').trim();
    return text ? JSON.parse(text) : null;
  } catch (err) {
    if (err?.code === 'ENOENT') {
      const e = new Error('未检测到 gh CLI，请先安装 GitHub CLI 并执行 gh auth login。');
      e.code = 'GH_NOT_FOUND';
      throw e;
    }
    // 只在本地识别错误类别，不能把命令、响应正文或 stderr 带进消息流。
    const detail = [err?.stderr || err?.message, err?.stdout].join('\n');
    const wrapped = new Error('GitHub API 请求失败。');
    if ((err?.killed && err?.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') ||
        err?.code === 'ETIMEDOUT' || /i\/o timeout|timed out|deadline exceeded/i.test(detail)) {
      wrapped.code = 'GH_TIMEOUT';
      wrapped.message = 'GitHub CLI 超时，已终止子进程。';
    } else {
      const status = detail.match(/\bHTTP(?:\/[\d.]+)?\s+(\d{3})\b/i)?.[1] ||
        detail.match(/"status"\s*:\s*"?(\d{3})\b/)?.[1];
      if (status) wrapped.status = Number(status);
      else if (/auth login|token/i.test(detail)) wrapped.status = 401;
      if (wrapped.status === 429 || (wrapped.status === 403 && RATE_LIMIT.test(detail))) {
        wrapped.code = 'GH_RATE_LIMIT';
      }
    }
    throw wrapped;
  }
}

const RATE_LIMIT = /rate[\s_-]*limit|abuse detection|retry-after/i;
const DAY_MS = 86_400_000;
const REPOS_PER_POLL = 40;

function isRateLimited(err) {
  return err?.status === 429 || err?.code === 'GH_RATE_LIMIT' ||
    (err?.status === 403 && (err.rateLimited === true ||
      RATE_LIMIT.test(err.message) || RATE_LIMIT.test(err.stderr) ||
      String(err.headers?.['x-ratelimit-remaining']) === '0' || Boolean(err.headers?.['retry-after'])));
}

function safeGhError(err) {
  if (err?.code === 'GH_NOT_FOUND') return '未检测到 gh CLI，请安装后执行 gh auth login。';
  if (err?.code === 'GH_TIMEOUT' || err?.code === 'ETIMEDOUT') return 'GitHub CLI 超时，已终止子进程。';
  if (isRateLimited(err)) return 'GitHub API 限流，15 分钟后重试。';
  if (err?.status === 401 || err?.status === 403) return 'GitHub 认证失败或权限不足。';
  if (err?.status === 404) return 'GitHub 资源不存在。';
  return 'GitHub API 请求失败。';
}

function validLogin(raw) {
  const value = typeof raw === 'string' ? raw.trim() : '';
  return /^[a-z\d][a-z\d_-]*$/i.test(value) ? value : '';
}

/** 缓存的账号只供展示，不能代替本轮登录校验。 */
export async function detectGithubUser(ghExec) {
  return validLogin((await ghExec('user'))?.login);
}

/** 只用明确的 404 触发回退。失败或不可信响应不能冒充「尚无版本」的空基线。 */
async function fetchLatestRelease(ghExec, repoSlug) {
  try {
    const release = await ghExec(`repos/${repoSlug}/releases/latest`);
    if (release?.draft || release?.prerelease || typeof release?.tag_name !== 'string' || !release.tag_name.trim()) {
      throw new Error('无效的正式版响应。');
    }
    return release;
  } catch (err) {
    if (err?.status !== 404) throw err;
  }

  const list = await ghExec(`repos/${repoSlug}/releases?per_page=10`);
  if (!Array.isArray(list)) throw new Error('无效的版本列表。');
  const time = (r) => Date.parse(r.published_at || r.created_at) || 0;
  const latest = list.filter((r) => !r?.draft && r?.prerelease === true &&
    typeof r.tag_name === 'string' && r.tag_name.trim()).sort((a, b) => time(b) - time(a))[0];
  if (latest) return latest;
  if (list.length < 10 && list.every((r) => r?.draft === true)) return null;
  throw new Error('未取得可靠的版本信息。');
}

/** 追踪清单只取合格公开仓。判断是否已标星时则保留所有已知仓名。 */
async function collectStarred(request, options, starred, tracked) {
  const max = Number.isSafeInteger(options.maxStarredRepos) && options.maxStarredRepos > 0
    ? options.maxStarredRepos : 100;
  const excluded = new Set((options.excludeRepos || []).map((repo) => parseRepoSlug(repo)?.toLowerCase()));
  const perPage = Math.min(100, max);
  for (let page = 1; ; page++) {
    const rows = await request(`user/starred?per_page=${perPage}&page=${page}`);
    if (!Array.isArray(rows)) throw new Error('无效的标星列表。');
    let complete = rows.length <= perPage;
    for (const row of rows) {
      const slug = parseRepoSlug(row?.full_name);
      const key = slug?.toLowerCase();
      if (!key || starred.has(key)) {
        complete = false;
        continue;
      }
      starred.add(key);
      if (row.private === true || excluded.has(key)) continue;
      if (tracked.size < max) tracked.set(key, slug);
      else complete = false;
    }
    // 满页达到上限、畸形行或翻页重复都不能证明「未标星」。
    if (!complete) return false;
    if (rows.length < perPage) return true;
    if (tracked.size >= max) return false;
  }
}

/**
 * 从 repository_url 解析安全的 owner/repo。
 * @param {string} repoUrl
 * @returns {string | null}
 */
function parseRepoFromApiUrl(repoUrl) {
  if (typeof repoUrl !== 'string') return null;
  const match = /^https:\/\/api\.github\.com\/repos\/([^/?#]+\/[^/?#]+)$/i.exec(repoUrl);
  return match ? parseRepoSlug(match[1]) : null;
}

// The collector only produces GitHub links. Historical messages also pass a separate UI check.
function githubLink(raw, fallback) {
  try {
    const url = new URL(raw);
    if (url.protocol === 'https:' && url.host === 'github.com' && !url.username && !url.password) return url.href;
  } catch { /* Missing or malformed upstream URL. */ }
  return fallback;
}

/**
 * 构造 Release 信号卡片。
 */
function buildReleaseSignal({ repoSlug, release, reasonLine, isLinkedIssue = false, priorityRank, nowIso }) {
  const tagName = String(release.tag_name || '').trim();
  const repoLower = repoSlug.toLowerCase();
  const dedupeKey = `gh:release:${repoLower}:${tagName}`;
  const publishedAt = release.published_at || release.created_at || nowIso;
  const titleName = typeof release.name === 'string' && release.name.trim() && release.name.trim() !== tagName
    ? `${tagName}（${release.name.trim()}）`
    : tagName;
  const summary = summarizeBody(release.body, 450);
  const firstLine = extractFirstUsefulLine(summary, 58);
  const brief = [
    `${repoSlug} 刚发布了新版 **${tagName}**${firstLine ? `，主要提到「${firstLine}」` : ''}。`,
    isLinkedIssue ? '（因你之前参与过该仓库 Issue，顺手替你核查的）' : '',
  ]
    .filter(Boolean)
    .join('');

  const lines = [
    `发布时间：${formatDateOnly(publishedAt) || '近期'}`,
    summary ? `\n${summary}` : '\n（作者未填写详细发布说明。）',
    reasonLine ? `\n提示：${reasonLine}` : '',
    '\n来源：GitHub Release 页面（已核对发布说明，未在本机实测）。',
  ].filter(Boolean);

  return {
    role: 'pulse',
    kind: 'signal',
    source: 'github-release',
    dedupeKey,
    ts: publishedAt,
    title: `【新版发布】${repoSlug} ${titleName}`,
    body: lines.join('\n'),
    url: githubLink(release.html_url, `https://github.com/${repoSlug}/releases/tag/${encodeURIComponent(tagName)}`),
    meta: {
      repo: repoSlug,
      tag: tagName,
      prerelease: Boolean(release.prerelease),
      priorityRank,
      brief,
    },
    read: false,
    archived: false,
    pinned: false,
  };
}

/** 保留原有搜索页和 Issue 数量限制，先收集仓名，再与手动清单和标星清单一起轮转。 */
async function discoverIssues(request, options, githubUser, now, addRepo) {
  const sinceDate = formatDateOnly(new Date(now.getTime() - (Number(options.myIssueLookbackDays) || 90) * DAY_MS));
  const q = encodeURIComponent(`involves:${githubUser} is:issue updated:>=${sinceDate}`);
  const result = await request(`search/issues?q=${q}&sort=updated&order=desc&per_page=15`);
  if (!Array.isArray(result?.items)) throw new Error('无效的 Issue 列表。');
  let count = 0;
  for (const issue of result.items) {
    if (!Number.isSafeInteger(issue?.number) || issue.number < 1 || typeof issue.title !== 'string') continue;
    const slug = parseRepoFromApiUrl(issue.repository_url);
    if (!slug || (!options.includeOwnRepoIssues && slug.split('/')[0].toLowerCase() === githubUser.toLowerCase())) continue;
    addRepo(slug).issues.push(issue);
    if (++count === 10) break;
  }
}

function validClosedAt(value) {
  if (typeof value !== 'string' ||
      !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/.test(value)) return false;
  // Date.parse 会把 2 月 30 日等无效日期进位到下月。
  const day = value.slice(0, 10);
  return formatDateOnly(day) === day && Number.isFinite(Date.parse(value));
}

async function collectIssue({ issue, repoSlug, githubUser, request, fail, add, nowIso }) {
  const key = `gh:issue:${repoSlug.toLowerCase()}#${issue.number}`;
  const shortTitle = issue.title.length > 28 ? `${issue.title.slice(0, 27)}…` : issue.title;
  const base = {
    role: 'pulse', kind: 'signal', source: 'github-issue',
    read: false, archived: false, pinned: false,
  };
  const meta = { repo: repoSlug, issueNumber: issue.number, issueState: issue.state, priorityRank: 1 };

  // 关闭不依赖末页评论，也不能用 updated_at 或巡检时间合成一次关闭事件。
  const closed = issue.closed_at;
  if (issue.state === 'closed' && validClosedAt(closed)) {
    add({
      ...base,
      dedupeKey: `${key}:closed:${closed}`,
      ts: closed,
      title: `【Issue 已关闭】${repoSlug} #${issue.number}：${issue.title}`,
      body: [
        `关闭时间：${formatDateOnly(closed)}`,
        '提示：该 Issue 状态已变为 closed，可点开确认是否已在最新提交或新版中修复。',
        '来源：GitHub Issue 页面。',
      ].join('\n'),
      url: githubLink(issue.html_url, `https://github.com/${repoSlug}/issues/${issue.number}`),
      meta: {
        ...meta,
        brief: `你参与的 **${repoSlug} #${issue.number}**（「${shortTitle}」）状态已变为已关闭，可以点开看看是否已修复。`,
      },
    });
  }

  if (!Number.isSafeInteger(issue.comments) || issue.comments < 1) return;
  let comments;
  try {
    comments = await request(`repos/${repoSlug}/issues/${issue.number}/comments?per_page=30&page=${Math.ceil(issue.comments / 30)}`);
  } catch (err) {
    fail(`读取 ${repoSlug}#${issue.number} 评论失败`, err);
    return;
  }
  if (!Array.isArray(comments)) return;
  const comment = comments
    .filter((c) => Number.isSafeInteger(c?.id) && c.id > 0 && typeof c.user?.login === 'string' &&
      c.user.login && c.user.login.toLowerCase() !== githubUser.toLowerCase())
    .sort((a, b) => Date.parse(b.created_at || '') - Date.parse(a.created_at || ''))[0];
  if (!comment) return;
  const ts = comment.created_at || issue.updated_at || nowIso;
  const author = comment.user.login;
  const snippet = summarizeBody(comment.body, 400);
  const firstLine = extractFirstUsefulLine(snippet, 55);
  add({
    ...base,
    dedupeKey: `${key}:comment:${comment.id}`,
    ts,
    title: `【Issue 新回复】${repoSlug} #${issue.number}：${issue.title}`,
    body: [
      `回复者：@${author}（${formatDateOnly(ts) || '近期'}）｜当前状态：${issue.state}`,
      snippet ? `\n${snippet}` : '',
      '\n来源：GitHub Issue 评论（已核对原帖，未在本机实测）。',
    ].filter(Boolean).join('\n'),
    url: githubLink(comment.html_url, `https://github.com/${repoSlug}/issues/${issue.number}#issuecomment-${comment.id}`),
    meta: {
      ...meta,
      author,
      brief: `@${author} 刚回复了你在 **${repoSlug} #${issue.number}** 参与的「${shortTitle}」${firstLine ? `：“${firstLine}”` : '。'}`,
    },
  });
}

/**
 * 同仓合并检查一次。静默基线可以随本轮返回，待入箱卡的基线和已见键由写入端确认。
 * @param {{ config: object, state: object, ghExec?: (endpoint: string) => Promise<any>, now?: Date }} ctx
 */
export async function collectGithubSignals({ config, state, ghExec = defaultGhExec, now = new Date() }) {
  const options = config?.github || {};
  const previous = state?.githubSync;
  const sync = {
    login: previous?.login || '',
    starredBaseline: { ...previous?.starredBaseline },
    remindedRepos: { ...previous?.remindedRepos },
    nextCursor: previous?.nextCursor || 0,
    retryAfter: previous?.retryAfter || null,
  };
  const statePatch = {
    githubUser: validLogin(state?.githubUser),
    seenKeys: { ...state?.seenKeys },
    repoLatestRelease: { ...state?.repoLatestRelease },
    githubSync: sync,
  };
  const stats = { checkedRepos: 0, checkedIssues: 0, discoveredSignals: 0, newSignals: 0, starredComplete: false };
  const warnings = [];
  const result = { signals: [], statePatch, stats, warnings };
  if (options.enabled === false || Date.parse(sync.retryAfter) > now.getTime()) return result;
  sync.retryAfter = null;

  let stopped = false;
  function fail(label, err) {
    warnings.push(`${label}：${safeGhError(err)}`);
    if (isRateLimited(err) || err?.code === 'GH_TIMEOUT' || err?.code === 'ETIMEDOUT') {
      sync.retryAfter = new Date(now.getTime() + 15 * 60_000).toISOString();
      stopped = true;
    } else if (err?.code === 'GH_NOT_FOUND') {
      stopped = true;
    }
  }

  let githubUser;
  try {
    githubUser = await detectGithubUser(ghExec);
    if (!githubUser) throw new Error('无效的登录账号。');
  } catch (err) {
    fail('无法识别当前 GitHub 登录账号', err);
    return result;
  }
  if (sync.login.toLowerCase() !== githubUser.toLowerCase()) {
    sync.starredBaseline = {};
    sync.remindedRepos = {};
    sync.nextCursor = 0;
  }
  sync.login = statePatch.githubUser = githubUser;

  const starred = new Set();
  const tracked = new Map();
  if (options.autoTrackStarred !== false) {
    try {
      stats.starredComplete = await collectStarred(ghExec, options, starred, tracked);
    } catch (err) {
      fail('读取 GitHub 标星列表失败', err);
      if (stopped) return result;
    }
    // 只有确认看完了整张表，才移除已取消追踪的自动基线。
    if (stats.starredComplete) {
      for (const key of Object.keys(sync.starredBaseline)) {
        if (!tracked.has(key)) delete sync.starredBaseline[key];
      }
    }
  }

  const repos = new Map();
  function addRepo(slug) {
    const key = slug.toLowerCase();
    if (!repos.has(key)) repos.set(key, { slug, issues: [] });
    return repos.get(key);
  }
  for (const item of Array.isArray(config?.watchlist) ? config.watchlist : []) {
    const slug = parseRepoSlug(item?.repo);
    if (slug && item.trackReleases !== false) addRepo(slug).watch ??= item;
  }
  if (options.autoDiscoverMyIssues) {
    try {
      await discoverIssues(ghExec, options, githubUser, now, addRepo);
    } catch (err) {
      fail('检索本人参与的 GitHub Issue 失败', err);
      if (stopped) return result;
    }
  }
  for (const slug of tracked.values()) addRepo(slug);

  const candidates = new Map();
  const add = (signal) => {
    if (!statePatch.seenKeys[signal.dedupeKey]) candidates.set(signal.dedupeKey, signal);
  };
  const nowIso = now.toISOString();
  const targets = [...repos];
  if (sync.nextCursor >= targets.length) sync.nextCursor = 0;
  const end = Math.min(targets.length, sync.nextCursor + REPOS_PER_POLL);
  for (; sync.nextCursor < end; sync.nextCursor++) {
    const [key, { slug, issues, watch }] = targets[sync.nextCursor];
    for (const issue of issues) {
      stats.checkedIssues++;
      await collectIssue({ issue, repoSlug: slug, githubUser, request: ghExec, fail, add, nowIso });
      if (stopped) break;
    }
    if (stopped) break;

    stats.checkedRepos++;
    let release;
    try {
      release = await fetchLatestRelease(ghExec, slug);
    } catch (err) {
      fail(`检查仓库 ${slug} Release 失败`, err);
      if (stopped) break; // 到期从出错仓续查
      continue;
    }
    const tag = release?.tag_name.trim() ?? null;
    const automatic = tracked.has(key);
    const changed = automatic && Object.hasOwn(sync.starredBaseline, key) && sync.starredBaseline[key] !== tag;
    const published = Date.parse(release?.published_at || release?.created_at);
    const linked = issues.length > 0 && published >= now.getTime() - 60 * DAY_MS && published <= now.getTime();
    if (tag) statePatch.repoLatestRelease[key] = tag;
    if (!tag || !(watch || linked || changed) || statePatch.seenKeys[`gh:release:${key}:${tag}`]) {
      if (automatic) sync.starredBaseline[key] = tag;
      continue;
    }

    let reasonLine = '来自你的 GitHub 标星清单。';
    if (watch) reasonLine = watch.note ? `追踪备注：${watch.note}` : '已在你的追更清单中。';
    else if (linked) reasonLine = `因你曾参与该仓库 #${issues[0].number} 而顺带核查最新版本。`;
    const signal = buildReleaseSignal({
      repoSlug: slug, release, reasonLine, isLinkedIssue: !watch && linked, priorityRank: watch ? 2 : 1, nowIso,
    });
    if (automatic) signal.baselineTag = tag;
    add(signal);
  }
  if (sync.nextCursor >= targets.length) sync.nextCursor = 0;

  // 保留首轮 8 条的上限。被截去的版本、评论和关闭事件均未提交，下轮仍可投递。
  const byTime = (a, b) => (Date.parse(a.ts) || 0) - (Date.parse(b.ts) || 0);
  const sorted = [...candidates.values()].sort((a, b) => b.meta.priorityRank - a.meta.priorityRank || byTime(b, a));
  const signals = state?.initialized ? sorted : sorted.slice(0, 8);
  if (stats.starredComplete) {
    for (const { meta } of signals) {
      const key = meta.repo.toLowerCase();
      if (key.split('/')[0] === githubUser.toLowerCase() || starred.has(key) || Object.hasOwn(sync.remindedRepos, key)) continue;
      // 仅提供候选，同仓的多张卡由写入端按实际 inserted 结果去重。
      meta.starHint = true;
      meta.repoUrl = `https://github.com/${meta.repo}`;
    }
  }
  stats.discoveredSignals = sorted.length;
  stats.newSignals = signals.length;
  result.signals = signals.sort(byTime);
  return result;
}
