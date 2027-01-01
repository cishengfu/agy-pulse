import {
  appendMessage, candidateFromTriageMessage, getMessageById, isTriageOpen, listMessages, patchTriageMessage, pendingTriageMessages,
  readConfig, readSecrets, readState, saveState, withStoreLock,
} from './store.mjs';
import { classifyFavoriteVideo, loadFavTriageRules } from './fav-triage.mjs';
import { normalizeDetectedSeason } from './porter-reconcile.mjs';
import { redactPulseData } from './redact.mjs';
import { publicText } from './collectors/bilibili.mjs';

const MAX_RECHECKS = 4;
const keyOf = (cand) => cand.candidateKey || cand.seasonId;

export function currentSource(config, msg) {
  const m = msg.meta;
  const sources = config.sources.filter((src) => src.id === m.sourceId);
  const src = sources[0];
  return config.enabled && sources.length === 1 && src.enabled && src.kind === 'fav' &&
    src.triageMode === 'three_way' && (!m.triageSourceKey || m.triageSourceKey === src.sourceKey)
    ? src : null;
}

// 先落卡后登记候选。重入时以已经落盘的卡为准，不用迟到的轮次改写用户决定。
export function appendTriageSignal(dataDir, signal, nowIso) {
  const candidate = signal.meta.upgradeCandidate;
  if (!candidate) return appendMessage(dataDir, signal);
  return withStoreLock(dataDir, () => {
    const key = keyOf(candidate);
    let existing = readState(dataDir).bilibiliUpgradeCandidates[key];
    // 若写卡后、登记候选前退出，下一期的普通信号可能比原卡补检更早到达。
    if (!existing) {
      const { messages } = listMessages(dataDir, { includeArchived: true });
      const previous = messages.find(({ meta }) => meta.upgradePrompted === true &&
        meta.upgradeCandidate && keyOf(meta.upgradeCandidate) === key && meta.upgradeCandidate.mid === candidate.mid);
      const recovered = candidateFromTriageMessage(previous);
      if (recovered && messages.filter(m => m.id === previous.id).length === 1) {
        existing = { ...recovered, status: 'pending', notifiedAt: previous.ts, updatedAt: nowIso };
        saveState(dataDir, { bilibiliUpgradeCandidates: { [key]: existing } });
      }
    }
    if (existing) {
      if (signal.meta.triageFollowup) return { inserted: false };
      if (signal.meta.upgradePrompted) {
        signal.meta.upgradePrompted = false;
        signal.meta.upgradeSuppressed = true;
        signal.title = candidate.sampleTitle;
        signal.body = signal.meta.brief = `《${candidate.seasonTitle}》已有提级记录，本期沿用合集目录。`;
      }
    }
    const result = appendMessage(dataDir, signal);
    const { meta, id } = result.message;
    const saved = candidateFromTriageMessage(result.message);
    if (!existing && result.inserted && saved && meta.upgradePrompted && keyOf(saved) === key) {
      saveState(dataDir, {
        bilibiliUpgradeCandidates: {
          [key]: {
            ...saved, sourceId: meta.sourceId, messageId: id, status: 'pending',
            notifiedAt: nowIso, updatedAt: nowIso,
          },
        },
      });
    }
    return result;
  });
}

// 降级卡与原来的 seenKeys 是两套水位。写卡与写 state 之间退出时，下一次可从热账本重建。
// 在同一把锁内读取和更新，不用跨越网络请求的旧快照覆盖并发队列。
export function syncTriageQueue(dataDir, now) {
  return withStoreLock(dataDir, () => {
    const state = readState(dataDir);
    const time = Math.max(now.getTime(), Date.parse(state.lastPollAt) || 0);
    const open = pendingTriageMessages(dataDir, time);
    const pending = Object.fromEntries(open.map(({ id, dedupeKey, meta: m, ts }) => [dedupeKey, {
      messageId: id, sourceId: m.sourceId, bvid: m.bvid, queuedAt: m.triageQueuedAt || ts,
      lastAttemptAt: m.triageLastAttemptAt || '', attempts: m.triageAttempts || 0,
    }]));
    if (JSON.stringify(state.pendingTriageReconcile) !== JSON.stringify(pending)) {
      saveState(dataDir, { pendingTriageReconcile: pending });
    }
    return open;
  });
}

function detect(meta, key) {
  const season = normalizeDetectedSeason(meta.detectedSeason, key);
  if (!season || (meta.ownerMid && season.mid !== String(meta.ownerMid))) return null;
  return {
    ownerMid: season.mid,
    ugcSeason: { id: season.seasonId, mid: season.mid, title: season.seasonTitle, ep_count: season.epCount },
  };
}

function followup(src, original, cand, nowIso, via) {
  const { bvid } = original.meta;
  const brief = `补检发现《${cand.seasonTitle}》（共 ${cand.epCount} 期），要升级为自动追更吗？`;
  const dedupeKey = `bili-upgrade:${keyOf(cand)}`;
  return {
    role: 'pulse', kind: 'signal', source: 'bilibili', dedupeKey, ts: nowIso, read: false,
    title: `[补检发现合集] 《${cand.seasonTitle}》 · ${cand.sampleTitle}`,
    body: [brief, `原收藏 ${bvid}，本次不重复派单或移动文件。`,
      `建议追更目录：${cand.suggestedTargetSubdir}`, cand.canonicalUrl].join('\n'),
    url: `https://www.bilibili.com/video/${bvid}`,
    meta: {
      sourceId: src.id, sourceName: publicText(original.meta.sourceName), kind: 'fav', bvid, author: cand.ownerName,
      ownerMid: cand.mid, dedupeKey, brief, triageRoute: 'series_upgrade', triageMode: 'three_way',
      triageFollowup: true, originalMessageId: original.id, triageVia: via,
      autoPorter: false, autoLearn: false, upgradePrompted: true, upgradeCandidate: cand,
      seasonId: cand.seasonId, seasonTitle: cand.seasonTitle,
    },
  };
}

export async function reconcileTriage(dataDir, { open, now, lookup, warnings, deadlineMs }) {
  const nowIso = now.toISOString();
  const added = [];
  const config = readConfig(dataDir).collectors.bilibili;
  const key = readSecrets(dataDir).apiKey;
  const clean = (value) => redactPulseData(value, key.length > 4 ? key : '');
  let budget = MAX_RECHECKS;
  const scheduled = open.filter((msg) => !msg.meta.triageReconciledAt && currentSource(config, msg))
    .sort((a, b) => (Date.parse(a.meta.triageLastAttemptAt) || 0) - (Date.parse(b.meta.triageLastAttemptAt) || 0));
  for (const msg of scheduled) {
    if (Date.now() >= deadlineMs) break;
    const m = msg.meta;
    if (Date.parse(m.triageLastAttemptAt) >= now.getTime()) continue;
    let result;
    if (!detect(m, key)) {
      if (budget <= 0 || !currentSource(readConfig(dataDir).collectors.bilibili, msg)) continue;
      budget--;
      result = await lookup({ bvid: m.bvid, ownerMid: m.ownerMid || '' });
    }
    withStoreLock(dataDir, () => {
      const original = getMessageById(dataDir, msg.id);
      if (!original || original.dedupeKey !== msg.dedupeKey || !isTriageOpen(original, now.getTime())) return;
      const meta = original.meta;
      const fresh = readConfig(dataDir).collectors.bilibili;
      const src = currentSource(fresh, original);
      if (!src || meta.triageReconciledAt || Date.parse(meta.triageLastAttemptAt) >= now.getTime()) return;
      const fromPorter = detect(meta, key);
      const detail = fromPorter || result?.detail;
      const patch = {
        triageLastAttemptAt: nowIso, triageAttempts: (Number(meta.triageAttempts) || 0) + 1,
        triageRecheckErrors: result?.errors || [],
      };
      // 先恢复的匿名详情无法排除旧列表。已核实的搬运工回执可直接完成判定。
      if (!detail || (!fromPorter && result?.previewPending)) {
        const codes = patch.triageRecheckErrors.map((e) => `${e.stage}:${e.code}${e.apiCode != null ? '/' + e.apiCode : ''}`);
        warnings.push(`B 站 ${meta.bvid} 补检未完成（${codes.join('，')}），保留原派单。`);
      } else {
        const via = fromPorter ? 'porter' : 'public';
        const video = clean({
          bvid: meta.bvid, title: publicText(meta.triageTitle || detail.title || original.title),
          author: publicText(detail.ownerName || meta.author, 80), ownerMid: detail.ownerMid || meta.ownerMid,
          intro: publicText(meta.triageIntro, 260), desc: detail.desc, tid: detail.tid, tname: detail.tname,
          ugcSeason: detail.ugcSeason,
        });
        const decision = classifyFavoriteVideo({
          video, existingSources: fresh.sources, sourceConfig: src, rules: loadFavTriageRules(dataDir), apiKey: key,
        });
        if (decision.route === 'series_upgrade') {
          const signal = followup(src, original, decision.upgradeCandidate, nowIso, via);
          const appended = appendTriageSignal(dataDir, clean(signal), nowIso);
          if (appended.inserted) added.push(appended.message);
        }
        Object.assign(patch, { triageReconciledAt: nowIso, triageResolution: decision.route, triageVia: via });
      }
      patchTriageMessage(dataDir, msg.id, msg.dedupeKey, patch);
    });
  }
  return added;
}
