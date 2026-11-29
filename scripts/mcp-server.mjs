#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { sendPulseChat, testChatConnection } from '../lib/chat.mjs';
import { runPulsePoll } from '../lib/collectors/index.mjs';
import {
  addWatchItem,
  deleteMessage,
  ensureStore,
  getDataDir,
  getPublicConfig,
  listMessages,
  markAllRead,
  markMessagesRead,
  readConfig,
  readState,
  removeWatchItem,
  saveConfig,
  saveSecrets,
  updateMessage,
} from '../lib/store.mjs';

const APP_URI = 'ui://agy-pulse/app.html';
const APP_MIME = 'text/html;profile=mcp-app';
const DEFAULT_APP_HTML_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../ui/pulse.html'
);

const PKG_VERSION = (() => {
  try {
    const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    return pkg.version || '0.1.0';
  } catch {
    return '0.1.0';
  }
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
  if (!fs.existsSync(targetPath)) {
    throw new Error(`未找到哈基信使面板 HTML：${targetPath}（请先运行 npm run build:ui）`);
  }
  return fs.readFileSync(targetPath, 'utf8');
}

const TOOLS = [
  {
    name: 'pulse_open',
    title: '哈基信使',
    description:
      '打开哈基信使可视化侧边栏/分屏面板，浏览永久消息流、管理 GitHub 追更清单或配置原地直聊 API。所有参数均可选。',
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
          enum: ['all', 'unread', 'signals', 'pinned', 'archived'],
          description: '可选消息筛选模式。',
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
      '立即执行一次零 Token 采集器巡检（检查 Watchlist GitHub Release 与本人参与的外部 Issue 新动态），并写入永久消息流。',
    inputSchema: {
      type: 'object',
      properties: {},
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
    description: '（仅面板调用）增删 Watchlist 仓库或切换 GitHub 外部 Issue 自动追踪选项。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['add', 'remove', 'toggleGithub'],
        },
        repo: { type: 'string' },
        note: { type: 'string' },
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
    name: 'pulse_ui_config',
    description: '（仅面板调用）保存巡检周期与直聊引擎配置（密钥单独加密/隔离保存，绝不回传明文）。',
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

/**
 * 构建供 MCP App 面板消费的安全快照（绝不暴露明文 apiKey 或大体积 seenKeys）。
 */
function buildUiSnapshot(dataDir, opts = {}) {
  const filter = typeof opts.filter === 'string' && opts.filter ? opts.filter : 'all';
  const query = typeof opts.query === 'string' ? opts.query : '';
  const view = typeof opts.view === 'string' && opts.view ? opts.view : 'feed';

  const { messages, counts } = listMessages(dataDir, {
    filter,
    query,
    includeArchived: filter === 'archived',
    limit: 120,
  });

  const rawState = readState(dataDir);
  return {
    view,
    filter,
    query,
    messages,
    counts,
    config: getPublicConfig(dataDir),
    state: {
      initialized: rawState.initialized,
      githubUser: rawState.githubUser,
      lastPollAt: rawState.lastPollAt,
      lastPollError: rawState.lastPollError,
      lastPollSummary: rawState.lastPollSummary,
      repoLatestRelease: rawState.repoLatestRelease,
    },
  };
}

// 巡检互斥锁与后台静默定时器
let pollInFlight = null;
let autoPollTimer = null;

async function runPollGuarded(dataDir) {
  if (pollInFlight) {
    return pollInFlight;
  }
  pollInFlight = runPulsePoll(dataDir).finally(() => {
    pollInFlight = null;
  });
  return pollInFlight;
}

function scheduleAutoPoll(dataDir) {
  if (autoPollTimer) {
    clearInterval(autoPollTimer);
    autoPollTimer = null;
  }

  if (process.env.AGY_PULSE_NO_STARTUP_POLL === '1') {
    return;
  }

  const config = readConfig(dataDir);
  if (!config.autoPollEnabled) {
    return;
  }

  const intervalMinutes = Math.max(5, Number(config.pollIntervalMinutes) || 60);
  const intervalMs = intervalMinutes * 60 * 1000;

  autoPollTimer = setInterval(() => {
    runPollGuarded(dataDir).catch((err) => {
      process.stderr.write(`[agy-pulse:auto-poll] ${err?.message || err}\n`);
    });
  }, intervalMs);
  autoPollTimer.unref();
}

function maybeRunStartupPoll(dataDir) {
  if (process.env.AGY_PULSE_NO_STARTUP_POLL === '1') {
    return;
  }
  const config = readConfig(dataDir);
  if (!config.autoPollEnabled) return;

  const state = readState(dataDir);
  const intervalMs = Math.max(5, Number(config.pollIntervalMinutes) || 60) * 60 * 1000;
  const lastMs = Date.parse(state.lastPollAt || '');
  const due = !Number.isFinite(lastMs) || Date.now() - lastMs >= intervalMs;

  if (due) {
    const t = setTimeout(() => {
      runPollGuarded(dataDir).catch((err) => {
        process.stderr.write(`[agy-pulse:startup-poll] ${err?.message || err}\n`);
      });
    }, 8000);
    t.unref();
  }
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
      markMessagesRead(dataDir, args.markReadIds);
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

    const lines = [
      `哈基信使消息流（未读 ${counts.unread} 条 / 总计 ${counts.total} 条，展示最近 ${messages.length} 条）：`,
      '',
    ];
    for (const m of messages) {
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

  if (name === 'pulse_ui_snapshot') {
    const snap = buildUiSnapshot(dataDir, { filter: args.filter, query: args.query });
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
      deleteMessage(dataDir, id);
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
        updateMessage(dataDir, id, patchMap[action]);
      }
    }
    const snap = buildUiSnapshot(dataDir, { filter: args.filter, query: args.query });
    return appResult(JSON.stringify(snap), snap);
  }

  if (name === 'pulse_ui_watchlist') {
    const action = args.action;
    let actionInfo = null;
    if (action === 'add') {
      actionInfo = addWatchItem(dataDir, { repo: args.repo, note: args.note });
    } else if (action === 'remove') {
      actionInfo = removeWatchItem(dataDir, args.repo);
    } else if (action === 'toggleGithub') {
      saveConfig(dataDir, {
        github: {
          ...(args.autoDiscoverMyIssues !== undefined ? { autoDiscoverMyIssues: Boolean(args.autoDiscoverMyIssues) } : {}),
          ...(args.myIssueLookbackDays !== undefined ? { myIssueLookbackDays: Number(args.myIssueLookbackDays) } : {}),
          ...(args.includeOwnRepoIssues !== undefined ? { includeOwnRepoIssues: Boolean(args.includeOwnRepoIssues) } : {}),
        },
      });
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
    if (Object.keys(uiPatch).length > 0) patch.ui = uiPatch;

    saveConfig(dataDir, patch);
    if (args.clearApiKey) {
      saveSecrets(dataDir, { apiKey: '' });
    } else if (typeof args.apiKey === 'string' && args.apiKey.trim()) {
      saveSecrets(dataDir, { apiKey: args.apiKey.trim() });
    }

    if (args.autoPollEnabled !== undefined || args.pollIntervalMinutes !== undefined) {
      scheduleAutoPoll(dataDir);
    }
    const snap = buildUiSnapshot(dataDir, { view: typeof args.view === 'string' && args.view ? args.view : 'settings' });
    return appResult(JSON.stringify(snap), snap);
  }

  if (name === 'pulse_ui_chat') {
    const chatRes = await sendPulseChat({
      dataDir,
      userText: args.text,
      replyToId: args.replyToId || '',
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

  return textResult(`未知工具：${name}`, true);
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
      const result = await handleToolCall(params?.name, params?.arguments || {});
      return sendResult(id, result);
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
        return sendError(id, -32602, `未知资源 URI：${uri || ''}`);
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

    return sendError(id, -32601, `Method not found: ${method}`);
  } catch (err) {
    if (method === 'tools/call') {
      return sendResult(id, textResult(`执行失败：${err?.message || err}`, true));
    }
    return sendError(id, -32603, err?.message || String(err));
  }
}

const bootDataDir = getDataDir();
ensureStore(bootDataDir);
scheduleAutoPoll(bootDataDir);
maybeRunStartupPoll(bootDataDir);

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    process.stderr.write(`[agy-pulse:mcp] JSON 解析失败: ${err?.message || err}\n`);
    return;
  }
  handleMessage(parsed).catch((err) => {
    process.stderr.write(`[agy-pulse:mcp] 处理请求异常: ${err?.message || err}\n`);
    if (parsed?.id !== undefined && parsed?.id !== null) {
      sendError(parsed.id, -32603, err?.message || String(err));
    }
  });
});
