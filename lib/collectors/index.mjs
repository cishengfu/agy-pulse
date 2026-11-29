import { appendMessage, getDataDir, readConfig, readState, saveState } from '../store.mjs';
import { collectGithubSignals } from './github.mjs';

/**
 * 可插拔零 Token 采集器注册表。
 * 后续新增 gmail / rss / local 哨兵时，只需在此挂载相同契约函数：
 * ({ config, state, now }) => Promise<{ signals, statePatch, stats, warnings }>
 */
export const COLLECTORS = {
  github: collectGithubSignals,
  // gmail: collectGmailSignals, // V2 预留：账号安全、授权提醒与 GitHub 邮件哨兵
  // rss: collectRssSignals,     // V2 预留：动画/游戏/博客长尾兴趣雷达
  // local: collectLocalSignals, // V2 预留：本机工作区 Git 脏状态与版本检查
};

function changedEntries(current, previous) {
  return Object.fromEntries(Object.entries(current).filter(([key, value]) => previous[key] !== value));
}

/**
 * 执行一轮零 Token 采集巡检并写入 messages.jsonl（自动按 dedupeKey 去重）。
 * @param {string} [dataDir]
 * @param {{ ghExec?: (endpoint: string) => Promise<any>, now?: Date }} [opts]
 */
export async function runPulsePoll(dataDir = getDataDir(), opts = {}) {
  const now = opts.now instanceof Date ? opts.now : new Date();
  const polledAt = now.toISOString();
  const config = readConfig(dataDir);
  const state = readState(dataDir);

  const warnings = [];
  const addedMessages = [];
  let mergedSeenKeys = { ...(state.seenKeys || {}) };
  let mergedRepoLatest = { ...(state.repoLatestRelease || {}) };
  let githubUser = state.githubUser || '';
  const stats = {
    checkedRepos: 0,
    checkedIssues: 0,
    discoveredSignals: 0,
    newSignals: 0,
  };

  try {
    if (config.github?.enabled !== false) {
      const res = await COLLECTORS.github({
        config,
        state: {
          ...state,
          seenKeys: mergedSeenKeys,
          repoLatestRelease: mergedRepoLatest,
        },
        ghExec: opts.ghExec,
        now,
      });

      if (res.statePatch?.githubUser) githubUser = res.statePatch.githubUser;
      if (res.statePatch?.seenKeys) mergedSeenKeys = res.statePatch.seenKeys;
      if (res.statePatch?.repoLatestRelease) mergedRepoLatest = res.statePatch.repoLatestRelease;
      if (Array.isArray(res.warnings)) warnings.push(...res.warnings);

      stats.checkedRepos += res.stats?.checkedRepos || 0;
      stats.checkedIssues += res.stats?.checkedIssues || 0;
      stats.discoveredSignals += res.stats?.discoveredSignals || 0;

      for (const sig of res.signals || []) {
        const appended = appendMessage(dataDir, sig);
        if (appended.inserted) {
          addedMessages.push(appended.message);
        }
      }
    }

    stats.newSignals = addedMessages.length;

    const summary =
      addedMessages.length > 0
        ? `巡检 ${stats.checkedRepos} 个仓库、${stats.checkedIssues} 条 Issue，新增 ${addedMessages.length} 条动态。`
        : `巡检 ${stats.checkedRepos} 个仓库、${stats.checkedIssues} 条 Issue，暂无新动态。`;

    saveState(dataDir, {
      initialized: true,
      githubUser,
      lastPollAt: polledAt,
      lastPollError: warnings.length > 0 ? warnings[0] : '',
      lastPollSummary: summary,
      seenKeys: changedEntries(mergedSeenKeys, state.seenKeys),
      repoLatestRelease: changedEntries(mergedRepoLatest, state.repoLatestRelease),
    });

    return {
      ok: true,
      polledAt,
      addedCount: addedMessages.length,
      addedMessages,
      stats,
      warnings,
      summary,
    };
  } catch {
    const errMsg = '采集或保存巡检结果失败，请检查本机存储后重试。';
    try {
      saveState(dataDir, {
        lastPollAt: polledAt,
        lastPollError: errMsg,
        lastPollSummary: `巡检失败：${errMsg}`,
      });
    } catch { /* A storage failure can prevent recording this attempt. Leave the previous state intact. */ }
    stats.newSignals = addedMessages.length;
    return {
      ok: false,
      polledAt,
      addedCount: addedMessages.length,
      addedMessages,
      stats,
      warnings,
      error: errMsg,
      summary: `巡检失败：${errMsg}`,
    };
  }
}
