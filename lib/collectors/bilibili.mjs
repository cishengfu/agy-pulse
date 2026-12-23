import { redactHighConfidenceCredentials } from '../credential-text.mjs';
import { classifyLearningCandidate } from '../learn-triage.mjs';

const MAX_BILI_BYTES = 1024 * 1024;
const BILI_TIMEOUT_MS = 15000;
const MAX_REDIRECTS = 3;

const DEFAULT_HEADERS = {
  Accept: 'application/json, text/plain, */*',
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  Referer: 'https://www.bilibili.com/',
};

function isAllowedBiliHost(hostname) {
  const host = String(hostname || '').trim().toLowerCase().replace(/\.$/, '');
  return host === 'bilibili.com' || host.endsWith('.bilibili.com');
}

function isAllowedBiliApiHost(hostname) {
  const host = String(hostname || '').trim().toLowerCase().replace(/\.$/, '');
  return host === 'api.bilibili.com';
}

/**
 * 解析用户粘贴的 B 站公开收藏夹、UP 主合集或旧版视频列表输入（纯数字 / mlID / mid:sid / series:mid:sid / 网页 URL）。
 * 严禁包含账号密码凭据或非 bilibili.com 域名。
 * @param {string} raw
 * @param {'auto'|'fav'|'season'|'series'} [explicitKind]
 * @returns {{ kind: 'fav'|'season'|'series', targetId: string, mid: string, sourceKey: string, canonicalUrl: string } | null}
 */
export function parseBilibiliSourceInput(raw, explicitKind = 'auto') {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text || text.length > 500 || /[\s\r\n\0\u0000-\u001f\u007f]/u.test(text)) {
    return null;
  }

  const kindHint = ['auto', 'fav', 'season', 'series'].includes(explicitKind) ? explicitKind : 'auto';
  const isListHint = kindHint === 'season' || kindHint === 'series';

  // 1) 纯数字：默认视为公开收藏夹 media_id
  if (/^\d{3,20}$/.test(text)) {
    if (isListHint) return null;
    return {
      kind: 'fav',
      targetId: text,
      mid: '',
      sourceKey: `fav:${text}`,
      canonicalUrl: `https://www.bilibili.com/medialist/detail/ml${text}`,
    };
  }

  // 2) ml123456 格式公开收藏夹
  const mlMatch = /^ml(\d{3,20})$/i.exec(text);
  if (mlMatch) {
    if (isListHint) return null;
    const fid = mlMatch[1];
    return {
      kind: 'fav',
      targetId: fid,
      mid: '',
      sourceKey: `fav:${fid}`,
      canonicalUrl: `https://www.bilibili.com/medialist/detail/ml${fid}`,
    };
  }

  // 3) series:mid:sid 旧版视频列表简写
  const seriesShort = /^series:(\d{1,20}):(\d{1,20})$/i.exec(text);
  if (seriesShort) {
    if (kindHint === 'fav' || kindHint === 'season') return null;
    const [, mid, sid] = seriesShort;
    return {
      kind: 'series',
      targetId: sid,
      mid,
      sourceKey: `series:${mid}:${sid}`,
      canonicalUrl: `https://space.bilibili.com/${mid}/lists/${sid}?type=series`,
    };
  }

  // 4) season:mid:sid 或 mid:sid 简写合集/列表
  const colonMatch = /^(?:(season):)?(\d{1,20}):(\d{1,20})$/i.exec(text);
  if (colonMatch) {
    if (kindHint === 'fav') return null;
    const hasSeasonPrefix = Boolean(colonMatch[1]);
    if (hasSeasonPrefix && kindHint === 'series') return null;
    const [, , mid, sid] = colonMatch;
    const kind = !hasSeasonPrefix && kindHint === 'series' ? 'series' : 'season';
    return {
      kind,
      targetId: sid,
      mid,
      sourceKey: `${kind}:${mid}:${sid}`,
      canonicalUrl: `https://space.bilibili.com/${mid}/lists/${sid}?type=${kind}`,
    };
  }

  // 5) 完整 B 站 URL
  let u;
  try {
    u = new URL(text);
  } catch {
    return null;
  }
  if (!['https:', 'http:'].includes(u.protocol) || u.username || u.password) return null;
  if (!isAllowedBiliHost(u.hostname)) return null;

  const fidParam = u.searchParams.get('fid') || u.searchParams.get('media_id') || '';
  const pathMlMatch = /\/medialist\/detail\/ml(\d{3,20})/i.exec(u.pathname);
  const spaceMidMatch = /^\/(\d{1,20})(?:\/|$)/.exec(u.pathname);
  const spaceMid = spaceMidMatch?.[1] || '';

  // 合集/视频列表路径：/mid/lists/sid(?type=season|series)
  const listsMatch = /^\/(\d{1,20})\/lists\/(\d{1,20})(?:\/|$)/.exec(u.pathname);
  if (listsMatch && kindHint !== 'fav') {
    const [, mid, sid] = listsMatch;
    const typeParam = (u.searchParams.get('type') || '').toLowerCase();
    if (typeParam === 'series' && kindHint === 'season') return null;
    if (typeParam === 'season' && kindHint === 'series') return null;
    const kind = typeParam === 'series' || (typeParam !== 'season' && kindHint === 'series') ? 'series' : 'season';
    return {
      kind,
      targetId: sid,
      mid,
      sourceKey: `${kind}:${mid}:${sid}`,
      canonicalUrl: `https://space.bilibili.com/${mid}/lists/${sid}?type=${kind}`,
    };
  }

  const sidParam = u.searchParams.get('sid') || '';
  const collectionMatch = /^\/(\d{1,20})\/channel\/collectiondetail(?:\/|$)/.exec(u.pathname);
  if (collectionMatch && /^\d{1,20}$/.test(sidParam) && !['fav', 'series'].includes(kindHint)) {
    const mid = collectionMatch[1];
    return {
      kind: 'season',
      targetId: sidParam,
      mid,
      sourceKey: `season:${mid}:${sidParam}`,
      canonicalUrl: `https://space.bilibili.com/${mid}/lists/${sidParam}?type=season`,
    };
  }

  const seriesMatch = /^\/(\d{1,20})\/channel\/seriesdetail(?:\/|$)/.exec(u.pathname);
  if (seriesMatch && /^\d{1,20}$/.test(sidParam) && !['fav', 'season'].includes(kindHint)) {
    const mid = seriesMatch[1];
    return {
      kind: 'series',
      targetId: sidParam,
      mid,
      sourceKey: `series:${mid}:${sidParam}`,
      canonicalUrl: `https://space.bilibili.com/${mid}/lists/${sidParam}?type=series`,
    };
  }

  if (/^\d{3,20}$/.test(fidParam) && !isListHint) {
    return {
      kind: 'fav',
      targetId: fidParam,
      mid: spaceMid,
      sourceKey: `fav:${fidParam}`,
      canonicalUrl: spaceMid
        ? `https://space.bilibili.com/${spaceMid}/favlist?fid=${fidParam}`
        : `https://www.bilibili.com/medialist/detail/ml${fidParam}`,
    };
  }

  if (pathMlMatch && !isListHint) {
    const fid = pathMlMatch[1];
    return {
      kind: 'fav',
      targetId: fid,
      mid: '',
      sourceKey: `fav:${fid}`,
      canonicalUrl: `https://www.bilibili.com/medialist/detail/ml${fid}`,
    };
  }

  return null;
}

/**
 * 格式化视频秒数为 MM:SS 或 HH:MM:SS。
 * @param {number} seconds
 * @returns {string}
 */
export function formatDurationText(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  if (!total) return '';
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return [h, m, s].map((n) => String(n).padStart(2, '0')).join(':');
  }
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

async function readBoundedText(response, maxBytes = MAX_BILI_BYTES) {
  if (!response?.body || typeof response.body.getReader !== 'function') {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      const err = new Error('BILI_TOO_LARGE');
      err.code = 'BILI_TOO_LARGE';
      throw err;
    }
    return text;
  }

  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // 忽略取消流异常
        }
        const err = new Error('BILI_TOO_LARGE');
        err.code = 'BILI_TOO_LARGE';
        throw err;
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // 忽略释放锁异常
    }
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

async function fetchBilibiliJson(apiUrl, fetchImpl) {
  let currentUrl = apiUrl;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), BILI_TIMEOUT_MS);

  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const parsed = new URL(currentUrl);
      if (parsed.protocol !== 'https:' || !isAllowedBiliApiHost(parsed.hostname)) {
        const err = new Error('BILI_INVALID_HOST');
        err.code = 'BILI_INVALID_HOST';
        throw err;
      }

      // 严格零 Cookie 请求：绝不附带 Cookie 或 Authorization 头
      const res = await fetchImpl(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: DEFAULT_HEADERS,
      });

      if (res.status >= 300 && res.status < 400) {
        const location = res.headers?.get?.('location') || '';
        const nextUrl = location ? new URL(location, currentUrl) : null;
        if (
          !nextUrl ||
          nextUrl.protocol !== 'https:' ||
          !isAllowedBiliApiHost(nextUrl.hostname) ||
          hop === MAX_REDIRECTS
        ) {
          const err = new Error('BILI_REDIRECT_BLOCKED');
          err.code = 'BILI_REDIRECT_BLOCKED';
          throw err;
        }
        currentUrl = nextUrl.href;
        continue;
      }

      if (!res.ok) {
        const err = new Error(`BILI_HTTP_${res.status}`);
        err.code = `BILI_HTTP_${res.status}`;
        err.status = res.status;
        throw err;
      }

      const raw = await readBoundedText(res, MAX_BILI_BYTES);
      let json;
      try {
        json = JSON.parse(raw);
      } catch {
        const err = new Error('BILI_PARSE_FAILED');
        err.code = 'BILI_PARSE_FAILED';
        throw err;
      }

      if (!json || typeof json !== 'object' || json.code !== 0) {
        const err = new Error('BILI_API_ERROR');
        err.code = 'BILI_API_ERROR';
        err.apiCode = Number.isSafeInteger(json?.code) ? json.code : null;
        throw err;
      }
      return json.data || {};
    }
    throw new Error('BILI_REDIRECT_BLOCKED');
  } catch (err) {
    if (err?.name === 'AbortError' || err?.code === 'ABORT_ERR') {
      const timeoutErr = new Error('BILI_TIMEOUT');
      timeoutErr.code = 'BILI_TIMEOUT';
      throw timeoutErr;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function safeBiliError(err) {
  if (err?.code === 'BILI_TIMEOUT') return '请求超时';
  if (err?.code === 'BILI_TOO_LARGE') return '响应体过大';
  if (err?.code === 'BILI_PARSE_FAILED') return 'JSON 解析失败';
  if (err?.status === 412) return '触发临时风控 (412)，稍后自动重试';
  if (Number.isInteger(err?.status) && err.status >= 100 && err.status <= 599) return `HTTP ${err.status}`;
  if (err?.code === 'BILI_API_ERROR') {
    if (err.apiCode === -403 || err.apiCode === 11001) return '该收藏夹或合集未公开或已失效';
    return Number.isSafeInteger(err.apiCode) ? `接口返回 code=${err.apiCode}` : '接口返回异常状态';
  }
  return '网络或接口异常';
}

function unixSecToIso(rawSec, fallbackIso) {
  const n = Number(rawSec);
  if (!Number.isFinite(n) || n <= 0) return fallbackIso;
  return new Date(n * 1000).toISOString();
}

function normalizeFavItems(data, src, nowIso) {
  const infoTitle = typeof data?.info?.title === 'string' ? data.info.title.trim() : '';
  const fallbackUpper = typeof data?.info?.upper?.name === 'string' ? data.info.upper.name.trim() : '';
  const sourceName = src.title || infoTitle || `收藏夹 ${src.targetId}`;
  const medias = Array.isArray(data?.medias) ? data.medias : [];

  const items = [];
  for (const m of medias) {
    if (!m || typeof m !== 'object') continue;
    const title = typeof m.title === 'string' ? m.title.trim() : '';
    const bvid = typeof m.bvid === 'string' && m.bvid.trim()
      ? m.bvid.trim()
      : typeof m.bv_id === 'string' && m.bv_id.trim()
        ? m.bv_id.trim()
        : '';
    if (!bvid || m.attr === 9 || title === '已失效视频') continue;

    const author = typeof m.upper?.name === 'string' ? m.upper.name.trim() : fallbackUpper;
    const durationSec = Number(m.duration) || 0;
    const durationText = formatDurationText(durationSec);
    const intro = typeof m.intro === 'string' ? m.intro.replace(/\s+/g, ' ').trim().slice(0, 260) : '';
    const ts = unixSecToIso(m.fav_time || m.pubtime || m.ctime, nowIso);
    items.push({
      bvid,
      title: title || bvid,
      author,
      durationSec,
      durationText,
      intro,
      ts,
      sourceName,
      url: `https://www.bilibili.com/video/${bvid}`,
    });
  }
  return items;
}

function normalizeArchiveListItems(data, src, nowIso) {
  const metaTitle =
    typeof data?.meta?.title === 'string'
      ? data.meta.title.trim()
      : typeof data?.meta?.name === 'string'
        ? data.meta.name.trim()
        : '';
  const defaultPrefix = src.kind === 'series' ? '视频列表' : '合集';
  const sourceName = src.title || metaTitle || `${defaultPrefix} ${src.targetId}`;
  const archives = Array.isArray(data?.archives) ? data.archives : [];

  const items = [];
  for (const a of archives) {
    if (!a || typeof a !== 'object') continue;
    const title = typeof a.title === 'string' ? a.title.trim() : '';
    const bvid = typeof a.bvid === 'string' && a.bvid.trim() ? a.bvid.trim() : '';
    if (!bvid) continue;
    const author = typeof a.owner?.name === 'string' ? a.owner.name.trim() : '';
    const durationSec = Number(a.duration) || 0;
    const durationText = formatDurationText(durationSec);
    const ts = unixSecToIso(a.pubdate || a.ctime, nowIso);
    items.push({
      bvid,
      title: title || bvid,
      author,
      durationSec,
      durationText,
      intro: '',
      ts,
      sourceName,
      url: `https://www.bilibili.com/video/${bvid}`,
    });
  }
  return items;
}

/**
 * 零 Cookie B 站公开收藏夹、UP 主合集与旧版视频列表只读巡检器。
 * @param {{
 *   config: object,
 *   state: object,
 *   fetchImpl?: typeof fetch,
 *   now?: Date,
 * }} ctx
 */
export async function collectBilibiliSignals({ config, state, fetchImpl = fetch, now = new Date() }) {
  const nowIso = now.toISOString();
  const biliCfg = config?.collectors?.bilibili || {};
  const sources = Array.isArray(biliCfg.sources)
    ? biliCfg.sources.filter((s) => s && s.enabled !== false && s.targetId)
    : [];
  const maxItems = Math.max(1, Math.min(20, Number(biliCfg.maxItemsPerSource) || 10));

  const seenKeys = { ...(state?.seenKeys || {}) };
  const bilibiliSourceInit = { ...(state?.bilibiliSourceInit || {}) };
  const signals = [];
  const warnings = [];
  let checkedBilibiliSources = 0;

  for (const src of sources) {
    checkedBilibiliSources++;
    const apiUrl =
      src.kind === 'season'
        ? `https://api.bilibili.com/x/polymer/web-space/seasons_archives_list?mid=${encodeURIComponent(src.mid)}&season_id=${encodeURIComponent(src.targetId)}&sort_reverse=true&page_num=1&page_size=${maxItems}`
        : src.kind === 'series'
          ? `https://api.bilibili.com/x/series/archives?mid=${encodeURIComponent(src.mid)}&series_id=${encodeURIComponent(src.targetId)}&only_normal=true&sort=desc&pn=1&ps=${maxItems}`
          : `https://api.bilibili.com/x/v3/fav/resource/list?media_id=${encodeURIComponent(src.targetId)}&pn=1&ps=${maxItems}&platform=web`;

    const sourceLabel = redactHighConfidenceCredentials(src.title || '') || src.targetId;
    let data;
    try {
      data = await fetchBilibiliJson(apiUrl, fetchImpl);
    } catch (err) {
      warnings.push(`B 站「${sourceLabel}」拉取失败（${safeBiliError(err)}）`);
      continue;
    }

    const isArchiveList = src.kind === 'season' || src.kind === 'series';
    const rows = isArchiveList ? data?.archives : data?.medias;
    const count = isArchiveList ? data?.page?.total : data?.info?.media_count;
    // 缺页不能当成有效的首次空集合，否则下次恢复时会把整页历史当作新增。
    if (!Array.isArray(rows) && !(rows === null && count === 0)) {
      warnings.push(`B 站「${sourceLabel}」未返回有效视频列表，稍后重试。`);
      continue;
    }

    // 兼容原生倒序大合集：若 sort_reverse=true 返回的是从旧到新或落后于 meta.ptime，回查 sort_reverse=false。
    if (src.kind === 'season' && Array.isArray(data?.archives) && Number(data?.page?.total) > maxItems) {
      const pubdates = data.archives
        .map((a) => Number(a?.pubdate || a?.ctime))
        .filter((n) => Number.isFinite(n) && n > 0);
      const initialMaxPubdate = pubdates.length > 0 ? Math.max(...pubdates) : 0;
      const isAscendingOldestFirst = pubdates.length >= 2 && pubdates[0] < pubdates[pubdates.length - 1];
      const metaPtime = Number(data?.meta?.ptime) || 0;
      const missesLatestByPtime =
        metaPtime > 0 && initialMaxPubdate > 0 && initialMaxPubdate < metaPtime - 60;
      if (isAscendingOldestFirst || missesLatestByPtime) {
        const fallbackUrl =
          `https://api.bilibili.com/x/polymer/web-space/seasons_archives_list` +
          `?mid=${encodeURIComponent(src.mid)}&season_id=${encodeURIComponent(src.targetId)}` +
          `&sort_reverse=false&page_num=1&page_size=${maxItems}`;
        try {
          const fallbackData = await fetchBilibiliJson(fallbackUrl, fetchImpl);
          if (Array.isArray(fallbackData?.archives)) {
            const fallbackPubdates = fallbackData.archives
              .map((a) => Number(a?.pubdate || a?.ctime))
              .filter((n) => Number.isFinite(n) && n > 0);
            const fallbackMaxPubdate = fallbackPubdates.length > 0 ? Math.max(...fallbackPubdates) : 0;
            // 仅当回查结果确实更新（或初次为空而回查非空）时替换，防手动调序合集误退回历史老期
            if (
              (data.archives.length === 0 && fallbackData.archives.length > 0) ||
              fallbackMaxPubdate > initialMaxPubdate
            ) {
              data = fallbackData;
            }
          }
        } catch {
          // 回查失败时静默保留初次结果，不影响正常巡检
        }
      }
    }

    const entries = isArchiveList
      ? normalizeArchiveListItems(data, src, nowIso)
      : normalizeFavItems(data, src, nowIso);

    const initialized = Boolean(bilibiliSourceInit[src.id]);
    if (!initialized) {
      for (const item of entries) {
        const key = `bili:${src.id}:${item.bvid}`;
        if (!seenKeys[key]) seenKeys[key] = nowIso;
      }
      bilibiliSourceInit[src.id] = nowIso;
      continue;
    }

    const kindLabel = src.kind === 'season' ? '合集' : src.kind === 'series' ? '视频列表' : '公开收藏夹';

    for (const item of entries) {
      const dedupeKey = `bili:${src.id}:${item.bvid}`;
      if (seenKeys[dedupeKey]) continue;
      seenKeys[dedupeKey] = nowIso;

      const metaParts = [
        `来源：B站${kindLabel}「${item.sourceName}」`,
        item.author ? `UP主：${item.author}` : '',
        item.durationText ? `时长：${item.durationText}` : '',
        `BV号：${item.bvid}`,
      ].filter(Boolean);

      const bodyLines = [metaParts.join(' · ')];
      if (item.intro) bodyLines.push('', item.intro);
      if (src.note) bodyLines.push('', `追踪备注：${src.note}`);

      const briefParts = [
        item.title,
        item.author ? `UP主 ${item.author}` : '',
        item.durationText ? `时长 ${item.durationText}` : '',
      ].filter(Boolean);

      const triage = classifyLearningCandidate({
        title: item.title,
        sourceUrl: item.url,
        intro: item.intro,
        author: item.author,
      });

      signals.push({
        role: 'pulse',
        kind: 'signal',
        source: 'bilibili',
        dedupeKey,
        title: `${item.sourceName} · ${item.title}`,
        body: bodyLines.join('\n'),
        url: item.url,
        ts: item.ts,
        meta: {
          sourceId: src.id,
          sourceName: item.sourceName,
          kind: src.kind,
          bvid: item.bvid,
          author: item.author,
          durationSec: item.durationSec,
          durationText: item.durationText,
          autoLearn: Boolean(src.autoLearn),
          defaultCategory: src.defaultCategory || '',
          nonPluginPolicy: src.nonPluginPolicy || 'skip_auto',
          autoPorter: Boolean(src.autoPorter),
          porterTargetSubdir: src.porterTargetSubdir || '',
          ...(triage.category && triage.category !== 'general' ? { inferredCategory: triage.category } : {}),
          ...(triage.isNonPlugin ? { nonPluginReason: triage.reason } : {}),
          brief: `${item.sourceName}新增「${briefParts.join(' · ')}」，可打开链接或点击「送去学习」交由哈基工程师提炼。`,
        },
      });
    }
  }

  return {
    signals,
    warnings,
    stats: {
      checkedBilibiliSources,
      discoveredSignals: signals.length,
    },
    statePatch: {
      seenKeys,
      bilibiliSourceInit,
    },
  };
}
