import fs from 'node:fs';
import path from 'node:path';
import {
  atomicWriteFile,
  getDataDir,
  listMessages,
  readJsonSafe,
  withStoreLock,
} from './store.mjs';

export const NOTIFY_STATE_FILENAME = 'notify-state.json';
export const MAX_NOTIFY_CONVERSATIONS = 50;

const EMPTY_NOTIFY_STATE = {
  schemaVersion: 1,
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
    return `[哈基信使] 检测到信箱又收到 ${added} 条新消息（当前共 ${total} 条未读）。请在完成用户本轮需求后，于回复末尾用引用块另起一行附上：\n> 📬 **哈基信使**：又有新的消息来啦！给你放到信箱里了！（新增 ${added} 条，共 ${total} 条未读，需要我展开看看或打开信使面板吗？）`;
  }

  return `[哈基信使] 检测到信箱中有 ${total} 条未读新消息。请在完成用户本轮需求后，于回复末尾用引用块另起一行附上：\n> 📬 **哈基信使**：有新的消息来啦！给你放到信箱里了！（当前 ${total} 条未读，需要我展开看看或打开信使面板吗？）`;
}

function normalizeNotifyState(raw) {
  if (!raw?.conversations || typeof raw.conversations !== 'object' || Array.isArray(raw.conversations)) {
    return { schemaVersion: 1, conversations: {} };
  }
  return {
    ...raw,
    schemaVersion: 1,
    conversations: { ...raw.conversations },
  };
}

function readNotifyState(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error('通知状态必须是普通文件。');
  return normalizeNotifyState(stat ? readJsonSafe(file, EMPTY_NOTIFY_STATE) : EMPTY_NOTIFY_STATE);
}

function pruneConversations(conversations) {
  const entries = Object.entries(conversations || {}).filter(
    ([id, val]) => typeof id === 'string' && id && val && typeof val === 'object'
  );
  if (entries.length <= MAX_NOTIFY_CONVERSATIONS) {
    return Object.fromEntries(entries);
  }
  entries.sort((a, b) => String(b[1]?.updatedAt || '').localeCompare(String(a[1]?.updatedAt || '')));
  return Object.fromEntries(entries.slice(0, MAX_NOTIFY_CONVERSATIONS));
}

function persistNotifyState(notifyStatePath, state) {
  const nextState = {
    ...state,
    schemaVersion: 1,
    conversations: pruneConversations(state.conversations),
  };
  atomicWriteFile(notifyStatePath, JSON.stringify(nextState, null, 2) + '\n');
}

/**
 * 在 PreInvocation 阶段评估是否需要触发主动来信轻提醒（按会话去重防刷屏，全部已读即静默）。
 * @param {string} [dataDir]
 * @param {{ conversationId?: string }} [payload]
 * @param {{ now?: Date }} [opts]
 * @returns {{ emit: boolean, unreadCount: number, newCount: number, systemMessage: string }}
 */
export function evaluatePreInvocationNotice(dataDir = getDataDir(), payload = {}, opts = {}) {
  const convId = String(payload?.conversationId || '').trim();
  if (!convId) {
    return { emit: false, unreadCount: 0, newCount: 0, systemMessage: '' };
  }

  const { messages: unreadMessages, counts } = listMessages(dataDir, { filter: 'unread' });
  const unreadCount = Number(counts?.unread) || 0;
  const unreadIds = unreadMessages.map((m) => m.id).filter(Boolean);
  const notifyStatePath = path.join(dataDir, NOTIFY_STATE_FILENAME);
  const nowIso = (opts.now ? new Date(opts.now) : new Date()).toISOString();

  let currentSnapshot;
  try {
    currentSnapshot = readNotifyState(notifyStatePath);
  } catch {
    return { emit: false, unreadCount, newCount: 0, systemMessage: '' };
  }
  const prevEntry = currentSnapshot.conversations[convId];

  if (unreadCount === 0) {
    if (!prevEntry && !currentSnapshot.latestUnread?.count) {
      return { emit: false, unreadCount: 0, newCount: 0, systemMessage: '' };
    }
    try {
      withStoreLock(dataDir, () => {
        const latest = readNotifyState(notifyStatePath);
        delete latest.conversations[convId];
        latest.latestUnread = { count: 0, updatedAt: nowIso };
        persistNotifyState(notifyStatePath, latest);
      });
    } catch {
      // 锁忙或写盘抖动不影响本次静默返回
    }
    return { emit: false, unreadCount: 0, newCount: 0, systemMessage: '' };
  }

  const prevSet = new Set(Array.isArray(prevEntry?.notifiedIds) ? prevEntry.notifiedIds : []);
  const newUnreadIds = unreadIds.filter((id) => !prevSet.has(id));
  if (newUnreadIds.length === 0) {
    return { emit: false, unreadCount, newCount: 0, systemMessage: '' };
  }

  try {
    return withStoreLock(dataDir, () => {
      const latest = readNotifyState(notifyStatePath);
      const latestEntry = latest.conversations[convId];
      const latestSet = new Set(Array.isArray(latestEntry?.notifiedIds) ? latestEntry.notifiedIds : []);
      const freshIds = unreadIds.filter((id) => !latestSet.has(id));
      if (freshIds.length === 0) {
        return { emit: false, unreadCount, newCount: 0, systemMessage: '' };
      }

      latest.conversations[convId] = {
        notifiedIds: unreadIds.slice(-200),
        updatedAt: nowIso,
      };
      latest.latestUnread = {
        count: unreadCount,
        updatedAt: nowIso,
      };
      persistNotifyState(notifyStatePath, latest);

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
