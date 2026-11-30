import crypto from 'node:crypto';
import { parseRssFeedUrl } from '../store.mjs';

const MAX_RSS_BYTES = 1024 * 1024;
const RSS_TIMEOUT_MS = 15000;
const MAX_REDIRECTS = 3;

const XML_ENTITY_MAP = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

function decodeXmlEntities(raw) {
  if (typeof raw !== 'string' || !raw) return '';
  return raw.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (full, code) => {
    if (code.startsWith('#x') || code.startsWith('#X')) {
      const cp = Number.parseInt(code.slice(2), 16);
      return Number.isSafeInteger(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full;
    }
    if (code.startsWith('#')) {
      const cp = Number.parseInt(code.slice(1), 10);
      return Number.isSafeInteger(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full;
    }
    return XML_ENTITY_MAP[code] ?? full;
  });
}

function stripCdata(raw) {
  return String(raw || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
}

function cleanText(raw, maxLen = 400) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  const unwrapped = stripCdata(raw);
  const decoded = decodeXmlEntities(unwrapped)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ');
  const normalized = decodeXmlEntities(decoded).replace(/\s+/g, ' ').trim();
  if (!normalized) return '';
  return normalized.length <= maxLen ? normalized : `${normalized.slice(0, maxLen - 1).trimEnd()}…`;
}

function extractTagContent(block, tagNames) {
  for (const tag of tagNames) {
    const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)</${escaped}>`, 'i');
    const match = re.exec(block);
    if (match && match[1] !== undefined) {
      return match[1];
    }
  }
  return '';
}

function extractAtomLink(block) {
  const linkTags = block.match(/<link\b[^>]*>/gi) || [];
  let fallback = '';
  for (const tag of linkTags) {
    const hrefMatch = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
    const href = decodeXmlEntities(hrefMatch?.[1] || hrefMatch?.[2] || '').trim();
    if (!href) continue;
    const relMatch = /\brel\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
    const rel = (relMatch?.[1] || relMatch?.[2] || 'alternate').trim().toLowerCase();
    if (rel === 'alternate') return href;
    if (!fallback && rel !== 'self') fallback = href;
  }
  return fallback;
}

function safeArticleUrl(raw, baseFeedUrl) {
  if (typeof raw !== 'string' || !raw.trim()) return baseFeedUrl;
  try {
    const u = new URL(raw.trim(), baseFeedUrl);
    if (['https:', 'http:'].includes(u.protocol) && !u.username && !u.password) {
      return u.href;
    }
  } catch {
    // 非法条目链接回退至订阅源地址
  }
  return baseFeedUrl;
}

function normalizePublishedAt(raw, fallbackIso) {
  const text = cleanText(raw, 80);
  if (!text) return fallbackIso;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : fallbackIso;
}

/**
 * 零依赖解析 RSS 2.0 / RDF 与 Atom 1.0 XML 文本。
 * @param {string} xmlText
 * @param {string} feedUrl
 * @param {string} [nowIso]
 * @returns {{ feedTitle: string, entries: Array<{ guid: string, title: string, link: string, summary: string, publishedAt: string }> }}
 */
export function parseFeedXml(xmlText, feedUrl, nowIso = new Date().toISOString()) {
  if (typeof xmlText !== 'string' || !xmlText.trim()) {
    throw new Error('RSS_PARSE_FAILED');
  }

  const isAtom = /<feed(?:\s[^>]*)?>/i.test(xmlText) && /<entry(?:\s|>)/i.test(xmlText);
  const itemMatches = isAtom
    ? xmlText.match(/<entry\b[^>]*>[\s\S]*?<\/entry>/gi) || []
    : xmlText.match(/<item\b[^>]*>[\s\S]*?<\/item>/gi) || [];

  if (!isAtom && !/<(?:rss|rdf:RDF|channel)\b/i.test(xmlText)) {
    throw new Error('RSS_PARSE_FAILED');
  }

  const headerPart = itemMatches.length > 0 ? xmlText.slice(0, xmlText.indexOf(itemMatches[0])) : xmlText;
  const feedTitle = cleanText(extractTagContent(headerPart, ['title']), 80);

  const entries = [];
  for (const block of itemMatches) {
    const rawTitle = extractTagContent(block, ['title']);
    const title = cleanText(rawTitle, 160);
    const rawLink = isAtom
      ? extractAtomLink(block) || cleanText(extractTagContent(block, ['link']), 500)
      : cleanText(extractTagContent(block, ['link']), 500);
    const link = safeArticleUrl(rawLink, feedUrl);
    const rawGuid = cleanText(extractTagContent(block, isAtom ? ['id'] : ['guid', 'id']), 300);
    const rawSummary = isAtom
      ? extractTagContent(block, ['summary', 'content'])
      : extractTagContent(block, ['description', 'content:encoded', 'summary']);
    const summary = cleanText(rawSummary, 420);
    const rawDate = extractTagContent(block, isAtom ? ['updated', 'published'] : ['pubDate', 'dc:date', 'published', 'updated']);
    const publishedAt = normalizePublishedAt(rawDate, nowIso);

    if (!title && !summary) continue;
    // The clickable fallback is the feed URL, common to every unlinked item.
    // Hash source fields only; the poll clock changes for undated entries.
    const guid =
      rawGuid ||
      (rawLink && link !== feedUrl ? link : '') ||
      'content:' + crypto.createHash('sha256').update(JSON.stringify([rawTitle, rawSummary, rawDate])).digest('hex');
    entries.push({
      guid,
      title: title || '（无标题动态）',
      link,
      summary,
      publishedAt,
    });
  }

  return { feedTitle, entries };
}

async function readBoundedText(response, maxBytes = MAX_RSS_BYTES) {
  if (!response?.body || typeof response.body.getReader !== 'function') {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      const err = new Error('RSS_TOO_LARGE');
      err.code = 'RSS_TOO_LARGE';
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
        const err = new Error('RSS_TOO_LARGE');
        err.code = 'RSS_TOO_LARGE';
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

async function fetchRssXml(feedUrl, fetchImpl) {
  let currentUrl = parseRssFeedUrl(feedUrl);
  if (!currentUrl) {
    const err = new Error('RSS_INVALID_URL');
    err.code = 'RSS_INVALID_URL';
    throw err;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), RSS_TIMEOUT_MS);
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const res = await fetchImpl(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.1',
          'User-Agent': 'agy-pulse/0.3.0',
        },
      });

      if (res.status >= 300 && res.status < 400) {
        const location = res.headers?.get?.('location') || '';
        const nextUrl = location ? parseRssFeedUrl(new URL(location, currentUrl).href) : null;
        if (!nextUrl || hop === MAX_REDIRECTS) {
          const err = new Error('RSS_INVALID_URL');
          err.code = 'RSS_INVALID_URL';
          throw err;
        }
        currentUrl = nextUrl;
        continue;
      }

      if (!res.ok) {
        const err = new Error('RSS_FETCH_FAILED');
        err.code = 'RSS_FETCH_FAILED';
        throw err;
      }

      return await readBoundedText(res, MAX_RSS_BYTES);
    }
    throw new Error('RSS_INVALID_URL');
  } catch (err) {
    if (err?.name === 'AbortError' || err?.code === 'ABORT_ERR') {
      const timeoutErr = new Error('RSS_TIMEOUT');
      timeoutErr.code = 'RSS_TIMEOUT';
      throw timeoutErr;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function safeRssError(err) {
  if (err?.code === 'RSS_INVALID_URL') return 'RSS 订阅地址无效或被安全策略拦截。';
  if (err?.code === 'RSS_TIMEOUT') return 'RSS 抓取超时。';
  if (err?.code === 'RSS_TOO_LARGE') return 'RSS 响应体积超过 1 MiB 限制。';
  return 'RSS 抓取或解析失败。';
}

function matchKeywords(entry, keywords) {
  if (!Array.isArray(keywords) || keywords.length === 0) return [];
  const hay = `${entry.title}\n${entry.summary}`.toLowerCase();
  return keywords.filter((kw) => hay.includes(kw.toLowerCase()));
}

/**
 * 零 Token RSS / Atom 订阅采集器。
 * @param {{ config: object, state: object, fetchImpl?: typeof fetch, now?: Date }} ctx
 */
export async function collectRssSignals({ config, state, fetchImpl = globalThis.fetch, now = new Date() }) {
  const nowIso = now.toISOString();
  const seenKeys = { ...(state?.seenKeys || {}) };
  const rssFeedInit = { ...(state?.rssFeedInit || {}) };
  const warnings = [];
  const signals = [];

  const rssCfg = config?.collectors?.rss || {};
  const feeds = Array.isArray(rssCfg.feeds) ? rssCfg.feeds.filter((f) => f && f.enabled !== false) : [];
  const maxItemsPerFeed = Math.max(1, Math.min(20, Number(rssCfg.maxItemsPerFeed) || 5));

  let checkedFeeds = 0;
  let discoveredSignals = 0;

  for (const feed of feeds) {
    const safeUrl = parseRssFeedUrl(feed.url);
    if (!safeUrl) {
      warnings.push('RSS 订阅地址无效或被安全策略拦截。');
      continue;
    }
    checkedFeeds++;

    try {
      const xml = await fetchRssXml(safeUrl, fetchImpl);
      const parsed = parseFeedXml(xml, safeUrl, nowIso);
      const feedTitle = feed.title || parsed.feedTitle || new URL(safeUrl).hostname;
      const feedHash = crypto.createHash('sha256').update(safeUrl).digest('hex').slice(0, 12);
      const isFeedFirstInit = !rssFeedInit[feedHash];
      const maxPush = isFeedFirstInit ? Math.min(3, maxItemsPerFeed) : maxItemsPerFeed;

      const sortedEntries = [...parsed.entries].sort(
        (a, b) => (Date.parse(b.publishedAt) || 0) - (Date.parse(a.publishedAt) || 0)
      );

      let pushedForFeed = 0;
      for (const entry of sortedEntries) {
        const entryHash = crypto.createHash('sha256').update(entry.guid).digest('hex').slice(0, 16);
        const dedupeKey = `rss:${feedHash}:${entryHash}`;
        if (seenKeys[dedupeKey]) continue;

        const matchedKeywords = matchKeywords(entry, feed.keywords);
        const keywordPass = !Array.isArray(feed.keywords) || feed.keywords.length === 0 || matchedKeywords.length > 0;

        if (!keywordPass) {
          seenKeys[dedupeKey] = nowIso;
          continue;
        }

        discoveredSignals++;
        if (pushedForFeed >= maxPush) {
          // Only the initial baseline intentionally skips older entries.
          if (isFeedFirstInit) seenKeys[dedupeKey] = nowIso;
          continue;
        }
        seenKeys[dedupeKey] = nowIso;
        pushedForFeed++;

        const shortSummary = entry.summary.length > 60 ? `${entry.summary.slice(0, 59).trimEnd()}…` : entry.summary;
        const brief = `${feedTitle} 更新了「${entry.title}」${shortSummary ? `：${shortSummary}` : '。'}`;
        const lines = [
          `订阅源：${feedTitle}`,
          `发布时间：${entry.publishedAt.slice(0, 10)}`,
          matchedKeywords.length > 0 ? `命中关键词：${matchedKeywords.join('、')}` : '',
          entry.summary ? `\n${entry.summary}` : '',
          feed.note ? `\n订阅备注：${feed.note}` : '',
          '\n来源：公开 RSS/Atom 订阅源（零 Token 抓取，未在本机实测）。',
        ].filter(Boolean);

        signals.push({
          role: 'pulse',
          kind: 'signal',
          source: 'rss',
          dedupeKey,
          ts: entry.publishedAt,
          title: `【RSS 追更】${feedTitle}：${entry.title}`,
          body: lines.join('\n'),
          url: entry.link,
          meta: {
            feedId: feed.id || feedHash,
            feedTitle,
            feedUrl: safeUrl,
            matchedKeywords,
            priorityRank: 2,
            brief,
          },
          read: false,
          archived: false,
          pinned: false,
        });
      }

      rssFeedInit[feedHash] = rssFeedInit[feedHash] || nowIso;
    } catch (err) {
      warnings.push(`订阅源 ${feed.title || feed.id || 'RSS'} 巡检失败：${safeRssError(err)}`);
    }
  }

  signals.sort((a, b) => (Date.parse(a.ts) || 0) - (Date.parse(b.ts) || 0));

  return {
    signals,
    statePatch: {
      seenKeys,
      rssFeedInit,
    },
    stats: {
      checkedFeeds,
      discoveredSignals,
      newSignals: signals.length,
    },
    warnings,
  };
}
