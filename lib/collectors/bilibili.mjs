import { redactCredentialText } from '../credential-text.mjs';
import {
  classifyFavoriteVideo,
  DEFAULT_NOTE_INDEX_FILE,
  loadFavTriageRules,
} from '../fav-triage.mjs';
import { classifyLearningCandidate } from '../learn-triage.mjs';

const MAX_BILI_BYTES = 1024 * 1024;
const BILI_TIMEOUT_MS = 15000;
const MAX_REDIRECTS = 3;
const DEFAULT_DETAIL_DELAY_MS = 750;
const MAX_POLL_MS = 150_000;
const MAX_DETAIL_MS = 60_000;

function biliError(code) {
  return Object.assign(new Error(code), { code });
}

function positiveId(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value);
  return typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value.trim()) ? value.trim() : '';
}

// 只保留公开展示字段。先清洗再截取，避免凭据恰好跨过截断点。
export function publicText(raw, limit = 160) {
  if (typeof raw !== 'string') return '';
  const text = raw.replace(/\b(?:set-)?cookie["']?\s*[:=][^\r\n]*/gi, '••••')
    .replace(/\b(?:SESSDATA|bili_jct|buvid[34]|access_key|DedeUserID(?:__ckMd5)?)["']?\s*[:=]\s*["']?[^;\s"']*/gi, '••••');
  return redactCredentialText(text).replace(/\s+/g, ' ').trim().slice(0, limit);
}

async function waitBeforeRequest(ms, sleepImpl, deadlineMs) {
  const delay = ms > 0 ? ms + Math.floor(Math.random() * 201) : 0;
  if (Date.now() + delay >= deadlineMs) throw biliError('BILI_DEADLINE');
  if (delay) await sleepImpl(delay);
}

function defaultSleep(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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

async function fetchBilibiliJson(apiUrl, fetchImpl, deadlineMs) {
  const remaining = deadlineMs - Date.now();
  if (remaining <= 0) throw biliError('BILI_DEADLINE');
  let currentUrl = apiUrl;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.min(remaining, BILI_TIMEOUT_MS));

  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const parsed = new URL(currentUrl);
      if (parsed.protocol !== 'https:' || !isAllowedBiliApiHost(parsed.hostname) ||
          parsed.username || parsed.password || parsed.port) {
        const err = new Error('BILI_INVALID_HOST');
        err.code = 'BILI_INVALID_HOST';
        throw err;
      }

      // 严格零 Cookie 请求：绝不附带 Cookie 或 Authorization 头
      const res = await fetchImpl(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        credentials: 'omit',
        signal: controller.signal,
        headers: { ...DEFAULT_HEADERS },
      });

      if (res.status >= 300 && res.status < 400) {
        const location = res.headers?.get?.('location') || '';
        await res.body?.cancel?.();
        const nextUrl = location ? new URL(location, currentUrl) : null;
        if (
          !nextUrl ||
          nextUrl.protocol !== 'https:' ||
          !isAllowedBiliApiHost(nextUrl.hostname) ||
          nextUrl.username || nextUrl.password || nextUrl.port ||
          nextUrl.pathname !== parsed.pathname || nextUrl.search !== parsed.search ||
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
        try {
          // 例如 HTTP 412 同时附带业务码 -412。异常响应只取数字，不透传正文。
          const body = JSON.parse(await readBoundedText(res, 16 * 1024));
          if (Number.isSafeInteger(body?.code)) err.apiCode = body.code;
        } catch { /* 非 JSON 或截断的错误页面，仍保留 HTTP 状态。 */ }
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
      throw biliError(remaining <= BILI_TIMEOUT_MS ? 'BILI_DEADLINE' : 'BILI_TIMEOUT');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// fetch 实现抛出的 message、code、URL 都可能包含敏感文本。
const SAFE_CODES = new Set([
  'BILI_TIMEOUT', 'BILI_TOO_LARGE', 'BILI_PARSE_FAILED', 'BILI_API_ERROR',
  'BILI_INVALID_HOST', 'BILI_REDIRECT_BLOCKED', 'BILI_DEADLINE', 'BILI_INVALID_VIEW',
  'BILI_INVALID_LIST', 'BILI_PREVIEW_MISS', 'BILI_NO_MID', 'BILI_COOLDOWN',
]);

function errorRecord(stage, err) {
  const code = SAFE_CODES.has(err?.code) ? err.code : 'BILI_NETWORK';
  const row = { stage, code };
  if (Number.isInteger(err?.status) && err.status >= 100 && err.status <= 599) {
    row.status = err.status;
    row.code = `BILI_HTTP_${err.status}`;
  }
  if (Number.isSafeInteger(err?.apiCode)) row.apiCode = err.apiCode;
  return row;
}

function safeBiliError(row) {
  const code = row.apiCode == null ? '' : ` code=${row.apiCode}`;
  if (row.status) return `HTTP ${row.status}${code}`;
  if (row.apiCode === -403 || row.apiCode === 11001) return `未公开或已失效${code}`;
  if (row.code === 'BILI_TIMEOUT') return '请求超时';
  if (row.code === 'BILI_TOO_LARGE') return '响应体过大';
  if (row.code === 'BILI_PARSE_FAILED') return 'JSON 解析失败';
  return row.code + code;
}

function unixSecToIso(rawSec, fallbackIso) {
  const n = Number(rawSec);
  if (!Number.isFinite(n) || n <= 0) return fallbackIso;
  const ts = new Date(n * 1000);
  return Number.isFinite(ts.getTime()) ? ts.toISOString() : fallbackIso;
}

function normalizeFavItems(data, src, nowIso) {
  const infoTitle = publicText(data?.info?.title);
  const fallbackUpper = publicText(data?.info?.upper?.name, 80);
  const sourceName = src.title || infoTitle || `收藏夹 ${src.targetId}`;
  const medias = Array.isArray(data?.medias) ? data.medias : [];

  const items = [];
  for (const m of medias) {
    if (!m || typeof m !== 'object') continue;
    const title = publicText(m.title);
    const bvid = typeof m.bvid === 'string' && m.bvid.trim()
      ? m.bvid.trim()
      : typeof m.bv_id === 'string' && m.bv_id.trim()
        ? m.bv_id.trim()
        : '';
    if (!/^[0-9A-Za-z]{1,32}$/.test(bvid) || m.attr === 9 || title === '已失效视频') continue;
    if (isThreeWay(src) && !/^BV1[0-9A-Za-z]{9}$/.test(bvid)) continue;

    const author = publicText(m.upper?.name, 80) || fallbackUpper;
    const ownerMid = positiveId(m.upper?.mid);
    const durationSec = Number(m.duration) || 0;
    const durationText = formatDurationText(durationSec);
    const intro = publicText(m.intro, 260);
    const ts = unixSecToIso(m.fav_time || m.pubtime || m.ctime, nowIso);
    items.push({
      bvid,
      title: title || bvid,
      author,
      ownerMid,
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
  const metaTitle = publicText(data?.meta?.title) || publicText(data?.meta?.name);
  const defaultPrefix = src.kind === 'series' ? '视频列表' : '合集';
  const sourceName = src.title || metaTitle || `${defaultPrefix} ${src.targetId}`;
  const archives = Array.isArray(data?.archives) ? data.archives : [];

  const items = [];
  for (const a of archives) {
    if (!a || typeof a !== 'object') continue;
    const title = publicText(a.title);
    const bvid = typeof a.bvid === 'string' && a.bvid.trim() ? a.bvid.trim() : '';
    if (!/^[0-9A-Za-z]{1,32}$/.test(bvid)) continue;
    const author = publicText(a.owner?.name, 80);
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

function seasonInfo(raw, mid, kind) {
  if (!mid || !raw || (raw.mid != null && positiveId(raw.mid) !== mid)) return null;
  const id = positiveId(raw[kind + '_id'] ?? raw.id);
  const title = publicText(raw.name || raw.title, 120).replace(/^合集\s*·\s*/u, '');
  let count = Number(raw.ep_count ?? raw.total);
  if ((!Number.isSafeInteger(count) || count < 1) && Array.isArray(raw.sections)) {
    count = raw.sections.reduce((n, s) => n + (Array.isArray(s?.episodes) ? s.episodes.length : 0), 0);
  }
  if (!id || !title || !Number.isSafeInteger(count) || count < 1) return null;
  return { kind, id, mid, title, ep_count: count };
}

function readView(data, item) {
  const ownerMid = positiveId(data?.owner?.mid);
  const expected = positiveId(item.ownerMid);
  if (data?.bvid !== item.bvid || (expected && expected !== ownerMid) ||
      (!ownerMid && !publicText(data?.title))) {
    throw biliError('BILI_INVALID_VIEW');
  }
  const ugcSeason = seasonInfo(data.ugc_season, ownerMid, 'season');
  if (!ugcSeason && (data.ugc_season != null || data.is_season_display === true)) {
    throw biliError('BILI_INVALID_VIEW');
  }
  return {
    bvid: item.bvid, title: publicText(data.title), ownerMid, ownerName: publicText(data.owner?.name, 80),
    desc: publicText(data.desc, 400), tid: Number.isSafeInteger(Number(data.tid)) ? Number(data.tid) : 0,
    tname: publicText(data.tname, 80), durationSec: Number(data.duration) || 0, ugcSeason,
  };
}

// 空间页只列预览稿件。必须有对应 UP 主和大小写完全相同的 BV，不从标题猜归属。
function previewIndex(data, mid) {
  const lists = data?.items_lists ?? data;
  const groupsByKind = [lists?.seasons_list, lists?.series_list].filter(groups => groups != null);
  if (!groupsByKind.length || !groupsByKind.every(Array.isArray)) {
    throw biliError('BILI_INVALID_LIST');
  }
  const index = new Map();
  let incomplete = false;
  for (const [kind, groups] of [['season', lists.seasons_list], ['series', lists.series_list]]) {
    if (!Array.isArray(groups)) continue;
    for (const group of groups) {
      const info = seasonInfo(group?.meta, mid, kind);
      if (!info || positiveId(group.meta?.mid) !== mid || !Array.isArray(group.archives)) {
        if (group?.meta?.total !== 0) incomplete = true;
        continue;
      }
      for (const entry of group.archives) {
        const bv = entry?.bvid;
        if (typeof bv !== 'string' || (entry.owner?.mid != null && positiveId(entry.owner.mid) !== mid)) {
          incomplete = true;
          continue;
        }
        const prior = index.get(bv);
        // 官方合集优先。多个同类归属有歧义时不自动指定目录。
        if (!index.has(bv)) index.set(bv, info);
        else if (prior?.kind === kind && prior.id !== info.id) index.set(bv, null);
      }
    }
  }
  return { index, incomplete };
}

/** 只在本轮巡检和补检之间共享。端点独立冷却，同一 UP 主的预览最多请求一次。 */
export function createBiliDetailLookup({
  fetchImpl = fetch, sleepImpl = defaultSleep, detailDelayMs = DEFAULT_DETAIL_DELAY_MS,
  deadlineMs = Date.now() + MAX_POLL_MS,
} = {}) {
  const cooling = new Set();
  const previews = new Map();
  let remaining = MAX_DETAIL_MS;

  async function request(stage, url, decode, errors) {
    if (cooling.has(stage)) {
      errors.push({ stage, code: 'BILI_COOLDOWN' });
      return null;
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const start = Date.now();
      const cutoff = Math.min(deadlineMs, start + remaining);
      try {
        await waitBeforeRequest(detailDelayMs * (attempt ? 3 : 1), sleepImpl, cutoff);
        const data = await fetchBilibiliJson(url, fetchImpl, cutoff);
        return decode(data);
      } catch (err) {
        const row = errorRecord(stage, err);
        errors.push(row);
        const blocked = row.status === 412 || row.apiCode === -412;
        if (stage === 'L2' && blocked && attempt === 0) continue;
        if (blocked || row.status === 429 || row.apiCode === -352 || row.code === 'BILI_TIMEOUT') {
          cooling.add(stage);
        }
        return null;
      } finally {
        remaining -= Math.max(0, Date.now() - start);
      }
    }
  }

  return async function lookup(item) {
    const errors = [];
    const view = 'https://api.bilibili.com/x/web-interface/view';
    const query = '?bvid=' + encodeURIComponent(item.bvid);
    const detail = await request('L1', view + '/detail' + query, d => readView(d.View, item), errors)
      ?? await request('L2', view + query, d => readView(d, item), errors);
    if (detail?.ugcSeason) return { detail, errors };

    // 有效详情不一定包含旧版列表，仍查询一次空间页；失败不能抹掉已有详情。
    const mid = detail?.ownerMid || positiveId(item.ownerMid);
    if (!mid) {
      errors.push({ stage: 'L3', code: 'BILI_NO_MID' });
      return { detail, errors, previewPending: Boolean(detail) };
    }
    if (!previews.has(mid)) {
      const url = `https://api.bilibili.com/x/polymer/web-space/seasons_series_list?mid=${mid}&page_num=1&page_size=20`;
      previews.set(mid, await request('L3', url, d => previewIndex(d, mid), errors));
    } else if (!previews.get(mid)) {
      errors.push({ stage: 'L3', code: 'BILI_COOLDOWN' });
    }
    const preview = previews.get(mid);
    const ugcSeason = preview?.index.get(item.bvid);
    if (ugcSeason) return { detail: { ...detail, bvid: item.bvid, ownerMid: mid, ugcSeason }, errors };
    if (!detail && preview) errors.push({ stage: 'L3', code: 'BILI_PREVIEW_MISS' });
    // 有详情时，合法空预览可按单期结案。未取得有效预览时仍保留补检机会。
    if (detail && (!preview || preview.incomplete || ugcSeason === null)) {
      if (preview) errors.push({ stage: 'L3', code: 'BILI_INVALID_LIST' });
      return { detail, errors, previewPending: true };
    }
    return { detail, errors };
  };
}

function isThreeWay(src) {
  return src.kind === 'fav' && src.triageMode === 'three_way';
}

function checkSource(data, src) {
  const id = src.kind === 'fav' ? data?.info?.id : data?.meta?.[src.kind + '_id'];
  const mid = src.kind === 'fav' ? data?.info?.upper?.mid : data?.meta?.mid;
  if ((id != null && positiveId(id) !== String(src.targetId)) ||
      (src.mid && mid != null && positiveId(mid) !== String(src.mid))) throw biliError('BILI_INVALID_LIST');
}

/**
 * 零 Cookie B 站公开收藏夹、UP 主合集与旧版视频列表只读巡检器。
 * 支持收藏夹三路分拣模式（triageMode="three_way"，方案 1A 稳妥半自动提级）。
 * @param {{
 *   config: object,
 *   state: object,
 *   dataDir?: string,
 *   fetchImpl?: typeof fetch,
 *   sleepImpl?: (ms: number) => Promise<void>,
 *   detailDelayMs?: number,
 *   deadlineMs?: number,
 *   detailLookup?: ReturnType<typeof createBiliDetailLookup>,
 *   now?: Date,
 * }} ctx
 */
export async function collectBilibiliSignals({
  config,
  state,
  dataDir = '',
  fetchImpl = fetch,
  sleepImpl = defaultSleep,
  detailDelayMs = DEFAULT_DETAIL_DELAY_MS,
  deadlineMs = Date.now() + MAX_POLL_MS,
  detailLookup = createBiliDetailLookup({ fetchImpl, sleepImpl, detailDelayMs, deadlineMs }),
  now = new Date(),
}) {
  const nowIso = now.toISOString();
  const biliCfg = config?.collectors?.bilibili || {};
  const sources = Array.isArray(biliCfg.sources)
    ? biliCfg.sources.filter((s) => s && s.enabled !== false && s.targetId)
    : [];
  sources.sort((a, b) => Number(isThreeWay(b)) - Number(isThreeWay(a)));
  const maxItems = Math.max(1, Math.min(20, Number(biliCfg.maxItemsPerSource) || 10));

  const seenKeys = { ...(state?.seenKeys || {}) };
  const bilibiliSourceInit = { ...(state?.bilibiliSourceInit || {}) };
  const bilibiliUpgradeCandidates = { ...(state?.bilibiliUpgradeCandidates || {}) };
  const signals = [];
  const warnings = [];
  const triageNotes = [];
  let checkedBilibiliSources = 0;
  let cachedTriageRules = null;

  for (const src of sources) {
    const apiUrl =
      src.kind === 'season'
        ? `https://api.bilibili.com/x/polymer/web-space/seasons_archives_list?mid=${encodeURIComponent(src.mid)}&season_id=${encodeURIComponent(src.targetId)}&sort_reverse=true&page_num=1&page_size=${maxItems}`
        : src.kind === 'series'
          ? `https://api.bilibili.com/x/series/archives?mid=${encodeURIComponent(src.mid)}&series_id=${encodeURIComponent(src.targetId)}&only_normal=true&sort=desc&pn=1&ps=${maxItems}`
          : `https://api.bilibili.com/x/v3/fav/resource/list?media_id=${encodeURIComponent(src.targetId)}&pn=1&ps=${maxItems}&platform=web`;

    const sourceLabel = publicText(src.title) || src.targetId;
    let data;
    try {
      if (checkedBilibiliSources > 0) await waitBeforeRequest(300, sleepImpl, deadlineMs);
      if (Date.now() >= deadlineMs) throw biliError('BILI_DEADLINE');
      checkedBilibiliSources++;
      data = await fetchBilibiliJson(apiUrl, fetchImpl, deadlineMs);
      checkSource(data, src);
    } catch (err) {
      if (err?.code === 'BILI_DEADLINE') {
        warnings.push(`B 站巡检到达本轮时间上限（BILI_DEADLINE），从「${sourceLabel}」起留待下轮。`);
        break;
      }
      warnings.push(`B 站「${sourceLabel}」拉取失败（${safeBiliError(errorRecord('source', err))}）`);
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
          await waitBeforeRequest(300, sleepImpl, deadlineMs);
          const fallbackData = await fetchBilibiliJson(fallbackUrl, fetchImpl, deadlineMs);
          checkSource(fallbackData, src);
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
        } catch (err) {
          warnings.push(`B 站「${sourceLabel}」反向回查失败（${safeBiliError(errorRecord('reverse', err))}），保留首次结果。`);
        }
      }
    }

    const entries = isArchiveList
      ? normalizeArchiveListItems(data, src, nowIso)
      : normalizeFavItems(data, src, nowIso);

    const initialized = Boolean(bilibiliSourceInit[src.id]);
    if (!initialized) {
      // 首次静默建基线：绝不调用 /view 详情接口、0 派单、0 写索引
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

      if (isThreeWay(src)) {
        if (!cachedTriageRules) cachedTriageRules = loadFavTriageRules(dataDir);

        const { detail, errors, previewPending } = await detailLookup(item);
        const detailFailed = !detail;
        if (detailFailed) {
          const codes = errors.map(row => `${row.stage} ${safeBiliError(row)}`).join('，');
          warnings.push(`B 站「${sourceLabel}」补查 ${item.bvid} 详情失败（${codes}），已保底按单期处理。`);
        }

        const effectiveAuthor = detail?.ownerName || item.author;
        const effectiveOwnerMid = detail?.ownerMid || item.ownerMid || '';
        const effectiveDurationSec = detail?.durationSec || item.durationSec;
        const effectiveDurationText = formatDurationText(effectiveDurationSec) || item.durationText;
        const effectiveDesc = detail?.desc || item.intro;
        const effectiveTid = detail?.tid || 0;
        const effectiveTname = detail?.tname || '';

        const decision = classifyFavoriteVideo({
          video: {
            bvid: item.bvid,
            title: item.title,
            author: effectiveAuthor,
            ownerMid: effectiveOwnerMid,
            intro: item.intro,
            desc: detail?.desc || '',
            tid: effectiveTid,
            tname: effectiveTname,
            durationSec: effectiveDurationSec,
            durationText: effectiveDurationText,
            url: item.url,
            ugcSeason: detail?.ugcSeason || null,
            detailFailed,
          },
          existingSources: sources,
          sourceConfig: src,
          rules: cachedTriageRules,
        });

        // 有效详情仍按规则分拣。仅未确认列表归属的单期进入补检，不改变轻索引路由。
        const pendingList = previewPending && decision.route === 'single_download';
        const degraded = Boolean(decision.degraded || pendingList);
        if (pendingList) {
          const codes = errors.map(row => `${row.stage} ${safeBiliError(row)}`).join('，');
          warnings.push(`B 站「${sourceLabel}」${item.bvid} 合集列表暂不可用（${codes}），先按单期处理，稍后补检。`);
        }
        const metaParts = [
          `来源：B站${kindLabel}「${item.sourceName}」`,
          effectiveAuthor ? `UP主：${effectiveAuthor}` : '',
          effectiveDurationText ? `时长：${effectiveDurationText}` : '',
          effectiveTname ? `分区：${effectiveTname}` : '',
          `BV号：${item.bvid}`,
        ].filter(Boolean);

        const triageLearn = classifyLearningCandidate({
          title: item.title,
          sourceUrl: item.url,
          intro: effectiveDesc,
          author: effectiveAuthor,
        });

        const baseMeta = {
          sourceId: src.id,
          sourceName: item.sourceName,
          kind: src.kind,
          bvid: item.bvid,
          sourceUrl: item.url,
          dedupeKey,
          author: effectiveAuthor,
          ownerMid: effectiveOwnerMid,
          durationSec: effectiveDurationSec,
          durationText: effectiveDurationText,
          tid: effectiveTid,
          tname: effectiveTname,
          autoLearn: Boolean(src.autoLearn),
          defaultCategory: src.defaultCategory || '',
          nonPluginPolicy: src.nonPluginPolicy || 'skip_auto',
          triageMode: 'three_way',
          triageRoute: decision.route,
          triageReason: decision.reason,
          ...(errors.length ? { detailErrors: errors } : {}),
          ...(degraded ? { triageTitle: item.title, triageIntro: item.intro } : {}),
          ...(triageLearn.category && triageLearn.category !== 'general'
            ? { inferredCategory: triageLearn.category }
            : {}),
          ...(triageLearn.isNonPlugin ? { nonPluginReason: triageLearn.reason } : {}),
        };

        if (decision.route === 'already_tracked_series') {
          const bodyLines = [
            metaParts.join(' · '),
            '',
            `分拣判定：已在合集追更源「${decision.matchedSourceTitle}」中监控，已跳过重复派单。`,
          ];
          if (src.note) bodyLines.push('', `追踪备注：${src.note}`);
          signals.push({
            role: 'pulse',
            kind: 'signal',
            source: 'bilibili',
            dedupeKey,
            title: `${item.sourceName} · [合集已监控] ${item.title}`,
            body: bodyLines.join('\n'),
            url: item.url,
            ts: item.ts,
            meta: {
              ...baseMeta,
              autoPorter: false,
              porterTargetSubdir: '',
              trackedSeriesId: decision.matchedSourceId,
              seasonId: decision.season?.id || '',
              seasonTitle: decision.season?.title || '',
              brief: `${item.sourceName}新增「${item.title}」——已在合集追更源「${decision.matchedSourceTitle}」中监控，已跳过重复派单。`,
            },
          });
          continue;
        }

        if (decision.route === 'note_only') {
          const noteFileName = src.noteIndexFile || DEFAULT_NOTE_INDEX_FILE;
          triageNotes.push({
            dedupeKey,
            fileName: noteFileName,
            note: {
              bvid: item.bvid,
              title: item.title,
              author: effectiveAuthor,
              ownerMid: effectiveOwnerMid,
              favTime: item.ts,
              recordedAt: nowIso,
              sourceId: src.id,
              sourceName: item.sourceName,
              tid: effectiveTid,
              tname: effectiveTname,
              durationText: effectiveDurationText,
              reason: decision.reason,
              matchedKeywords: decision.matchedKeywords,
              introSnippet: effectiveDesc,
            },
          });

          const bodyLines = [
            metaParts.join(' · '),
            '',
            `分拣判定：仅留文字索引，已跳过视频下载（${decision.reason}）。`,
            `文字索引账本：${noteFileName}`,
          ];
          if (effectiveDesc) bodyLines.push('', effectiveDesc.slice(0, 260));
          if (src.note) bodyLines.push('', `追踪备注：${src.note}`);
          signals.push({
            role: 'pulse',
            kind: 'signal',
            source: 'bilibili',
            dedupeKey,
            title: `${item.sourceName} · [仅留索引] ${item.title}`,
            body: bodyLines.join('\n'),
            url: item.url,
            ts: item.ts,
            meta: {
              ...baseMeta,
              autoPorter: false,
              porterTargetSubdir: '',
              noteIndexFile: noteFileName,
              triageMatchedKeywords: decision.matchedKeywords,
              brief: `${item.sourceName}新增「${item.title}」——仅留文字索引，已跳过视频下载（${decision.reason}）。`,
            },
          });
          continue;
        }

        if (decision.route === 'series_upgrade' && decision.upgradeCandidate) {
          const cand = decision.upgradeCandidate;
          const key = cand.candidateKey || cand.seasonId;
          const prevCand = bilibiliUpgradeCandidates[key];
          const alreadyPrompted = Boolean(
            prevCand && ['pending', 'dismissed', 'promoted'].includes(prevCand.status)
          );
          if (!alreadyPrompted) {
            bilibiliUpgradeCandidates[key] = {
              ...cand,
              sourceId: src.id,
              messageId: '',
              status: 'pending',
              promotedSourceId: '',
              backfillHistory: false,
              notifiedAt: nowIso,
              updatedAt: nowIso,
            };
          }

          const bodyLines = [metaParts.join(' · ')];
          if (!alreadyPrompted) {
            bodyLines.push(
              '',
              `发现连载合集《${cand.seasonTitle}》（共 ${cand.epCount} 期），已先保底收下本期；确认要升级为整套搬运 + 自动追更吗？`,
              `保底落盘目录：${cand.suggestedTargetSubdir}`
            );
            if (cand.canonicalUrl) bodyLines.push(`合集主页：${cand.canonicalUrl}`);
          } else {
            bodyLines.push(
              '',
              `所属合集《${cand.seasonTitle}》（共 ${cand.epCount} 期）已有提级记录，本次不重复推确认卡片；已先保底收下本期至 ${cand.suggestedTargetSubdir}。`
            );
          }
          if (effectiveDesc) bodyLines.push('', effectiveDesc.slice(0, 220));
          if (src.note) bodyLines.push('', `追踪备注：${src.note}`);

          signals.push({
            role: 'pulse',
            kind: 'signal',
            source: 'bilibili',
            dedupeKey,
            title: alreadyPrompted
              ? `${item.sourceName} · ${item.title}`
              : `${item.sourceName} · [发现合集] 《${cand.seasonTitle}》 · ${item.title}`,
            body: bodyLines.join('\n'),
            url: item.url,
            ts: item.ts,
            meta: {
              ...baseMeta,
              autoPorter: Boolean(src.autoPorter),
              porterTargetSubdir: decision.targetSubdir,
              seriesName: cand.seasonTitle,
              seasonId: cand.seasonId,
              seasonTitle: cand.seasonTitle,
              upgradeCandidate: { ...cand },
              upgradePrompted: !alreadyPrompted,
              upgradeSuppressed: alreadyPrompted,
              brief: alreadyPrompted
                ? `${item.sourceName}新增「${item.title}」（合集《${cand.seasonTitle}》已记录提级，本次不重复打扰，已保底收下本期）。`
                : `发现连载合集《${cand.seasonTitle}》（共 ${cand.epCount} 期），已先保底收下本期「${item.title}」；确认要升级为整套搬运 + 自动追更吗？`,
            },
          });
          continue;
        }

        // single_download（含详情失败或列表待补检）
        const singleReason = pendingList ? '合集列表暂不可用，先按单期处理，后续巡检再确认' : decision.reason;
        const bodyLines = [
          metaParts.join(' · '),
          '',
          `分拣判定：${singleReason}`,
          `落盘子目录：${decision.targetSubdir}`,
        ];
        if (effectiveDesc) bodyLines.push('', effectiveDesc.slice(0, 260));
        if (src.note) bodyLines.push('', `追踪备注：${src.note}`);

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
            ...baseMeta,
            autoPorter: Boolean(src.autoPorter),
            porterTargetSubdir: decision.targetSubdir,
            triageReason: singleReason,
            triageDegraded: degraded,
            brief: degraded
              ? `${item.sourceName}新增「${item.title}」（${singleReason}）。`
              : `${item.sourceName}新增单期「${item.title}」${effectiveAuthor ? `（UP主 ${effectiveAuthor}）` : ''}，目标目录 ${decision.targetSubdir}。`,
          },
        });
        continue;
      }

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
          sourceUrl: item.url,
          dedupeKey,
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
    triageNotes,
    stats: {
      checkedBilibiliSources,
      discoveredSignals: signals.length,
    },
    statePatch: {
      seenKeys,
      bilibiliSourceInit,
      bilibiliUpgradeCandidates,
    },
  };
}
