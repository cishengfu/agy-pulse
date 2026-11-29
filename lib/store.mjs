import crypto from 'node:crypto';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chatCredentialOrigin, validateChatSettings } from './chat-settings.mjs';
import { PublicError, redactPulseData } from './redact.mjs';

export const MAX_SEEN_KEYS = 2000;

export const DEFAULT_CONFIG = {
  version: 1,
  pollIntervalMinutes: 60,
  autoPollEnabled: true,
  watchlist: [],
  github: {
    enabled: true,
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
    gmail: { enabled: false },
    rss: { enabled: false },
    local: { enabled: false },
  },
  ui: {
    contentWidthPercent: 100,
    leftMarginPx: 0,
    rightMarginPx: 0,
  },
};

export const DEFAULT_STATE = {
  initialized: false,
  githubUser: '',
  lastPollAt: '',
  lastPollError: '',
  lastPollSummary: '',
  seenKeys: {},
  repoLatestRelease: {},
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

function hasNewPidOwner(ticket) {
  if (ticket.pid === process.pid) return false;
  const windows = process.platform === 'win32';
  const cmd = windows
    ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : '/bin/ps';
  // pid is parsed from decimal digits, never from a command or an option.
  const args = windows
    ? ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
       `([DateTimeOffset](Get-Process -Id ${ticket.pid} -ErrorAction Stop).StartTime).ToUnixTimeMilliseconds()`]
    : ['-p', String(ticket.pid), '-o', 'lstart='];
  try {
    const result = childProcess.spawnSync(cmd, args, {
      stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8', timeout: 1000,
      windowsHide: true, maxBuffer: 2048,
      env: windows ? process.env : { ...process.env, TZ: 'UTC0', LC_ALL: 'C' },
    });
    if (result.error || result.status !== 0) return false;
    const stamp = result.stdout.trim();
    const birth = windows && /^\d+$/.test(stamp) ? Number(stamp) : windows ? NaN : Date.parse(stamp + ' GMT');
    // The OS created the original process BEFORE Node initialized timeOrigin.
    // A demonstrably later OS birth means another program now owns its PID.
    return birth > ticket.started + (windows ? 1 : 1000);
  } catch {
    return false;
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
        if (!hasNewPidOwner(prior)) throw new PublicError('数据文件正忙，请稍后重试。');
        fs.rmSync(path.join(lockDir, prior.name), { force: true });
        continue;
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
  if (name !== 'secrets.json' && !isWriting(dataDir)) return readJsonSafe(filePath, fallback);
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
function normalizeConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const interval = Number(src.pollIntervalMinutes);
  const pollIntervalMinutes = Number.isFinite(interval) ? Math.max(5, Math.min(1440, Math.round(interval))) : 60;
  const lookback = Number(src.github?.myIssueLookbackDays);
  const myIssueLookbackDays = Number.isFinite(lookback) ? Math.max(1, Math.min(365, Math.round(lookback))) : 90;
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

  return {
    version: 1,
    pollIntervalMinutes,
    autoPollEnabled: src.autoPollEnabled !== false,
    watchlist,
    github: {
      enabled: src.github?.enabled !== false,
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
      gmail: { enabled: Boolean(src.collectors?.gmail?.enabled) },
      rss: { enabled: Boolean(src.collectors?.rss?.enabled) },
      local: { enabled: Boolean(src.collectors?.local?.enabled) },
    },
    ui: {
      contentWidthPercent,
      leftMarginPx,
      rightMarginPx,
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
    if (Array.isArray(patch?.watchlist)) {
      const previous = new Set(current.watchlist.map((item) => item.repo));
      for (const item of patch.watchlist) {
        if (!parseRepoSlug(item?.repo) && !previous.has(item?.repo)) throw new PublicError('无效的 GitHub 仓库格式。');
      }
    }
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
        ...current.collectors,
        ...(patch?.collectors || {}),
      },
      ui: {
        ...current.ui,
        ...(patch?.ui || {}),
      },
      watchlist: Array.isArray(patch?.watchlist) ? patch.watchlist : current.watchlist,
    });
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

/**
 * 读取巡检水位状态 state.json。
 * @param {string} [dataDir]
 */
export function readState(dataDir = getDataDir()) {
  ensureStore(dataDir);
  const raw = readStoreJson(dataDir, 'state.json', DEFAULT_STATE);
  return {
    initialized: Boolean(raw.initialized),
    githubUser: typeof raw.githubUser === 'string' ? raw.githubUser : '',
    lastPollAt: typeof raw.lastPollAt === 'string' ? raw.lastPollAt : '',
    lastPollError: typeof raw.lastPollError === 'string' ? raw.lastPollError : '',
    lastPollSummary: typeof raw.lastPollSummary === 'string' ? raw.lastPollSummary : '',
    seenKeys: pruneSeenKeys(raw.seenKeys),
    repoLatestRelease:
      raw.repoLatestRelease && typeof raw.repoLatestRelease === 'object' && !Array.isArray(raw.repoLatestRelease)
        ? raw.repoLatestRelease
        : {},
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
    const merged = {
      ...first,
      ...last,
      seenKeys: pruneSeenKeys({ ...first?.seenKeys, ...last?.seenKeys }),
      repoLatestRelease: {
        ...first?.repoLatestRelease,
        ...last?.repoLatestRelease,
      },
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
 * @returns {Array<object>}
 */
function readAllMessages(dataDir) {
  ensureStore(dataDir);
  const file = path.join(dataDir, 'messages.jsonl');
  const raw = isWriting(dataDir)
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

/**
 * 重写 messages.jsonl。
 * @param {string} dataDir
 * @param {Array<object>} messages
 */
function writeAllMessages(dataDir, messages) {
  const body = messages.map((m) => JSON.stringify(m)).join('\n');
  atomicWriteFile(path.join(dataDir, 'messages.jsonl'), body ? `${body}\n` : '');
}

/**
 * 查询消息时间线并返回统计计数。
 * unread 严格统计未归档且 read === false 的 signal 消息。
 * @param {string} [dataDir]
 * @param {{ filter?: string, query?: string, includeArchived?: boolean, limit?: number }} [opts]
 */
export function listMessages(dataDir = getDataDir(), opts = {}) {
  const all = readAllMessages(dataDir);
  const counts = {
    total: all.filter((m) => !m.archived).length,
    unread: all.filter((m) => !m.archived && m.kind === 'signal' && !m.read).length,
    signals: all.filter((m) => !m.archived && m.kind === 'signal').length,
    pinned: all.filter((m) => !m.archived && m.pinned).length,
    archived: all.filter((m) => m.archived).length,
  };

  const filter = typeof opts.filter === 'string' ? opts.filter.trim().toLowerCase() : 'all';
  const includeArchived = Boolean(opts.includeArchived) || filter === 'archived';
  const query = typeof opts.query === 'string' ? opts.query.trim().toLowerCase() : '';
  const tokens = query ? query.split(/\s+/).filter(Boolean) : [];

  let filtered = all.filter((m) => {
    if (!includeArchived && m.archived) return false;
    if (filter === 'unread' && (m.archived || m.kind !== 'signal' || m.read)) return false;
    if (filter === 'signal' || filter === 'signals') {
      if (m.archived || m.kind !== 'signal') return false;
    }
    if (filter === 'pinned' && (m.archived || !m.pinned)) return false;
    if (filter === 'archived' && !m.archived) return false;

    if (tokens.length > 0) {
      const hay = [m.title, m.body, m.source, m.url, m.meta?.repo, m.meta?.tag]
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
    writeAllMessages(dataDir, all);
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
        trackReleases,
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
