import {
  appendMessage,
  getDataDir,
  getMessageById,
  patchTriageMessage,
  readConfig,
  readSecrets,
  readState,
  sanitizeBiliLabel,
  sanitizeLearnCategory,
  sanitizePorterTargetSubdir,
  saveState,
  withStoreLock,
} from '../store.mjs';
import { appendTriageNote, DEFAULT_SINGLE_SUBDIR } from '../fav-triage.mjs';
import { PublicError, redactPulseData } from '../redact.mjs';
import { appendTriageSignal, currentSource, reconcileTriage, syncTriageQueue } from '../triage-reconcile.mjs';
import { isPorterInstalled, sendMessageToEngineer, sendMessageToPorter } from '../transfer.mjs';
import { collectBilibiliSignals, createBiliDetailLookup } from './bilibili.mjs';
import { collectGithubSignals } from './github.mjs';
import { collectLocalSignals } from './local.mjs';
import { collectRssSignals } from './rss.mjs';

export const MAX_AUTO_LEARN_PER_POLL = 10;
export const MAX_AUTO_PORTER_PER_POLL = 10;

/**
 * 可插拔零 Token 采集器注册表。
 * - github / rss / local / bilibili：由后台定时或手动巡检主动拉取
 * - gmail：采用 pulse_ingest MCP 受控入箱（由官方 gmail 插件只读筛选后投递），不存本机邮箱密码
 */
export const COLLECTORS = {
  github: collectGithubSignals,
  rss: collectRssSignals,
  local: collectLocalSignals,
  bilibili: collectBilibiliSignals,
};

function changedEntries(current, previous) {
  return Object.fromEntries(Object.entries(current).filter(([key, value]) => previous[key] !== value));
}

// 网络请求不占写锁。入箱时再读一次本机水位，防止相邻两轮给同一仓重复提醒。
function commitGithub(dataDir, result, before, polledAt, addedMessages, seenKeys) {
  const { githubSync: incoming, repoLatestRelease } = result.statePatch;
  if (!incoming) return;
  withStoreLock(dataDir, () => {
    const current = readState(dataDir);
    const live = current.githubSync;
    const login = incoming.login.toLowerCase();
    const older = Date.parse(polledAt) < Date.parse(current.lastPollAt);
    const sameAccount = login === live.login.toLowerCase();
    if (older && !sameAccount) return;

    const sync = older ? live : incoming;
    if (sameAccount && !older) {
      sync.remindedRepos = live.remindedRepos;
      if (current.lastPollAt !== before.lastPollAt) {
        const base = login === before.githubSync.login.toLowerCase() ? before.githubSync.starredBaseline : {};
        sync.starredBaseline = { ...live.starredBaseline, ...changedEntries(incoming.starredBaseline, base) };
      }
    }

    try {
      for (const signal of result.signals) {
        const repo = signal.meta.repo.toLowerCase();
        const hint = signal.meta.starHint === true && result.stats.starredComplete === true &&
          login && !sync.remindedRepos[repo];
        if (!hint && signal.meta.starHint) {
          delete signal.meta.starHint;
          delete signal.meta.repoUrl;
        }
        const { inserted, message } = appendMessage(dataDir, signal);
        // 同键旧卡已在箱中，可以确认已见，但绝不补发提醒或改写旧卡。
        seenKeys[signal.dedupeKey] = polledAt;
        if (!older && signal.baselineTag !== undefined) sync.starredBaseline[repo] = signal.baselineTag;
        if (!inserted) continue;
        if (hint) sync.remindedRepos[repo] = polledAt;
        addedMessages.push(message);
      }
    } finally {
      // 后续卡失败也保留已实际送达的提醒。普通 seenKeys 仍按整轮成功提交。
      saveState(dataDir, {
        githubSync: sync,
        ...(!older && {
          githubUser: sync.login || current.githubUser,
          lastPollAt: polledAt,
          repoLatestRelease: changedEntries(repoLatestRelease, before.repoLatestRelease),
        }),
      });
    }
  });
}

function formatPollSummary(stats, enabledFlags) {
  const parts = [];
  if (enabledFlags.github) {
    parts.push(`${stats.checkedRepos} 个仓库、${stats.checkedIssues} 条 Issue`);
  }
  if (enabledFlags.rss) {
    parts.push(`${stats.checkedFeeds} 个 RSS 源`);
  }
  if (enabledFlags.local) {
    parts.push(`${stats.checkedLocalRepos} 个本地仓库、${stats.checkedReminders} 条复查提醒`);
  }
  if (enabledFlags.bilibili) {
    parts.push(`${stats.checkedBilibiliSources} 个 B 站公开源`);
  }
  const scopeText = parts.length > 0 ? parts.join('、') : '0 个数据源';
  const learnParts = [];
  if (stats.autoLearned > 0) learnParts.push(`自动送入工程师待学队列 ${stats.autoLearned} 条`);
  if (stats.autoLearnFiltered > 0) learnParts.push(`分流非主线 ${stats.autoLearnFiltered} 条`);
  if (stats.autoPorterQueued > 0) learnParts.push(`自动入队搬运工 ${stats.autoPorterQueued} 条`);
  if (stats.triageNoteOnly > 0) learnParts.push(`仅留文字索引 ${stats.triageNoteOnly} 条`);
  if (stats.triageSeriesUpgrade > 0) learnParts.push(`发现合集待提级 ${stats.triageSeriesUpgrade} 条`);
  if (stats.triageAlreadyTracked > 0) learnParts.push(`已监控合集跳过 ${stats.triageAlreadyTracked} 条`);
  const learnSuffix = learnParts.length > 0 ? `，${learnParts.join('，')}` : '';
  return stats.newSignals > 0 || stats.triageNoteOnly > 0 || stats.autoPorterQueued > 0
    ? `巡检 ${scopeText}，新增 ${stats.newSignals} 条动态${learnSuffix}。`
    : `巡检 ${scopeText}，暂无新动态。`;
}

/**
 * 执行一轮零 Token 采集巡检并写入 messages.jsonl（自动按 dedupeKey 去重）。
 * @param {string} [dataDir]
 * @param {{
 *   ghExec?: (endpoint: string) => Promise<any>,
 *   fetchImpl?: typeof fetch,
 *   gitExec?: (repoPath: string, args: string[]) => Promise<string>,
 *   engineerDir?: string,
 *   porterDir?: string,
 *   now?: Date,
 * }} [opts]
 */
export async function runPulsePoll(dataDir = getDataDir(), opts = {}) {
  const deadlineMs = Number.isFinite(opts.deadlineMs) ? opts.deadlineMs : Date.now() + 150_000;
  const now = opts.now instanceof Date ? opts.now : new Date();
  const polledAt = now.toISOString();
  const config = readConfig(dataDir);
  const state = readState(dataDir);

  const warnings = [];
  const addedMessages = [];
  let mergedSeenKeys = { ...(state.seenKeys || {}) };
  let mergedRssInit = { ...(state.rssFeedInit || {}) };
  let mergedLocalDirty = { ...(state.localDirtySince || {}) };
  let mergedBiliInit = { ...(state.bilibiliSourceInit || {}) };
  let detailLookup;
  let open = [];
  const biliWarnings = [];
  const pendingTriageNotes = new Map();

  const stats = {
    checkedRepos: 0,
    checkedIssues: 0,
    checkedFeeds: 0,
    checkedLocalRepos: 0,
    checkedReminders: 0,
    checkedBilibiliSources: 0,
    discoveredSignals: 0,
    newSignals: 0,
    autoLearned: 0,
    autoLearnDuplicates: 0,
    autoLearnFiltered: 0,
    autoPorterQueued: 0,
    autoPorterDuplicates: 0,
    triageAlreadyTracked: 0,
    triageNoteOnly: 0,
    triageSeriesUpgrade: 0,
    triageSingle: 0,
  };

  const enabledFlags = {
    github: config.github?.enabled !== false,
    rss: Boolean(config.collectors?.rss?.enabled),
    local: Boolean(config.collectors?.local?.enabled),
    bilibili: Boolean(config.collectors?.bilibili?.enabled),
  };

  const allSignals = [];

  try {
    if (enabledFlags.github) {
      const res = await COLLECTORS.github({
        config,
        state,
        ghExec: opts.ghExec,
        now,
      });

      if (Array.isArray(res.warnings)) warnings.push(...res.warnings);

      stats.starredComplete = res.stats?.starredComplete === true;
      stats.checkedRepos += res.stats?.checkedRepos || 0;
      stats.checkedIssues += res.stats?.checkedIssues || 0;
      stats.discoveredSignals += res.stats?.discoveredSignals || 0;
      commitGithub(dataDir, res, state, polledAt, addedMessages, mergedSeenKeys);
    }

    if (enabledFlags.rss) {
      const res = await COLLECTORS.rss({
        config,
        state: {
          ...state,
          seenKeys: mergedSeenKeys,
          rssFeedInit: mergedRssInit,
        },
        fetchImpl: opts.fetchImpl,
        now,
      });

      if (res.statePatch?.seenKeys) mergedSeenKeys = res.statePatch.seenKeys;
      if (res.statePatch?.rssFeedInit) mergedRssInit = res.statePatch.rssFeedInit;
      if (Array.isArray(res.warnings)) warnings.push(...res.warnings);

      stats.checkedFeeds += res.stats?.checkedFeeds || 0;
      stats.discoveredSignals += res.stats?.discoveredSignals || 0;
      if (Array.isArray(res.signals)) allSignals.push(...res.signals);
    }

    if (enabledFlags.local) {
      const res = await COLLECTORS.local({
        config,
        state: {
          ...state,
          seenKeys: mergedSeenKeys,
          localDirtySince: mergedLocalDirty,
        },
        gitExec: opts.gitExec,
        now,
      });

      if (res.statePatch?.seenKeys) mergedSeenKeys = res.statePatch.seenKeys;
      if (res.statePatch?.localDirtySince) mergedLocalDirty = res.statePatch.localDirtySince;
      if (Array.isArray(res.warnings)) warnings.push(...res.warnings);

      stats.checkedLocalRepos += res.stats?.checkedLocalRepos || 0;
      stats.checkedReminders += res.stats?.checkedReminders || 0;
      stats.discoveredSignals += res.stats?.discoveredSignals || 0;
      if (Array.isArray(res.signals)) allSignals.push(...res.signals);
    }

    if (enabledFlags.bilibili) {
      const bili = config.collectors.bilibili;
      const labelKey = readSecrets(dataDir).apiKey;
      const sources = bili.sources.map((src) => ({
        ...src,
        title: sanitizeBiliLabel(src.title, labelKey),
        note: sanitizeBiliLabel(src.note, labelKey),
        defaultCategory: sanitizeLearnCategory(src.defaultCategory, labelKey),
      }));
      open = syncTriageQueue(dataDir, now);
      detailLookup = createBiliDetailLookup({
        fetchImpl: opts.fetchImpl, sleepImpl: opts.sleepImpl, detailDelayMs: opts.detailDelayMs, deadlineMs,
      });
      const res = await COLLECTORS.bilibili({
        detailLookup, deadlineMs,
        config: { ...config, collectors: { ...config.collectors, bilibili: { ...bili, sources } } },
        state: {
          ...state,
          seenKeys: mergedSeenKeys,
          bilibiliSourceInit: mergedBiliInit,
        },
        dataDir,
        fetchImpl: opts.fetchImpl,
        ...(typeof opts.sleepImpl === 'function' ? { sleepImpl: opts.sleepImpl } : {}),
        ...(opts.detailDelayMs !== undefined ? { detailDelayMs: opts.detailDelayMs } : {}),
        now,
      });

      if (res.statePatch?.seenKeys) mergedSeenKeys = res.statePatch.seenKeys;
      if (res.statePatch?.bilibiliSourceInit) mergedBiliInit = res.statePatch.bilibiliSourceInit;
      if (Array.isArray(res.triageNotes)) {
        for (const item of res.triageNotes) {
          if (item?.dedupeKey && item?.note) {
            // 采集器暂记已见以去重同页条目，索引确认后才提交水位。
            delete mergedSeenKeys[item.dedupeKey];
            pendingTriageNotes.set(item.dedupeKey, item);
          }
        }
      }
      const mask = (v) => redactPulseData(v, labelKey.length > 4 ? labelKey : '');
      if (Array.isArray(res.warnings)) biliWarnings.push(...mask(res.warnings));
      warnings.push(...biliWarnings);
      stats.checkedBilibiliSources += res.stats?.checkedBilibiliSources || 0;
      stats.discoveredSignals += res.stats?.discoveredSignals || 0;
      if (Array.isArray(res.signals)) allSignals.push(...mask(res.signals));
    }

    // 旧版本可能已将本机密钥作为分类保存。拦在消息入流前，保留原始配置。
    const hasBiliSignals = allSignals.some((sig) => sig.source === 'bilibili');
    const currentBili = hasBiliSignals ? readConfig(dataDir).collectors.bilibili : null;
    const allFreshSources = new Map(
      (currentBili?.enabled ? currentBili.sources : []).map((src) => [src.id, src])
    );
    const categoryKey = allSignals.some(
      (sig) =>
        sig.source === 'bilibili' &&
        (sig.meta?.defaultCategory || allFreshSources.get(sig.meta?.sourceId)?.defaultCategory)
    )
      ? readSecrets(dataDir).apiKey
      : '';

    for (const sig of allSignals) {
      if (sig.source === 'bilibili' && sig.meta) {
        if (categoryKey && sig.meta.defaultCategory) {
          sig.meta.defaultCategory = sanitizeLearnCategory(sig.meta.defaultCategory, categoryKey);
        }
        const currentSrc = allFreshSources.get(sig.meta.sourceId);
        if (sig.meta.triageMode === 'three_way') {
          const original = config.collectors.bilibili.sources.find((s) => s.id === sig.meta.sourceId);
          if (!currentSource(currentBili, sig) ||
              original?.sourceKey !== currentSrc.sourceKey) {
            delete mergedSeenKeys[sig.dedupeKey];
            pendingTriageNotes.delete(sig.dedupeKey);
            continue;
          }
          if (sig.meta.triageDegraded) {
            sig.meta.triageQueuedAt = polledAt;
            sig.meta.triageSourceKey = currentSrc.sourceKey;
            sig.meta.triageDispatchPending = Boolean(sig.meta.autoPorter && currentSrc.autoPorter &&
              isPorterInstalled(opts.porterDir));
          }
        }
        const explicitCat = currentSrc
          ? sanitizeLearnCategory(currentSrc.defaultCategory, categoryKey)
          : (sig.meta.defaultCategory || '');
        const policy = currentSrc?.nonPluginPolicy || sig.meta.nonPluginPolicy || 'skip_auto';
        const isNonPlugin =
          (!explicitCat || explicitCat === 'general' || explicitCat === 'non-plugin') &&
          (sig.meta.inferredCategory === 'non-plugin' || explicitCat === 'non-plugin');
        if (currentSrc?.enabled && currentSrc?.autoLearn && isNonPlugin) {
          sig.meta.nonPluginPolicy = policy;
          if (policy === 'skip_auto') {
            sig.meta.autoLearnBlocked = true;
          }
        }
      }
      const appended = sig.source === 'bilibili'
        ? appendTriageSignal(dataDir, sig, polledAt) : appendMessage(dataDir, sig);
      if (appended.inserted) {
        if (sig.meta?.autoLearnBlocked) stats.autoLearnFiltered++;
        const route = sig.meta?.triageRoute;
        if (route === 'already_tracked_series') stats.triageAlreadyTracked++;
        else if (route === 'series_upgrade') {
          if (sig.meta?.upgradePrompted === true) {
            stats.triageSeriesUpgrade++;
          }
        } else if (route === 'single_download') {
          stats.triageSingle++;
        }
        addedMessages.push(appended.message);
      }
    }

    // 上轮可能已建卡但未写成索引，按 BV 幂等补写，不重复派单。
    let noteApiKey;
    for (const { dedupeKey, note, fileName } of pendingTriageNotes.values()) {
      try {
        noteApiKey ??= readSecrets(dataDir).apiKey;
        const { inserted } = appendTriageNote(dataDir, note, {
          fileName, apiKey: noteApiKey, withLock: withStoreLock,
        });
        mergedSeenKeys[dedupeKey] = polledAt;
        if (inserted) stats.triageNoteOnly++;
      } catch (err) {
        const reason = err instanceof PublicError ? err.message : '写入文字索引账本失败。';
        warnings.push(`写入收藏夹轻索引失败：${reason}`);
      }
    }

    stats.newSignals = addedMessages.length;

    const candidates = addedMessages.filter(
      (msg) => msg.source === 'bilibili' && msg.meta?.autoLearn === true && !msg.meta?.autoLearnBlocked
    );
    // 网络巡检期间用户仍可改动订阅。按投递时的开关和分类写入收件箱。
    const activeSources = new Map(
      Array.from(allFreshSources.values())
        .filter((src) => src.enabled && src.autoLearn)
        .map((src) => [src.id, src])
    );
    const autoLearnCandidates = candidates.filter((msg) => activeSources.has(msg.meta.sourceId));
    if (autoLearnCandidates.length > MAX_AUTO_LEARN_PER_POLL) {
      warnings.push(
        `本轮 B 站自动送学超出单轮上限（${MAX_AUTO_LEARN_PER_POLL} 条），其余 ${autoLearnCandidates.length - MAX_AUTO_LEARN_PER_POLL} 条请按需手动点击「送去学习」。`
      );
    }
    for (const msg of autoLearnCandidates.slice(0, MAX_AUTO_LEARN_PER_POLL)) {
      try {
        const freshBili = readConfig(dataDir).collectors?.bilibili;
        const src = freshBili?.enabled ? freshBili.sources?.find((row) => row.id === msg.meta.sourceId) : null;
        if (!src || !src.enabled || !src.autoLearn) continue;
        const key = src.defaultCategory ? readSecrets(dataDir).apiKey : '';
        const explicitCat = sanitizeLearnCategory(src.defaultCategory, key);
        const policy = src.nonPluginPolicy || 'skip_auto';
        const isNonPlugin =
          (!explicitCat || explicitCat === 'general' || explicitCat === 'non-plugin') &&
          (msg.meta?.inferredCategory === 'non-plugin' || explicitCat === 'non-plugin');

        let targetCategory = explicitCat;
        let preserveGeneral = false;
        let nonPluginTagged = false;
        if (isNonPlugin) {
          if (policy === 'skip_auto') {
            stats.autoLearnFiltered++;
            continue;
          }
          if (policy === 'tag_only') {
            targetCategory = 'non-plugin';
            nonPluginTagged = true;
          } else if (policy === 'allow') {
            targetCategory = 'general';
            preserveGeneral = true;
          }
        }

        const res = sendMessageToEngineer(dataDir, msg.id, {
          engineerDir: opts.engineerDir,
          targetCategory,
          preserveGeneral,
          nonPluginTagged,
          autoQueued: true,
        });
        if (res.duplicate) stats.autoLearnDuplicates++;
        else stats.autoLearned++;
      } catch (err) {
        const reason = err instanceof PublicError ? err.message : '请检查工程师数据目录后重试。';
        warnings.push(`自动送学失败：${reason}`);
      }
    }

    const unfinished = open.filter((msg) => msg.meta.triageDispatchPending === true);
    const porterCandidatesRaw = [...addedMessages, ...unfinished].filter(
      (msg) => msg.source === 'bilibili' && msg.meta?.autoPorter === true
    );
    if (porterCandidatesRaw.length > 0 && isPorterInstalled(opts.porterDir)) {
      const freshBiliNow = readConfig(dataDir).collectors?.bilibili;
      const porterActiveSources = new Map(
        (freshBiliNow?.enabled ? freshBiliNow.sources : [])
          .filter((src) => src.enabled && src.autoPorter === true)
          .map((src) => [src.id, src])
      );
      const autoPorterCandidates = porterCandidatesRaw.filter((msg) =>
        porterActiveSources.has(msg.meta?.sourceId) &&
        (!msg.meta.triageDegraded || (msg.meta.triageDispatchPending && currentSource(freshBiliNow, msg)))
      );
      if (autoPorterCandidates.length > MAX_AUTO_PORTER_PER_POLL) {
        warnings.push(
          `本轮 B 站自动入队搬运工超出单轮上限（${MAX_AUTO_PORTER_PER_POLL} 条），未投递的降级卡下轮续投，其他卡请按需手动投递。`
        );
      }
      for (const msg of autoPorterCandidates.slice(0, MAX_AUTO_PORTER_PER_POLL)) {
        try {
          const freshBili = readConfig(dataDir).collectors?.bilibili;
          const src = freshBili?.enabled ? freshBili.sources?.find((row) => row.id === msg.meta.sourceId) : null;
          if (!src || !src.enabled || src.autoPorter !== true) continue;
          const isThreeWayFav = src.kind === 'fav' && src.triageMode === 'three_way';
          if (
            isThreeWayFav &&
            (msg.meta?.triageRoute === 'note_only' || msg.meta?.triageRoute === 'already_tracked_series')
          ) {
            continue;
          }
          const rawSubdir = isThreeWayFav
            ? msg.meta?.porterTargetSubdir || src.singleSubdir || src.porterTargetSubdir || DEFAULT_SINGLE_SUBDIR
            : src.porterTargetSubdir || '';
          const key = rawSubdir ? readSecrets(dataDir).apiKey : '';
          const targetSubdir = rawSubdir ? sanitizePorterTargetSubdir(rawSubdir, key, false) : '';
          const dispatch = (destination) => sendMessageToPorter(dataDir, msg.id, {
            porterDir: opts.porterDir,
            targetSubdir: destination,
            autoApprove: true,
            autoQueued: true,
          });
          const res = msg.meta.triageDegraded ? withStoreLock(dataDir, () => {
            const current = getMessageById(dataDir, msg.id);
            if (!isThreeWayFav || current?.archived || current?.dedupeKey !== msg.dedupeKey ||
                current?.meta.triageSourceKey !== src.sourceKey || current.meta.triageDispatchPending !== true) return null;
            const active = currentSource(readConfig(dataDir).collectors.bilibili, current);
            if (!active?.autoPorter) return null;
            const sent = dispatch(active.singleSubdir || DEFAULT_SINGLE_SUBDIR);
            patchTriageMessage(dataDir, msg.id, msg.dedupeKey, { triageDispatchPending: false });
            msg.meta.triageDispatchPending = false;
            return sent;
          }) : dispatch(targetSubdir);
          if (!res) continue;
          if (res.duplicate) stats.autoPorterDuplicates++;
          else stats.autoPorterQueued++;
        } catch (err) {
          const reason = err instanceof PublicError ? err.message : '请检查哈基搬运工数据目录后重试。';
          warnings.push(`自动投递搬运工失败：${reason}`);
        }
      }
    }

    if (detailLookup) {
      const previousCount = biliWarnings.length;
      const followups = await reconcileTriage(dataDir, {
        open, now, lookup: detailLookup, warnings: biliWarnings, deadlineMs,
      });
      warnings.push(...biliWarnings.slice(previousCount));
      addedMessages.push(...followups);
      stats.triageSeriesUpgrade += followups.length;
      stats.discoveredSignals += followups.length;
      stats.newSignals = addedMessages.length;
      syncTriageQueue(dataDir, now);
    }
    const summary = formatPollSummary(stats, enabledFlags);

    saveState(dataDir, {
      initialized: true,
      lastPollAt: polledAt,
      lastPollError: warnings.length > 0 ? warnings[0] : '',
      lastPollSummary: summary,
      seenKeys: changedEntries(mergedSeenKeys, state.seenKeys),
      rssFeedInit: changedEntries(mergedRssInit, state.rssFeedInit),
      localDirtySince: changedEntries(mergedLocalDirty, state.localDirtySince),
      bilibiliSourceInit: changedEntries(mergedBiliInit, state.bilibiliSourceInit),
      ...(biliWarnings.length ? { lastBilibiliFailure: { at: polledAt, warnings: biliWarnings } } : {}),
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
        ...(biliWarnings.length ? { lastBilibiliFailure: { at: polledAt, warnings: biliWarnings } } : {}),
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
