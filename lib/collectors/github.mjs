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
    const detail = String(err?.stderr || err?.message || err || '').trim();
    // Never forward gh stderr, command lines or response bodies to the permanent store/MCP.
    const wrapped = new Error('GitHub API 请求失败。');
    if (err?.killed && err?.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      wrapped.code = 'GH_TIMEOUT';
      wrapped.message = 'GitHub CLI 超时，已终止子进程。';
    } else if (/404|Not Found/i.test(detail)) {
      wrapped.status = 404;
    } else if (/401|403|auth login|token/i.test(detail)) {
      wrapped.status = 401;
    }
    throw wrapped;
  }
}

function safeGhError(err) {
  if (err?.code === 'GH_NOT_FOUND') return '未检测到 gh CLI，请安装后执行 gh auth login。';
  if (err?.code === 'GH_TIMEOUT') return 'GitHub CLI 超时，已终止子进程。';
  if (err?.status === 401 || err?.status === 403) return 'GitHub 认证失败或权限不足。';
  if (err?.status === 404) return 'GitHub 资源不存在。';
  return 'GitHub API 请求失败。';
}

function validLogin(raw) {
  const value = typeof raw === 'string' ? raw.trim() : '';
  return /^[a-z\d][a-z\d_-]*$/i.test(value) ? value : '';
}

function pollGhClient(ghExec) {
  let unavailable;
  return async (endpoint) => {
    if (unavailable) throw unavailable;
    try {
      return await ghExec(endpoint);
    } catch (err) {
      // A timed-out binary must not hold up the same poll for another 15s per repository.
      if (err?.code === 'GH_TIMEOUT' || err?.code === 'GH_NOT_FOUND') unavailable = err;
      throw err;
    }
  };
}

/**
 * 探测当前登录的 GitHub 用户名。
 * @param {(endpoint: string) => Promise<any>} ghExec
 * @param {string} [cachedUsername]
 * @returns {Promise<string>}
 */
export async function detectGithubUser(ghExec, cachedUsername = '') {
  const cached = validLogin(cachedUsername);
  if (cached) return cached;
  const user = await ghExec('user');
  return validLogin(user?.login);
}

/**
 * 拉取仓库最新 Release（若 /releases/latest 返回 404，回退 /releases?per_page=1）。
 * @param {(endpoint: string) => Promise<any>} ghExec
 * @param {string} repoSlug
 */
async function fetchLatestRelease(ghExec, repoSlug) {
  try {
    const rel = await ghExec(`repos/${repoSlug}/releases/latest`);
    if (rel && typeof rel === 'object' && rel.tag_name) {
      return rel;
    }
  } catch (err) {
    if (err?.status !== 404) {
      throw err;
    }
  }

  const list = await ghExec(`repos/${repoSlug}/releases?per_page=1`);
  if (Array.isArray(list) && list.length > 0 && list[0]?.tag_name) {
    return list[0];
  }
  return null;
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
  const titleName = release.name && release.name.trim() && release.name.trim() !== tagName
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
    '\n来源：GitHub 公开 Release 页面（已核对发布说明，未在本机实测）。',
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

/**
 * 执行一次零 Token GitHub 信号采集：
 * 1) Watchlist 仓库 Release 追更
 * 2) 自动追踪本人参与过的外部 GitHub Issue 最新评论或关闭状态
 * 3) 对这些外部 Issue 所在仓库顺藤摸瓜检查最近 60 天内的新版 Release
 *
 * @param {{ config: object, state: object, ghExec?: (endpoint: string) => Promise<any>, now?: Date }} ctx
 */
export async function collectGithubSignals({ config, state, ghExec = defaultGhExec, now = new Date() }) {
  const request = pollGhClient(ghExec);
  const nowIso = now.toISOString();
  const seenKeys = { ...(state?.seenKeys || {}) };
  const repoLatestRelease = { ...(state?.repoLatestRelease || {}) };
  const warnings = [];
  const rawCandidates = [];

  let checkedRepos = 0;
  let checkedIssues = 0;

  // 1. 确定当前 GitHub 用户名
  let githubUser = validLogin(config?.github?.username) || validLogin(state?.githubUser);
  if (!githubUser && config?.github?.autoDiscoverMyIssues) {
    try {
      githubUser = await detectGithubUser(request, '');
    } catch (err) {
      warnings.push(`无法识别当前 GitHub 登录账号：${safeGhError(err)}`);
    }
  }

  const watchedSet = new Set();

  // 2. Watchlist 仓库 Release 追更
  const watchlist = Array.isArray(config?.watchlist) ? config.watchlist : [];
  for (const item of watchlist) {
    if (item?.trackReleases === false) continue;
    const slug = parseRepoSlug(item?.repo);
    if (!slug) continue;
    watchedSet.add(slug.toLowerCase());
    checkedRepos++;
    try {
      const release = await fetchLatestRelease(request, slug);
      if (!release) continue;
      const tagName = String(release.tag_name).trim();
      repoLatestRelease[slug.toLowerCase()] = tagName;
      const dedupeKey = `gh:release:${slug.toLowerCase()}:${tagName}`;
      if (seenKeys[dedupeKey]) continue;

      rawCandidates.push(
        buildReleaseSignal({
          repoSlug: slug,
          release,
          reasonLine: item.note ? `追踪备注：${item.note}` : '已在你的追更清单中。',
          priorityRank: 2,
          nowIso,
        })
      );
    } catch (err) {
      warnings.push(`检查仓库 ${slug} Release 失败：${safeGhError(err)}`);
    }
  }

  // 3. 自动追踪本人参与过的外部 Issue
  const discoveredRepos = new Map(); // repoLower -> { slug, issueNumber }
  if (config?.github?.autoDiscoverMyIssues && githubUser) {
    const lookbackDays = Number(config.github.myIssueLookbackDays) || 90;
    const sinceDate = formatDateOnly(new Date(now.getTime() - lookbackDays * 86400 * 1000));
    const q = encodeURIComponent(`involves:${githubUser} is:issue updated:>=${sinceDate}`);
    try {
      const searchRes = await request(`search/issues?q=${q}&sort=updated&order=desc&per_page=15`);
      const items = Array.isArray(searchRes?.items) ? searchRes.items : [];
      const candidates = [];

      for (const issue of items) {
        if (!Number.isSafeInteger(issue?.number) || issue.number < 1 || typeof issue.title !== 'string') continue;
        const repoSlug = parseRepoFromApiUrl(issue.repository_url);
        if (!repoSlug) continue;
        const [owner] = repoSlug.split('/');
        if (!config.github.includeOwnRepoIssues && owner.toLowerCase() === githubUser.toLowerCase()) {
          continue;
        }
        candidates.push({ issue, repoSlug });
        if (candidates.length >= 10) break;
      }

      for (const { issue, repoSlug } of candidates) {
        checkedIssues++;
        const repoLower = repoSlug.toLowerCase();
        if (!watchedSet.has(repoLower) && !discoveredRepos.has(repoLower)) {
          discoveredRepos.set(repoLower, { slug: repoSlug, issueNumber: issue.number });
        }

        let latestExternalComment = null;
        if (Number.isSafeInteger(issue.comments) && issue.comments > 0) {
          try {
            const perPage = 30;
            const lastPage = Math.ceil(issue.comments / perPage);
            const comments = await request(
              `repos/${repoSlug}/issues/${issue.number}/comments?per_page=${perPage}&page=${lastPage}`
            );
            if (Array.isArray(comments)) {
              const external = comments
                .filter((c) => Number.isSafeInteger(c?.id) && c.id > 0 &&
                  typeof c.user?.login === 'string' && c.user.login &&
                  c.user.login.toLowerCase() !== githubUser.toLowerCase())
                .sort((a, b) => Date.parse(b.created_at || '') - Date.parse(a.created_at || ''));
              latestExternalComment = external[0] || null;
            }
          } catch (err) {
            warnings.push(`读取 ${repoSlug}#${issue.number} 评论失败：${safeGhError(err)}`);
          }
        }

        if (latestExternalComment) {
          const dedupeKey = `gh:issue:${repoLower}#${issue.number}:comment:${latestExternalComment.id}`;
          if (!seenKeys[dedupeKey]) {
            const commentTime = latestExternalComment.created_at || issue.updated_at || nowIso;
            const author = latestExternalComment.user?.login || 'unknown';
            const snippet = summarizeBody(latestExternalComment.body, 400);
            const firstLine = extractFirstUsefulLine(snippet, 55);
            const shortIssueTitle = issue.title.length > 28 ? `${issue.title.slice(0, 27)}…` : issue.title;
            const brief = `@${author} 刚回复了你在 **${repoSlug} #${issue.number}** 提的「${shortIssueTitle}」${firstLine ? `：“${firstLine}”` : '。'}`;
            rawCandidates.push({
              role: 'pulse',
              kind: 'signal',
              source: 'github-issue',
              dedupeKey,
              ts: commentTime,
              title: `【Issue 新回复】${repoSlug} #${issue.number}：${issue.title}`,
              body: [
                `回复者：@${author}（${formatDateOnly(commentTime) || '近期'}）｜当前状态：${issue.state}`,
                snippet ? `\n${snippet}` : '',
                '\n来源：GitHub 公开 Issue 评论（已核对原帖，未在本机实测）。',
              ]
                .filter(Boolean)
                .join('\n'),
              url: githubLink(latestExternalComment.html_url, `https://github.com/${repoSlug}/issues/${issue.number}#issuecomment-${latestExternalComment.id}`),
              meta: {
                repo: repoSlug,
                issueNumber: issue.number,
                author,
                issueState: issue.state,
                priorityRank: 1,
                brief,
              },
              read: false,
              archived: false,
              pinned: false,
            });
          }
        } else if (issue.state === 'closed') {
          const closedStamp = issue.closed_at || issue.updated_at || nowIso;
          const dedupeKey = `gh:issue:${repoLower}#${issue.number}:closed:${closedStamp}`;
          if (!seenKeys[dedupeKey]) {
            const shortIssueTitle = issue.title.length > 28 ? `${issue.title.slice(0, 27)}…` : issue.title;
            const brief = `你参与的 **${repoSlug} #${issue.number}**（「${shortIssueTitle}」）状态已变为已关闭，可以点开看看是否已修复。`;
            rawCandidates.push({
              role: 'pulse',
              kind: 'signal',
              source: 'github-issue',
              dedupeKey,
              ts: closedStamp,
              title: `【Issue 已关闭】${repoSlug} #${issue.number}：${issue.title}`,
              body: [
                `关闭时间：${formatDateOnly(closedStamp) || '近期'}`,
                '提示：该 Issue 状态已变为 closed，可点开确认是否已在最新提交或新版中修复。',
                '来源：GitHub 公开 Issue 页面。',
              ].join('\n'),
              url: githubLink(issue.html_url, `https://github.com/${repoSlug}/issues/${issue.number}`),
              meta: {
                repo: repoSlug,
                issueNumber: issue.number,
                issueState: 'closed',
                priorityRank: 1,
                brief,
              },
              read: false,
              archived: false,
              pinned: false,
            });
          }
        }
      }
    } catch (err) {
      warnings.push(`检索本人参与的 GitHub Issue 失败：${safeGhError(err)}`);
    }
  }

  // 4. 对外部 Issue 关联仓库顺藤摸瓜检查最近 60 天内的新版 Release
  const sixtyDaysAgoMs = now.getTime() - 60 * 86400 * 1000;
  for (const [repoLower, info] of discoveredRepos.entries()) {
    checkedRepos++;
    try {
      const release = await fetchLatestRelease(request, info.slug);
      if (!release) continue;
      const tagName = String(release.tag_name).trim();
      repoLatestRelease[repoLower] = tagName;

      const publishedMs = Date.parse(release.published_at || release.created_at || '');
      if (Number.isFinite(publishedMs) && publishedMs < sixtyDaysAgoMs) {
        continue;
      }

      const dedupeKey = `gh:release:${repoLower}:${tagName}`;
      if (seenKeys[dedupeKey]) continue;

      rawCandidates.push(
        buildReleaseSignal({
          repoSlug: info.slug,
          release,
          reasonLine: `因你曾参与该仓库 #${info.issueNumber} 而顺带核查最新版本。`,
          isLinkedIssue: true,
          priorityRank: 1,
          nowIso,
        })
      );
    } catch (err) {
      warnings.push(`顺藤摸瓜检查 ${info.slug} Release 失败：${safeGhError(err)}`);
    }
  }

  // 按优先级 + 时间倒序排序
  rawCandidates.sort((a, b) => {
    const pa = a.meta?.priorityRank || 0;
    const pb = b.meta?.priorityRank || 0;
    if (pa !== pb) return pb - pa;
    return (Date.parse(b.ts) || 0) - (Date.parse(a.ts) || 0);
  });

  // 首次巡检基线保护：最多推送 8 条进入时间线，其余标记已见避免刷屏
  const isFirstInit = !state?.initialized;
  const maxInitialSignals = 8;
  const signals = isFirstInit ? rawCandidates.slice(0, maxInitialSignals) : rawCandidates;

  for (const item of rawCandidates) {
    if (item.dedupeKey) {
      seenKeys[item.dedupeKey] = nowIso;
    }
  }

  // 按时间升序写入时间线更自然
  signals.sort((a, b) => (Date.parse(a.ts) || 0) - (Date.parse(b.ts) || 0));

  return {
    signals,
    statePatch: {
      githubUser,
      seenKeys,
      repoLatestRelease,
    },
    stats: {
      checkedRepos,
      checkedIssues,
      discoveredSignals: rawCandidates.length,
      newSignals: signals.length,
    },
    warnings,
  };
}
