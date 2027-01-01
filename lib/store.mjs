import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chatCredentialOrigin, validateChatSettings } from './chat-settings.mjs';
import { parseBilibiliSourceInput } from './collectors/bilibili.mjs';
import { redactHighConfidenceCredentials } from './credential-text.mjs';
import {
  DEFAULT_SERIES_ROOT_SUBDIR,
  VALID_TRIAGE_MODES,
  buildSeriesTargetSubdir,
  normalizeTriageMode,
  sanitizeNoteIndexFilename,
} from './fav-triage.mjs';
import {
  PORTER_RECEIPT_CONTRACT_VERSION,
  extractItemIdentityKeys,
  extractPorterBvid,
  normalizeCanonicalBiliUrl,
  normalizePorterItemRef,
  reconcilePorterMessagesInMemory,
} from './porter-reconcile.mjs';
import { PublicError, redactPulseData, redactSecrets } from './redact.mjs';

export {
  PORTER_RECEIPT_CONTRACT_VERSION,
  extractItemIdentityKeys,
  extractPorterBvid,
  normalizeCanonicalBiliUrl,
  normalizePorterItemRef,
  reconcilePorterMessagesInMemory,
};

/**
 * 清洗预设学习分类标识（仅允许安全 kebab-case/字母数字横杠下划线，截断 40 字符）。
 * @param {unknown} raw
 * @param {string} [apiKey]
 * @returns {string}
 */
export function sanitizeLearnCategory(raw, apiKey = '') {
  if (typeof raw !== 'string') return '';
  // 本仓对四字符及更短的自定义 Key 单独处理，以免单字母误伤正常分类。
  const containsKey = (text) => apiKey.length > 4
    ? text.includes(apiKey)
    : Boolean(apiKey && text.trim() === apiKey);
  if (containsKey(raw) || redactHighConfidenceCredentials(raw) !== raw) return '';
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return containsKey(cleaned) || redactHighConfidenceCredentials(cleaned) !== cleaned ? '' : cleaned;
}

// 对订阅标题/备注仅在短密钥占据整栏时按字面值打码，保留正常文本。
export function sanitizeBiliLabel(value, apiKey = '') {
  const text = typeof value === 'string' ? value.trim() : '';
  const key = apiKey.length > 4 || text === apiKey ? apiKey : '';
  return redactSecrets(redactHighConfidenceCredentials(text), key);
}

export const VALID_NON_PLUGIN_POLICIES = ['skip_auto', 'tag_only', 'allow'];
const WIN_RESERVED_SUBDIR_RE = /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9]|lpt[1-9])(?:\.|$)/i;

/**
 * 校验并规范化投递给哈基搬运工的相对落盘子目录（严格拦截盘符、绝对路径、.. 穿越及高置信凭据）。
 * @param {unknown} raw
 * @param {string} [apiKey]
 * @param {boolean} [strictThrow]
 * @returns {string}
 */
export function sanitizePorterTargetSubdir(raw, apiKey = '', strictThrow = false) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';

  const fail = (msg) => {
    if (strictThrow) throw new PublicError(msg);
    return '';
  };

  const containsKey =
    apiKey.length > 4
      ? trimmed.includes(apiKey)
      : Boolean(apiKey && trimmed === apiKey);
  if (containsKey || redactHighConfidenceCredentials(trimmed) !== trimmed) {
    return fail('落盘子目录包含敏感凭据片段，已拦截。');
  }
  if (/[\u0000-\u001f\u007f]/u.test(trimmed)) {
    return fail('落盘子目录包含非法控制字符。');
  }
  if (path.isAbsolute(trimmed) || /^[A-Za-z]:/.test(trimmed) || /^[\\/]{2}/.test(trimmed)) {
    return fail('落盘子目录只能填写相对路径，不能是绝对路径或盘符路径。');
  }

  const parts = trimmed.split(/[\\/]+/).filter(Boolean);
  const safeParts = [];
  for (const seg of parts) {
    if (seg === '.' || seg === '..') {
      return fail('落盘子目录不允许包含路径穿越片段（..）。');
    }
    let clean = seg
      .replace(/[<>:"/\\|?*]/g, '_')
      .replace(/\s+/g, ' ')
      .replace(/^[.\s]+|[.\s]+$/g, '');
    if (!clean || clean === '.' || clean === '..') clean = 'series';
    if (WIN_RESERVED_SUBDIR_RE.test(clean)) clean = `_${clean}`;
    if (clean.length > 80) clean = clean.slice(0, 80).replace(/[.\s]+$/g, '') || 'series';
    safeParts.push(clean);
  }
  return safeParts.join('/');
}

export function normalizeNonPluginPolicy(raw) {
  return VALID_NON_PLUGIN_POLICIES.includes(raw) ? raw : 'skip_auto';
}

export const MAX_SEEN_KEYS = 4000;
export const UNREAD_SUMMARY_FILENAME = 'unread-summary.json';
export const ARCHIVE_DIRNAME = 'archive';
export const DEFAULT_HOT_WINDOW_LIMIT = 500;
export const MIN_HOT_WINDOW_LIMIT = 50;
export const MAX_HOT_WINDOW_LIMIT = 5000;

export const DEFAULT_CONFIG = {
  version: 1,
  pollIntervalMinutes: 60,
  autoPollEnabled: true,
  watchlist: [],
  github: {
    enabled: true,
    autoTrackStarred: true,
    maxStarredRepos: 100,
    excludeRepos: [],
    autoDiscoverMyIssues: true,
    myIssueLookbackDays: 90,
    includeOwnRepoIssues: false,
    username: '',
  },
  chat: {
    provider: 'none',
    baseUrl: '',
    model: '',
    includeMemoryContext: true,
    maxHistoryMessages: 16,
  },
  collectors: {
    gmail: { enabled: true },
    rss: { enabled: false, feeds: [], maxItemsPerFeed: 5 },
    local: { enabled: false, repos: [], reminders: [] },
    bilibili: { enabled: false, sources: [], maxItemsPerSource: 10, autoReadOnPorterSuccess: true },
  },
  storage: {
    hotWindowLimit: DEFAULT_HOT_WINDOW_LIMIT,
  },
  ui: {
    contentWidthPercent: 100,
    leftMarginPx: 0,
    rightMarginPx: 0,
    privacyMode: false,
  },
};

export const DEFAULT_STATE = {
  initialized: false,
  githubUser: '',
  githubSync: {
    login: '',
    starredBaseline: {},
    remindedRepos: {},
    nextCursor: 0,
    retryAfter: null,
  },
  lastPollAt: '',
  lastPollError: '',
  lastPollSummary: '',
  seenKeys: {},
  repoLatestRelease: {},
  rssFeedInit: {},
  localDirtySince: {},
  bilibiliSourceInit: {},
  bilibiliUpgradeCandidates: {},
};

/**
 * 解析哈基信使独立数据目录，优先读取环境变量 AGY_PULSE_HOME。
 * @returns {string}
 */
export function getDataDir() {
  const fullPath = (value) => typeof value === 'string' && path.isAbsolute(value) &&
    (process.platform !== 'win32' || path.parse(value).root.length > 1);
  const override = process.env.AGY_PULSE_HOME;
  if (fullPath(override)) return path.resolve(override);
  // The installed Hook and standalone poll CLI do not inherit the MCP server's env.
  // Read the same installer-owned setting without interpolating a path in a shell command.
  const installed = new URL('../mcp_config.json', import.meta.url);
  if (regularFileExists(installed)) {
    // The MCP host injects the configured value as an env var. A relative
    // value here would otherwise point at the host's current working directory.
    if (override?.trim()) throw new Error('已安装插件的数据目录必须是完整绝对路径。');
    let dir;
    let parsedOk = false;
    try {
      const settings = JSON.parse(stripBom(fs.readFileSync(installed, 'utf8')));
      dir = settings?.mcpServers?.['agy-pulse']?.env?.AGY_PULSE_HOME;
      parsedOk = true;
    } catch { /* Host configuration can contain credentials; never echo a parse error. */ }
    if (parsedOk) {
      if (dir === undefined || dir === '') return path.join(os.homedir(), '.agy-pulse');
      if (fullPath(dir)) return path.resolve(dir);
    }
    throw new Error('请检查已安装插件的数据目录设置。');
  }
  return override?.trim() ? path.resolve(override.trim()) : path.join(os.homedir(), '.agy-pulse');
}

/**
 * 剥离文本开头的 UTF-8 BOM。
 * @param {string} raw
 * @returns {string}
 */
export function stripBom(raw) {
  if (typeof raw !== 'string') return '';
  return raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
}

/**
 * 原子写入文件（同目录临时文件 + renameSync）。
 * @param {string} filePath
 * @param {string} content
 * @param {{ mode?: number }} [opts]
 */
export function atomicWriteFile(filePath, content, opts = {}) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`
  );
  let fd;
  let created = false;
  try {
    fd = fs.openSync(tmpPath, 'wx', opts.mode ?? 0o600);
    created = true;
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmpPath, filePath);
    created = false;
    if (process.platform !== 'win32') {
      const dirFd = fs.openSync(dir, 'r');
      try { fs.fsyncSync(dirFd); } finally {
        // Directory fsync determines durability. A cleanup error must not mask its result.
        try { fs.closeSync(dirFd); } catch { /* descriptor cleanup only */ }
      }
    }
  } finally {
    try {
      if (fd !== undefined) fs.closeSync(fd);
    } catch {
      // 忽略关闭句柄兜底异常，避免覆盖主流程错误
    }
    try {
      if (created) fs.rmSync(tmpPath, { force: true });
    } catch {
      // 忽略临时文件清理异常，避免吞掉主流程异常或已成功提交
    }
  }
}

const held = new Set();
const lockSleep = new Int32Array(new SharedArrayBuffer(4));
// Node's timeOrigin identifies process startup and is shared by its worker threads.
const processStarted = Math.round(performance.timeOrigin * 1000);

function tryRemove(file) {
  try { fs.rmSync(file, { force: true }); return true; } catch { return false; }
}

// A unique ticket is never reused. A sibling marker lets every process see
// that its critical section ended even if Windows still has the ticket open.
function retireTicket(file) {
  if (tryRemove(file)) return true;
  try {
    fs.writeFileSync(file + '.released', '', { flag: 'wx', mode: 0o600 });
    return true;
  } catch (err) {
    return err.code === 'EEXIST';
  }
}

// If the directory itself was briefly unavailable, revisit our own releases
// even when the caller stays alive without making another request.
const pendingReleases = new Set();
let releaseTimer;
function retryReleases() {
  for (const file of pendingReleases) {
    if (retireTicket(file)) pendingReleases.delete(file);
  }
  if (!pendingReleases.size) {
    clearInterval(releaseTimer);
    releaseTimer = undefined;
  }
}

// Each writer owns a unique ticket. Publishing the zero (choosing) ticket BEFORE
// reading the maximum orders simultaneous writers even when both choose the same number.
// Dead writers leave only their own filename; recovery never unlinks a successor's lock.
export function withStoreLock(dataDir, fn) {
  const root = path.resolve(dataDir);
  if (held.has(root)) return fn();
  if (pendingReleases.size) retryReleases();
  const lockDir = path.join(root, '.write-locks');
  fs.mkdirSync(lockDir, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(lockDir).isDirectory()) throw new Error('写锁目录异常。');
  const writer = `${process.pid}-${processStarted}-${crypto.randomUUID()}`;
  let myFile = path.join(lockDir, `0.${writer}`);
  const ticketFd = fs.openSync(myFile, 'wx', 0o600);
  try {
    fs.closeSync(ticketFd);
    function tickets() {
      const list = [];
      const names = new Set(fs.readdirSync(lockDir));
      for (const name of names) {
        if (/^\d+\.\d+-\d+-[0-9a-f-]+\.released$/.test(name)) {
          const marker = path.join(lockDir, name);
          // Delete the marker only after its ticket is gone.
          if (tryRemove(marker.slice(0, -'.released'.length))) tryRemove(marker);
          continue;
        }
        if (names.has(name + '.released')) continue;
        const match = /^(\d+)\.((\d+)-(\d+)-[0-9a-f-]+)$/.exec(name);
        if (!match || match[2] === writer) continue;
        const pid = Number(match[3]);
        if (pid === process.pid && Number(match[4]) !== processStarted) {
          fs.rmSync(path.join(lockDir, name), { force: true });
          continue;
        }
        if (pid !== process.pid) {
          try { process.kill(pid, 0); } catch (err) {
            if (err.code === 'ESRCH') {
              fs.rmSync(path.join(lockDir, name), { force: true });
              continue;
            }
            if (err.code !== 'EPERM') throw err;
          }
        }
        list.push({ rank: Number(match[1]), writer: match[2], pid, started: Number(match[4]) / 1000, name });
      }
      return list;
    }
    const rank = tickets().reduce((max, item) => Math.max(max, item.rank), 0) + 1;
    const ranked = path.join(lockDir, `${rank}.${writer}`);
    fs.renameSync(myFile, ranked);
    myFile = ranked;
    const deadline = performance.now() + 3000;
    for (;;) {
      const prior = tickets().find((other) => other.rank < rank || (other.rank === rank && other.writer < writer));
      if (!prior) break;
      if (performance.now() >= deadline) {
        throw new PublicError('数据文件正忙，请稍后重试。');
      }
      Atomics.wait(lockSleep, 0, 0, 10);
    }
    held.add(root);
    return fn();
  } finally {
    held.delete(root);
    if (!retireTicket(myFile)) {
      pendingReleases.add(myFile);
      releaseTimer ??= setInterval(retryReleases, 100).unref();
    }
  }
}

function isWriting(dataDir) {
  return held.has(path.resolve(dataDir));
}

function regularFileExists(filePath) {
  const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isFile()) throw new Error('数据文件类型异常。');
  return true;
}

function readStoreJson(dataDir, name, fallback) {
  const filePath = path.join(dataDir, name);
  if (!regularFileExists(filePath)) return structuredClone(fallback);
  // 配置或水位损坏时禁止用默认值启动巡检、入箱或覆盖原文件。
  const bytes = fs.readFileSync(filePath);
  try {
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {
    // JSON.parse errors may contain part of a secret. Return a fixed diagnostic.
  }
  throw new Error(`${name} 无法完整读取，原文件已保留。`);
}

/**
 * 容错读取 JSON 对象文件（自动剥离 UTF-8 BOM），失败时返回 fallback 的浅/深拷贝。
 * @template T
 * @param {string} filePath
 * @param {T} fallback
 * @returns {T}
 */
export function readJsonSafe(filePath, fallback) {
  if (!fs.existsSync(filePath)) return structuredClone(fallback);
  try {
    const raw = stripBom(fs.readFileSync(filePath, 'utf8')).trim();
    if (!raw) return structuredClone(fallback);
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {
    // 损坏 JSON 回退默认值
  }
  return structuredClone(fallback);
}

/**
 * 容错读取 JSONL 文件，自动跳过空行与损坏行。
 * @param {string} filePath
 * @returns {Array<object>}
 */
export function readJsonlSafe(filePath) {
  if (!fs.existsSync(filePath)) return [];
  let raw = '';
  try {
    raw = stripBom(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return [];
  }
  return parseJsonl(raw, false);
}

function parseJsonl(raw, strict) {
  const rows = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        rows.push(parsed);
        continue;
      }
    } catch { /* A read-only listing can still display the intact rows. */ }
    if (strict) throw new Error('messages.jsonl 无法完整读取，原文件已保留。');
  }
  return rows;
}

/**
 * 将用户配置与默认结构合并，补全缺失字段。
 * @param {object} raw
 * @returns {typeof DEFAULT_CONFIG}
 */
function normalizeConfig(raw, categoryKey = '') {
  const src = raw && typeof raw === 'object' ? raw : {};
  const interval = Number(src.pollIntervalMinutes);
  const pollIntervalMinutes = Number.isFinite(interval) ? Math.max(5, Math.min(1440, Math.round(interval))) : 60;
  const lookback = Number(src.github?.myIssueLookbackDays);
  const myIssueLookbackDays = Number.isFinite(lookback) ? Math.max(1, Math.min(365, Math.round(lookback))) : 90;
  const maxStarred = src.github?.maxStarredRepos;
  const excludeRepos = Array.isArray(src.github?.excludeRepos)
    ? [...new Set(src.github.excludeRepos.map((repo) => parseRepoSlug(repo)?.toLowerCase()).filter(Boolean))]
    : [];
  const maxHist = Number(src.chat?.maxHistoryMessages);
  const maxHistoryMessages = Number.isFinite(maxHist) ? Math.max(2, Math.min(40, Math.round(maxHist))) : 16;

  const providerRaw = typeof src.chat?.provider === 'string' ? src.chat.provider.trim().toLowerCase() : 'none';
  const provider = ['none', 'gemini', 'openai'].includes(providerRaw) ? providerRaw : 'none';

  const widthRaw = Number(src.ui?.contentWidthPercent);
  const contentWidthPercent = Number.isFinite(widthRaw)
    ? Math.max(55, Math.min(100, Math.round(widthRaw)))
    : 100;
  const leftMarginRaw = Number(src.ui?.leftMarginPx);
  const leftMarginPx = Number.isFinite(leftMarginRaw)
    ? Math.max(0, Math.min(280, Math.round(leftMarginRaw)))
    : 0;
  const marginRaw = Number(src.ui?.rightMarginPx);
  const rightMarginPx = Number.isFinite(marginRaw)
    ? Math.max(0, Math.min(280, Math.round(marginRaw)))
    : 0;

  const watchlist = Array.isArray(src.watchlist)
    ? src.watchlist
        .filter((item) => item && typeof item.repo === 'string' && item.repo.trim())
        .map((item) => ({
          type: 'github-repo',
          repo: item.repo.trim(),
          note: typeof item.note === 'string' ? item.note.trim() : '',
          trackReleases: item.trackReleases !== false,
          addedAt: typeof item.addedAt === 'string' && item.addedAt ? item.addedAt : new Date().toISOString(),
        }))
    : [];

  const maxItemsRaw = Number(src.collectors?.rss?.maxItemsPerFeed);
  const maxItemsPerFeed = Number.isFinite(maxItemsRaw)
    ? Math.max(1, Math.min(20, Math.round(maxItemsRaw)))
    : 5;

  const rssFeeds = Array.isArray(src.collectors?.rss?.feeds)
    ? src.collectors.rss.feeds
        .map((item) => {
          const url = normalizeStoredRssUrl(item?.url);
          if (!url) return null;
          const keywords = Array.isArray(item?.keywords)
            ? [...new Set(item.keywords.map((k) => String(k || '').trim()).filter(Boolean))].slice(0, 20)
            : [];
          return {
            id: typeof item.id === 'string' && item.id.trim() ? item.id.trim() : `rss-${crypto.createHash('sha256').update(url).digest('hex').slice(0, 10)}`,
            type: 'rss-feed',
            url,
            title: typeof item.title === 'string' ? item.title.trim().slice(0, 80) : '',
            note: typeof item.note === 'string' ? item.note.trim().slice(0, 160) : '',
            keywords,
            enabled: item.enabled !== false,
            addedAt: typeof item.addedAt === 'string' && item.addedAt ? item.addedAt : new Date().toISOString(),
          };
        })
        .filter(Boolean)
    : [];

  const localRepos = Array.isArray(src.collectors?.local?.repos)
    ? src.collectors.local.repos
        .map((item) => {
          const repoPath = normalizeLocalRepoPath(item?.path);
          if (!repoPath) return null;
          const dirtyHoursRaw = Number(item?.dirtyAfterHours);
          const dirtyAfterHours = Number.isFinite(dirtyHoursRaw)
            ? Math.max(0, Math.min(720, Math.round(dirtyHoursRaw)))
            : 12;
          return {
            type: 'local-repo',
            path: repoPath,
            name: typeof item.name === 'string' && item.name.trim()
              ? item.name.trim().slice(0, 80)
              : path.basename(repoPath) || repoPath,
            note: typeof item.note === 'string' ? item.note.trim().slice(0, 160) : '',
            dirtyAfterHours,
            enabled: item.enabled !== false,
            addedAt: typeof item.addedAt === 'string' && item.addedAt ? item.addedAt : new Date().toISOString(),
          };
        })
        .filter(Boolean)
    : [];

  const localReminders = Array.isArray(src.collectors?.local?.reminders)
    ? src.collectors.local.reminders
        .map((item) => {
          const title = typeof item?.title === 'string' ? item.title.trim().slice(0, 120) : '';
          const dueDate = parseDueDate(item?.dueDate);
          if (!title || !dueDate) return null;
          return {
            id: typeof item.id === 'string' && item.id.trim() ? item.id.trim() : generateId('rem'),
            type: 'local-reminder',
            title,
            dueDate,
            note: typeof item.note === 'string' ? item.note.trim().slice(0, 240) : '',
            workspace: typeof item.workspace === 'string' ? item.workspace.trim().slice(0, 80) : '',
            enabled: item.enabled !== false,
            addedAt: typeof item.addedAt === 'string' && item.addedAt ? item.addedAt : new Date().toISOString(),
          };
        })
        .filter(Boolean)
    : [];

  const maxBiliRaw = Number(src.collectors?.bilibili?.maxItemsPerSource);
  const maxBiliPerSource = Number.isFinite(maxBiliRaw)
    ? Math.max(1, Math.min(20, Math.round(maxBiliRaw)))
    : 10;

  const bilibiliSources = Array.isArray(src.collectors?.bilibili?.sources)
    ? src.collectors.bilibili.sources
        .map((item) => {
          const parsed = parseBilibiliSourceInput(
            item?.canonicalUrl ||
              (item?.kind === 'series' && item?.mid
                ? `series:${item.mid}:${item.targetId}`
                : item?.kind === 'season' && item?.mid
                  ? `${item.mid}:${item.targetId}`
                  : item?.targetId || ''),
            item?.kind || 'auto'
          );
          if (!parsed) return null;
          return {
            id:
              typeof item.id === 'string' && item.id.trim()
                ? item.id.trim()
                : `bili-${crypto.createHash('sha256').update(parsed.sourceKey).digest('hex').slice(0, 10)}`,
            type: 'bilibili-source',
            kind: parsed.kind,
            targetId: parsed.targetId,
            mid: parsed.mid,
            sourceKey: parsed.sourceKey,
            canonicalUrl: parsed.canonicalUrl,
            title: typeof item.title === 'string' ? item.title.trim().slice(0, 80) : '',
            note: typeof item.note === 'string' ? item.note.trim().slice(0, 160) : '',
            autoLearn: item.autoLearn === true,
            defaultCategory: sanitizeLearnCategory(item.defaultCategory, categoryKey),
            nonPluginPolicy: normalizeNonPluginPolicy(item.nonPluginPolicy),
            autoPorter: item.autoPorter === true,
            porterTargetSubdir: sanitizePorterTargetSubdir(item.porterTargetSubdir, categoryKey, false),
            triageMode: parsed.kind === 'fav' ? normalizeTriageMode(item.triageMode) : 'off',
            singleSubdir: sanitizePorterTargetSubdir(item.singleSubdir, categoryKey, false),
            seriesRootSubdir: sanitizePorterTargetSubdir(item.seriesRootSubdir, categoryKey, false),
            noteIndexFile: sanitizeNoteIndexFilename(item.noteIndexFile, categoryKey, false),
            enabled: item.enabled !== false,
            addedAt: typeof item.addedAt === 'string' && item.addedAt ? item.addedAt : new Date().toISOString(),
          };
        })
        .filter(Boolean)
    : [];

  const hotLimitRaw = Number(src.storage?.hotWindowLimit);
  const hotWindowLimit = Number.isFinite(hotLimitRaw)
    ? (hotLimitRaw <= 0
        ? 0
        : Math.max(MIN_HOT_WINDOW_LIMIT, Math.min(MAX_HOT_WINDOW_LIMIT, Math.round(hotLimitRaw))))
    : DEFAULT_HOT_WINDOW_LIMIT;

  return {
    version: 1,
    pollIntervalMinutes,
    autoPollEnabled: src.autoPollEnabled !== false,
    watchlist,
    github: {
      enabled: src.github?.enabled !== false,
      autoTrackStarred: src.github?.autoTrackStarred !== false,
      maxStarredRepos: Number.isSafeInteger(maxStarred) && maxStarred > 0 ? maxStarred : DEFAULT_CONFIG.github.maxStarredRepos,
      excludeRepos,
      autoDiscoverMyIssues: src.github?.autoDiscoverMyIssues !== false,
      myIssueLookbackDays,
      includeOwnRepoIssues: Boolean(src.github?.includeOwnRepoIssues),
      username: typeof src.github?.username === 'string' ? src.github.username.trim() : '',
    },
    chat: {
      provider,
      baseUrl: typeof src.chat?.baseUrl === 'string' ? src.chat.baseUrl.trim() : '',
      model: typeof src.chat?.model === 'string' ? src.chat.model.trim() : '',
      includeMemoryContext: src.chat?.includeMemoryContext !== false,
      maxHistoryMessages,
    },
    collectors: {
      gmail: { enabled: src.collectors?.gmail?.enabled !== false },
      rss: {
        enabled: Boolean(src.collectors?.rss?.enabled),
        feeds: rssFeeds,
        maxItemsPerFeed,
      },
      local: {
        enabled: Boolean(src.collectors?.local?.enabled),
        repos: localRepos,
        reminders: localReminders,
      },
      bilibili: {
        enabled: Boolean(src.collectors?.bilibili?.enabled),
        sources: bilibiliSources,
        maxItemsPerSource: maxBiliPerSource,
        autoReadOnPorterSuccess: src.collectors?.bilibili?.autoReadOnPorterSuccess !== false,
      },
    },
    storage: {
      hotWindowLimit,
    },
    ui: {
      contentWidthPercent,
      leftMarginPx,
      rightMarginPx,
      privacyMode: Boolean(src.ui?.privacyMode),
    },
  };
}

/**
 * 幂等初始化 ~/.agy-pulse 数据目录与基础文件（绝不覆盖已有配置或 secrets.json）。
 * @param {string} [dataDir]
 */
export function ensureStore(dataDir = getDataDir()) {
  const files = [
    [path.join(dataDir, 'config.json'), DEFAULT_CONFIG],
    [path.join(dataDir, 'state.json'), DEFAULT_STATE],
    [path.join(dataDir, 'messages.jsonl'), null],
  ];
  if (files.every(([file]) => regularFileExists(file))) return;
  withStoreLock(dataDir, () => {
    for (const [file, initial] of files) {
      if (!regularFileExists(file)) atomicWriteFile(file, initial ? JSON.stringify(initial, null, 2) + '\n' : '');
    }
  });
}

/**
 * 读取并规范化 config.json。
 * @param {string} [dataDir]
 */
export function readConfig(dataDir = getDataDir()) {
  ensureStore(dataDir);
  const raw = readStoreJson(dataDir, 'config.json', DEFAULT_CONFIG);
  return normalizeConfig(raw);
}

/**
 * 局部更新并保存 config.json。
 * @param {string} dataDir
 * @param {object} patch
 */
export function saveConfig(dataDir, patch) {
  return withStoreLock(dataDir, () => {
    const current = readConfig(dataDir);
    if (patch?.github && Object.hasOwn(patch.github, 'excludeRepos') &&
        (!Array.isArray(patch.github.excludeRepos) || patch.github.excludeRepos.some((repo) => !parseRepoSlug(repo)))) {
      throw new PublicError('排除清单需填写有效的 GitHub 仓库名。');
    }
    if (patch?.github && Object.hasOwn(patch.github, 'maxStarredRepos') &&
        (!Number.isSafeInteger(patch.github.maxStarredRepos) || patch.github.maxStarredRepos < 1)) {
      throw new PublicError('标星仓库数量上限必须是正整数。');
    }
    if (Array.isArray(patch?.watchlist)) {
      const previous = new Set(current.watchlist.map((item) => item.repo));
      for (const item of patch.watchlist) {
        if (!parseRepoSlug(item?.repo) && !previous.has(item?.repo)) throw new PublicError('无效的 GitHub 仓库格式。');
      }
    }
    const sourcePatch = patch?.collectors?.bilibili?.sources;
    const categoryKey =
      Array.isArray(sourcePatch) &&
      sourcePatch.some(
        (row) =>
          row?.defaultCategory ||
          row?.porterTargetSubdir ||
          row?.singleSubdir ||
          row?.seriesRootSubdir ||
          row?.noteIndexFile
      )
        ? readSecrets(dataDir).apiKey
        : '';
    const next = normalizeConfig({
      ...current,
      ...(patch || {}),
      github: {
        ...current.github,
        ...(patch?.github || {}),
      },
      chat: {
        ...current.chat,
        ...(patch?.chat || {}),
      },
      collectors: {
        gmail: {
          ...current.collectors.gmail,
          ...(patch?.collectors?.gmail || {}),
        },
        rss: {
          ...current.collectors.rss,
          ...(patch?.collectors?.rss || {}),
          feeds: Array.isArray(patch?.collectors?.rss?.feeds)
            ? patch.collectors.rss.feeds
            : current.collectors.rss.feeds,
        },
        local: {
          ...current.collectors.local,
          ...(patch?.collectors?.local || {}),
          repos: Array.isArray(patch?.collectors?.local?.repos)
            ? patch.collectors.local.repos
            : current.collectors.local.repos,
          reminders: Array.isArray(patch?.collectors?.local?.reminders)
            ? patch.collectors.local.reminders
            : current.collectors.local.reminders,
        },
        bilibili: {
          ...current.collectors.bilibili,
          ...(patch?.collectors?.bilibili || {}),
          sources: Array.isArray(patch?.collectors?.bilibili?.sources)
            ? patch.collectors.bilibili.sources
            : current.collectors.bilibili.sources,
        },
      },
      storage: {
        ...current.storage,
        ...(patch?.storage || {}),
      },
      ui: {
        ...current.ui,
        ...(patch?.ui || {}),
      },
      watchlist: Array.isArray(patch?.watchlist) ? patch.watchlist : current.watchlist,
    }, categoryKey);
    if (patch?.chat && ['provider', 'baseUrl', 'model'].some((key) => Object.hasOwn(patch.chat, key))) {
      if (Object.hasOwn(patch.chat, 'provider') &&
          !['none', 'gemini', 'openai'].includes(String(patch.chat.provider).trim().toLowerCase())) {
        throw new PublicError('直聊协议无效。');
      }
      validateChatSettings(next.chat);
      assertChatFieldsDoNotContainKey(next.chat, readSecrets(dataDir).apiKey);
      const oldOrigin = chatCredentialOrigin(current.chat);
      if (oldOrigin !== chatCredentialOrigin(next.chat)) {
        const old = readStoreJson(dataDir, 'secrets.json', {});
        if (old.apiKey && !Object.hasOwn(old, 'origin')) writeSecrets(dataDir, { ...old, origin: oldOrigin });
      }
    }
    atomicWriteFile(path.join(dataDir, 'config.json'), JSON.stringify(next, null, 2) + '\n');
    return next;
  });
}

/**
 * 读取独立密钥文件 secrets.json。
 * @param {string} [dataDir]
 * @returns {{ apiKey: string }}
 */
export function readSecrets(dataDir = getDataDir()) {
  const raw = readStoreJson(dataDir, 'secrets.json', {});
  return {
    apiKey: typeof raw.apiKey === 'string' ? raw.apiKey.trim() : '',
  };
}

function writeSecrets(dataDir, record) {
  atomicWriteFile(path.join(dataDir, 'secrets.json'), JSON.stringify(record, null, 2) + '\n', { mode: 0o600 });
}

function assertChatFieldsDoNotContainKey(chat, key) {
  if (key && (chat.baseUrl.includes(key) || chat.model.includes(key))) {
    throw new PublicError('请从公开的服务地址或模型名称中移除 API Key。');
  }
}

// Only this snapshot may supply a credential for an outbound request. A legacy
// unbound key belongs to the saved endpoint until the first endpoint change.
export function readChatCredentials(dataDir = getDataDir(), requestedChat) {
  return withStoreLock(dataDir, () => {
    const config = readConfig(dataDir);
    const record = readStoreJson(dataDir, 'secrets.json', {});
    const boundOrigin = Object.hasOwn(record, 'origin') ? record.origin : chatCredentialOrigin(config.chat);
    const origin = chatCredentialOrigin(requestedChat ?? config.chat);
    const matches = origin && boundOrigin === origin;
    const apiKey = matches && typeof record.apiKey === 'string' ? record.apiKey.trim() : '';
    return { config, apiKey };
  });
}

/**
 * 保存独立密钥文件 secrets.json（0o600 权限，绝不进主配置）。
 * @param {string} dataDir
 * @param {{ apiKey?: string }} payload
 */
export function saveSecrets(dataDir, payload = {}) {
  return withStoreLock(dataDir, () => {
    const record = readStoreJson(dataDir, 'secrets.json', {});
    const hasInput = typeof payload.apiKey === 'string';
    const nextKey = hasInput ? payload.apiKey.trim() : (typeof record.apiKey === 'string' ? record.apiKey.trim() : '');
    const next = { ...record, apiKey: nextKey };
    if (hasInput) {
      const chat = readConfig(dataDir).chat;
      assertChatFieldsDoNotContainKey(chat, nextKey);
      next.origin = chatCredentialOrigin(chat);
    }
    writeSecrets(dataDir, next);
    return { hasApiKey: Boolean(nextKey), apiKeyHint: maskApiKey(nextKey) };
  });
}

/**
 * 将 API Key 脱敏为掩码提示，空串返回空串。
 * @param {string} key
 * @returns {string}
 */
export function maskApiKey(key) {
  const clean = typeof key === 'string' ? key.trim() : '';
  if (!clean) return '';
  const hint = clean.length <= 4 ? '****' : `****${clean.slice(-4)}`;
  return hint.includes(clean) ? '' : hint;
}

/**
 * 获取对外暴露的脱敏配置（绝对不含明文 apiKey）。
 * @param {string} [dataDir]
 */
export function getPublicConfig(dataDir = getDataDir()) {
  return withStoreLock(dataDir, () => {
    const config = readConfig(dataDir);
    const { apiKey } = readSecrets(dataDir);
    if (config.chat.baseUrl && !chatCredentialOrigin({ ...config.chat, provider: 'openai' })) {
      config.chat.baseUrl = '';
    }
    return redactPulseData({
      ...config,
      chat: { ...config.chat, hasApiKey: Boolean(apiKey), apiKeyHint: maskApiKey(apiKey) },
    }, apiKey);
  });
}

/**
 * 裁剪 seenKeys 防止长期运行无限膨胀（保留最近 MAX_SEEN_KEYS 条）。
 * @param {Record<string, string>} seenKeys
 * @returns {Record<string, string>}
 */
function pruneSeenKeys(seenKeys) {
  if (!seenKeys || typeof seenKeys !== 'object' || Array.isArray(seenKeys)) return {};
  const entries = Object.entries(seenKeys).filter(([k]) => typeof k === 'string' && k);
  if (entries.length <= MAX_SEEN_KEYS) {
    return Object.fromEntries(entries);
  }
  entries.sort((a, b) => String(b[1] || '').localeCompare(String(a[1] || '')));
  return Object.fromEntries(entries.slice(0, MAX_SEEN_KEYS));
}

function cleanStringMap(raw, { dropEmpty = false } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof k !== 'string' || !k) continue;
    if (typeof v !== 'string') continue;
    if (dropEmpty && !v) continue;
    out[k] = v;
  }
  return out;
}

const MAX_UPGRADE_CANDIDATES = 200;
export const TRIAGE_TTL_MS = 14 * 86400_000;
export const MAX_PENDING_TRIAGE = 100;

// 以原卡作为可恢复记录。旧版本没有 queuedAt，沿用收藏时间，避免升级后扫描全部历史。
export function isTriageOpen(msg, time, retainForReceipt = false) {
  const m = msg.meta;
  if (msg.role !== 'pulse' || msg.source !== 'bilibili' || msg.kind !== 'signal' || msg.archived ||
      m?.triageDegraded !== true || m.triageRoute !== 'single_download' ||
      typeof m.sourceId !== 'string' || !m.sourceId || !/^BV1[0-9a-zA-Z]{9}$/.test(m.bvid) ||
      (m.ownerMid && !/^[1-9]\d{0,19}$/.test(m.ownerMid)) ||
      msg.dedupeKey !== `bili:${m.sourceId}:${m.bvid}` ||
      (m.dedupeKey && m.dedupeKey !== msg.dedupeKey) ||
      [msg.url, m.sourceUrl].some(url => url && url !== 'https://www.bilibili.com/video/' + m.bvid)) return false;
  // 匿名接口先返回普通单期时，带原卡关联的搬运回执可能仍在路上。
  if (m.triageReconciledAt && !m.triageDispatchPending &&
      !(retainForReceipt && m.autoPorter && m.triageResolution === 'single_download' && !m.detectedSeason)) return false;
  const age = time - Date.parse(m.triageQueuedAt || msg.ts);
  return age >= 0 && age < TRIAGE_TTL_MS;
}

function triageWindow(messages, time, retainForReceipt = false) {
  const waitingForReceipt = ({ meta }) => Number(Boolean(meta.triageReconciledAt && !meta.triageDispatchPending));
  const ids = new Map(), keys = new Map();
  for (const msg of messages) {
    ids.set(msg.id, (ids.get(msg.id) || 0) + 1);
    keys.set(msg.dedupeKey, (keys.get(msg.dedupeKey) || 0) + 1);
  }
  return messages
    .filter((msg) => ids.get(msg.id) === 1 && keys.get(msg.dedupeKey) === 1 &&
      isTriageOpen(msg, time, retainForReceipt))
    .sort((a, b) => waitingForReceipt(a) - waitingForReceipt(b) ||
      Date.parse(b.meta.triageQueuedAt || b.ts) - Date.parse(a.meta.triageQueuedAt || a.ts))
    .slice(0, MAX_PENDING_TRIAGE);
}

export function pendingTriageMessages(dataDir, time) {
  return triageWindow(readAllMessages(dataDir, true), time);
}

// 只改本次补检字段，保留并发到达的读态、置顶及搬运工回执。
export function patchTriageMessage(dataDir, id, key, patch) {
  return withStoreLock(dataDir, () => {
    const messages = readAllMessages(dataDir);
    const msg = messages[uniqueMessageIndex(messages, id)];
    if (msg?.dedupeKey !== key || !msg?.meta?.triageDegraded) return;
    Object.assign(msg.meta, patch);
    writeAllMessages(dataDir, messages);
  });
}
const VALID_CANDIDATE_STATUSES = ['pending', 'promoted', 'dismissed'];

function cleanUpgradeCandidate(seasonId, raw) {
  const key = String(seasonId || raw?.seasonId || '').trim();
  const kind = raw?.kind === 'series' ? 'series' : 'season';
  const id = kind === 'series' ? String(raw.seasonId || '').trim() : key;
  if (!/^\d{1,20}$/.test(id) || !raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const midRaw = String(raw.mid || '').trim();
  const mid = /^\d{1,20}$/.test(midRaw) ? midRaw : '';
  const epRaw = Number(raw.epCount);
  const epCount = Number.isFinite(epRaw) && epRaw >= 0 ? Math.floor(epRaw) : 0;
  const status = VALID_CANDIDATE_STATUSES.includes(raw.status) ? raw.status : 'pending';
  const candidateKey = kind === 'series' ? `series:${mid}:${id}` : id;
  if (key !== candidateKey || (kind === 'series' && !mid) || (raw.seasonId && String(raw.seasonId) !== id)) return null;
  const canonicalUrl = mid ? `https://space.bilibili.com/${mid}/lists/${id}?type=${kind}` : '';
  return {
    seasonId: id,
    ...(kind === 'series' ? { kind, candidateKey } : {}),
    mid,
    ownerName: typeof raw.ownerName === 'string' ? raw.ownerName.trim().slice(0, 80) : '',
    seasonTitle: typeof raw.seasonTitle === 'string' ? raw.seasonTitle.trim().slice(0, 120) : '',
    epCount,
    suggestedTargetSubdir: sanitizePorterTargetSubdir(raw.suggestedTargetSubdir, '', false),
    sampleBvid: typeof raw.sampleBvid === 'string' ? raw.sampleBvid.trim().slice(0, 24) : '',
    sampleTitle: typeof raw.sampleTitle === 'string' ? raw.sampleTitle.trim().slice(0, 160) : '',
    canonicalUrl,
    sourceId: typeof raw.sourceId === 'string' ? raw.sourceId.trim().slice(0, 60) : '',
    messageId: typeof raw.messageId === 'string' ? raw.messageId.trim().slice(0, 80) : '',
    status,
    promotedSourceId: typeof raw.promotedSourceId === 'string' ? raw.promotedSourceId.trim().slice(0, 60) : '',
    backfillHistory: raw.backfillHistory === true,
    notifiedAt: typeof raw.notifiedAt === 'string' ? raw.notifiedAt.trim() : '',
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt.trim() : '',
  };
}

function cleanUpgradeCandidatesMap(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const entries = [];
  for (const [k, v] of Object.entries(raw)) {
    const cleaned = cleanUpgradeCandidate(k, v);
    if (cleaned) entries.push([cleaned.candidateKey || cleaned.seasonId, cleaned]);
  }
  if (entries.length <= MAX_UPGRADE_CANDIDATES) {
    return Object.fromEntries(entries);
  }
  entries.sort((a, b) =>
    String(b[1].updatedAt || b[1].notifiedAt || '').localeCompare(String(a[1].updatedAt || a[1].notifiedAt || ''))
  );
  return Object.fromEntries(entries.slice(0, MAX_UPGRADE_CANDIDATES));
}

function mergeUpgradeCandidatesMap(firstMap, lastMap) {
  const first = cleanUpgradeCandidatesMap(firstMap);
  const last = cleanUpgradeCandidatesMap(lastMap);
  const out = { ...first };
  for (const [seasonId, incoming] of Object.entries(last)) {
    const existing = out[seasonId];
    if (!existing) {
      out[seasonId] = incoming;
      continue;
    }
    // 终态保护：已升级/已忽略的候选不被滞后的 pending 覆盖
    const keepTerminal =
      (existing.status === 'promoted' || existing.status === 'dismissed') &&
      incoming.status === 'pending';
    out[seasonId] = {
      ...existing,
      ...incoming,
      messageId: incoming.messageId || existing.messageId || '',
      promotedSourceId: incoming.promotedSourceId || existing.promotedSourceId || '',
      status: keepTerminal ? existing.status : incoming.status,
      backfillHistory: keepTerminal ? existing.backfillHistory : incoming.backfillHistory,
      notifiedAt: existing.notifiedAt || incoming.notifiedAt || '',
      updatedAt:
        String(incoming.updatedAt || '').localeCompare(String(existing.updatedAt || '')) >= 0
          ? incoming.updatedAt || existing.updatedAt
          : existing.updatedAt,
    };
  }
  return cleanUpgradeCandidatesMap(out);
}

function isStateMap(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// 老版没有这一段。已有水位若损坏，不能当成首次观测静默重建。
function checkedGithubSync(raw) {
  if (raw === undefined) return structuredClone(DEFAULT_STATE.githubSync);
  const invalid = () => new PublicError('state.json 中的 GitHub 同步状态异常，原文件已保留。');
  if (!isStateMap(raw)) throw invalid();
  const { login, starredBaseline, remindedRepos, nextCursor, retryAfter } = raw;
  const validTime = (ts) => typeof ts === 'string' &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(ts) && Number.isFinite(Date.parse(ts));
  if (typeof login !== 'string' || (login && !/^[a-z\d][a-z\d_-]*$/i.test(login)) ||
      !Number.isSafeInteger(nextCursor) || nextCursor < 0 ||
      !(retryAfter === null || validTime(retryAfter))) throw invalid();
  function repos(map, valid) {
    if (!isStateMap(map)) throw invalid();
    const result = {};
    for (const [repo, value] of Object.entries(map)) {
      const key = repo.toLowerCase();
      if (!login || parseRepoSlug(repo) !== repo || !valid(value) ||
          (Object.hasOwn(result, key) && result[key] !== value)) throw invalid();
      result[key] = value;
    }
    return result;
  }
  return {
    login,
    starredBaseline: repos(starredBaseline, (tag) => tag === null || (typeof tag === 'string' && tag.trim())),
    remindedRepos: repos(remindedRepos, (ts) => ts === 'muted' || validTime(ts)),
    nextCursor,
    retryAfter,
  };
}

/**
 * 读取巡检水位状态 state.json。
 * @param {string} [dataDir]
 */
export function readState(dataDir = getDataDir()) {
  ensureStore(dataDir);
  const raw = readStoreJson(dataDir, 'state.json', DEFAULT_STATE);
  for (const [name, initial] of Object.entries(DEFAULT_STATE)) {
    if (!Object.hasOwn(raw, name)) continue;
    const value = raw[name];
    if (isStateMap(initial) ? !isStateMap(value) : typeof value !== typeof initial) {
      throw new PublicError('state.json 中的巡检记录异常，原文件已保留。');
    }
  }
  return {
    ...DEFAULT_STATE,
    ...raw,
    githubSync: checkedGithubSync(raw.githubSync),
    seenKeys: pruneSeenKeys(raw.seenKeys),
    repoLatestRelease: raw.repoLatestRelease ?? {},
    rssFeedInit: cleanStringMap(raw.rssFeedInit, { dropEmpty: true }),
    localDirtySince: cleanStringMap(raw.localDirtySince, { dropEmpty: true }),
    bilibiliSourceInit: cleanStringMap(raw.bilibiliSourceInit, { dropEmpty: true }),
    bilibiliUpgradeCandidates: cleanUpgradeCandidatesMap(raw.bilibiliUpgradeCandidates),
  };
}

/**
 * 保存巡检水位状态 state.json。
 * @param {string} dataDir
 * @param {object} nextState
 */
export function saveState(dataDir, nextState) {
  return withStoreLock(dataDir, () => {
    const current = readState(dataDir);
    // A slower, earlier poll may finish last. Keep its discoveries without
    // regressing the timestamp, status or most recently observed release.
    const older = Date.parse(nextState?.lastPollAt) < Date.parse(current.lastPollAt);
    const [first, last] = older ? [nextState, current] : [current, nextState];
    const mergedDirty = {
      ...first?.localDirtySince,
      ...last?.localDirtySince,
    };
    const merged = {
      ...first,
      ...last,
      // 只保留当前账号整段水位，切号不合并上一账号，迟到的旧轮不能回滚。
      githubSync: older || nextState?.githubSync === undefined
        ? current.githubSync : checkedGithubSync(nextState.githubSync),
      seenKeys: pruneSeenKeys({ ...first?.seenKeys, ...last?.seenKeys }),
      repoLatestRelease: {
        ...first?.repoLatestRelease,
        ...last?.repoLatestRelease,
      },
      rssFeedInit: cleanStringMap({ ...first?.rssFeedInit, ...last?.rssFeedInit }, { dropEmpty: true }),
      localDirtySince: cleanStringMap(mergedDirty, { dropEmpty: true }),
      bilibiliSourceInit: cleanStringMap(
        { ...first?.bilibiliSourceInit, ...last?.bilibiliSourceInit },
        { dropEmpty: true }
      ),
      bilibiliUpgradeCandidates: mergeUpgradeCandidatesMap(
        first?.bilibiliUpgradeCandidates,
        last?.bilibiliUpgradeCandidates
      ),
    };
    atomicWriteFile(path.join(dataDir, 'state.json'), JSON.stringify(merged, null, 2) + '\n');
    return merged;
  });
}

/**
 * 生成 pls-YYYYMMDD-xxxxxx 格式消息 ID。
 * @param {string} [prefix]
 * @param {Date} [now]
 * @returns {string}
 */
export function generateId(prefix = 'pls', now = new Date()) {
  const yyyy = String(now.getUTCFullYear());
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(now.getUTCDate()).padStart(2, '0');
  const rand = crypto.randomBytes(3).toString('hex');
  return `${prefix}-${yyyy}${mm}${dd}-${rand}`;
}

/**
 * 规范化单条消息对象。
 * @param {object} raw
 * @returns {object}
 */
function normalizeMessage(raw) {
  const role = ['pulse', 'user', 'assistant'].includes(raw.role) ? raw.role : 'pulse';
  const kind = ['signal', 'chat', 'system'].includes(raw.kind) ? raw.kind : 'signal';
  const ts = typeof raw.ts === 'string' && raw.ts.trim() ? raw.ts.trim() : new Date().toISOString();
  return {
    id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : generateId('pls'),
    ts,
    role,
    kind,
    source: typeof raw.source === 'string' ? raw.source.trim() : 'system',
    dedupeKey: typeof raw.dedupeKey === 'string' ? raw.dedupeKey.trim() : '',
    title: typeof raw.title === 'string' ? raw.title.trim() : '',
    body: typeof raw.body === 'string' ? raw.body : '',
    url: typeof raw.url === 'string' ? raw.url.trim() : '',
    meta: raw.meta && typeof raw.meta === 'object' && !Array.isArray(raw.meta) ? raw.meta : {},
    read: raw.read === undefined ? role !== 'pulse' || kind !== 'signal' : Boolean(raw.read),
    archived: Boolean(raw.archived),
    pinned: Boolean(raw.pinned),
    replyToId: typeof raw.replyToId === 'string' ? raw.replyToId.trim() : '',
  };
}

/**
 * 读取全部消息并按时间升序排列。
 * @param {string} dataDir
 * @param {boolean} [strict]
 * @returns {Array<object>}
 */
function readAllMessages(dataDir, strict = isWriting(dataDir)) {
  ensureStore(dataDir);
  const file = path.join(dataDir, 'messages.jsonl');
  const raw = strict
    ? parseJsonl(new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(file)), true)
    : readJsonlSafe(file);
  const list = raw.map(normalizeMessage);
  list.sort((a, b) => {
    const ta = Date.parse(a.ts) || 0;
    const tb = Date.parse(b.ts) || 0;
    if (ta !== tb) return ta - tb;
    return a.id.localeCompare(b.id);
  });
  return list;
}

function statMessagesFingerprint(dataDir) {
  const file = path.join(dataDir, 'messages.jsonl');
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) return { invalid: true };
  return {
    sourceIno: String(stat.ino),
    sourceSize: Number(stat.size),
    sourceMtimeNs: String(stat.mtimeNs),
  };
}

function extractUnreadSnapshot(messages) {
  const unreadIds = [];
  for (const m of messages) {
    if (!m.archived && m.kind === 'signal' && !m.read && m.id) {
      unreadIds.push(m.id);
    }
  }
  return {
    unreadCount: unreadIds.length,
    unreadIds,
  };
}

/**
 * 将未读情报摘要缓存原子写入 unread-summary.json，供 Hook 热路径 O(1) 读取。
 * 属于派生缓存，写入异常不回滚已提交的主消息流。
 * @param {string} dataDir
 * @param {Array<object>} messages
 */
export function syncUnreadSummary(dataDir, messages) {
  try {
    const fp = statMessagesFingerprint(dataDir);
    if (!fp || fp.invalid) return null;
    const summaryPath = path.join(dataDir, UNREAD_SUMMARY_FILENAME);
    const existing = fs.lstatSync(summaryPath, { throwIfNoEntry: false });
    if (existing && !existing.isFile()) return null;
    const { unreadCount, unreadIds } = extractUnreadSnapshot(messages);
    const payload = {
      schemaVersion: 1,
      sourceIno: fp.sourceIno,
      sourceSize: fp.sourceSize,
      sourceMtimeNs: fp.sourceMtimeNs,
      unreadCount,
      unreadIds,
      updatedAt: new Date().toISOString(),
    };
    atomicWriteFile(summaryPath, JSON.stringify(payload, null, 2) + '\n');
    return payload;
  } catch {
    return null;
  }
}

/**
 * 热路径轻量读取未读情报计数与 ID 列表：
 * 校验 messages.jsonl 元信息指纹命中 unread-summary.json 时直接 O(1) 返回，不解析整份 JSONL；
 * 未命中或缺失时安全回退全量读取并顺手回填缓存。
 * @param {string} [dataDir]
 * @returns {{ unreadCount: number, unreadIds: string[], cacheHit: boolean }}
 */
export function readUnreadSummary(dataDir = getDataDir()) {
  const fp = statMessagesFingerprint(dataDir);
  if (!fp) {
    return { unreadCount: 0, unreadIds: [], cacheHit: true };
  }
  if (!fp.invalid) {
    const summaryPath = path.join(dataDir, UNREAD_SUMMARY_FILENAME);
    const stat = fs.lstatSync(summaryPath, { throwIfNoEntry: false });
    if (stat && stat.isFile()) {
      const cached = readJsonSafe(summaryPath, null);
      if (
        cached &&
        cached.schemaVersion === 1 &&
        cached.sourceIno === fp.sourceIno &&
        cached.sourceSize === fp.sourceSize &&
        cached.sourceMtimeNs === fp.sourceMtimeNs &&
        Number.isInteger(cached.unreadCount) &&
        cached.unreadCount >= 0 &&
        Array.isArray(cached.unreadIds) &&
        cached.unreadIds.every((id) => typeof id === 'string' && id)
      ) {
        return {
          unreadCount: cached.unreadCount,
          unreadIds: cached.unreadIds,
          cacheHit: true,
        };
      }
    }
  }

  const all = readAllMessages(dataDir);
  const { unreadCount, unreadIds } = extractUnreadSnapshot(all);
  syncUnreadSummary(dataDir, all);
  return { unreadCount, unreadIds, cacheHit: false };
}

/**
 * 重写 messages.jsonl，并同步更新未读摘要缓存。
 * @param {string} dataDir
 * @param {Array<object>} messages
 */
function writeAllMessages(dataDir, messages) {
  const body = messages.map((m) => JSON.stringify(m)).join('\n');
  atomicWriteFile(path.join(dataDir, 'messages.jsonl'), body ? `${body}\n` : '');
  syncUnreadSummary(dataDir, messages);
}

const ARCHIVE_MONTH_RE = /^(?:\d{4}-(?:0[1-9]|1[0-2])|unknown)$/;

function archiveMonthKey(ts) {
  if (typeof ts === 'string' && ts.trim()) {
    const ms = Date.parse(ts);
    if (Number.isFinite(ms)) {
      const dt = new Date(ms);
      const yyyy = String(dt.getUTCFullYear());
      const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
      return `${yyyy}-${mm}`;
    }
  }
  return 'unknown';
}

function getArchiveDir(dataDir) {
  return path.join(dataDir, ARCHIVE_DIRNAME);
}

function ensureSafeArchiveDir(dataDir, createIfMissing = false) {
  const archiveDir = getArchiveDir(dataDir);
  const stat = fs.lstatSync(archiveDir, { throwIfNoEntry: false });
  if (!stat) {
    if (!createIfMissing) return null;
    fs.mkdirSync(archiveDir, { recursive: true, mode: 0o700 });
    return archiveDir;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new PublicError('历史归档目录类型异常，已保护原数据。');
  }
  return archiveDir;
}

function resolveArchiveMonthFile(dataDir, month, createDir = false) {
  const cleanMonth = typeof month === 'string' ? month.trim() : '';
  if (!ARCHIVE_MONTH_RE.test(cleanMonth)) {
    throw new PublicError('无效的归档月份格式，应为 YYYY-MM。');
  }
  const archiveDir = ensureSafeArchiveDir(dataDir, createDir);
  if (!archiveDir) return null;
  const file = path.join(archiveDir, `${cleanMonth}.jsonl`);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && (stat.isSymbolicLink() || !stat.isFile())) {
    throw new PublicError('历史归档文件类型异常，已拒绝读写。');
  }
  return file;
}

function sortMessagesAsc(list) {
  list.sort((a, b) => {
    const ta = Date.parse(a.ts) || 0;
    const tb = Date.parse(b.ts) || 0;
    if (ta !== tb) return ta - tb;
    return a.id.localeCompare(b.id);
  });
  return list;
}

function rotateHotMessagesLocked(dataDir, allMessages, hotWindowLimit) {
  if (!Number.isFinite(hotWindowLimit) || hotWindowLimit <= 0 || allMessages.length <= hotWindowLimit) {
    return { archivedCount: 0, months: [], hotMessages: allMessages };
  }
  const overflowCount = allMessages.length - hotWindowLimit;
  const toArchive = [];
  const hotMessages = [];
  const retained = new Set(triageWindow(allMessages, Date.now(), true));
  for (let i = 0; i < allMessages.length; i++) {
    const msg = allMessages[i];
    // 仅冷归档超出热窗口且已读、未置顶的较旧消息；未读和置顶永不自动移出热文件
    if (i < overflowCount && msg.read === true && !msg.pinned && !retained.has(msg)) {
      toArchive.push(msg);
    } else {
      hotMessages.push(msg);
    }
  }
  if (toArchive.length === 0) {
    return { archivedCount: 0, months: [], hotMessages: allMessages };
  }

  const byMonth = new Map();
  for (const msg of toArchive) {
    const month = archiveMonthKey(msg.ts);
    if (!byMonth.has(month)) byMonth.set(month, []);
    byMonth.get(month).push(msg);
  }

  const touchedMonths = [...byMonth.keys()].sort();
  // 先安全写入各月冷归档文件，全部落盘后再重写热文件（防崩溃丢消息）
  for (const month of touchedMonths) {
    const targetFile = resolveArchiveMonthFile(dataDir, month, true);
    const existing = fs.existsSync(targetFile)
      ? parseJsonl(new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(targetFile)), true).map(normalizeMessage)
      : [];
    const mergedMap = new Map(existing.map((m) => [m.id, m]));
    for (const msg of byMonth.get(month)) {
      mergedMap.set(msg.id, msg);
    }
    const merged = sortMessagesAsc([...mergedMap.values()]);
    const body = merged.map((m) => JSON.stringify(m)).join('\n');
    atomicWriteFile(targetFile, body ? `${body}\n` : '');
  }

  writeAllMessages(dataDir, hotMessages);
  return {
    archivedCount: toArchive.length,
    months: touchedMonths,
    hotMessages,
  };
}

/**
 * 将超出热窗口且已读、未置顶的历史消息按自然月无损冷归档到 archive/YYYY-MM.jsonl（只归档不删除）。
 * @param {string} [dataDir]
 * @param {{ hotWindowLimit?: number }} [opts]
 * @returns {{ archivedCount: number, months: string[], hotCount: number }}
 */
export function archiveOldMessages(dataDir = getDataDir(), opts = {}) {
  return withStoreLock(dataDir, () => {
    ensureStore(dataDir);
    const config = readConfig(dataDir);
    const rawLimit = opts.hotWindowLimit !== undefined ? Number(opts.hotWindowLimit) : config.storage.hotWindowLimit;
    const hotLimit = Number.isFinite(rawLimit)
      ? (rawLimit <= 0 ? 0 : Math.max(1, Math.min(MAX_HOT_WINDOW_LIMIT, Math.round(rawLimit))))
      : DEFAULT_HOT_WINDOW_LIMIT;
    const all = readAllMessages(dataDir);
    const result = rotateHotMessagesLocked(dataDir, all, hotLimit);
    return {
      archivedCount: result.archivedCount,
      months: result.months,
      hotCount: result.hotMessages.length,
    };
  });
}

/**
 * 列出已生成的按月历史冷归档清单（按月份降序）。
 * @param {string} [dataDir]
 * @returns {Array<{ month: string, count: number, bytes: number }>}
 */
export function listArchiveMonths(dataDir = getDataDir()) {
  let archiveDir;
  try {
    archiveDir = ensureSafeArchiveDir(dataDir, false);
  } catch {
    return [];
  }
  if (!archiveDir) return [];
  const entries = [];
  for (const name of fs.readdirSync(archiveDir)) {
    if (!name.endsWith('.jsonl')) continue;
    const month = name.slice(0, -'.jsonl'.length);
    if (!ARCHIVE_MONTH_RE.test(month)) continue;
    const file = path.join(archiveDir, name);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) continue;
    const rows = readJsonlSafe(file);
    entries.push({ month, count: rows.length, bytes: stat.size });
  }
  entries.sort((a, b) => b.month.localeCompare(a.month));
  return entries;
}

/**
 * 读取指定自然月的历史冷归档消息（只读翻查，支持关键词搜索与条数上限）。
 * @param {string} [dataDir]
 * @param {string} month
 * @param {{ query?: string, limit?: number }} [opts]
 * @returns {{ month: string, messages: Array<object>, total: number }}
 */
export function readArchivedMonth(dataDir = getDataDir(), month = '', opts = {}) {
  const file = resolveArchiveMonthFile(dataDir, month, false);
  if (!file || !fs.existsSync(file)) {
    return { month: String(month || '').trim(), messages: [], total: 0 };
  }
  const all = sortMessagesAsc(readJsonlSafe(file).map(normalizeMessage));
  const query = typeof opts.query === 'string' ? opts.query.trim().toLowerCase() : '';
  const tokens = query ? query.split(/\s+/).filter(Boolean) : [];
  let filtered = tokens.length === 0
    ? all
    : all.filter((m) => {
        const hay = [
          m.title,
          m.body,
          m.source,
          m.url,
          m.meta?.brief,
          m.meta?.repo,
          m.meta?.tag,
          m.meta?.feedTitle,
          m.meta?.sourceName,
          m.meta?.repoName,
          m.meta?.from,
          m.meta?.workspace,
        ]
          .filter(Boolean)
          .join('\n')
          .toLowerCase();
        return tokens.every((tok) => hay.includes(tok));
      });
  const total = filtered.length;
  const limit = Number(opts.limit);
  if (Number.isFinite(limit) && limit > 0 && filtered.length > limit) {
    filtered = filtered.slice(-Math.floor(limit));
  }
  return { month: String(month || '').trim(), messages: filtered, total };
}

const DEAL_SOURCES = new Set(['xianyu-radar', 'deal-radar', 'deals']);
const DEAL_CATEGORY_RE = /^(?:xianyu-|deal(?:$|[-_]))/i;

/**
 * 判断一条消息是否属于「好物捡漏」档位（兼容闲鱼侦探及后续扩展的好价源）。
 * @param {object} msg
 * @returns {boolean}
 */
export function isDealMessage(msg) {
  if (!msg || msg.kind !== 'signal') return false;
  const source = typeof msg.source === 'string' ? msg.source.trim().toLowerCase() : '';
  if (DEAL_SOURCES.has(source)) return true;
  const channel = typeof msg.meta?.channel === 'string' ? msg.meta.channel.trim().toLowerCase() : '';
  if (channel === 'deals') return true;
  const category = typeof msg.meta?.category === 'string' ? msg.meta.category.trim() : '';
  return Boolean(category && DEAL_CATEGORY_RE.test(category));
}

/**
 * 查询消息时间线并返回统计计数。
 * unread 严格统计未归档且 read === false 的 signal 消息。
 * @param {string} [dataDir]
 * @param {{ filter?: string, query?: string, includeArchived?: boolean, includeDeals?: boolean, limit?: number }} [opts]
 */
export function listMessages(dataDir = getDataDir(), opts = {}) {
  const all = readAllMessages(dataDir);
  const counts = {
    total: all.filter((m) => !m.archived).length,
    unread: all.filter((m) => !m.archived && m.kind === 'signal' && !m.read).length,
    signals: all.filter((m) => !m.archived && m.kind === 'signal' && !isDealMessage(m)).length,
    deals: all.filter((m) => !m.archived && isDealMessage(m)).length,
    dealsUnread: all.filter((m) => !m.archived && isDealMessage(m) && !m.read).length,
    pinned: all.filter((m) => !m.archived && m.pinned).length,
    archived: all.filter((m) => m.archived).length,
  };

  const filter = typeof opts.filter === 'string' ? opts.filter.trim().toLowerCase() : 'all';
  const includeArchived = Boolean(opts.includeArchived) || filter === 'archived';
  const includeDeals = Boolean(opts.includeDeals);
  const query = typeof opts.query === 'string' ? opts.query.trim().toLowerCase() : '';
  const tokens = query ? query.split(/\s+/).filter(Boolean) : [];

  let filtered = all.filter((m) => {
    if (!includeArchived && m.archived) return false;
    if (filter === 'all' && !includeDeals && isDealMessage(m)) return false;
    if (filter === 'unread' && (m.archived || m.kind !== 'signal' || m.read)) return false;
    if (filter === 'signal' || filter === 'signals') {
      if (m.archived || m.kind !== 'signal' || isDealMessage(m)) return false;
    }
    if (filter === 'deal' || filter === 'deals') {
      if (m.archived || !isDealMessage(m)) return false;
    }
    if (filter === 'pinned' && (m.archived || !m.pinned)) return false;
    if (filter === 'archived' && !m.archived) return false;

    if (tokens.length > 0) {
      const hay = [
        m.title,
        m.body,
        m.source,
        m.url,
        m.meta?.brief,
        m.meta?.repo,
        m.meta?.tag,
        m.meta?.feedTitle,
        m.meta?.sourceName,
        m.meta?.repoName,
        m.meta?.from,
        m.meta?.workspace,
      ]
        .filter(Boolean)
        .join('\n')
        .toLowerCase();
      for (const tok of tokens) {
        if (!hay.includes(tok)) return false;
      }
    }
    return true;
  });

  const limit = Number(opts.limit);
  if (Number.isFinite(limit) && limit > 0 && filtered.length > limit) {
    filtered = filtered.slice(-Math.floor(limit));
  }

  return { messages: filtered, counts };
}

/**
 * 追加写入一条消息；若非空 dedupeKey 已存在则跳过写入。
 * @param {string} dataDir
 * @param {object} rawMsg
 * @returns {{ inserted: boolean, message: object }}
 */
export function appendMessage(dataDir, rawMsg) {
  return withStoreLock(dataDir, () => {
    const msg = normalizeMessage(rawMsg);
    const all = readAllMessages(dataDir);

    if (msg.dedupeKey) {
      const existing = all.find((item) => item.dedupeKey && item.dedupeKey === msg.dedupeKey);
      if (existing) {
        return { inserted: false, message: existing };
      }
      // Earlier releases keyed every unlinked RSS item by the feed URL. Keep
      // the existing card, including its external ID and user flags, when a
      // matching item first appears under its corrected content key.
      if (msg.source === 'rss' && msg.url && msg.url === msg.meta.feedUrl) {
        const digest = crypto.createHash('sha256').update(msg.url).digest('hex');
        const oldKey = `rss:${digest.slice(0, 12)}:${digest.slice(0, 16)}`;
        const oldCard = all.find((m) => m.source === 'rss' && m.dedupeKey === oldKey &&
          m.title === msg.title && m.meta.brief === msg.meta.brief);
        if (oldCard) {
          oldCard.dedupeKey = msg.dedupeKey;
          writeAllMessages(dataDir, all);
          return { inserted: false, message: oldCard };
        }
      }
    }

    if (all.some((item) => item.id === msg.id)) {
      if (typeof rawMsg.id === 'string' && rawMsg.id.trim()) {
        throw new PublicError('消息 ID 已存在，原有消息已保留。');
      }
      const usedIds = new Set(all.map((item) => item.id));
      // Keep the v0.1.0 ID shape, including when the first random suffix collides.
      for (let attempt = 0; attempt < 8 && usedIds.has(msg.id); attempt++) msg.id = generateId();
      if (usedIds.has(msg.id)) throw new PublicError('暂时无法分配唯一消息 ID，请重试。');
    }
    all.push(msg);
    const hotLimit = readConfig(dataDir).storage.hotWindowLimit;
    if (hotLimit > 0 && all.length > hotLimit) {
      const rotated = rotateHotMessagesLocked(dataDir, all, hotLimit);
      if (rotated.archivedCount === 0) {
        writeAllMessages(dataDir, all);
      }
    } else {
      writeAllMessages(dataDir, all);
    }
    return { inserted: true, message: msg };
  });
}

function uniqueMessageIndex(messages, id) {
  const index = messages.findIndex((m) => m.id === id);
  if (index >= 0 && messages.some((m, i) => i > index && m.id === id)) {
    throw new PublicError('已有多条相同 ID 的消息，原记录已保留。');
  }
  return index;
}

/** 显式引用按唯一 ID 读取热账本，包含手动归档和当前视图外的卡片。 */
export function getMessageById(dataDir, id) {
  const all = readAllMessages(dataDir, true);
  return all[uniqueMessageIndex(all, id)] ?? null;
}

/**
 * 更新单条消息属性（read / archived / pinned 等）。
 * @param {string} dataDir
 * @param {string} id
 * @param {object} patch
 * @returns {object | null}
 */
export function updateMessage(dataDir, id, patch = {}) {
  return withStoreLock(dataDir, () => {
    const cleanId = typeof id === 'string' ? id.trim() : '';
    if (!cleanId) return null;
    const all = readAllMessages(dataDir);
    const idx = uniqueMessageIndex(all, cleanId);
    if (idx === -1) return null;

    const current = all[idx];
    const updated = normalizeMessage({
      ...current,
      ...(patch.read !== undefined ? { read: Boolean(patch.read) } : {}),
      ...(patch.archived !== undefined ? { archived: Boolean(patch.archived) } : {}),
      ...(patch.pinned !== undefined ? { pinned: Boolean(patch.pinned) } : {}),
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.body !== undefined ? { body: patch.body } : {}),
    });
    all[idx] = updated;
    writeAllMessages(dataDir, all);
    return updated;
  });
}

/**
 * 批量标记指定消息为已读。
 * @param {string} dataDir
 * @param {string[]} ids
 * @returns {number}
 */
export function markMessagesRead(dataDir, ids = []) {
  return withStoreLock(dataDir, () => {
    const idSet = new Set((Array.isArray(ids) ? ids : []).map((x) => String(x || '').trim()).filter(Boolean));
    if (idSet.size === 0) return 0;
    const all = readAllMessages(dataDir);
    let changed = 0;
    for (const m of all) {
      if (idSet.has(m.id) && !m.read) {
        m.read = true;
        changed++;
      }
    }
    if (changed > 0) writeAllMessages(dataDir, all);
    return changed;
  });
}

/**
 * 将所有未归档未读信号标记为已读。
 * @param {string} dataDir
 * @returns {number}
 */
export function markAllRead(dataDir) {
  return withStoreLock(dataDir, () => {
    const all = readAllMessages(dataDir);
    let changed = 0;
    for (const m of all) {
      if (!m.archived && !m.read) {
        m.read = true;
        changed++;
      }
    }
    if (changed > 0) writeAllMessages(dataDir, all);
    return changed;
  });
}

/**
 * 原子执行「哈基搬运工入库成功三连销账」（仅更新已有 B 站源消息与历史失败回执的已读状态）。
 * 复用 withStoreLock 写锁并自动同步 unread-summary.json，默认遵循 config.collectors.bilibili.autoReadOnPorterSuccess。
 * @param {string} dataDir
 * @param {object} payload
 * @param {{ autoReadEnabled?: boolean, now?: Date }} [opts]
 */
export function reconcilePorterSuccessReadState(dataDir, payload = {}, opts = {}) {
  return withStoreLock(dataDir, () => {
    ensureStore(dataDir);
    const config = readConfig(dataDir);
    const autoReadEnabled =
      opts.autoReadEnabled !== undefined
        ? Boolean(opts.autoReadEnabled)
        : config.collectors.bilibili.autoReadOnPorterSuccess !== false;
    const apiKey = readSecrets(dataDir).apiKey;
    const nowIso = opts.now instanceof Date ? opts.now.toISOString() : new Date().toISOString();
    const all = readAllMessages(dataDir);
    const result = reconcilePorterMessagesInMemory(all, payload, {
      autoReadEnabled,
      apiKey,
      nowIso,
    });
    if (result.changed) {
      writeAllMessages(dataDir, all);
    }
    return { ok: true, ...result };
  });
}

/**
 * 单锁原子提交搬运工批次结果：同步执行三连销账并按开关/结果写入搬运回执（全成功直标 read:true 静默留档，含失败/待审强提醒 read:false）。
 * @param {string} dataDir
 * @param {{
 *   succeededItems?: Array<object | string>,
 *   failedItems?: Array<object | string>,
 *   awaitingApprovalItems?: Array<object | string>,
 *   failedCount?: number,
 *   awaitingApprovalCount?: number,
 *   usedFallbackCount?: number,
 *   receipt?: object | null,
 * }} payload
 * @param {{ autoReadEnabled?: boolean, now?: Date }} [opts]
 */
export function ingestPorterBatchResult(dataDir, payload = {}, opts = {}) {
  return withStoreLock(dataDir, () => {
    ensureStore(dataDir);
    const config = readConfig(dataDir);
    const autoReadEnabled =
      opts.autoReadEnabled !== undefined
        ? Boolean(opts.autoReadEnabled)
        : config.collectors.bilibili.autoReadOnPorterSuccess !== false;
    const apiKey = readSecrets(dataDir).apiKey;
    const nowDate = opts.now instanceof Date ? opts.now : new Date();
    const nowIso = nowDate.toISOString();
    const all = readAllMessages(dataDir);

    const result = reconcilePorterMessagesInMemory(all, payload, {
      autoReadEnabled,
      apiKey,
      nowIso,
    });

    let receiptInserted = false;
    let receiptMessage = null;
    let shouldWrite = result.changed;

    if (payload?.receipt && typeof payload.receipt === 'object' && !Array.isArray(payload.receipt)) {
      const rawReceipt = payload.receipt;
      const receiptMeta =
        rawReceipt.meta && typeof rawReceipt.meta === 'object' && !Array.isArray(rawReceipt.meta)
          ? rawReceipt.meta
          : {};
      const normalized = normalizeMessage({
        ts: nowIso,
        ...rawReceipt,
        role: 'pulse',
        kind: 'signal',
        source: 'porter',
        read: result.receiptRead,
        meta: {
          ...receiptMeta,
          category: receiptMeta.category || 'porter-receipt',
          ...result.receiptMetaPatch,
        },
      });

      const existing = normalized.dedupeKey
        ? all.find((item) => item.dedupeKey && item.dedupeKey === normalized.dedupeKey)
        : null;

      if (existing) {
        receiptMessage = existing;
      } else {
        if (all.some((item) => item.id === normalized.id)) {
          if (typeof rawReceipt.id === 'string' && rawReceipt.id.trim()) {
            throw new PublicError('消息 ID 已存在，原有消息已保留。');
          }
          const usedIds = new Set(all.map((item) => item.id));
          for (let attempt = 0; attempt < 8 && usedIds.has(normalized.id); attempt++) {
            normalized.id = generateId('pls', nowDate);
          }
          if (usedIds.has(normalized.id)) {
            throw new PublicError('暂时无法分配唯一消息 ID，请重试。');
          }
        }
        all.push(normalized);
        receiptInserted = true;
        receiptMessage = normalized;
        shouldWrite = true;
      }
    }

    if (shouldWrite) {
      const hotLimit = config.storage.hotWindowLimit;
      if (receiptInserted && hotLimit > 0 && all.length > hotLimit) {
        const rotated = rotateHotMessagesLocked(dataDir, all, hotLimit);
        if (rotated.archivedCount === 0) {
          writeAllMessages(dataDir, all);
        }
      } else {
        writeAllMessages(dataDir, all);
      }
    }

    return {
      ok: true,
      ...result,
      receiptInserted,
      receiptMessage,
    };
  });
}

/**
 * 删除单条消息。
 * @param {string} dataDir
 * @param {string} id
 * @returns {boolean}
 */
export function deleteMessage(dataDir, id) {
  return withStoreLock(dataDir, () => {
    const cleanId = typeof id === 'string' ? id.trim() : '';
    if (!cleanId) return false;
    const all = readAllMessages(dataDir);
    const idx = uniqueMessageIndex(all, cleanId);
    if (idx === -1) return false;
    all.splice(idx, 1);
    writeAllMessages(dataDir, all);
    return true;
  });
}

/**
 * 解析并安全校验 GitHub 仓库标识（支持 owner/repo 或 https://github.com/owner/repo/...）。
 * 防止路径穿越或命令注入，非法输入返回 null。
 * @param {string} input
 * @returns {string | null}
 */
export function parseRepoSlug(input) {
  if (typeof input !== 'string') return null;
  let text = input.trim();
  if (!text) return null;

  // 禁止显式路径穿越或危险字符
  if (/[\s\r\n\0;|&$`\\'"]/.test(text) || text.includes('..')) {
    return null;
  }

  if (/^https?:\/\//i.test(text)) {
    try {
      const u = new URL(text);
      if (u.username || u.password || u.port || /\/(?:\.|%2e){1,2}(?=\/|[?#]|$)/i.test(text)) return null;
      if (u.hostname.toLowerCase() !== 'github.com' && u.hostname.toLowerCase() !== 'www.github.com') {
        return null;
      }
      const parts = u.pathname.split('/').filter(Boolean);
      if (parts.length < 2) return null;
      text = `${parts[0]}/${parts[1]}`;
    } catch {
      return null;
    }
  }

  text = text.replace(/\.git$/i, '').replace(/\/+$/, '');
  const parts = text.split('/');
  if (parts.length !== 2) return null;

  const [owner, repo] = parts;
  const segmentRe = /^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,98}[A-Za-z0-9_])?$/;
  if (!segmentRe.test(owner) || !segmentRe.test(repo)) return null;
  if (owner === '.' || owner === '..' || repo === '.' || repo === '..') return null;

  return `${owner}/${repo}`;
}

/**
 * 将仓库加入追踪清单（大小写不敏感去重）。
 * @param {string} dataDir
 * @param {{ repo: string, note?: string, trackReleases?: boolean }} item
 */
export function addWatchItem(dataDir, item) {
  return withStoreLock(dataDir, () => {
    const slug = parseRepoSlug(item?.repo);
    if (!slug) {
      throw new PublicError('无效的 GitHub 仓库格式，请提供 owner/repo 或 GitHub 仓库链接。');
    }

    const config = readConfig(dataDir);
    const slugLower = slug.toLowerCase();
    const note = typeof item?.note === 'string' ? item.note.trim() : '';
    const trackReleases = item?.trackReleases !== false;

    const existingIdx = config.watchlist.findIndex((w) => w.repo.toLowerCase() === slugLower);
    if (existingIdx !== -1) {
      const nextList = [...config.watchlist];
      nextList[existingIdx] = {
        ...nextList[existingIdx],
        repo: slug,
        ...(note ? { note } : {}),
        ...(typeof item.trackReleases === 'boolean' ? { trackReleases } : {}),
      };
      const saved = saveConfig(dataDir, { watchlist: nextList });
      return { added: false, updated: true, item: nextList[existingIdx], watchlist: saved.watchlist };
    }

    const entry = {
      type: 'github-repo',
      repo: slug,
      note,
      trackReleases,
      addedAt: new Date().toISOString(),
    };
    const saved = saveConfig(dataDir, { watchlist: [...config.watchlist, entry] });
    return { added: true, updated: false, item: entry, watchlist: saved.watchlist };
  });
}

function isBlockedHostnameOrIp(hostname) {
  const host = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === '0.0.0.0' ||
    host === '::' ||
    host === '::1'
  ) {
    return true;
  }
  // IPv4 环回/私有/链路本地/未指定/CGNAT 网段拦截（放行 198.18.0.0/15 以兼容 Fake-IP 代理）
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4) {
    const octets = ipv4.slice(1).map(Number);
    if (octets.some((n) => n < 0 || n > 255)) return true;
    const [a, b] = octets;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  // 十进制整数或十六进制单段 IPv4 伪装（如 http://2130706433 或 0x7f000001）
  if (/^(?:\d+|0x[0-9a-f]+)$/i.test(host)) return true;
  // IPv6 链路本地（fe80::/10）、ULA 与 IPv4 映射地址拦截
  if (host.includes(':')) {
    if (/^(?:fe[89ab]|fc|fd)/i.test(host) || /^::ffff:/i.test(host)) return true;
  }
  return false;
}

function normalizeStoredRssUrl(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text || text.length > 1000 || /[\s\r\n\0\u0000-\u001f\u007f]/u.test(text)) {
    return null;
  }
  try {
    const u = new URL(text);
    if (!['https:', 'http:'].includes(u.protocol)) return null;
    if (u.username || u.password) return null;
    return u.href;
  } catch {
    return null;
  }
}

/**
 * 校验并返回安全的公开 RSS / Atom 订阅 URL（防止 SSRF 与凭据注入）。
 * @param {string} raw
 * @returns {string | null}
 */
export function parseRssFeedUrl(raw) {
  const url = normalizeStoredRssUrl(raw);
  if (!url || isBlockedHostnameOrIp(new URL(url).hostname)) return null;
  return url;
}

/**
 * 校验并规范化本地 Git 仓库完整绝对路径（兼容云盘软链 / Windows Junction，仅拦截设备前缀与 `..`）。
 * @param {string} raw
 * @returns {string | null}
 */
export function normalizeLocalRepoPath(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text || text.length > 500 || /[\r\n\0\u0000-\u001f\u007f]/u.test(text)) return null;
  if (/^[\\/]{2}[?.][\\/]|^[\\/]\?\?[\\/]/.test(text) || /^[A-Za-z]:(?![\\/])/.test(text)) {
    return null;
  }
  if (text.split(/[\\/]/).includes('..')) return null;
  if (!path.isAbsolute(text)) return null;
  if (process.platform === 'win32' && path.parse(text).root.length <= 1) return null;
  const resolved = path.resolve(text);
  if (resolved === path.parse(resolved).root) return null;
  return resolved;
}

/**
 * 严格校验 YYYY-MM-DD 合法公历日期，拒绝 2026-02-31 等越界日期。
 * @param {string} raw
 * @returns {string | null}
 */
export function parseDueDate(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() + 1 !== month ||
    dt.getUTCDate() !== day
  ) {
    return null;
  }
  return text;
}

function sameLocalPath(a, b) {
  const pa = path.resolve(a);
  const pb = path.resolve(b);
  return process.platform === 'win32' ? pa.toLowerCase() === pb.toLowerCase() : pa === pb;
}

function parseKeywordsInput(raw) {
  if (Array.isArray(raw)) {
    return [...new Set(raw.map((k) => String(k || '').trim()).filter(Boolean))].slice(0, 20);
  }
  if (typeof raw === 'string') {
    return [...new Set(raw.split(/[,，\n]/).map((k) => k.trim()).filter(Boolean))].slice(0, 20);
  }
  return [];
}

/**
 * 添加或更新 RSS / Atom 订阅源（首次添加自动开启 rss 采集器）。
 * @param {string} dataDir
 * @param {{ url: string, title?: string, note?: string, keywords?: string[] | string }} item
 */
export function addRssFeed(dataDir, item) {
  return withStoreLock(dataDir, () => {
    const url = parseRssFeedUrl(item?.url);
    if (!url) {
      throw new PublicError('无效的 RSS/Atom 订阅地址（仅支持无账号密码的公开 http/https URL）。');
    }
    const config = readConfig(dataDir);
    const feeds = config.collectors.rss.feeds;
    const title = typeof item?.title === 'string' ? item.title.trim().slice(0, 80) : '';
    const note = typeof item?.note === 'string' ? item.note.trim().slice(0, 160) : '';
    const keywords = parseKeywordsInput(item?.keywords);
    const idx = feeds.findIndex((f) => f.url === url);

    if (idx !== -1) {
      const nextFeeds = [...feeds];
      nextFeeds[idx] = {
        ...nextFeeds[idx],
        url,
        ...(title ? { title } : {}),
        ...(note ? { note } : {}),
        ...(item?.keywords !== undefined ? { keywords } : {}),
        enabled: true,
      };
      const saved = saveConfig(dataDir, { collectors: { rss: { enabled: true, feeds: nextFeeds } } });
      return { added: false, updated: true, item: nextFeeds[idx], feeds: saved.collectors.rss.feeds };
    }

    const entry = {
      id: `rss-${crypto.createHash('sha256').update(url).digest('hex').slice(0, 10)}`,
      type: 'rss-feed',
      url,
      title,
      note,
      keywords,
      enabled: true,
      addedAt: new Date().toISOString(),
    };
    const saved = saveConfig(dataDir, {
      collectors: { rss: { enabled: true, feeds: [...feeds, entry] } },
    });
    return { added: true, updated: false, item: entry, feeds: saved.collectors.rss.feeds };
  });
}

/**
 * 移除 RSS / Atom 订阅源（支持按 ID 或 URL 匹配）。
 * @param {string} dataDir
 * @param {string} urlOrId
 */
export function removeRssFeed(dataDir, urlOrId) {
  return withStoreLock(dataDir, () => {
    const target = typeof urlOrId === 'string' ? urlOrId.trim() : '';
    const config = readConfig(dataDir);
    const feeds = config.collectors.rss.feeds;
    if (!target) return { removed: false, feeds };
    const normalizedUrl = normalizeStoredRssUrl(target);
    const members = feeds.filter((f) => (normalizedUrl ? f.url === normalizedUrl : f.id === target));
    if (members.length > 1) throw new PublicError('多条订阅匹配，请按唯一订阅标识移除。');
    const nextFeeds = feeds.filter((f) => f !== members[0]);
    if (nextFeeds.length === feeds.length) return { removed: false, feeds };
    const saved = saveConfig(dataDir, { collectors: { rss: { feeds: nextFeeds } } });
    return { removed: true, feeds: saved.collectors.rss.feeds };
  });
}

/**
 * 添加或更新本地 Git 监控仓库（首次添加自动开启 local 采集器）。
 * @param {string} dataDir
 * @param {{ path: string, name?: string, note?: string, dirtyAfterHours?: number }} item
 */
export function addLocalRepo(dataDir, item) {
  return withStoreLock(dataDir, () => {
    const repoPath = normalizeLocalRepoPath(item?.path);
    if (!repoPath) {
      throw new PublicError('无效的本地仓库路径，请提供完整绝对路径（不能含 .. 或设备前缀）。');
    }
    const config = readConfig(dataDir);
    const repos = config.collectors.local.repos;
    const name = typeof item?.name === 'string' && item.name.trim()
      ? item.name.trim().slice(0, 80)
      : path.basename(repoPath) || repoPath;
    const note = typeof item?.note === 'string' ? item.note.trim().slice(0, 160) : '';
    const hoursRaw = Number(item?.dirtyAfterHours);
    const dirtyAfterHours = Number.isFinite(hoursRaw) ? Math.max(0, Math.min(720, Math.round(hoursRaw))) : 12;
    const idx = repos.findIndex((r) => sameLocalPath(r.path, repoPath));

    if (idx !== -1) {
      const nextRepos = [...repos];
      nextRepos[idx] = {
        ...nextRepos[idx],
        path: repoPath,
        ...(item?.name ? { name } : {}),
        ...(note ? { note } : {}),
        ...(item?.dirtyAfterHours !== undefined ? { dirtyAfterHours } : {}),
        enabled: true,
      };
      const saved = saveConfig(dataDir, { collectors: { local: { enabled: true, repos: nextRepos } } });
      return { added: false, updated: true, item: nextRepos[idx], repos: saved.collectors.local.repos };
    }

    const entry = {
      type: 'local-repo',
      path: repoPath,
      name,
      note,
      dirtyAfterHours,
      enabled: true,
      addedAt: new Date().toISOString(),
    };
    const saved = saveConfig(dataDir, {
      collectors: { local: { enabled: true, repos: [...repos, entry] } },
    });
    return { added: true, updated: false, item: entry, repos: saved.collectors.local.repos };
  });
}

/**
 * 移除本地 Git 监控仓库（支持按路径或别名匹配）。
 * @param {string} dataDir
 * @param {string} pathOrName
 */
export function removeLocalRepo(dataDir, pathOrName) {
  return withStoreLock(dataDir, () => {
    const target = typeof pathOrName === 'string' ? pathOrName.trim() : '';
    const config = readConfig(dataDir);
    const repos = config.collectors.local.repos;
    if (!target) return { removed: false, repos };
    const norm = normalizeLocalRepoPath(target);
    const members = repos.filter((r) => (norm ? sameLocalPath(r.path, norm) : r.name.toLowerCase() === target.toLowerCase()));
    if (members.length > 1) throw new PublicError('多个本地仓库使用此名称，请按完整仓库路径移除。');
    const nextRepos = repos.filter((r) => r !== members[0]);
    if (nextRepos.length === repos.length) return { removed: false, repos };
    const saved = saveConfig(dataDir, { collectors: { local: { repos: nextRepos } } });
    return { removed: true, repos: saved.collectors.local.repos };
  });
}

/**
 * 添加一条到期复查日期提醒（首次添加自动开启 local 采集器）。
 * @param {string} dataDir
 * @param {{ title: string, dueDate: string, note?: string, workspace?: string }} item
 */
export function addLocalReminder(dataDir, item) {
  return withStoreLock(dataDir, () => {
    const title = typeof item?.title === 'string' ? item.title.trim().slice(0, 120) : '';
    const dueDate = parseDueDate(item?.dueDate);
    if (!title) throw new PublicError('请填写复查提醒标题。');
    if (!dueDate) throw new PublicError('复查日期无效，请使用 YYYY-MM-DD 格式的合法公历日期。');

    const config = readConfig(dataDir);
    const reminders = config.collectors.local.reminders;
    const entry = {
      id: generateId('rem'),
      type: 'local-reminder',
      title,
      dueDate,
      note: typeof item?.note === 'string' ? item.note.trim().slice(0, 240) : '',
      workspace: typeof item?.workspace === 'string' ? item.workspace.trim().slice(0, 80) : '',
      enabled: true,
      addedAt: new Date().toISOString(),
    };
    const saved = saveConfig(dataDir, {
      collectors: { local: { enabled: true, reminders: [...reminders, entry] } },
    });
    return { added: true, item: entry, reminders: saved.collectors.local.reminders };
  });
}

/**
 * 移除到期复查日期提醒。
 * @param {string} dataDir
 * @param {string} id
 */
export function removeLocalReminder(dataDir, id) {
  return withStoreLock(dataDir, () => {
    const cleanId = typeof id === 'string' ? id.trim() : '';
    const config = readConfig(dataDir);
    const reminders = config.collectors.local.reminders;
    if (!cleanId) return { removed: false, reminders };
    const nextReminders = reminders.filter((r) => r.id !== cleanId);
    if (nextReminders.length === reminders.length) return { removed: false, reminders };
    const saved = saveConfig(dataDir, { collectors: { local: { reminders: nextReminders } } });
    return { removed: true, reminders: saved.collectors.local.reminders };
  });
}

/**
 * 添加或更新 B 站公开收藏夹 / UP 主公开合集 / 视频列表追踪源（首次添加自动开启 bilibili 采集器）。
 * @param {string} dataDir
 * @param {{
 *   target: string,
 *   kind?: 'auto'|'fav'|'season'|'series',
 *   title?: string,
 *   note?: string,
 *   autoLearn?: boolean,
 *   defaultCategory?: string,
 *   nonPluginPolicy?: string,
 *   autoPorter?: boolean,
 *   porterTargetSubdir?: string,
 * }} item
 */
export function addBilibiliSource(dataDir, item) {
  return withStoreLock(dataDir, () => {
    const parsed = parseBilibiliSourceInput(item?.target || '', item?.kind || 'auto');
    if (!parsed) {
      throw new PublicError(
        '无效的 B 站公开源格式。支持公开收藏夹链接 / media_id（或 ml123456）、UP 主合集（mid:sid）与旧版视频列表（series:mid:sid）。'
      );
    }

    const config = readConfig(dataDir);
    const sources = config.collectors.bilibili.sources;
    const labelKey =
      item?.title ||
      item?.note ||
      item?.porterTargetSubdir ||
      item?.singleSubdir ||
      item?.seriesRootSubdir ||
      item?.noteIndexFile
        ? readSecrets(dataDir).apiKey
        : '';
    const title = sanitizeBiliLabel(item?.title, labelKey).slice(0, 80);
    const note = sanitizeBiliLabel(item?.note, labelKey).slice(0, 160);
    const hasAutoLearn = typeof item?.autoLearn === 'boolean';
    const hasCategory = typeof item?.defaultCategory === 'string';
    const defaultCategory = hasCategory ? item.defaultCategory : '';
    const hasAutoPorter = typeof item?.autoPorter === 'boolean';
    const hasPorterSubdir = typeof item?.porterTargetSubdir === 'string';
    const porterTargetSubdir = hasPorterSubdir
      ? sanitizePorterTargetSubdir(item.porterTargetSubdir, labelKey, true)
      : '';
    const hasTriageMode = typeof item?.triageMode === 'string' && item.triageMode.trim() !== '';
    if (hasTriageMode && !VALID_TRIAGE_MODES.includes(item.triageMode)) {
      throw new PublicError('triageMode 仅支持 off 或 three_way。');
    }
    if (item?.triageMode === 'three_way' && parsed.kind !== 'fav') {
      throw new PublicError('三路分拣模式（three_way）仅支持 B 站收藏夹源。');
    }
    const hasSingleSubdir = typeof item?.singleSubdir === 'string';
    const singleSubdir = hasSingleSubdir
      ? sanitizePorterTargetSubdir(item.singleSubdir, labelKey, true)
      : '';
    const hasSeriesRootSubdir = typeof item?.seriesRootSubdir === 'string';
    const seriesRootSubdir = hasSeriesRootSubdir
      ? sanitizePorterTargetSubdir(item.seriesRootSubdir, labelKey, true)
      : '';
    const hasNoteIndexFile = typeof item?.noteIndexFile === 'string';
    const noteIndexFile = hasNoteIndexFile
      ? sanitizeNoteIndexFilename(item.noteIndexFile, labelKey, true)
      : '';
    const hasNonPluginPolicy = typeof item?.nonPluginPolicy === 'string' && item.nonPluginPolicy.trim() !== '';
    if (hasNonPluginPolicy && !VALID_NON_PLUGIN_POLICIES.includes(item.nonPluginPolicy)) {
      throw new PublicError('nonPluginPolicy 仅支持 skip_auto / tag_only / allow。');
    }
    const idx = sources.findIndex((s) => s.sourceKey === parsed.sourceKey);

    if (idx !== -1) {
      const nextSources = [...sources];
      nextSources[idx] = {
        ...nextSources[idx],
        ...parsed,
        ...(title ? { title } : {}),
        ...(note ? { note } : {}),
        ...(hasAutoLearn ? { autoLearn: item.autoLearn } : {}),
        ...(hasCategory ? { defaultCategory } : {}),
        ...(hasNonPluginPolicy ? { nonPluginPolicy: item.nonPluginPolicy } : {}),
        ...(hasAutoPorter ? { autoPorter: item.autoPorter } : {}),
        ...(hasPorterSubdir ? { porterTargetSubdir } : {}),
        ...(hasTriageMode ? { triageMode: item.triageMode } : {}),
        ...(hasSingleSubdir ? { singleSubdir } : {}),
        ...(hasSeriesRootSubdir ? { seriesRootSubdir } : {}),
        ...(hasNoteIndexFile ? { noteIndexFile } : {}),
        enabled: true,
      };
      const saved = saveConfig(dataDir, {
        collectors: { bilibili: { enabled: true, sources: nextSources } },
      });
      return {
        added: false,
        updated: true,
        item: saved.collectors.bilibili.sources[idx],
        sources: saved.collectors.bilibili.sources,
      };
    }

    const entry = {
      id: `bili-${crypto.createHash('sha256').update(parsed.sourceKey).digest('hex').slice(0, 10)}`,
      type: 'bilibili-source',
      kind: parsed.kind,
      targetId: parsed.targetId,
      mid: parsed.mid,
      sourceKey: parsed.sourceKey,
      canonicalUrl: parsed.canonicalUrl,
      title,
      note,
      autoLearn: hasAutoLearn ? item.autoLearn : false,
      defaultCategory,
      nonPluginPolicy: hasNonPluginPolicy ? item.nonPluginPolicy : 'skip_auto',
      autoPorter: hasAutoPorter ? item.autoPorter : false,
      porterTargetSubdir,
      triageMode: hasTriageMode ? item.triageMode : 'off',
      singleSubdir,
      seriesRootSubdir,
      noteIndexFile,
      enabled: true,
      addedAt: new Date().toISOString(),
    };
    const saved = saveConfig(dataDir, {
      collectors: { bilibili: { enabled: true, sources: [...sources, entry] } },
    });
    return {
      added: true,
      updated: false,
      item: saved.collectors.bilibili.sources.at(-1),
      sources: saved.collectors.bilibili.sources,
    };
  });
}

/**
 * 更新已订阅 B 站公开源的属性（如 autoLearn / defaultCategory / autoPorter / porterTargetSubdir / title / note / enabled）。
 * @param {string} dataDir
 * @param {string} idOrTarget
 * @param {{
 *   autoLearn?: boolean,
 *   defaultCategory?: string,
 *   nonPluginPolicy?: string,
 *   autoPorter?: boolean,
 *   porterTargetSubdir?: string,
 *   title?: string,
 *   note?: string,
 *   enabled?: boolean,
 * }} [patch]
 */
export function updateBilibiliSource(dataDir, idOrTarget, patch = {}) {
  return withStoreLock(dataDir, () => {
    const raw = typeof idOrTarget === 'string' ? idOrTarget.trim() : '';
    if (!raw) throw new PublicError('请指定要更新的 B 站公开源 ID 或链接。');
    const config = readConfig(dataDir);
    const sources = config.collectors.bilibili.sources;
    const parsed = parseBilibiliSourceInput(raw, 'auto');
    const idx = sources.findIndex((s) =>
      parsed ? s.sourceKey === parsed.sourceKey : s.id === raw || s.sourceKey === raw
    );
    if (idx === -1) throw new PublicError('未找到指定的 B 站公开追踪源。');

    const next = { ...sources[idx] };
    if (typeof patch.autoLearn === 'boolean') next.autoLearn = patch.autoLearn;
    if (typeof patch.defaultCategory === 'string') {
      next.defaultCategory = patch.defaultCategory;
    }
    if (typeof patch.autoPorter === 'boolean') next.autoPorter = patch.autoPorter;
    if (patch.nonPluginPolicy !== undefined) {
      if (!VALID_NON_PLUGIN_POLICIES.includes(patch.nonPluginPolicy)) {
        throw new PublicError('nonPluginPolicy 仅支持 skip_auto / tag_only / allow。');
      }
      next.nonPluginPolicy = patch.nonPluginPolicy;
    }
    if (patch.triageMode !== undefined) {
      if (!VALID_TRIAGE_MODES.includes(patch.triageMode)) {
        throw new PublicError('triageMode 仅支持 off 或 three_way。');
      }
      if (patch.triageMode === 'three_way' && next.kind !== 'fav') {
        throw new PublicError('三路分拣模式（three_way）仅支持 B 站收藏夹源。');
      }
      next.triageMode = patch.triageMode;
    }
    const labelKey =
      patch.title ||
      patch.note ||
      patch.porterTargetSubdir ||
      patch.singleSubdir ||
      patch.seriesRootSubdir ||
      patch.noteIndexFile
        ? readSecrets(dataDir).apiKey
        : '';
    if (typeof patch.porterTargetSubdir === 'string') {
      next.porterTargetSubdir = sanitizePorterTargetSubdir(patch.porterTargetSubdir, labelKey, true);
    }
    if (typeof patch.singleSubdir === 'string') {
      next.singleSubdir = sanitizePorterTargetSubdir(patch.singleSubdir, labelKey, true);
    }
    if (typeof patch.seriesRootSubdir === 'string') {
      next.seriesRootSubdir = sanitizePorterTargetSubdir(patch.seriesRootSubdir, labelKey, true);
    }
    if (typeof patch.noteIndexFile === 'string') {
      next.noteIndexFile = sanitizeNoteIndexFilename(patch.noteIndexFile, labelKey, true);
    }
    if (typeof patch.title === 'string') next.title = sanitizeBiliLabel(patch.title, labelKey).slice(0, 80);
    if (typeof patch.note === 'string') next.note = sanitizeBiliLabel(patch.note, labelKey).slice(0, 160);
    if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled;

    const nextSources = [...sources];
    nextSources[idx] = next;
    const saved = saveConfig(dataDir, { collectors: { bilibili: { sources: nextSources } } });
    return {
      updated: true,
      item: saved.collectors.bilibili.sources[idx],
      sources: saved.collectors.bilibili.sources,
    };
  });
}

// 卡上的旧字段允许缺省，但不能与现有归属冲突。按消息提级必须重新核验活卡。
export function candidateFromTriageMessage(msg) {
  const m = msg?.meta;
  const raw = m?.upgradeCandidate;
  if (msg?.role !== 'pulse' || msg.kind !== 'signal' || msg.source !== 'bilibili' || msg.archived ||
      m?.triageRoute !== 'series_upgrade' || m.upgradeSuppressed || !raw?.seasonId) return null;
  const candidate = cleanUpgradeCandidate(raw.candidateKey || raw.seasonId, {
    ...raw, sourceId: m.sourceId, messageId: msg.id,
  });
  if (!candidate || (m.ownerMid && String(m.ownerMid) !== candidate.mid) ||
      (m.seasonId && String(m.seasonId) !== candidate.seasonId) ||
      (m.bvid && candidate.sampleBvid && m.bvid !== candidate.sampleBvid)) return null;
  const bvid = m.bvid || candidate.sampleBvid;
  if (bvid && [msg.url, m.sourceUrl].some(url => url && url !== 'https://www.bilibili.com/video/' + bvid)) return null;
  return candidate;
}

function locateUpgradeCandidateLocked(dataDir, { seasonId = '', messageId = '' } = {}) {
  const cleanSeasonId = String(seasonId || '').trim();
  const cleanMsgId = String(messageId || '').trim();
  const state = readState(dataDir);
  const candidates = state.bilibiliUpgradeCandidates || {};

  if (!cleanMsgId && cleanSeasonId && Object.hasOwn(candidates, cleanSeasonId)) {
    return candidates[cleanSeasonId];
  }
  if (cleanMsgId) {
    const embedded = candidateFromTriageMessage(getMessageById(dataDir, cleanMsgId));
    if (!embedded) throw new PublicError('合集候选与来源卡不一致。');
    const key = embedded.candidateKey || embedded.seasonId;
    const saved = candidates[key];
    if ((cleanSeasonId && cleanSeasonId !== embedded.seasonId && cleanSeasonId !== key) ||
        Object.values(candidates).some(c => c.messageId === cleanMsgId && c !== saved) ||
        (saved?.messageId && saved.messageId !== cleanMsgId) ||
        (saved?.sourceId && saved.sourceId !== embedded.sourceId) ||
        (saved?.mid && saved.mid !== embedded.mid) ||
        (saved?.sampleBvid && embedded.sampleBvid && saved.sampleBvid !== embedded.sampleBvid)) {
      throw new PublicError('合集候选与来源卡不一致。');
    }
    return saved || embedded;
  }
  return null;
}

/**
 * 将收藏夹三路分拣发现的连载合集候选一键升级为正式 B 站合集（season）自动追更源。
 * 支持按 seasonId 或 messageId 定位，自动防重复建源，并记录是否要求回补历史全集。
 * @param {string} dataDir
 * @param {{
 *   seasonId?: string,
 *   messageId?: string,
 *   mid?: string,
 *   ownerName?: string,
 *   seasonTitle?: string,
 *   targetSubdir?: string,
 *   title?: string,
 *   note?: string,
 *   autoPorter?: boolean,
 *   backfillHistory?: boolean,
 * }} [opts]
 */
export function promoteBilibiliSeriesCandidate(dataDir, opts = {}) {
  return withStoreLock(dataDir, () => {
    const existingCand = locateUpgradeCandidateLocked(dataDir, {
      seasonId: opts.seasonId,
      messageId: opts.messageId,
    });
    const kind = existingCand?.kind === 'series' ? 'series' : 'season';
    const seasonId = String(existingCand?.seasonId || opts.seasonId || '').trim();
    const mid = String(opts.mid || existingCand?.mid || '').trim();
    if ((opts.messageId && !existingCand) || (existingCand?.mid && mid !== existingCand.mid)) {
      throw new PublicError('合集候选与来源卡或 UP 主不一致。');
    }
    const candidateKey = existingCand?.candidateKey || seasonId;
    if (!/^\d{1,20}$/.test(seasonId)) {
      throw new PublicError('未找到对应的合集提级候选，请提供有效的 seasonId 或 messageId。');
    }
    if (!/^\d{1,20}$/.test(mid)) {
      throw new PublicError('合集候选缺少有效的 UP 主 mid，无法注册合集追更源。');
    }

    const ownerName = String(opts.ownerName || existingCand?.ownerName || '').trim();
    const seasonTitle = String(opts.seasonTitle || existingCand?.seasonTitle || `合集 ${seasonId}`).trim();
    const canonicalUrl = `https://space.bilibili.com/${mid}/lists/${seasonId}?type=${kind}`;
    const apiKey = readSecrets(dataDir).apiKey;
    const rawSubdir =
      typeof opts.targetSubdir === 'string' && opts.targetSubdir.trim()
        ? opts.targetSubdir.trim()
        : existingCand?.suggestedTargetSubdir ||
          buildSeriesTargetSubdir(DEFAULT_SERIES_ROOT_SUBDIR, ownerName, seasonTitle, apiKey);
    const targetSubdir = sanitizePorterTargetSubdir(rawSubdir, apiKey, true);
    const backfillHistory = opts.backfillHistory === true;
    const nowIso = new Date().toISOString();

    const config = readConfig(dataDir);
    const existingSource = config.collectors.bilibili.sources.find(
      (s) => s.sourceKey === `${kind}:${mid}:${seasonId}`
    );

    let source;
    let alreadyExists = false;
    if (existingSource) {
      alreadyExists = true;
      source = existingSource;
    } else {
      const displayTitle =
        typeof opts.title === 'string' && opts.title.trim()
          ? opts.title.trim()
          : ownerName
            ? `${ownerName} · ${seasonTitle}`
            : seasonTitle;
      const note =
        typeof opts.note === 'string' && opts.note.trim()
          ? opts.note.trim()
          : backfillHistory
            ? '由收藏夹三路分拣一键升级（含历史回补请求）'
            : '由收藏夹三路分拣一键升级（静默追新）';
      const added = addBilibiliSource(dataDir, {
        target: canonicalUrl,
        kind,
        title: displayTitle.slice(0, 80),
        note,
        autoPorter: opts.autoPorter !== false,
        porterTargetSubdir: targetSubdir,
      });
      source = added.item;
    }

    const updatedCand = cleanUpgradeCandidate(candidateKey, {
      ...(existingCand || {}),
      seasonId,
      mid,
      ownerName,
      seasonTitle,
      suggestedTargetSubdir: targetSubdir,
      canonicalUrl,
      messageId: String(opts.messageId || existingCand?.messageId || '').trim(),
      status: 'promoted',
      promotedSourceId: source.id,
      backfillHistory,
      notifiedAt: existingCand?.notifiedAt || nowIso,
      updatedAt: nowIso,
    });

    saveState(dataDir, {
      bilibiliUpgradeCandidates: { [candidateKey]: updatedCand },
    });

    return {
      ok: true,
      upgraded: !alreadyExists,
      alreadyExists,
      backfillHistory,
      source,
      candidate: updatedCand,
    };
  });
}

/**
 * 忽略一条合集提级候选，后续同合集新收藏不再推送提级确认卡片（仍按保底策略处理单期）。
 * @param {string} dataDir
 * @param {{ seasonId?: string, messageId?: string }} [opts]
 */
export function dismissBilibiliSeriesCandidate(dataDir, opts = {}) {
  return withStoreLock(dataDir, () => {
    const existingCand = locateUpgradeCandidateLocked(dataDir, {
      seasonId: opts.seasonId,
      messageId: opts.messageId,
    });
    if (!existingCand) {
      throw new PublicError('未找到对应的合集提级候选，请提供有效的 seasonId 或 messageId。');
    }
    const nowIso = new Date().toISOString();
    const updatedCand = {
      ...existingCand,
      status: 'dismissed',
      updatedAt: nowIso,
    };
    saveState(dataDir, {
      bilibiliUpgradeCandidates: { [existingCand.candidateKey || existingCand.seasonId]: updatedCand },
    });
    return {
      ok: true,
      dismissed: true,
      candidate: updatedCand,
    };
  });
}

/**
 * 移除 B 站公开追踪源（支持按 ID、sourceKey 或链接匹配）。
 * @param {string} dataDir
 * @param {string} idOrTarget
 */
export function removeBilibiliSource(dataDir, idOrTarget) {
  return withStoreLock(dataDir, () => {
    const raw = typeof idOrTarget === 'string' ? idOrTarget.trim() : '';
    const config = readConfig(dataDir);
    const sources = config.collectors.bilibili.sources;
    if (!raw) return { removed: false, sources };
    const parsed = parseBilibiliSourceInput(raw, 'auto');
    const nextSources = sources.filter((s) =>
      parsed ? s.sourceKey !== parsed.sourceKey : s.id !== raw && s.sourceKey !== raw
    );
    if (nextSources.length === sources.length) return { removed: false, sources };
    const saved = saveConfig(dataDir, { collectors: { bilibili: { sources: nextSources } } });
    return { removed: true, sources: saved.collectors.bilibili.sources };
  });
}

/**
 * 从追踪清单移除仓库（大小写不敏感）。
 * @param {string} dataDir
 * @param {string} repoInput
 */
export function removeWatchItem(dataDir, repoInput) {
  return withStoreLock(dataDir, () => {
    // Exact comparison also lets a user remove a malformed entry from an old config.
    const slug = parseRepoSlug(repoInput) || (typeof repoInput === 'string' ? repoInput.trim() : '');
    const targetLower = slug.toLowerCase();
    if (!targetLower) return { removed: false, watchlist: readConfig(dataDir).watchlist };

    const config = readConfig(dataDir);
    const nextList = config.watchlist.filter((w) => w.repo.toLowerCase() !== targetLower);
    if (nextList.length === config.watchlist.length) {
      return { removed: false, watchlist: config.watchlist };
    }
    const saved = saveConfig(dataDir, { watchlist: nextList });
    return { removed: true, watchlist: saved.watchlist };
  });
}

/**
 * 基于核心存储文件元信息生成轻量指纹，用于前端可见态增量/无感刷新校验。
 * 不读取 secrets.json 内容，也不跟随符号链接。
 * @param {string} [dataDir]
 * @returns {string}
 */
export function getStoreRevision(dataDir = getDataDir()) {
  const files = ['messages.jsonl', 'state.json', 'config.json', 'secrets.json'];
  const parts = files.map((name) => {
    try {
      const stat = fs.lstatSync(path.join(dataDir, name), { bigint: true, throwIfNoEntry: false });
      if (!stat) return `${name}:missing`;
      if (stat.isFile()) return `${name}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
      return `${name}:invalid`;
    } catch {
      return `${name}:error`;
    }
  });
  const archiveDir = path.join(dataDir, ARCHIVE_DIRNAME);
  try {
    const archStat = fs.lstatSync(archiveDir, { bigint: true, throwIfNoEntry: false });
    if (archStat && archStat.isDirectory() && !archStat.isSymbolicLink()) {
      const names = fs.readdirSync(archiveDir).filter((n) => n.endsWith('.jsonl')).sort();
      parts.push(`archive:${archStat.mtimeNs}:${names.length}`);
      for (const name of names) {
        const st = fs.lstatSync(path.join(archiveDir, name), { bigint: true, throwIfNoEntry: false });
        if (st && st.isFile() && !st.isSymbolicLink()) {
          parts.push(`archive/${name}:${st.size}:${st.mtimeNs}`);
        }
      }
    }
  } catch {
    parts.push('archive:error');
  }
  return crypto.createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, 16);
}
