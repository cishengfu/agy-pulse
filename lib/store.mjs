import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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
  const override = process.env.AGY_PULSE_HOME?.trim();
  return override ? path.resolve(override) : path.join(os.homedir(), '.agy-pulse');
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
  try {
    const writeOpts = { encoding: 'utf8' };
    if (typeof opts.mode === 'number') {
      writeOpts.mode = opts.mode;
    }
    fs.writeFileSync(tmpPath, content, writeOpts);
    fs.renameSync(tmpPath, filePath);
    if (typeof opts.mode === 'number') {
      try {
        fs.chmodSync(filePath, opts.mode);
      } catch {
        // Windows 等平台忽略 chmod 不支持的情况
      }
    }
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // 忽略清理失败
    }
    throw err;
  }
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
  const rows = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        rows.push(parsed);
      }
    } catch {
      // 跳过损坏行
    }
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
  fs.mkdirSync(dataDir, { recursive: true });

  const configPath = path.join(dataDir, 'config.json');
  if (!fs.existsSync(configPath)) {
    atomicWriteFile(configPath, JSON.stringify(DEFAULT_CONFIG, null, 2) + '\n');
  }

  const statePath = path.join(dataDir, 'state.json');
  if (!fs.existsSync(statePath)) {
    atomicWriteFile(statePath, JSON.stringify(DEFAULT_STATE, null, 2) + '\n');
  }

  const messagesPath = path.join(dataDir, 'messages.jsonl');
  if (!fs.existsSync(messagesPath)) {
    atomicWriteFile(messagesPath, '');
  }
}

/**
 * 读取并规范化 config.json。
 * @param {string} [dataDir]
 */
export function readConfig(dataDir = getDataDir()) {
  ensureStore(dataDir);
  const raw = readJsonSafe(path.join(dataDir, 'config.json'), DEFAULT_CONFIG);
  return normalizeConfig(raw);
}

/**
 * 局部更新并保存 config.json。
 * @param {string} dataDir
 * @param {object} patch
 */
export function saveConfig(dataDir, patch) {
  const current = readConfig(dataDir);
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
  atomicWriteFile(path.join(dataDir, 'config.json'), JSON.stringify(next, null, 2) + '\n');
  return next;
}

/**
 * 读取独立密钥文件 secrets.json。
 * @param {string} [dataDir]
 * @returns {{ apiKey: string }}
 */
export function readSecrets(dataDir = getDataDir()) {
  const secretsPath = path.join(dataDir, 'secrets.json');
  const raw = readJsonSafe(secretsPath, { apiKey: '' });
  return {
    apiKey: typeof raw.apiKey === 'string' ? raw.apiKey.trim() : '',
  };
}

/**
 * 保存独立密钥文件 secrets.json（0o600 权限，绝不进主配置）。
 * @param {string} dataDir
 * @param {{ apiKey?: string }} payload
 */
export function saveSecrets(dataDir, payload = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const current = readSecrets(dataDir);
  const nextKey = typeof payload.apiKey === 'string' ? payload.apiKey.trim() : current.apiKey;
  const next = { apiKey: nextKey };
  atomicWriteFile(path.join(dataDir, 'secrets.json'), JSON.stringify(next, null, 2) + '\n', {
    mode: 0o600,
  });
  return { hasApiKey: Boolean(nextKey), apiKeyHint: maskApiKey(nextKey) };
}

/**
 * 将 API Key 脱敏为掩码提示，空串返回空串。
 * @param {string} key
 * @returns {string}
 */
export function maskApiKey(key) {
  const clean = typeof key === 'string' ? key.trim() : '';
  if (!clean) return '';
  if (clean.length <= 4) return '****';
  return `****${clean.slice(-4)}`;
}

/**
 * 获取对外暴露的脱敏配置（绝对不含明文 apiKey）。
 * @param {string} [dataDir]
 */
export function getPublicConfig(dataDir = getDataDir()) {
  const config = readConfig(dataDir);
  const { apiKey } = readSecrets(dataDir);
  return {
    ...config,
    chat: {
      ...config.chat,
      hasApiKey: Boolean(apiKey),
      apiKeyHint: maskApiKey(apiKey),
    },
  };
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
  const raw = readJsonSafe(path.join(dataDir, 'state.json'), DEFAULT_STATE);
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
  const current = readState(dataDir);
  const merged = {
    ...current,
    ...(nextState || {}),
    seenKeys: pruneSeenKeys(nextState?.seenKeys ?? current.seenKeys),
    repoLatestRelease: {
      ...current.repoLatestRelease,
      ...(nextState?.repoLatestRelease || {}),
    },
  };
  atomicWriteFile(path.join(dataDir, 'state.json'), JSON.stringify(merged, null, 2) + '\n');
  return merged;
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
  const raw = readJsonlSafe(path.join(dataDir, 'messages.jsonl'));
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
  const msg = normalizeMessage(rawMsg);
  const all = readAllMessages(dataDir);

  if (msg.dedupeKey) {
    const existing = all.find((item) => item.dedupeKey && item.dedupeKey === msg.dedupeKey);
    if (existing) {
      return { inserted: false, message: existing };
    }
  }

  all.push(msg);
  writeAllMessages(dataDir, all);
  return { inserted: true, message: msg };
}

/**
 * 更新单条消息属性（read / archived / pinned 等）。
 * @param {string} dataDir
 * @param {string} id
 * @param {object} patch
 * @returns {object | null}
 */
export function updateMessage(dataDir, id, patch = {}) {
  const cleanId = typeof id === 'string' ? id.trim() : '';
  if (!cleanId) return null;
  const all = readAllMessages(dataDir);
  const idx = all.findIndex((m) => m.id === cleanId);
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
}

/**
 * 批量标记指定消息为已读。
 * @param {string} dataDir
 * @param {string[]} ids
 * @returns {number}
 */
export function markMessagesRead(dataDir, ids = []) {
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
}

/**
 * 将所有未归档未读信号标记为已读。
 * @param {string} dataDir
 * @returns {number}
 */
export function markAllRead(dataDir) {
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
}

/**
 * 删除单条消息。
 * @param {string} dataDir
 * @param {string} id
 * @returns {boolean}
 */
export function deleteMessage(dataDir, id) {
  const cleanId = typeof id === 'string' ? id.trim() : '';
  if (!cleanId) return false;
  const all = readAllMessages(dataDir);
  const next = all.filter((m) => m.id !== cleanId);
  if (next.length === all.length) return false;
  writeAllMessages(dataDir, next);
  return true;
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
  const slug = parseRepoSlug(item?.repo);
  if (!slug) {
    throw new Error(`无效的 GitHub 仓库格式：${item?.repo || ''}（请提供 owner/repo 或 https://github.com/owner/repo）`);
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
}

/**
 * 从追踪清单移除仓库（大小写不敏感）。
 * @param {string} dataDir
 * @param {string} repoInput
 */
export function removeWatchItem(dataDir, repoInput) {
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
}
