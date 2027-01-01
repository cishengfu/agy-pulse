#!/usr/bin/env node
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAutoPoll } from '../lib/auto-poll.mjs';
import { sendPulseChat, testChatConnection } from '../lib/chat.mjs';
import { ingestGmailSignals } from '../lib/collectors/gmail.mjs';
import { runPulsePoll } from '../lib/collectors/index.mjs';
import { validateChatSettings } from '../lib/chat-settings.mjs';
import { redactHighConfidenceCredentials } from '../lib/credential-text.mjs';
import { isMessageRef, messageRef, PublicError, redactPulseData, redactSecrets } from '../lib/redact.mjs';
import {
  buildTransferDraft,
  commitTransfer,
  listKnownWorkspaces,
  organizeTransferWithAi,
  sendMessageToEngineer,
  sendMessageToPorter,
  upgradeBilibiliSeries,
} from '../lib/transfer.mjs';
import {
  addBilibiliSource,
  addLocalReminder,
  addLocalRepo,
  addRssFeed,
  addWatchItem,
  DEFAULT_STATE,
  deleteMessage,
  dismissBilibiliSeriesCandidate,
  ensureStore,
  getDataDir,
  getPublicConfig,
  getStoreRevision,
  listArchiveMonths,
  listMessages,
  markAllRead,
  markMessagesRead,
  readArchivedMonth,
  readConfig,
  readChatCredentials,
  readSecrets,
  readState,
  removeBilibiliSource,
  removeLocalReminder,
  removeLocalRepo,
  removeRssFeed,
  removeWatchItem,
  saveConfig,
  saveSecrets,
  updateBilibiliSource,
  updateMessage,
  withStoreLock,
} from '../lib/store.mjs';

const APP_URI = 'ui://agy-pulse/app.html';
const APP_MIME = 'text/html;profile=mcp-app';
const DEFAULT_APP_HTML_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../ui/pulse.html'
);

const PKG_VERSION = (() => {
  for (const rel of ['../plugin.json', '../package.json']) {
    try {
      const raw = JSON.parse(
        fs.readFileSync(new URL(rel, import.meta.url), 'utf8').replace(/^\uFEFF/, '')
      );
      if (typeof raw?.version === 'string' && raw.version.trim()) {
        return raw.version.trim();
      }
    } catch {
      // 安装态仅携带 plugin.json，继续尝试兜底清单
    }
  }
  return '0.6.1';
})();

const SERVER_INFO = {
  name: 'agy-pulse',
  version: PKG_VERSION,
};

/**
 * 读取单文件自包含 MCP App HTML（支持 AGY_PULSE_APP_HTML 覆盖便于热调试）。
 * @returns {string}
 */
function readAppHtml() {
  const overridePath = process.env.AGY_PULSE_APP_HTML?.trim();
  const targetPath = overridePath ? path.resolve(overridePath) : DEFAULT_APP_HTML_PATH;
  if (path.extname(targetPath).toLowerCase() !== '.html' || !fs.lstatSync(targetPath, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`未找到哈基信使面板 HTML：${targetPath}（请先运行 npm run build:ui）`);
  }
  const html = fs.readFileSync(targetPath, 'utf8');
  if (overridePath) {
    const key = readSecrets(getDataDir()).apiKey;
    if (key && html.includes(key)) throw new Error('调试面板包含敏感内容。');
  }
  return html;
}

const TOOLS = [
  {
    name: 'pulse_open',
    title: '哈基信使',
    description:
      '打开哈基信使可视化侧边栏/分屏面板，浏览永久消息流、管理 GitHub / RSS / 本地工作区与复查追踪清单，或配置原地直聊 API。所有参数均可选。',
    inputSchema: {
      type: 'object',
      properties: {
        view: {
          type: 'string',
          enum: ['feed', 'watchlist', 'settings'],
          description: '可选初始标签页：feed（消息流）/ watchlist（追踪清单）/ settings（设置）。',
        },
        filter: {
          type: 'string',
          enum: ['all', 'unread', 'signals', 'deals', 'pinned', 'archived'],
          description: '可选消息筛选模式（all 为日常全部不含好物捡漏，signals 为常规情报，deals 为好物捡漏档位）。',
        },
        query: {
          type: 'string',
          description: '可选搜索关键词。',
        },
      },
    },
    _meta: {
      ui: {
        resourceUri: APP_URI,
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: '哈基信使 · 动态' },
          { type: 'global', title: '哈基信使' },
        ],
      },
    },
  },
  {
    name: 'pulse_inbox',
    description:
      '查询哈基信使消息流中的最新或未读情报，并支持按需批量标记已读或全部已读。',
    inputSchema: {
      type: 'object',
      properties: {
        unreadOnly: {
          type: 'boolean',
          description: '是否仅返回未读情报，默认 false。',
        },
        limit: {
          type: 'integer',
          description: '最多返回条数，默认 15。',
        },
        markReadIds: {
          type: 'array',
          items: { type: 'string' },
          description: '可选将指定消息 ID 标记为已读。',
        },
        markAllRead: {
          type: 'boolean',
          description: '是否顺手将所有未读消息标为已读，默认 false。',
        },
      },
    },
  },
  {
    name: 'pulse_poll',
    description:
      '立即执行一次零 Token 采集器巡检（检查 GitHub Release/Issue、RSS 订阅、本地 Git 仓库与到期复查提醒），并写入永久消息流。',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'pulse_sources',
    description:
      '查看或管理哈基信使的多源采集配置：RSS 订阅源（支持关键词过滤）、本机 Git 仓库监控、到期复查提醒，以及各采集器开关。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'list',
            'add_rss',
            'remove_rss',
            'add_local_repo',
            'remove_local_repo',
            'add_reminder',
            'remove_reminder',
            'add_bilibili',
            'update_bilibili',
            'remove_bilibili',
            'upgrade_series',
            'promote_candidate',
            'dismiss_candidate',
            'toggle',
          ],
          description: '操作类型，默认 list。',
        },
        url: { type: 'string', description: 'RSS/Atom 订阅地址（add_rss / remove_rss）。' },
        id: { type: 'string', description: '条目 ID（remove_rss / remove_reminder / update_bilibili / remove_bilibili）。' },
        target: { type: 'string', description: 'B 站公开收藏夹链接/media_id、合集链接或旧版视频列表链接（add_bilibili / update_bilibili / remove_bilibili）。' },
        kind: { type: 'string', enum: ['auto', 'fav', 'season', 'series'], description: 'B 站公开源类型（auto / fav / season / series）。' },
        title: { type: 'string', description: '订阅标题或复查提醒标题。' },
        note: { type: 'string', description: '可选备注。' },
        autoLearn: { type: 'boolean', description: 'B 站源新增内容是否自动直通哈基工程师待学队列（add_bilibili / update_bilibili）。' },
        defaultCategory: { type: 'string', description: 'B 站源自动送学的预设分类（如 video-craft / web-ux / game-craft / music-craft / writing-craft / workflow / memory-architecture）。' },
        nonPluginPolicy: {
          type: 'string',
          enum: ['skip_auto', 'tag_only', 'allow'],
          description: 'B 站源非插件主线分流策略：skip_auto（默认不直塞）/ tag_only（入队打标）/ allow（放行）。',
        },
        autoPorter: { type: 'boolean', description: 'B 站源新增视频是否自动派单至哈基搬运工队列（add_bilibili / update_bilibili / upgrade_series）。' },
        porterTargetSubdir: { type: 'string', description: '自动派单给搬运工时的可选落盘相对子目录（禁止 .. 或绝对路径）。' },
        triageMode: {
          type: 'string',
          enum: ['off', 'three_way'],
          description: 'B 站收藏夹自动三路分拣模式：off（默认关闭）/ three_way（方案 1A 稳妥半自动提级）。',
        },
        singleSubdir: { type: 'string', description: '三路分拣单期精华默认落盘子目录（默认 B站 - 我的收藏夹）。' },
        seriesRootSubdir: { type: 'string', description: '三路分拣连载合集根子目录（默认 B站 - up主合集）。' },
        noteIndexFile: { type: 'string', description: '三路分拣仅留文字索引账本文件名（默认 triage-notes.jsonl）。' },
        seasonId: { type: 'string', description: '官方合集用数字 ID，旧列表用 series:mid:id。两者均可直接使用 messageId。' },
        messageId: { type: 'string', description: '合集提级提示消息 ID（upgrade_series / promote_candidate / dismiss_candidate）。' },
        targetSubdir: { type: 'string', description: '升级合集追更源时的可选自定义落盘相对子目录。' },
        backfillHistory: { type: 'boolean', description: '升级合集追更源时是否同时向搬运工派发历史全集回补单（默认 false 仅从当前静默追新）。' },
        keywords: {
          type: 'array',
          items: { type: 'string' },
          description: '可选 RSS 关键词过滤列表（命中任一即推送）。',
        },
        path: { type: 'string', description: '本地 Git 仓库完整绝对路径（add_local_repo / remove_local_repo）。' },
        name: { type: 'string', description: '本地仓库显示别名。' },
        dirtyAfterHours: { type: 'integer', description: '未提交改动持续多少小时后提醒（默认 12，0..720）。' },
        dueDate: { type: 'string', description: '到期复查日期 YYYY-MM-DD（add_reminder）。' },
        workspace: { type: 'string', description: '可选关联工作区短名（add_reminder）。' },
        collector: {
          type: 'string',
          enum: ['github', 'rss', 'local', 'gmail', 'bilibili'],
          description: '要开关的采集器名称（toggle 时必填）。',
        },
        enabled: { type: 'boolean', description: '开关状态（toggle 时使用）。' },
        autoReadOnPorterSuccess: {
          type: 'boolean',
          description: 'B 站自动搬运入库成功后是否自动将源消息、成功回执及已恢复旧失败回执静默标为已读（默认 true；toggle 且 collector=bilibili 时生效）。',
        },
      },
    },
  },
  {
    name: 'pulse_ingest',
    description:
      '受控入箱通道：将主会话或定时任务通过官方 gmail 插件只读筛选后的重要邮件摘要安全投递到哈基信使时间线（自动按 messageId/主题去重，禁止投递验证码或重置密码链接）。',
    inputSchema: {
      type: 'object',
      properties: {
        source: {
          type: 'string',
          enum: ['gmail'],
          description: '受控入箱来源，当前固定为 gmail。',
        },
        items: {
          type: 'array',
          items: { type: 'object' },
          description: '1 至 20 条筛选后的邮件摘要对象（含 subject，及可选 from / account / summary / category / messageId / receivedAt / url）。',
        },
      },
      required: ['source', 'items'],
    },
  },
  {
    name: 'pulse_watchlist',
    description:
      '查看或管理哈基信使的 GitHub 追更仓库清单（支持 owner/repo 或完整 GitHub URL）。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'add', 'remove'],
          description: '操作类型：list / add / remove，默认 list。',
        },
        repo: {
          type: 'string',
          description: 'GitHub 仓库（owner/repo 或完整 URL），add/remove 时必填。',
        },
        note: {
          type: 'string',
          description: '可选追更备注（仅 add 时使用）。',
        },
      },
    },
  },
  {
    name: 'pulse_ui_snapshot',
    description: '（仅面板调用）获取永久消息流、脱敏配置与巡检状态快照。',
    inputSchema: {
      type: 'object',
      properties: {
        filter: { type: 'string' },
        query: { type: 'string' },
        archiveMonth: { type: 'string', description: '可选历史冷归档月份（YYYY-MM），为空时读取热消息流。' },
        ifNoneMatch: { type: 'string', description: '可选上次快照指纹，未变化时直接返回 unchanged。' },
      },
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  {
    name: 'pulse_ui_poll',
    description: '（仅面板调用）触发一次零 Token 采集巡检并返回最新快照。',
    inputSchema: {
      type: 'object',
      properties: {
        filter: { type: 'string' },
        query: { type: 'string' },
      },
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  {
    name: 'pulse_ui_mark',
    description: '（仅面板调用）更新单条消息状态（已读/未读/置顶/归档/删除）或全部已读。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['read', 'unread', 'pin', 'unpin', 'archive', 'unarchive', 'delete', 'markAllRead'],
        },
        id: { type: 'string' },
        filter: { type: 'string' },
        query: { type: 'string' },
      },
      required: ['action'],
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  {
    name: 'pulse_ui_watchlist',
    description: '（仅面板调用）管理 Watchlist、GitHub 巡检、标星仓库和外部 Issue 自动追踪选项。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['add', 'remove', 'toggleGithub', 'toggleStarred'],
        },
        repo: { type: 'string' },
        note: { type: 'string' },
        trackReleases: { type: 'boolean' },
        enabled: { type: 'boolean' },
        autoTrackStarred: { type: 'boolean' },
        maxStarredRepos: { type: 'integer', minimum: 1 },
        excludeRepos: { type: 'array', items: { type: 'string' } },
        autoDiscoverMyIssues: { type: 'boolean' },
        myIssueLookbackDays: { type: 'integer' },
        includeOwnRepoIssues: { type: 'boolean' },
      },
      required: ['action'],
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  {
    name: 'pulse_ui_sources',
    description: '（仅面板调用）增删 RSS 订阅、本地 Git 仓库、到期复查提醒或切换各采集器开关。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'add_rss',
            'remove_rss',
            'add_local_repo',
            'remove_local_repo',
            'add_reminder',
            'remove_reminder',
            'add_bilibili',
            'update_bilibili',
            'remove_bilibili',
            'upgrade_series',
            'promote_candidate',
            'dismiss_candidate',
            'toggle',
          ],
        },
        url: { type: 'string' },
        id: { type: 'string' },
        target: { type: 'string' },
        kind: { type: 'string', enum: ['auto', 'fav', 'season', 'series'] },
        title: { type: 'string' },
        note: { type: 'string' },
        autoLearn: { type: 'boolean' },
        defaultCategory: { type: 'string' },
        nonPluginPolicy: { type: 'string', enum: ['skip_auto', 'tag_only', 'allow'] },
        autoPorter: { type: 'boolean' },
        porterTargetSubdir: { type: 'string' },
        triageMode: { type: 'string', enum: ['off', 'three_way'] },
        singleSubdir: { type: 'string' },
        seriesRootSubdir: { type: 'string' },
        noteIndexFile: { type: 'string' },
        seasonId: { type: 'string' },
        messageId: { type: 'string' },
        targetSubdir: { type: 'string' },
        backfillHistory: { type: 'boolean' },
        keywords: { type: 'array', items: { type: 'string' } },
        path: { type: 'string' },
        name: { type: 'string' },
        dirtyAfterHours: { type: 'integer' },
        dueDate: { type: 'string' },
        workspace: { type: 'string' },
        collector: { type: 'string', enum: ['github', 'rss', 'local', 'gmail', 'bilibili'] },
        enabled: { type: 'boolean' },
        autoReadOnPorterSuccess: { type: 'boolean' },
      },
      required: ['action'],
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  {
    name: 'pulse_ui_config',
    description: '（仅面板调用）保存巡检周期与直聊引擎配置（密钥单独保存在本机，不回传明文）。',
    inputSchema: {
      type: 'object',
      properties: {
        autoPollEnabled: { type: 'boolean' },
        pollIntervalMinutes: { type: 'integer' },
        provider: { type: 'string', enum: ['none', 'gemini', 'openai'] },
        baseUrl: { type: 'string' },
        model: { type: 'string' },
        includeMemoryContext: { type: 'boolean' },
        apiKey: { type: 'string' },
        clearApiKey: { type: 'boolean' },
        contentWidthPercent: { type: 'integer' },
        leftMarginPx: { type: 'integer' },
        rightMarginPx: { type: 'integer' },
        privacyMode: { type: 'boolean' },
        autoReadOnPorterSuccess: { type: 'boolean' },
        view: { type: 'string' },
      },
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  {
    name: 'pulse_ui_chat',
    description: '（仅面板调用）在永久时间线发送对话消息（配置密钥则调 API 直聊，否则记为备忘）。',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        replyToId: { type: 'string' },
        filter: { type: 'string' },
        query: { type: 'string' },
      },
      required: ['text'],
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  {
    name: 'pulse_ui_test_chat',
    description: '（仅面板调用）测试当前配置的直聊 API 连通性。',
    inputSchema: {
      type: 'object',
      properties: {
        provider: { type: 'string' },
        baseUrl: { type: 'string' },
        model: { type: 'string' },
        apiKey: { type: 'string' },
      },
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  {
    name: 'pulse_ui_transfer_prepare',
    description: '（仅面板调用）基于选中的消息生成零 Token 转存草稿或调用直聊 API 进行 AI 归纳分流预览。',
    inputSchema: {
      type: 'object',
      properties: {
        messageIds: {
          type: 'array',
          items: { type: 'string' },
        },
        useAi: { type: 'boolean' },
      },
      required: ['messageIds'],
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  {
    name: 'pulse_ui_transfer_commit',
    description: '（仅面板调用）将用户预览确认后的草稿安全落盘至哈基随笔、哈基秘书或双写互绑。',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', enum: ['scratchpad', 'memory', 'both'] },
        title: { type: 'string' },
        summary: { type: 'string' },
        body: { type: 'string' },
        workspace: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
        category: { type: 'string', enum: ['decision', 'lesson', 'architecture', 'workflow', 'note'] },
        source: { type: 'string', enum: ['user', 'ai'] },
        sourceMessageIds: { type: 'array', items: { type: 'string' } },
        markSignalsRead: { type: 'boolean' },
        filter: { type: 'string' },
        query: { type: 'string' },
      },
      required: ['target'],
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  {
    name: 'pulse_ui_send_engineer',
    description: '（仅面板调用）将指定信使消息安全入队至哈基工程师待消化学习队列（sourceType=pulse）。',
    inputSchema: {
      type: 'object',
      properties: {
        messageId: { type: 'string' },
        force: { type: 'boolean' },
        filter: { type: 'string' },
        query: { type: 'string' },
      },
      required: ['messageId'],
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  {
    name: 'pulse_ui_send_porter',
    description: '（仅面板调用）将指定信使消息安全派单至哈基搬运工收件箱（~/.agy-porter/inbox/）。',
    inputSchema: {
      type: 'object',
      properties: {
        messageId: { type: 'string' },
        force: { type: 'boolean' },
        filter: { type: 'string' },
        query: { type: 'string' },
      },
      required: ['messageId'],
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
];

function sendJson(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function sendResult(id, result) {
  sendJson({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message) {
  sendJson({ jsonrpc: '2.0', id, error: { code, message } });
}

function textResult(text, isError = false) {
  return {
    content: [{ type: 'text', text }],
    ...(isError ? { isError: true } : {}),
  };
}

function appResult(text, structuredContent, isError = false) {
  return {
    content: [{ type: 'text', text }],
    structuredContent,
    ...(isError ? { isError: true } : {}),
  };
}

function validateToolArgs(name, args) {
  const tool = TOOLS.find((entry) => entry.name === name);
  if (!tool) throw new PublicError('未知工具。');
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new PublicError('工具参数必须是对象。');
  }
  const { properties, required = [] } = tool.inputSchema;
  for (const field of required) {
    if (!Object.hasOwn(args, field)) throw new PublicError(`缺少参数 ${field}。`);
  }
  for (const [field, schema] of Object.entries(properties)) {
    if (!Object.hasOwn(args, field)) continue;
    const value = args[field];
    let valid;
    if (schema.type === 'integer') valid = Number.isSafeInteger(value);
    else if (schema.type === 'array') {
      valid = Array.isArray(value) && (
        schema.items?.type === 'object'
          ? value.every((v) => v && typeof v === 'object' && !Array.isArray(v))
          : value.every((v) => typeof v === 'string')
      );
    }
    else valid = typeof value === schema.type;
    if (!valid || (schema.enum && !schema.enum.includes(value))) {
      throw new PublicError(`参数 ${field} 的类型或取值无效。`);
    }
  }
  if ((name === 'pulse_watchlist' || name === 'pulse_ui_watchlist') &&
      ['add', 'remove'].includes(args.action) && !args.repo?.trim()) {
    throw new PublicError('请填写仓库名。');
  }
  if (name === 'pulse_ui_mark' && args.action !== 'markAllRead' && !args.id?.trim()) {
    throw new PublicError('请提供消息 ID。');
  }
  if (name === 'pulse_ui_chat' && !args.text.trim()) throw new PublicError('请输入消息内容。');
  if (name === 'pulse_ui_transfer_prepare' && args.messageIds.filter((id) => id.trim()).length === 0) {
    throw new PublicError('请至少选择一条消息。');
  }
}

function publicToolResult(result, ...keys) {
  if (typeof result === 'function') return result(keys);
  if (result.structuredContent) {
    const data = redactPulseData(result.structuredContent, ...keys);
    // The UI also consumes the JSON copy in content[0].text.
    const body = result.content[0].text;
    return appResult(
      body.startsWith('{')
        ? JSON.stringify(data)
        : redactHighConfidenceCredentials(redactSecrets(body, ...keys)),
      data,
      result.isError
    );
  }
  return textResult(redactHighConfidenceCredentials(redactSecrets(result.content[0].text, ...keys)), result.isError);
}

// Resolve only reserved, stable references. A key rotation cannot redirect an old reference.
function resolvePresentedIds(dir, ids) {
  if (!ids.some(isMessageRef)) return ids;
  const wanted = new Set(ids.filter(isMessageRef));
  const matches = new Map();
  for (const message of listMessages(dir, { includeArchived: true, includeDeals: true }).messages) {
    const ref = messageRef(message.id);
    if (!wanted.has(ref)) continue;
    if (matches.has(ref)) throw new PublicError('消息标识有歧义，原记录已保留。');
    matches.set(ref, message.id);
  }
  if (matches.size !== wanted.size) throw new PublicError('消息引用已失效，请刷新后重试。');
  return ids.map((id) => matches.get(id) ?? id);
}

function inboxText(messages, counts, keys) {
  const lines = [
    `哈基信使消息流（未读 ${counts.unread} 条 / 总计 ${counts.total} 条，展示最近 ${messages.length} 条）：`, '',
  ];
  for (const m of redactPulseData(messages, ...keys)) {
    const flag = m.kind === 'signal' && !m.read ? '[未读] ' : '';
    const header = m.title || (m.role === 'user' ? '我的消息' : '信使回复');
    lines.push(`- **${flag}${header}** (\`${m.id}\` · ${m.source} · ${m.ts})`);
    if (m.url) lines.push(`  链接: ${m.url}`);
    if (m.body) {
      const preview = m.body.replace(/\s+/g, ' ').trim();
      lines.push(`  摘要: ${preview.length > 180 ? `${preview.slice(0, 179)}…` : preview}`);
    }
  }
  return textResult(lines.join('\n'));
}

/**
 * 基于当前存储文件元信息与视图筛选参数计算快照指纹。
 */
function buildSnapshotRevision(dataDir, opts = {}) {
  const filter = typeof opts.filter === 'string' && opts.filter ? opts.filter : 'all';
  const query = typeof opts.query === 'string' ? opts.query : '';
  const archiveMonth = typeof opts.archiveMonth === 'string' ? opts.archiveMonth.trim() : '';
  return createHash('sha256')
    .update(JSON.stringify([getStoreRevision(dataDir), filter, query, archiveMonth]))
    .digest('hex')
    .slice(0, 16);
}

/**
 * 构建供 MCP App 面板消费的安全快照（绝不暴露明文 apiKey 或大体积 seenKeys）。
 */
function buildUiSnapshot(dataDir, opts = {}) {
  const filter = typeof opts.filter === 'string' && opts.filter ? opts.filter : 'all';
  const query = typeof opts.query === 'string' ? opts.query : '';
  const view = typeof opts.view === 'string' && opts.view ? opts.view : 'feed';
  const archiveMonth = typeof opts.archiveMonth === 'string' ? opts.archiveMonth.trim() : '';
  const revision = buildSnapshotRevision(dataDir, { filter, query, archiveMonth });
  const archiveMonths = listArchiveMonths(dataDir);

  const hotListing = listMessages(dataDir, {
    filter,
    query,
    includeArchived: filter === 'archived',
    limit: archiveMonth ? 1 : 120,
  });
  const counts = hotListing.counts;
  let messages = hotListing.messages;
  let archiveTotal = 0;
  if (archiveMonth) {
    const archived = readArchivedMonth(dataDir, archiveMonth, { query, limit: 200 });
    messages = archived.messages;
    archiveTotal = archived.total;
  }

  const config = getPublicConfig(dataDir);
  // 水位读坏时仍可查看消息；仅在快照中用占位值，巡检和写回必须严格读取。
  let rawState;
  const stateError = 'state.json 无法完整读取，请修复后再巡检。';
  try {
    rawState = readState(dataDir);
  } catch {
    rawState = { ...DEFAULT_STATE, lastPollError: stateError };
  }
  // 动态 meta 键也会被短密钥遮罩。只为面板投影固定状态，不把候选标识作为点击凭证。
  for (const msg of messages) {
    const { triageRoute, triageFollowup, upgradeCandidate, upgradeSuppressed } = msg.meta;
    if (msg.source !== 'bilibili' || triageRoute !== 'series_upgrade') continue;
    const key = upgradeCandidate?.candidateKey || upgradeCandidate?.seasonId;
    const status = rawState.bilibiliUpgradeCandidates?.[key]?.status || 'pending';
    msg.triage = {
      triageRoute, status, triageFollowup: triageFollowup === true,
      epCount: Number(upgradeCandidate?.epCount) || 0,
      canUpgrade: Boolean(key && !upgradeSuppressed && status === 'pending'),
    };
  }
  // 旧版版本表也会积累自动发现的仓名。面板只在手动清单里用它显示版本。
  const watched = new Set(config.watchlist.map((item) => item.repo.toLowerCase()));
  const repoLatestRelease = Object.fromEntries(
    Object.entries(rawState.repoLatestRelease).filter(([repo]) => watched.has(repo))
  );
  // v0.1.0 could persist arbitrary gh stderr in both of these fields. Return
  // only a known diagnostic category or a locally formatted count summary.
  const categories = [
    stateError,
    'GitHub API 限流，15 分钟后重试。',
    'GitHub CLI 超时，已终止子进程。',
    'GitHub 认证失败或权限不足。',
    'GitHub 资源不存在。',
    '未检测到 gh CLI，请安装后执行 gh auth login。',
    'GitHub API 请求失败。',
    'RSS 订阅地址无效或被安全策略拦截。',
    'RSS 抓取超时。',
    'RSS 响应体积超过 1 MiB 限制。',
    'RSS 抓取或解析失败。',
    '未检测到 git CLI。',
    '本地目录不存在或不是 Git 仓库。',
    'Git 检查超时。',
    '本地 Git 状态检查失败。',
  ];
  const lastPollError = rawState.lastPollError ?
    (categories.find((msg) => rawState.lastPollError.endsWith(msg)) || '上次巡检有异常，可重新巡检查看。') : '';
  const summaryRe =
    /^巡检 (?:\d+ 个数据源|(?:\d+ 个仓库、\d+ 条 Issue|\d+ 个 RSS 源|\d+ 个本地仓库、\d+ 条复查提醒|\d+ 个 B 站公开源)(?:、(?:\d+ 个 RSS 源|\d+ 个本地仓库、\d+ 条复查提醒|\d+ 个 B 站公开源))*?)，(?:新增 \d+ 条动态(?:，自动送入工程师待学队列 \d+ 条)?(?:，分流非主线 \d+ 条)?(?:，自动入队搬运工 \d+ 条)?(?:，仅留文字索引 \d+ 条)?(?:，发现合集待提级 \d+ 条)?(?:，已监控合集跳过 \d+ 条)?|暂无新动态)。$/u;
  const lastPollSummary = summaryRe.test(rawState.lastPollSummary)
    ? rawState.lastPollSummary : lastPollError;
  return {
    view,
    filter,
    query,
    archiveMonth,
    archiveTotal,
    archiveMonths,
    revision,
    messages,
    counts,
    config,
    state: {
      initialized: rawState.initialized,
      githubUser: rawState.githubUser,
      githubSync: {
        login: rawState.githubSync.login,
        coveredRepos: Object.keys(rawState.githubSync.starredBaseline).length,
        nextCursor: rawState.githubSync.nextCursor,
        retryAfter: rawState.githubSync.retryAfter,
      },
      lastPollAt: rawState.lastPollAt,
      lastPollError,
      lastPollSummary,
      repoLatestRelease,
      bilibiliUpgradeCandidates: rawState.bilibiliUpgradeCandidates || {},
    },
  };
}

// 巡检互斥锁与后台静默定时器
let pollInFlight = null;
const autoPoll = process.env.AGY_PULSE_NO_STARTUP_POLL === '1' ? null : createAutoPoll(runPollGuarded);

async function runPollGuarded(dataDir) {
  if (pollInFlight) {
    return pollInFlight;
  }
  pollInFlight = runPulsePoll(dataDir).finally(() => {
    pollInFlight = null;
  });
  return pollInFlight;
}

async function handleToolCall(name, args = {}) {
  const dataDir = getDataDir();
  ensureStore(dataDir);

  if (name === 'pulse_open') {
    const snap = buildUiSnapshot(dataDir, {
      view: args.view || 'feed',
      filter: args.filter || 'all',
      query: args.query || '',
    });
    const text = `已打开哈基信使面板（未读情报 ${snap.counts.unread} 条，共 ${snap.counts.total} 条消息）。`;
    return appResult(text, snap);
  }

  if (name === 'pulse_inbox') {
    if (args.markAllRead) {
      markAllRead(dataDir);
    } else if (Array.isArray(args.markReadIds) && args.markReadIds.length > 0) {
      withStoreLock(dataDir, () => markMessagesRead(dataDir, resolvePresentedIds(dataDir, args.markReadIds)));
    }

    const limit = Number.isFinite(Number(args.limit)) ? Math.max(1, Math.min(50, Number(args.limit))) : 15;
    const { messages, counts } = listMessages(dataDir, {
      filter: args.unreadOnly ? 'unread' : 'all',
      limit,
    });

    if (messages.length === 0) {
      return textResult(
        args.unreadOnly
          ? `当前没有未读情报（累计总消息 ${counts.total} 条）。`
          : '哈基信使消息流目前为空，可先添加追踪仓库或运行 pulse_poll 巡检。'
      );
    }

    return (keys) => inboxText(messages, counts, keys);
  }

  if (name === 'pulse_poll') {
    const res = await runPollGuarded(dataDir);
    if (!res.ok) {
      return textResult(`巡检失败：${res.error}`, true);
    }
    const lines = [res.summary];
    if (res.warnings?.length) {
      lines.push(`警告：${res.warnings.join('；')}`);
    }
    for (const m of res.addedMessages) {
      lines.push(`- ${m.title}${m.url ? ` (${m.url})` : ''}`);
    }
    return textResult(lines.join('\n'));
  }

  if (name === 'pulse_watchlist') {
    const action = typeof args.action === 'string' ? args.action.trim() : 'list';
    if (action === 'add') {
      const res = addWatchItem(dataDir, { repo: args.repo, note: args.note });
      return textResult(
        res.added
          ? `已将 \`${res.item.repo}\` 加入哈基信使追更清单（共 ${res.watchlist.length} 项）。`
          : `已在追更清单中更新 \`${res.item.repo}\`。`
      );
    }
    if (action === 'remove') {
      const res = removeWatchItem(dataDir, args.repo);
      return textResult(
        res.removed
          ? `已从追更清单移除（剩余 ${res.watchlist.length} 项）。`
          : `追更清单中未找到 ${args.repo || ''}。`
      );
    }

    const cfg = readConfig(dataDir);
    if (cfg.watchlist.length === 0) {
      return textResult(
        `当前手动追更清单为空；外部 Issue 自动追踪：${cfg.github.autoDiscoverMyIssues ? '开启' : '关闭'}。`
      );
    }
    const lines = [
      `哈基信使追更清单（共 ${cfg.watchlist.length} 项；外部 Issue 自动追踪：${cfg.github.autoDiscoverMyIssues ? '开启' : '关闭'}）：`,
    ];
    for (const w of cfg.watchlist) {
      lines.push(`- \`${w.repo}\`${w.note ? ` — ${w.note}` : ''}`);
    }
    return textResult(lines.join('\n'));
  }

  if (name === 'pulse_sources' || name === 'pulse_ui_sources') {
    const action = typeof args.action === 'string' ? args.action.trim() : 'list';
    let actionInfo = null;
    if (action === 'add_rss') {
      if (!args.url?.trim()) throw new PublicError('请填写 RSS/Atom 订阅地址。');
      actionInfo = addRssFeed(dataDir, {
        url: args.url,
        title: args.title,
        note: args.note,
        keywords: args.keywords,
      });
    } else if (action === 'remove_rss') {
      actionInfo = removeRssFeed(dataDir, args.id || args.url || '');
    } else if (action === 'add_local_repo') {
      if (!args.path?.trim()) throw new PublicError('请填写本地仓库完整绝对路径。');
      actionInfo = addLocalRepo(dataDir, {
        path: args.path,
        name: args.name,
        note: args.note,
        dirtyAfterHours: args.dirtyAfterHours,
      });
    } else if (action === 'remove_local_repo') {
      actionInfo = removeLocalRepo(dataDir, args.path || args.name || '');
    } else if (action === 'add_reminder') {
      actionInfo = addLocalReminder(dataDir, {
        title: args.title || '',
        dueDate: args.dueDate || '',
        note: args.note,
        workspace: args.workspace,
      });
    } else if (action === 'remove_reminder') {
      actionInfo = removeLocalReminder(dataDir, args.id || '');
    } else if (action === 'add_bilibili') {
      if (!args.target?.trim()) throw new PublicError('请填写 B 站公开收藏夹、合集或视频列表链接 / ID。');
      actionInfo = addBilibiliSource(dataDir, {
        target: args.target,
        kind: args.kind || 'auto',
        title: args.title,
        note: args.note,
        ...(typeof args.autoLearn === 'boolean' ? { autoLearn: args.autoLearn } : {}),
        ...(typeof args.defaultCategory === 'string' ? { defaultCategory: args.defaultCategory } : {}),
        ...(typeof args.nonPluginPolicy === 'string' ? { nonPluginPolicy: args.nonPluginPolicy } : {}),
        ...(typeof args.autoPorter === 'boolean' ? { autoPorter: args.autoPorter } : {}),
        ...(typeof args.porterTargetSubdir === 'string' ? { porterTargetSubdir: args.porterTargetSubdir } : {}),
        ...(typeof args.triageMode === 'string' ? { triageMode: args.triageMode } : {}),
        ...(typeof args.singleSubdir === 'string' ? { singleSubdir: args.singleSubdir } : {}),
        ...(typeof args.seriesRootSubdir === 'string' ? { seriesRootSubdir: args.seriesRootSubdir } : {}),
        ...(typeof args.noteIndexFile === 'string' ? { noteIndexFile: args.noteIndexFile } : {}),
      });
    } else if (action === 'update_bilibili') {
      actionInfo = updateBilibiliSource(dataDir, args.id || args.target || '', {
        ...(typeof args.autoLearn === 'boolean' ? { autoLearn: args.autoLearn } : {}),
        ...(typeof args.defaultCategory === 'string' ? { defaultCategory: args.defaultCategory } : {}),
        ...(typeof args.nonPluginPolicy === 'string' ? { nonPluginPolicy: args.nonPluginPolicy } : {}),
        ...(typeof args.autoPorter === 'boolean' ? { autoPorter: args.autoPorter } : {}),
        ...(typeof args.porterTargetSubdir === 'string' ? { porterTargetSubdir: args.porterTargetSubdir } : {}),
        ...(typeof args.triageMode === 'string' ? { triageMode: args.triageMode } : {}),
        ...(typeof args.singleSubdir === 'string' ? { singleSubdir: args.singleSubdir } : {}),
        ...(typeof args.seriesRootSubdir === 'string' ? { seriesRootSubdir: args.seriesRootSubdir } : {}),
        ...(typeof args.noteIndexFile === 'string' ? { noteIndexFile: args.noteIndexFile } : {}),
        ...(typeof args.title === 'string' ? { title: args.title } : {}),
        ...(typeof args.note === 'string' ? { note: args.note } : {}),
        ...(typeof args.enabled === 'boolean' ? { enabled: args.enabled } : {}),
      });
    } else if (action === 'remove_bilibili') {
      actionInfo = removeBilibiliSource(dataDir, args.id || args.target || '');
    } else if (action === 'upgrade_series' || action === 'promote_candidate') {
      const resolvedMsgId =
        typeof args.messageId === 'string' && args.messageId.trim()
          ? resolvePresentedIds(dataDir, [args.messageId.trim()])[0]
          : '';
      actionInfo = upgradeBilibiliSeries(dataDir, {
        seasonId: typeof args.seasonId === 'string' ? args.seasonId.trim() : '',
        messageId: resolvedMsgId,
        targetSubdir: typeof args.targetSubdir === 'string' ? args.targetSubdir : '',
        title: typeof args.title === 'string' ? args.title : '',
        note: typeof args.note === 'string' ? args.note : '',
        autoPorter: typeof args.autoPorter === 'boolean' ? args.autoPorter : true,
        backfillHistory: args.backfillHistory === true,
      });
    } else if (action === 'dismiss_candidate') {
      const resolvedMsgId =
        typeof args.messageId === 'string' && args.messageId.trim()
          ? resolvePresentedIds(dataDir, [args.messageId.trim()])[0]
          : '';
      actionInfo = dismissBilibiliSeriesCandidate(dataDir, {
        seasonId: typeof args.seasonId === 'string' ? args.seasonId.trim() : '',
        messageId: resolvedMsgId,
      });
    } else if (action === 'toggle') {
      if (!args.collector) {
        throw new PublicError('切换采集器开关需提供 collector。');
      }
      const hasEnabled = typeof args.enabled === 'boolean';
      const hasAutoRead =
        args.collector === 'bilibili' && typeof args.autoReadOnPorterSuccess === 'boolean';
      if (!hasEnabled && !hasAutoRead) {
        throw new PublicError('切换采集器开关需同时提供 collector 与有效开关参数（如 enabled）。');
      }
      if (args.collector === 'github') {
        saveConfig(dataDir, { github: { enabled: args.enabled } });
      } else {
        const collectorPatch = {};
        if (hasEnabled) collectorPatch.enabled = args.enabled;
        if (hasAutoRead) collectorPatch.autoReadOnPorterSuccess = args.autoReadOnPorterSuccess;
        saveConfig(dataDir, { collectors: { [args.collector]: collectorPatch } });
      }
      actionInfo = {
        collector: args.collector,
        ...(hasEnabled ? { enabled: args.enabled } : {}),
        ...(hasAutoRead ? { autoReadOnPorterSuccess: args.autoReadOnPorterSuccess } : {}),
      };
    }

    if (name === 'pulse_ui_sources') {
      const snapView = ['upgrade_series', 'promote_candidate', 'dismiss_candidate'].includes(action)
        ? 'feed'
        : 'watchlist';
      const snap = buildUiSnapshot(dataDir, { view: snapView });
      const payload = { ...snap, actionInfo };
      return appResult(JSON.stringify(payload), payload);
    }

    if (action === 'upgrade_series' || action === 'promote_candidate') {
      const src = actionInfo?.source;
      const bf = actionInfo?.backfill;
      const bfText = actionInfo?.backfillHistory
        ? bf?.dispatched
          ? `；已向搬运工派发历史全集回补单（${bf.id}）`
          : bf?.duplicate
            ? '；搬运工收件箱已有同合集回补单'
            : `；${bf?.reason || '未派发历史回补'}`
        : '（仅从当前静默追新）';
      return textResult(
        actionInfo?.alreadyExists
          ? `合集追更源「${src?.title || src?.targetId}」已在监控列表中（${src?.id}），未重复建源${bfText}。`
          : `已一键升级为正式 B 站合集自动追更源「${src?.title || src?.targetId}」（${src?.id}，目录：${src?.porterTargetSubdir || '默认'}）${bfText}。`
      );
    }

    if (action === 'dismiss_candidate') {
      return textResult(`已忽略合集提级候选《${actionInfo?.candidate?.seasonTitle || actionInfo?.candidate?.seasonId}》，后续同合集新收藏将不再重复推送提级提醒。`);
    }

    const cfg = readConfig(dataDir);
    if (action === 'list') {
      const rss = cfg.collectors.rss;
      const local = cfg.collectors.local;
      const bili = cfg.collectors.bilibili || { enabled: false, sources: [] };
      const lines = [
        `哈基信使多源采集配置：`,
        `- GitHub 巡检：${cfg.github.enabled !== false ? '开启' : '关闭'}（Watchlist ${cfg.watchlist.length} 项）`,
        `- RSS 长尾雷达：${rss.enabled ? '开启' : '关闭'}（${rss.feeds.length} 个订阅源）`,
        ...rss.feeds.map((f) => `  • [${f.id}] ${f.title || f.url} (${f.url})${f.keywords.length ? `｜关键词：${f.keywords.join(', ')}` : ''}`),
        `- 本地工作区 & 复查哨兵：${local.enabled ? '开启' : '关闭'}（${local.repos.length} 个仓库，${local.reminders.length} 条复查提醒）`,
        ...local.repos.map((r) => `  • 仓库 ${r.name}：\`${r.path}\`（脏目录阈值 ${r.dirtyAfterHours}h）`),
        ...local.reminders.map((r) => `  • 复查 [${r.id}] ${r.dueDate} — ${r.title}${r.workspace ? ` (${r.workspace})` : ''}`),
        `- B 站公开雷达（零 Cookie）：${bili.enabled ? '开启' : '关闭'}（${bili.sources.length} 个公开源｜搬运入库自动静默已读：${bili.autoReadOnPorterSuccess !== false ? '开启' : '关闭'}）`,
        ...bili.sources.map(
          (s) =>
            `  • [${s.id}] (${s.kind === 'season' ? '合集' : s.kind === 'series' ? '视频列表' : '收藏夹'}) ${s.title || s.targetId} — ${s.canonicalUrl}${s.triageMode === 'three_way' ? '｜三路分拣:开启' : ''}${s.autoLearn ? `｜自动送学:开启${s.defaultCategory ? `(${s.defaultCategory})` : ''}｜非主线:${s.nonPluginPolicy || 'skip_auto'}` : ''}${s.autoPorter ? `｜自动搬运:开启${s.porterTargetSubdir ? `(${s.porterTargetSubdir})` : ''}` : ''}`
        ),
        `- Gmail 受控入箱：${cfg.collectors.gmail.enabled !== false ? '开启' : '关闭'}（通过 pulse_ingest 接收官方 gmail 插件投递）`,
      ];
      return textResult(lines.join('\n'));
    }

    return textResult(`已更新多源采集配置（${action}）。`);
  }

  if (name === 'pulse_ingest') {
    if (args.source !== 'gmail') {
      throw new PublicError('当前仅支持 gmail 受控入箱。');
    }
    const res = ingestGmailSignals(dataDir, args.items);
    return textResult(
      `Gmail 受控入箱完成：新增 ${res.insertedCount} 条，去重跳过 ${res.skippedCount} 条。`
    );
  }

  if (name === 'pulse_ui_snapshot') {
    const filter = typeof args.filter === 'string' && args.filter ? args.filter : 'all';
    const query = typeof args.query === 'string' ? args.query : '';
    const archiveMonth = typeof args.archiveMonth === 'string' ? args.archiveMonth.trim() : '';
    const revision = buildSnapshotRevision(dataDir, { filter, query, archiveMonth });
    const ifNoneMatch = typeof args.ifNoneMatch === 'string' ? args.ifNoneMatch.trim() : '';
    if (ifNoneMatch && ifNoneMatch === revision) {
      const unchanged = { unchanged: true, revision };
      return appResult(JSON.stringify(unchanged), unchanged);
    }
    const snap = buildUiSnapshot(dataDir, { filter, query, archiveMonth });
    return appResult(JSON.stringify(snap), snap);
  }

  if (name === 'pulse_ui_poll') {
    const pollResult = await runPollGuarded(dataDir);
    const snap = buildUiSnapshot(dataDir, { filter: args.filter, query: args.query });
    const payload = { ...snap, pollResult };
    return appResult(JSON.stringify(payload), payload, !pollResult.ok);
  }

  if (name === 'pulse_ui_mark') {
    const action = args.action;
    const id = typeof args.id === 'string' ? args.id.trim() : '';
    if (action === 'markAllRead') {
      markAllRead(dataDir);
    } else if (action === 'delete' && id) {
      withStoreLock(dataDir, () => deleteMessage(dataDir, resolvePresentedIds(dataDir, [id])[0]));
    } else if (id) {
      const patchMap = {
        read: { read: true },
        unread: { read: false },
        pin: { pinned: true },
        unpin: { pinned: false },
        archive: { archived: true },
        unarchive: { archived: false },
      };
      if (patchMap[action]) {
        withStoreLock(dataDir, () => updateMessage(dataDir, resolvePresentedIds(dataDir, [id])[0], patchMap[action]));
      }
    }
    const snap = buildUiSnapshot(dataDir, { filter: args.filter, query: args.query });
    return appResult(JSON.stringify(snap), snap);
  }

  if (name === 'pulse_ui_watchlist') {
    const action = args.action;
    let actionInfo = null;
    if (action === 'add') {
      actionInfo = addWatchItem(dataDir, { repo: args.repo, note: args.note, trackReleases: args.trackReleases });
    } else if (action === 'remove') {
      actionInfo = removeWatchItem(dataDir, args.repo);
    } else if (action === 'toggleGithub' || action === 'toggleStarred') {
      const fields = ['autoTrackStarred', 'maxStarredRepos', 'excludeRepos'];
      if (action === 'toggleGithub') {
        fields.push('enabled', 'autoDiscoverMyIssues', 'myIssueLookbackDays', 'includeOwnRepoIssues');
      }
      const github = Object.fromEntries(fields.filter((key) => Object.hasOwn(args, key)).map((key) => [key, args[key]]));
      if (action === 'toggleStarred' && args.enabled !== undefined) github.autoTrackStarred ??= args.enabled;
      if (!Object.keys(github).length) throw new PublicError('请提供要更新的 GitHub 追踪设置。');
      saveConfig(dataDir, { github });
    }
    const snap = buildUiSnapshot(dataDir, { view: 'watchlist' });
    const payload = { ...snap, actionInfo };
    return appResult(JSON.stringify(payload), payload);
  }

  if (name === 'pulse_ui_config') {
    const patch = {};
    if (args.autoPollEnabled !== undefined) patch.autoPollEnabled = Boolean(args.autoPollEnabled);
    if (args.pollIntervalMinutes !== undefined) patch.pollIntervalMinutes = Number(args.pollIntervalMinutes);

    const chatPatch = {};
    if (args.provider !== undefined) chatPatch.provider = args.provider;
    if (args.baseUrl !== undefined) chatPatch.baseUrl = args.baseUrl;
    if (args.model !== undefined) chatPatch.model = args.model;
    if (args.includeMemoryContext !== undefined) chatPatch.includeMemoryContext = Boolean(args.includeMemoryContext);
    if (Object.keys(chatPatch).length > 0) patch.chat = chatPatch;

    const uiPatch = {};
    if (args.contentWidthPercent !== undefined) uiPatch.contentWidthPercent = Number(args.contentWidthPercent);
    if (args.leftMarginPx !== undefined) uiPatch.leftMarginPx = Number(args.leftMarginPx);
    if (args.rightMarginPx !== undefined) uiPatch.rightMarginPx = Number(args.rightMarginPx);
    if (args.privacyMode !== undefined) uiPatch.privacyMode = Boolean(args.privacyMode);
    if (Object.keys(uiPatch).length > 0) patch.ui = uiPatch;
    if (typeof args.autoReadOnPorterSuccess === 'boolean') {
      patch.collectors = {
        bilibili: { autoReadOnPorterSuccess: args.autoReadOnPorterSuccess },
      };
    }

    withStoreLock(dataDir, () => {
      if (patch.chat) {
        const current = readConfig(dataDir).chat;
        const next = { ...current, ...patch.chat };
        validateChatSettings(next);
        const stored = readSecrets(dataDir).apiKey;
        if ([stored, args.apiKey?.trim()].some((key) => key && (next.baseUrl.includes(key) || next.model.includes(key)))) {
          throw new PublicError('密钥只应填入 API Key 栏。');
        }
        if (next.provider !== 'none' && !args.clearApiKey && !args.apiKey?.trim() &&
            stored && !readChatCredentials(dataDir, next).apiKey) {
          throw new PublicError('变更直聊服务地址时，请重新填写 API Key 或先清空旧密钥。');
        }
      }
      saveConfig(dataDir, patch);
      if (args.clearApiKey) saveSecrets(dataDir, { apiKey: '' });
      else if (args.apiKey?.trim()) saveSecrets(dataDir, { apiKey: args.apiKey.trim() });
    });

    if (args.autoPollEnabled !== undefined || args.pollIntervalMinutes !== undefined) {
      autoPoll?.schedule(dataDir);
    }
    const snap = buildUiSnapshot(dataDir, { view: typeof args.view === 'string' && args.view ? args.view : 'settings' });
    return appResult(JSON.stringify(snap), snap);
  }

  if (name === 'pulse_ui_chat') {
    const chatRes = await sendPulseChat({
      dataDir,
      userText: args.text,
      replyToId: args.replyToId ? resolvePresentedIds(dataDir, [args.replyToId])[0] : '',
    });
    const snap = buildUiSnapshot(dataDir, { filter: args.filter || 'all', query: args.query || '' });
    const payload = { ...snap, chatResult: chatRes };
    return appResult(JSON.stringify(payload), payload);
  }

  if (name === 'pulse_ui_test_chat') {
    const testRes = await testChatConnection({
      provider: args.provider,
      baseUrl: args.baseUrl,
      model: args.model,
      apiKey: args.apiKey,
      dataDir,
    });
    return appResult(JSON.stringify(testRes), testRes, !testRes.ok);
  }

  if (name === 'pulse_ui_transfer_prepare') {
    const cleanIds = args.messageIds.map((id) => id.trim()).filter(Boolean);
    const resolvedIds = resolvePresentedIds(dataDir, cleanIds);
    const wanted = new Set(resolvedIds);
    const allMessages = listMessages(dataDir, { includeArchived: true, includeDeals: true, limit: 2000 }).messages;
    const msgMap = new Map(allMessages.map((m) => [m.id, m]));
    const selected = allMessages.filter((m) => wanted.has(m.id));
    if (selected.length === 0) {
      throw new PublicError('未找到要整理的消息，请刷新后重试。');
    }

    const knownWorkspaces = listKnownWorkspaces();
    const { config, apiKey } = readChatCredentials(dataDir);
    const aiConfigured = Boolean((config.chat?.provider || 'none') !== 'none' && apiKey);
    const secretKey = readSecrets(dataDir).apiKey;

    const prepared = args.useAi
      ? await organizeTransferWithAi({
          dataDir,
          messages: selected,
          knownWorkspaces,
          replyToMap: msgMap,
        })
      : {
          draft: buildTransferDraft(selected, { replyToMap: msgMap }),
          aiAvailable: aiConfigured,
          warning: '',
        };

    const safeSourceIds = prepared.draft.sourceMessageIds.map((id) =>
      (secretKey && redactSecrets(id, secretKey) !== id) ||
      redactHighConfidenceCredentials(id) !== id ||
      isMessageRef(id)
        ? messageRef(id)
        : id
    );
    const payload = {
      draft: {
        ...prepared.draft,
        sourceMessageIds: safeSourceIds,
      },
      knownWorkspaces,
      aiAvailable: prepared.aiAvailable,
      warning: prepared.warning || '',
    };
    return appResult(JSON.stringify(payload), payload);
  }

  if (name === 'pulse_ui_transfer_commit') {
    const sourceMessageIds = Array.isArray(args.sourceMessageIds) && args.sourceMessageIds.length > 0
      ? resolvePresentedIds(dataDir, args.sourceMessageIds.map((id) => id.trim()).filter(Boolean))
      : [];
    const transferResult = commitTransfer({
      dataDir,
      payload: {
        target: args.target,
        title: args.title || '',
        summary: args.summary || '',
        body: args.body || '',
        workspace: args.workspace || '',
        tags: args.tags || [],
        category: args.category || 'note',
        source: args.source || 'user',
        sourceMessageIds,
        markSignalsRead: args.markSignalsRead !== false,
      },
    });
    const snap = buildUiSnapshot(dataDir, { filter: args.filter || 'all', query: args.query || '' });
    const payload = { ...snap, transferResult };
    return appResult(JSON.stringify(payload), payload);
  }

  if (name === 'pulse_ui_send_engineer') {
    const rawMsgId = typeof args.messageId === 'string' ? args.messageId.trim() : '';
    if (!rawMsgId) throw new PublicError('缺少要投递的消息 ID。');
    const resolvedId = resolvePresentedIds(dataDir, [rawMsgId])[0];
    const engineerResult = sendMessageToEngineer(dataDir, resolvedId, {
      ...(args.force === true ? { force: true } : {}),
    });
    const snap = buildUiSnapshot(dataDir, { filter: args.filter || 'all', query: args.query || '' });
    const payload = { ...snap, engineerResult };
    return appResult(JSON.stringify(payload), payload);
  }

  if (name === 'pulse_ui_send_porter') {
    const rawMsgId = typeof args.messageId === 'string' ? args.messageId.trim() : '';
    if (!rawMsgId) throw new PublicError('缺少要投递的消息 ID。');
    const resolvedId = resolvePresentedIds(dataDir, [rawMsgId])[0];
    const porterResult = sendMessageToPorter(dataDir, resolvedId, {
      ...(args.force === true ? { force: true } : {}),
    });
    const snap = buildUiSnapshot(dataDir, { filter: args.filter || 'all', query: args.query || '' });
    const payload = { ...snap, porterResult };
    return appResult(JSON.stringify(payload), payload);
  }

  throw new PublicError('未知工具。');
}

/**
 * 异步处理单条 JSON-RPC 消息。
 * @param {object} msg
 */
async function handleMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;

  // JSON-RPC notification 不回包
  if (id === undefined || id === null) {
    return;
  }

  try {
    if (method === 'initialize') {
      return sendResult(id, {
        protocolVersion: params?.protocolVersion || '2024-11-05',
        capabilities: { tools: {}, resources: {} },
        serverInfo: SERVER_INFO,
      });
    }

    if (method === 'ping') {
      return sendResult(id, {});
    }

    if (method === 'tools/list') {
      return sendResult(id, { tools: TOOLS });
    }

    if (method === 'tools/call') {
      const args = params && Object.hasOwn(params, 'arguments') ? params.arguments : {};
      validateToolArgs(params?.name, args);
      const dir = getDataDir();
      const previous = readSecrets(dir).apiKey;
      const result = await handleToolCall(params.name, args);
      const suppliedKey = ['pulse_ui_config', 'pulse_ui_test_chat'].includes(params.name) ? args.apiKey?.trim() : '';
      return sendResult(id, publicToolResult(result, previous, suppliedKey, readSecrets(dir).apiKey));
    }

    if (method === 'resources/list') {
      return sendResult(id, {
        resources: [
          {
            uri: APP_URI,
            name: '哈基信使',
            description: 'Antigravity 零 Token 主动情报巡检与永久侧边栏消息流',
            mimeType: APP_MIME,
            _meta: {
              ui: {
                prefersBorder: false,
              },
            },
          },
        ],
      });
    }

    if (method === 'resources/read') {
      const uri = params?.uri;
      if (uri !== APP_URI) {
        return sendError(id, -32602, '未知资源 URI。');
      }
      return sendResult(id, {
        contents: [
          {
            uri: APP_URI,
            mimeType: APP_MIME,
            text: readAppHtml(),
            _meta: {
              ui: {
                prefersBorder: false,
              },
            },
          },
        ],
      });
    }

    return sendError(id, -32601, '未知方法。');
  } catch (err) {
    if (method === 'tools/call') {
      return sendResult(id, textResult(err instanceof PublicError ? err.message : '操作失败，请检查输入、数据目录或服务设置。', true));
    }
    return sendError(id, -32603, method === 'resources/read' ? '面板读取失败，请确认已构建 UI。' : '请求处理失败。');
  }
}

try {
  const bootDataDir = getDataDir();
  ensureStore(bootDataDir);
  autoPoll?.schedule(bootDataDir, { startup: true });
} catch {
  process.stderr.write('[agy-pulse:mcp] 存储暂不可用，可恢复数据目录后重试。\n');
}

function dispatch(line) {
  if (!line.trim()) return;
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch {
    return sendError(null, -32700, 'JSON 格式无效。');
  }
  handleMessage(parsed).catch(() => process.stderr.write('[agy-pulse:mcp] 请求处理失败。\n'));
}

// stdio uses one UTF-8 JSON request per line. Discard an oversized frame
// through its delimiter so the next request is still aligned.
const MAX_REQUEST_BYTES = 1024 * 1024;
let fragments = [];
let size = 0;
let discard = false;
process.stdin.on('data', (chunk) => {
  let offset = 0;
  while (offset < chunk.length) {
    const lf = chunk.indexOf(10, offset);
    const piece = chunk.subarray(offset, lf < 0 ? chunk.length : lf);
    if (!discard) {
      size += piece.length;
      if (size > MAX_REQUEST_BYTES) {
        fragments = [];
        discard = true;
        sendError(null, -32600, '请求超过 1 MiB 限制。');
      } else if (piece.length) {
        fragments.push(piece);
      }
    }
    if (lf < 0) break;
    if (!discard) dispatch(Buffer.concat(fragments, size).toString('utf8'));
    fragments = [];
    size = 0;
    discard = false;
    offset = lf + 1;
  }
});
process.stdin.on('end', () => {
  if (!discard && size) dispatch(Buffer.concat(fragments, size).toString('utf8'));
  autoPoll?.stop();
});
process.stdin.on('error', () => process.exit(1));
process.stdout.on('error', (error) => {
  process.exit(error.code === 'EPIPE' ? 0 : 1);
});
