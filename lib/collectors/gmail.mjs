import crypto from 'node:crypto';
import { PublicError } from '../redact.mjs';
import { appendMessage, readConfig, readState, saveState, withStoreLock } from '../store.mjs';

const VALID_CATEGORIES = new Set(['security', 'billing', 'github', 'important', 'other']);
const CATEGORY_LABELS = {
  security: '账号安全',
  billing: '重要账单',
  github: 'GitHub 通知',
  important: '重要邮件',
  other: '邮件提醒',
};

/**
 * 仅放行干净的 Gmail 网页链接，剥离异常外链防钓鱼注入。
 * @param {string} raw
 * @returns {string}
 */
export function parseGmailLink(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  try {
    const u = new URL(raw.trim());
    if (u.protocol === 'https:' && u.hostname.toLowerCase() === 'mail.google.com' && !u.username && !u.password) {
      return u.href;
    }
  } catch {
    // 非法 URL 忽略
  }
  return '';
}

function cleanField(raw, maxLen) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\r\n\0]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

/**
 * 构造 Gmail 受控入箱信号卡片。
 * @param {object} item
 * @param {Date} [now]
 */
export function buildGmailSignal(item, now = new Date()) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    throw new PublicError('Gmail 投递条目格式无效。');
  }
  const subject = cleanField(item.subject, 200);
  if (!subject) {
    throw new PublicError('每条 Gmail 投递必须包含非空主题（subject）。');
  }

  const account = cleanField(item.account, 120);
  const from = cleanField(item.from, 120);
  const summary = typeof item.summary === 'string' ? item.summary.trim().slice(0, 800) : '';
  const messageId = cleanField(item.messageId, 160);
  const rawCategory = typeof item.category === 'string' ? item.category.trim().toLowerCase() : 'important';
  const category = VALID_CATEGORIES.has(rawCategory) ? rawCategory : 'important';
  const tsMs = typeof item.receivedAt === 'string' ? Date.parse(item.receivedAt) : Number.NaN;
  const ts = Number.isFinite(tsMs) ? new Date(tsMs).toISOString() : now.toISOString();
  const url = parseGmailLink(item.url);

  const acctHash = crypto.createHash('sha256').update(account.toLowerCase() || 'default').digest('hex').slice(0, 10);
  const idSeed = messageId || `${from.toLowerCase()}|${subject}|${ts.slice(0, 10)}`;
  const itemHash = crypto.createHash('sha256').update(idSeed).digest('hex').slice(0, 16);
  const dedupeKey = `gmail:${acctHash}:${itemHash}`;

  const catLabel = CATEGORY_LABELS[category] || '邮件提醒';
  const shortSummary = summary.replace(/\s+/g, ' ').trim();
  const clipped = shortSummary.length > 56 ? `${shortSummary.slice(0, 55).trimEnd()}…` : shortSummary;
  const brief = `${from ? `来自 **${from}** 的` : ''}${catLabel}「${subject}」${clipped ? `：${clipped}` : '。'}`;

  const bodyLines = [
    account ? `收件账号：${account}` : '',
    from ? `发件人：${from}` : '',
    `分类：${catLabel}（${ts.slice(0, 10)}）`,
    summary ? `\n${summary}` : '',
    '\n来源：官方 gmail 插件只读筛选后受控入箱（未保存本机邮箱密码）。',
  ].filter(Boolean);

  return {
    role: 'pulse',
    kind: 'signal',
    source: 'gmail',
    dedupeKey,
    ts,
    title: `【${catLabel}】${subject}`,
    body: bodyLines.join('\n'),
    url,
    meta: {
      account,
      from,
      gmailCategory: category,
      gmailMessageId: messageId,
      priorityRank: category === 'security' ? 1 : 2,
      brief,
    },
    read: false,
    archived: false,
    pinned: false,
  };
}

/**
 * 将主会话/定时任务通过官方 gmail 插件筛选后的邮件安全投递至哈基信使时间线。
 * @param {string} dataDir
 * @param {Array<object>} items
 * @param {{ now?: Date }} [opts]
 */
export function ingestGmailSignals(dataDir, items, opts = {}) {
  if (!Array.isArray(items) || items.length === 0 || items.length > 20) {
    throw new PublicError('每次受控入箱需传入 1 至 20 条邮件摘要。');
  }
  const now = opts.now instanceof Date ? opts.now : new Date();
  const nowIso = now.toISOString();

  return withStoreLock(dataDir, () => {
    const config = readConfig(dataDir);
    if (config.collectors?.gmail?.enabled === false) {
      throw new PublicError('Gmail 受控入箱当前已关闭，请先在哈基信使「追踪清单」中开启。');
    }

    const candidates = items.map((item) => buildGmailSignal(item, now));
    const insertedMessages = [];
    const seenKeysPatch = {};
    let skippedCount = 0;

    for (const sig of candidates) {
      seenKeysPatch[sig.dedupeKey] = nowIso;
      const appended = appendMessage(dataDir, sig);
      if (appended.inserted) {
        insertedMessages.push(appended.message);
      } else {
        skippedCount++;
      }
    }

    const currentState = readState(dataDir);
    saveState(dataDir, {
      ...currentState,
      seenKeys: { ...currentState.seenKeys, ...seenKeysPatch },
    });

    return {
      ok: true,
      insertedCount: insertedMessages.length,
      skippedCount,
      insertedMessages,
    };
  });
}
