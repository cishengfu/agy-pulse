import fs from 'node:fs';
import path from 'node:path';
import {
  atomicWriteFile,
  getDataDir,
  readJsonSafe,
  readUnreadSummary,
  withStoreLock,
} from './store.mjs';

export const NOTIFY_STATE_FILENAME = 'notify-state.json';
export const MAX_NOTIFY_CONVERSATIONS = 50;
export const NOTIFY_CONVERSATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_NOTIFIED_IDS = 200;

const EMPTY_NOTIFY_STATE = {
  schemaVersion: 1,
  globalNotifiedIds: [],
  conversations: {},
};

/**
 * 构建 PreInvocation 阶段注入给助手的轻量报信指令（仅含计数，绝不引入远端标题或正文）。
 * @param {{ unreadCount: number, newCount: number }} info
 * @returns {string}
 */
export function buildPreInvocationMessage({ unreadCount, newCount }) {
  const total = Math.max(0, Number(unreadCount) || 0);
  const added = Math.max(0, Number(newCount) || 0);
  if (total <= 0) return '';

  if (added > 0 && added < total) {
    return `[哈基信使｜仅限本轮一次性提醒] 检测到信箱又收到 ${added} 条新消息（当前共 ${total} 条未读）。请仅在紧邻本次注入的这一轮最终回复末尾附一次以下引用块（严禁在后续新轮次或未再次收到本提醒时重复复读；若末尾同时存在其他插件引用块，各引用块之间必须留一个空行独立成块）：\n> 📬 **哈基信使**：又有新的消息来啦！给你放到信箱里了！（新增 ${added} 条，共 ${total} 条未读，需要我展开看看或打开信使面板吗？）`;
  }

  return `[哈基信使｜仅限本轮一次性提醒] 检测到信箱中有 ${total} 条未读新消息。请仅在紧邻本次注入的这一轮最终回复末尾附一次以下引用块（严禁在后续新轮次或未再次收到本提醒时重复复读；若末尾同时存在其他插件引用块，各引用块之间必须留一个空行独立成块）：\n> 📬 **哈基信使**：有新的消息来啦！给你放到信箱里了！（当前 ${total} 条未读，需要我展开看看或打开信使面板吗？）`;
}

/**
 * 构建未读消息已清零后的静默撤单指令，阻断同会话跨轮复读旧系统注入。
 * @returns {string}
 */
export function buildClearedNotice() {
  return '[哈基信使｜状态撤单] 信箱未读消息已全部处理清零，此前本会话中的哈基信使报信指令已作废。本轮及后续回复严禁再附「哈基信使」报信引用块，也无需向用户提及本撤单。';
}

function dedupeIds(ids, limit = MAX_NOTIFIED_IDS) {
  if (!Array.isArray(ids)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of ids) {
    if (typeof raw !== 'string') continue;
    const id = raw.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out.length > limit ? out.slice(-limit) : out;
}

function hasActiveNotice(entry) {
  return Boolean(
    entry &&
      (entry.activeNotice === true || (Array.isArray(entry.notifiedIds) && entry.notifiedIds.length > 0))
  );
}

function normalizeLatestUnread(rawLatest) {
  if (!rawLatest || typeof rawLatest !== 'object' || Array.isArray(rawLatest)) {
    return undefined;
  }
  const count = Math.max(0, Number(rawLatest.count) || 0);
  const updatedAt = typeof rawLatest.updatedAt === 'string' ? rawLatest.updatedAt : '';
  return { count, updatedAt };
}

function normalizeConversations(rawConversations) {
  if (!rawConversations || typeof rawConversations !== 'object' || Array.isArray(rawConversations)) {
    return {};
  }
  const normalized = {};
  for (const [id, val] of Object.entries(rawConversations)) {
    if (typeof id !== 'string' || !id || !val || typeof val !== 'object' || Array.isArray(val)) continue;
    const notifiedIds = dedupeIds(val.notifiedIds);
    const activeNotice = val.activeNotice === true || (val.activeNotice === undefined && notifiedIds.length > 0);
    normalized[id] = {
      notifiedIds,
      activeNotice,
      updatedAt: typeof val.updatedAt === 'string' ? val.updatedAt : '',
    };
  }
  return normalized;
}

function normalizeNotifyState(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { schemaVersion: 1, globalNotifiedIds: [], conversations: {} };
  }
  const conversations = normalizeConversations(raw.conversations);
  let globalNotifiedIds;
  if (Array.isArray(raw.globalNotifiedIds)) {
    globalNotifiedIds = dedupeIds(raw.globalNotifiedIds);
  } else {
    const legacy = [];
    for (const entry of Object.values(conversations)) {
      legacy.push(...entry.notifiedIds);
    }
    globalNotifiedIds = dedupeIds(legacy);
  }
  const latestUnread = normalizeLatestUnread(raw.latestUnread);
  return {
    schemaVersion: 1,
    globalNotifiedIds,
    conversations,
    ...(latestUnread ? { latestUnread } : {}),
  };
}

function readNotifyState(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error('通知状态必须是普通文件。');
  return normalizeNotifyState(stat ? readJsonSafe(file, EMPTY_NOTIFY_STATE) : EMPTY_NOTIFY_STATE);
}

function isConversationExpired(entry, nowMs, ttlMs = NOTIFY_CONVERSATION_TTL_MS) {
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) return false;
  const ts = Date.parse(entry?.updatedAt || '');
  if (!Number.isFinite(ts)) return true;
  return nowMs - ts > ttlMs;
}

function hasExpiredConversations(conversations, nowMs, ttlMs = NOTIFY_CONVERSATION_TTL_MS) {
  for (const val of Object.values(conversations || {})) {
    if (isConversationExpired(val, nowMs, ttlMs)) return true;
  }
  return false;
}

function pruneConversations(conversations, nowMs = Date.now(), ttlMs = NOTIFY_CONVERSATION_TTL_MS) {
  const entries = Object.entries(conversations || {}).filter(
    ([id, val]) =>
      typeof id === 'string' &&
      id &&
      val &&
      typeof val === 'object' &&
      !isConversationExpired(val, nowMs, ttlMs)
  );
  if (entries.length <= MAX_NOTIFY_CONVERSATIONS) {
    return Object.fromEntries(entries);
  }
  entries.sort((a, b) => String(b[1]?.updatedAt || '').localeCompare(String(a[1]?.updatedAt || '')));
  return Object.fromEntries(entries.slice(0, MAX_NOTIFY_CONVERSATIONS));
}

function persistNotifyState(notifyStatePath, state, nowMs = Date.now(), ttlMs = NOTIFY_CONVERSATION_TTL_MS) {
  const normalized = normalizeNotifyState(state);
  const nextState = {
    schemaVersion: 1,
    globalNotifiedIds: dedupeIds(normalized.globalNotifiedIds),
    conversations: pruneConversations(normalized.conversations, nowMs, ttlMs),
    ...(normalized.latestUnread ? { latestUnread: normalized.latestUnread } : {}),
  };
  atomicWriteFile(notifyStatePath, JSON.stringify(nextState, null, 2) + '\n');
  return nextState;
}

/**
 * 清理 notify-state.json 中超期滞留的僵尸会话（或在未读清零时按需清空全部历史滞留会话）。
 * @param {string} [dataDir]
 * @param {{ now?: Date | number, maxAgeMs?: number, clearAllWhenNoUnread?: boolean }} [opts]
 * @returns {{ removedCount: number, remainingCount: number, skipped?: boolean }}
 */
export function pruneNotifyState(dataDir = getDataDir(), opts = {}) {
  const notifyStatePath = path.join(dataDir, NOTIFY_STATE_FILENAME);
  const stat = fs.lstatSync(notifyStatePath, { throwIfNoEntry: false });
  if (!stat) return { removedCount: 0, remainingCount: 0, skipped: true };
  if (!stat.isFile()) throw new Error('通知状态必须是普通文件。');

  const nowDate = opts.now ? new Date(opts.now) : new Date();
  const nowMs = nowDate.getTime();
  const nowIso = nowDate.toISOString();
  const ttlMs = opts.maxAgeMs !== undefined ? Number(opts.maxAgeMs) : NOTIFY_CONVERSATION_TTL_MS;

  return withStoreLock(dataDir, () => {
    const current = readNotifyState(notifyStatePath);
    const beforeCount = Object.keys(current.conversations).length;
    const { unreadCount } = readUnreadSummary(dataDir);

    if (opts.clearAllWhenNoUnread && unreadCount === 0) {
      if (
        beforeCount === 0 &&
        current.globalNotifiedIds.length === 0 &&
        !current.latestUnread?.count
      ) {
        return { removedCount: 0, remainingCount: 0 };
      }
      const next = persistNotifyState(
        notifyStatePath,
        {
          schemaVersion: 1,
          globalNotifiedIds: [],
          conversations: {},
          latestUnread: { count: 0, updatedAt: nowIso },
        },
        nowMs,
        ttlMs
      );
      return {
        removedCount: beforeCount,
        remainingCount: Object.keys(next.conversations).length,
      };
    }

    const pruned = pruneConversations(current.conversations, nowMs, ttlMs);
    const remainingCount = Object.keys(pruned).length;
    const removedCount = Math.max(0, beforeCount - remainingCount);
    if (removedCount === 0) {
      return { removedCount: 0, remainingCount };
    }
    persistNotifyState(
      notifyStatePath,
      {
        ...current,
        conversations: pruned,
      },
      nowMs,
      ttlMs
    );
    return { removedCount, remainingCount };
  });
}

/**
 * 在 PreInvocation 阶段评估是否需要触发主动来信轻提醒（全局未读去重防跨窗刷屏，全部已读后对曾提醒过的会话发一次静默撤单）。
 * @param {string} [dataDir]
 * @param {{ conversationId?: string }} [payload]
 * @param {{ now?: Date, conversationTtlMs?: number }} [opts]
 * @returns {{ emit: boolean, unreadCount: number, newCount: number, systemMessage: string }}
 */
export function evaluatePreInvocationNotice(dataDir = getDataDir(), payload = {}, opts = {}) {
  const convId = String(payload?.conversationId || '').trim();
  if (!convId) {
    return { emit: false, unreadCount: 0, newCount: 0, systemMessage: '' };
  }

  const { unreadCount, unreadIds } = readUnreadSummary(dataDir);
  const notifyStatePath = path.join(dataDir, NOTIFY_STATE_FILENAME);
  const nowDate = opts.now ? new Date(opts.now) : new Date();
  const nowMs = nowDate.getTime();
  const nowIso = nowDate.toISOString();
  const ttlMs = opts.conversationTtlMs !== undefined ? Number(opts.conversationTtlMs) : NOTIFY_CONVERSATION_TTL_MS;

  let currentSnapshot;
  try {
    currentSnapshot = readNotifyState(notifyStatePath);
  } catch {
    return { emit: false, unreadCount, newCount: 0, systemMessage: '' };
  }
  const prevEntry = currentSnapshot.conversations[convId];

  if (unreadCount === 0) {
    const expiredExists = hasExpiredConversations(currentSnapshot.conversations, nowMs, ttlMs);
    if (
      !hasActiveNotice(prevEntry) &&
      !currentSnapshot.latestUnread?.count &&
      currentSnapshot.globalNotifiedIds.length === 0 &&
      !expiredExists
    ) {
      return { emit: false, unreadCount: 0, newCount: 0, systemMessage: '' };
    }
    let hadActive = false;
    try {
      withStoreLock(dataDir, () => {
        const latest = readNotifyState(notifyStatePath);
        hadActive = hasActiveNotice(latest.conversations[convId]);
        delete latest.conversations[convId];
        latest.globalNotifiedIds = [];
        latest.latestUnread = { count: 0, updatedAt: nowIso };
        persistNotifyState(notifyStatePath, latest, nowMs, ttlMs);
      });
    } catch {
      // 锁忙或写盘抖动不影响本次静默返回
      return { emit: false, unreadCount: 0, newCount: 0, systemMessage: '' };
    }
    if (hadActive) {
      return { emit: true, unreadCount: 0, newCount: 0, systemMessage: buildClearedNotice() };
    }
    return { emit: false, unreadCount: 0, newCount: 0, systemMessage: '' };
  }

  const globalSet = new Set(currentSnapshot.globalNotifiedIds);
  const newUnreadIds = unreadIds.filter((id) => !globalSet.has(id));
  if (newUnreadIds.length === 0) {
    return { emit: false, unreadCount, newCount: 0, systemMessage: '' };
  }

  try {
    return withStoreLock(dataDir, () => {
      const latest = readNotifyState(notifyStatePath);
      const latestSet = new Set(latest.globalNotifiedIds);
      const freshIds = unreadIds.filter((id) => !latestSet.has(id));
      if (freshIds.length === 0) {
        return { emit: false, unreadCount, newCount: 0, systemMessage: '' };
      }

      const cappedUnread = unreadIds.slice(-MAX_NOTIFIED_IDS);
      latest.globalNotifiedIds = cappedUnread;
      latest.conversations[convId] = {
        notifiedIds: cappedUnread,
        activeNotice: true,
        updatedAt: nowIso,
      };
      latest.latestUnread = {
        count: unreadCount,
        updatedAt: nowIso,
      };
      persistNotifyState(notifyStatePath, latest, nowMs, ttlMs);

      return {
        emit: true,
        unreadCount,
        newCount: freshIds.length,
        systemMessage: buildPreInvocationMessage({ unreadCount, newCount: freshIds.length }),
      };
    });
  } catch {
    return { emit: false, unreadCount, newCount: 0, systemMessage: '' };
  }
}
