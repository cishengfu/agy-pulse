import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { promisify } from 'node:util';
import { normalizeLocalRepoPath, parseDueDate } from '../store.mjs';

const execFileAsync = promisify(execFile);

function formatLocalDateOnly(date = new Date()) {
  const yyyy = String(date.getFullYear());
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

/**
 * 纯只读 Git CLI 执行器（禁止 shell: true，固定超时并强杀）。
 * @param {string} repoPath
 * @param {string[]} args
 */
export async function defaultGitExec(repoPath, args) {
  const safePath = normalizeLocalRepoPath(repoPath);
  if (!safePath) {
    const e = new Error('LOCAL_INVALID_REPO');
    e.code = 'LOCAL_INVALID_REPO';
    throw e;
  }
  if (!fs.statSync(safePath, { throwIfNoEntry: false })?.isDirectory()) {
    const e = new Error('LOCAL_INVALID_REPO');
    e.code = 'LOCAL_INVALID_REPO';
    throw e;
  }

  try {
    const { stdout } = await execFileAsync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', safePath, ...args], {
      shell: false,
      timeout: 8000,
      killSignal: 'SIGKILL',
      windowsHide: true,
      maxBuffer: 2 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    return String(stdout || '');
  } catch (err) {
    if (err?.code === 'ENOENT') {
      const e = new Error('GIT_NOT_FOUND');
      e.code = 'GIT_NOT_FOUND';
      throw e;
    }
    if (err?.killed && err?.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      const e = new Error('GIT_TIMEOUT');
      e.code = 'GIT_TIMEOUT';
      throw e;
    }
    const detail = String(err?.stderr || err?.message || '').trim();
    if (/not a git repository|cannot change to/i.test(detail)) {
      const e = new Error('LOCAL_INVALID_REPO');
      e.code = 'LOCAL_INVALID_REPO';
      throw e;
    }
    if (/no upstream configured|no such branch|unknown revision|ambiguous argument '@\{u\}'/i.test(detail)) {
      const e = new Error('NO_UPSTREAM');
      e.code = 'NO_UPSTREAM';
      throw e;
    }
    const wrapped = new Error('GIT_FAILED');
    wrapped.code = 'GIT_FAILED';
    throw wrapped;
  }
}

function safeGitError(err) {
  if (err?.code === 'GIT_NOT_FOUND') return '未检测到 git CLI。';
  if (err?.code === 'LOCAL_INVALID_REPO') return '本地目录不存在或不是 Git 仓库。';
  if (err?.code === 'GIT_TIMEOUT') return 'Git 检查超时。';
  return '本地 Git 状态检查失败。';
}

function parsePorcelainPaths(rawStatus) {
  const lines = String(rawStatus || '')
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter(Boolean);
  const files = lines.map((l) => l.slice(3).trim()).filter(Boolean);
  return { count: lines.length, preview: files.slice(0, 5) };
}

/**
 * 零 Token 本机工作区 Git 状态与到期复查提醒采集器。
 * @param {{ config: object, state: object, gitExec?: (repoPath: string, args: string[]) => Promise<string>, now?: Date }} ctx
 */
export async function collectLocalSignals({ config, state, gitExec = defaultGitExec, now = new Date() }) {
  const nowIso = now.toISOString();
  const todayLocal = formatLocalDateOnly(now);
  const seenKeys = { ...(state?.seenKeys || {}) };
  const localDirtySince = { ...(state?.localDirtySince || {}) };
  const warnings = [];
  const signals = [];

  const localCfg = config?.collectors?.local || {};
  const repos = Array.isArray(localCfg.repos) ? localCfg.repos.filter((r) => r && r.enabled !== false) : [];
  const reminders = Array.isArray(localCfg.reminders)
    ? localCfg.reminders.filter((r) => r && r.enabled !== false)
    : [];

  let checkedLocalRepos = 0;
  let checkedReminders = 0;
  let discoveredSignals = 0;
  let gitUnavailableError = null;

  for (const repo of repos) {
    const safePath = normalizeLocalRepoPath(repo.path);
    if (!safePath) {
      warnings.push(`本地仓库 ${repo.name || '未知路径'} 检查失败：本地目录不存在或不是 Git 仓库。`);
      continue;
    }
    if (gitUnavailableError) {
      warnings.push(`本地仓库 ${repo.name} 检查失败：${safeGitError(gitUnavailableError)}`);
      continue;
    }

    checkedLocalRepos++;
    const repoKey = process.platform === 'win32' ? safePath.toLowerCase() : safePath;
    const repoHash = crypto.createHash('sha256').update(repoKey).digest('hex').slice(0, 12);

    try {
      const branch = (await gitExec(safePath, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim() || 'HEAD';
      let headSha = '';
      try {
        headSha = (await gitExec(safePath, ['rev-parse', '--short', 'HEAD'])).trim();
      } catch (err) {
        if (err?.code === 'GIT_NOT_FOUND' || err?.code === 'GIT_TIMEOUT' || err?.code === 'LOCAL_INVALID_REPO') throw err;
      }

      const statusRaw = await gitExec(safePath, ['status', '--porcelain']);
      const dirty = parsePorcelainPaths(statusRaw);

      let ahead = 0;
      let behind = 0;
      try {
        const countsRaw = (await gitExec(safePath, ['rev-list', '--left-right', '--count', '@{u}...HEAD'])).trim();
        const parts = countsRaw.split(/\s+/);
        if (parts.length >= 2) {
          behind = Number.parseInt(parts[0], 10) || 0;
          ahead = Number.parseInt(parts[1], 10) || 0;
        }
      } catch (err) {
        if (err?.code === 'GIT_NOT_FOUND' || err?.code === 'GIT_TIMEOUT' || err?.code === 'LOCAL_INVALID_REPO') throw err;
        // 无 upstream 分支属常见情况，静默跳过未推统计
      }

      // 1) 未推送提交提醒（每次新 HEAD 只提醒 1 次）
      if (ahead > 0 && headSha) {
        const dedupeKey = `local:git:ahead:${repoHash}:${branch}:${headSha}`;
        if (!seenKeys[dedupeKey]) {
          seenKeys[dedupeKey] = nowIso;
          discoveredSignals++;
          const brief = `本地仓库 **${repo.name}**（\`${branch}\`）有 ${ahead} 个提交尚未推送到远端。`;
          const bodyLines = [
            `工作区：${repo.name}（\`${safePath}\`）`,
            `分支：\`${branch}\`（HEAD: \`${headSha}\`）｜领先远端 ${ahead} 个提交${behind > 0 ? `，落后 ${behind} 个` : ''}`,
            repo.note ? `备注：${repo.note}` : '',
            '\n来源：本机只读 git 状态检查（未读取文件内容）。',
          ].filter(Boolean);

          signals.push({
            role: 'pulse',
            kind: 'signal',
            source: 'local-git',
            dedupeKey,
            ts: nowIso,
            title: `【未推送改动】${repo.name}（${branch} 领先 ${ahead}）`,
            body: bodyLines.join('\n'),
            url: '',
            meta: {
              repoName: repo.name,
              branch,
              ahead,
              behind,
              dirtyCount: dirty.count,
              priorityRank: 2,
              brief,
            },
            read: false,
            archived: false,
            pinned: false,
          });
        }
      }

      // 2) 未提交脏工作区超时提醒（变干净时用空串清除水位）
      if (dirty.count > 0) {
        const dirtySince = localDirtySince[repoHash] || nowIso;
        localDirtySince[repoHash] = dirtySince;
        const thresholdHours = Number.isFinite(Number(repo.dirtyAfterHours)) ? Number(repo.dirtyAfterHours) : 12;
        const dirtyMs = now.getTime() - (Date.parse(dirtySince) || now.getTime());
        if (dirtyMs >= thresholdHours * 3600 * 1000) {
          const dayStamp = dirtySince.slice(0, 10) || todayLocal;
          const dedupeKey = `local:git:dirty:${repoHash}:${dayStamp}`;
          if (!seenKeys[dedupeKey]) {
            seenKeys[dedupeKey] = nowIso;
            discoveredSignals++;
            const hoursText = Math.max(1, Math.round(dirtyMs / 3600000));
            const brief = `本地仓库 **${repo.name}** 有 ${dirty.count} 处未提交改动（已持续约 ${hoursText} 小时）。`;
            const bodyLines = [
              `工作区：${repo.name}（\`${safePath}\`）`,
              `当前分支：\`${branch}\`｜未提交变更：${dirty.count} 项`,
              dirty.preview.length > 0 ? `涉及文件：${dirty.preview.join('、')}${dirty.count > dirty.preview.length ? ' 等' : ''}` : '',
              repo.note ? `备注：${repo.note}` : '',
              '\n来源：本机只读 git 状态检查（未读取文件内容）。',
            ].filter(Boolean);

            signals.push({
              role: 'pulse',
              kind: 'signal',
              source: 'local-git',
              dedupeKey,
              ts: nowIso,
              title: `【未提交提醒】${repo.name}（${dirty.count} 项变更）`,
              body: bodyLines.join('\n'),
              url: '',
              meta: {
                repoName: repo.name,
                branch,
                ahead,
                behind,
                dirtyCount: dirty.count,
                priorityRank: 2,
                brief,
              },
              read: false,
              archived: false,
              pinned: false,
            });
          }
        }
      } else if (localDirtySince[repoHash]) {
        localDirtySince[repoHash] = '';
      }
    } catch (err) {
      if (err?.code === 'GIT_NOT_FOUND') gitUnavailableError = err;
      warnings.push(`本地仓库 ${repo.name} 检查失败：${safeGitError(err)}`);
    }
  }

  // 3) 到期复查日期提醒
  for (const rem of reminders) {
    const dueDate = parseDueDate(rem.dueDate);
    if (!dueDate) continue;
    checkedReminders++;
    if (todayLocal < dueDate) continue;

    const dedupeKey = `local:reminder:${rem.id}:${dueDate}`;
    if (seenKeys[dedupeKey]) continue;

    seenKeys[dedupeKey] = nowIso;
    discoveredSignals++;
    const brief = `复查日期已到（${dueDate}）：**${rem.title}**${rem.workspace ? `（${rem.workspace}）` : ''}。`;
    const bodyLines = [
      `预定复查日期：${dueDate}（今日：${todayLocal}）`,
      rem.workspace ? `关联工作区：${rem.workspace}` : '',
      rem.note ? `\n${rem.note}` : '',
      '\n来源：哈基信使本地到期复查日程。',
    ].filter(Boolean);

    signals.push({
      role: 'pulse',
      kind: 'signal',
      source: 'local-reminder',
      dedupeKey,
      ts: nowIso,
      title: `【到期复查】${rem.title}（${dueDate}）`,
      body: bodyLines.join('\n'),
      url: '',
      meta: {
        reminderId: rem.id,
        dueDate,
        workspace: rem.workspace || '',
        priorityRank: 1,
        brief,
      },
      read: false,
      archived: false,
      pinned: false,
    });
  }

  return {
    signals,
    statePatch: {
      seenKeys,
      localDirtySince,
    },
    stats: {
      checkedLocalRepos,
      checkedReminders,
      discoveredSignals,
      newSignals: signals.length,
    },
    warnings,
  };
}
