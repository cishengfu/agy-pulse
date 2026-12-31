import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_GEMINI_MODEL,
  DEFAULT_OPENAI_MODEL,
  callChatApi,
} from '../lib/chat.mjs';
import {
  NOTIFY_CONVERSATION_TTL_MS,
  NOTIFY_STATE_FILENAME,
  evaluatePreInvocationNotice,
  pruneNotifyState,
} from '../lib/notifier.mjs';
import {
  ARCHIVE_DIRNAME,
  UNREAD_SUMMARY_FILENAME,
  appendMessage,
  archiveOldMessages,
  deleteMessage,
  listArchiveMonths,
  listMessages,
  markAllRead,
  markMessagesRead,
  readArchivedMonth,
  readUnreadSummary,
  saveConfig,
  updateMessage,
} from '../lib/store.mjs';
import { MAX_UI_BYTES } from '../scripts/build-ui.mjs';
import { buildSessionStartNotice } from '../scripts/hook-session-start.mjs';
import { installPlugin } from '../scripts/install.mjs';
import { App, LATEST_PROTOCOL_VERSION } from '../ui/src/mcp-bridge.js';

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));

function makeTempDir(t, prefix = 'pulse-maint-') {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function startMcpServer(serverPath, dataDir) {
  const child = spawn(process.execPath, [serverPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      NODE_OPTIONS: '',
      AGY_PULSE_HOME: dataDir,
      AGY_PULSE_NO_STARTUP_POLL: '1',
    },
  });
  const pending = new Map();
  const rl = readline.createInterface({ input: child.stdout });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const msg = JSON.parse(trimmed);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const { resolve } = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
      }
    } catch {
      // ignore
    }
  });
  let nextId = 1;
  return {
    child,
    rpc(method, params = {}) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`MCP timeout: ${method}`));
        }, 6000);
        pending.set(id, {
          resolve: (msg) => {
            clearTimeout(timer);
            resolve(msg);
          },
        });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    },
    close() {
      rl.close();
      child.kill();
    },
  };
}

test('1. 安装态（无 package.json）MCP serverInfo.version 精确读取 plugin.json，且 mcp_config 工具清单完整', async (t) => {
  const tmp = makeTempDir(t);
  const targetDir = path.join(tmp, 'installed-plugin');
  const dataDir = path.join(tmp, 'data');

  installPlugin({ targetDir, dataDir });
  assert.equal(fs.existsSync(path.join(targetDir, 'package.json')), false);

  const pluginJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'plugin.json'), 'utf8'));
  const sourceMcp = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'mcp_config.json'), 'utf8'));
  const installedMcp = JSON.parse(fs.readFileSync(path.join(targetDir, 'mcp_config.json'), 'utf8'));

  const expectedEager = {
    pulse_open: false,
    pulse_inbox: true,
    pulse_poll: false,
    pulse_watchlist: false,
    pulse_sources: false,
    pulse_ingest: false,
  };
  for (const [toolName, eager] of Object.entries(expectedEager)) {
    assert.equal(sourceMcp.mcpServers['agy-pulse'].tools[toolName]?.eager, eager, `源码 mcp_config 缺少 ${toolName}`);
    assert.equal(installedMcp.mcpServers['agy-pulse'].tools[toolName]?.eager, eager, `安装态 mcp_config 缺少 ${toolName}`);
  }

  const client = startMcpServer(path.join(targetDir, 'scripts', 'mcp-server.mjs'), dataDir);
  t.after(() => client.close());
  const initRes = await client.rpc('initialize', { protocolVersion: '2024-11-05' });
  assert.equal(initRes.result.serverInfo.name, 'agy-pulse');
  assert.equal(initRes.result.serverInfo.version, pluginJson.version);
  assert.notEqual(initRes.result.serverInfo.version, '0.1.0');
});

test('2. 未读摘要缓存 unread-summary.json 命中时零读取 messages.jsonl，外改自动失效重建', (t) => {
  const dir = makeTempDir(t);
  const m1 = appendMessage(dir, { kind: 'signal', title: '未读一', read: false }).message;
  const m2 = appendMessage(dir, { kind: 'signal', title: '未读二', read: false }).message;
  appendMessage(dir, { kind: 'chat', role: 'user', body: '备忘', read: true });

  const summaryPath = path.join(dir, UNREAD_SUMMARY_FILENAME);
  const ledgerPath = path.join(dir, 'messages.jsonl');
  assert.equal(fs.existsSync(summaryPath), true);

  // Mock readFileSync 统计对 messages.jsonl 的读取次数：缓存命中期间必须为 0
  let ledgerReadCount = 0;
  const origReadFileSync = fs.readFileSync;
  const mockRead = t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (typeof file === 'string' && path.resolve(file) === path.resolve(ledgerPath)) {
      ledgerReadCount++;
    }
    return origReadFileSync.call(fs, file, ...args);
  });

  const summary = readUnreadSummary(dir);
  assert.equal(summary.cacheHit, true);
  assert.equal(summary.unreadCount, 2);
  assert.deepEqual(summary.unreadIds, [m1.id, m2.id]);
  assert.equal(ledgerReadCount, 0);

  const pre = evaluatePreInvocationNotice(dir, { conversationId: 'conv-fast' });
  assert.equal(pre.emit, true);
  assert.equal(pre.unreadCount, 2);
  assert.equal(ledgerReadCount, 0);

  const startNotice = buildSessionStartNotice(dir);
  assert.match(startNotice, /未读情报 2 条/);
  assert.equal(ledgerReadCount, 0);

  mockRead.mock.restore();

  // 更新/标已读/删除均实时同步缓存
  markMessagesRead(dir, [m1.id]);
  assert.equal(readUnreadSummary(dir).unreadCount, 1);
  updateMessage(dir, m2.id, { archived: true });
  assert.equal(readUnreadSummary(dir).unreadCount, 0);

  const m3 = appendMessage(dir, { kind: 'signal', title: '未读三', read: false }).message;
  assert.equal(readUnreadSummary(dir).unreadCount, 1);
  deleteMessage(dir, m3.id);
  assert.equal(readUnreadSummary(dir).unreadCount, 0);

  // 模拟外部直接向 messages.jsonl 追加一条未读消息（绕过 store 写入）
  const externalRow = JSON.stringify({
    id: 'pls-20261213-ext001',
    ts: '2026-12-13T08:00:00.000Z',
    role: 'pulse',
    kind: 'signal',
    source: 'rss',
    title: '外部注入未读',
    body: 'body',
    read: false,
    archived: false,
    pinned: false,
  });
  fs.appendFileSync(ledgerPath, `${externalRow}\n`, 'utf8');

  const rebuilt = readUnreadSummary(dir);
  assert.equal(rebuilt.cacheHit, false);
  assert.equal(rebuilt.unreadCount, 1);
  assert.deepEqual(rebuilt.unreadIds, ['pls-20261213-ext001']);
  // 回填后再次读取立刻命中缓存
  const hitAgain = readUnreadSummary(dir);
  assert.equal(hitAgain.cacheHit, true);
  assert.equal(hitAgain.unreadCount, 1);
});

test('3. notify-state.json 僵尸会话自动过期清理与 pruneNotifyState 手动清理', (t) => {
  const dir = makeTempDir(t);
  const statePath = path.join(dir, NOTIFY_STATE_FILENAME);
  const now = new Date('2026-12-13T12:00:00.000Z');
  const staleIso = new Date(now.getTime() - NOTIFY_CONVERSATION_TTL_MS - 60_000).toISOString();
  const freshIso = new Date(now.getTime() - 2 * 3600_000).toISOString();

  fs.writeFileSync(
    statePath,
    JSON.stringify({
      schemaVersion: 1,
      globalNotifiedIds: [],
      conversations: {
        'zombie-1': { notifiedIds: ['m-old-1'], activeNotice: true, updatedAt: staleIso },
        'zombie-2': { notifiedIds: ['m-old-2'], activeNotice: true, updatedAt: 'invalid-ts' },
        'fresh-1': { notifiedIds: ['m-fresh'], activeNotice: true, updatedAt: freshIso },
      },
      latestUnread: { count: 0, updatedAt: freshIso },
    }),
    'utf8'
  );

  // 未读为 0 时，任意新会话触发 PreInvocation 自动扫除超期僵尸会话，保留近期活跃会话以便撤单
  const res = evaluatePreInvocationNotice(dir, { conversationId: 'conv-other' }, { now });
  assert.equal(res.emit, false);
  const afterAuto = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.deepEqual(Object.keys(afterAuto.conversations), ['fresh-1']);

  // clearAllWhenNoUnread 可在未读清零时清空所有剩余滞留会话
  const pruned = pruneNotifyState(dir, { now, clearAllWhenNoUnread: true });
  assert.equal(pruned.removedCount, 1);
  assert.equal(pruned.remainingCount, 0);
  const afterManual = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.deepEqual(afterManual.conversations, {});

  // 存在未读时，clearAllWhenNoUnread 绝不误清未读期的活跃会话
  appendMessage(dir, { kind: 'signal', title: '新未读', read: false });
  evaluatePreInvocationNotice(dir, { conversationId: 'conv-live' }, { now });
  const keepLive = pruneNotifyState(dir, { now, clearAllWhenNoUnread: true });
  assert.equal(keepLive.removedCount, 0);
  assert.equal(keepLive.remainingCount, 1);
  markAllRead(dir);
});

test('4. messages.jsonl 按月冷归档（只归档不删除，保留未读/置顶）与 MCP 历史月份翻查', async (t) => {
  const dir = makeTempDir(t);
  saveConfig(dir, { storage: { hotWindowLimit: 50 } });

  // 写入 62 条消息：前 20 条跨 2026-10/2026-11（其中 1 条未读、1 条置顶），其余 42 条在 2026-12
  const unreadOld = appendMessage(dir, {
    ts: '2026-10-01T08:00:00.000Z',
    kind: 'signal',
    title: '十月未读保留',
    read: false,
  }).message;
  const pinnedOld = appendMessage(dir, {
    ts: '2026-10-02T08:00:00.000Z',
    kind: 'signal',
    title: '十月置顶保留',
    read: true,
    pinned: true,
  }).message;

  for (let i = 1; i <= 8; i++) {
    appendMessage(dir, {
      ts: `2026-10-${String(i + 2).padStart(2, '0')}T08:00:00.000Z`,
      kind: 'signal',
      title: `十月已读情报-${i}`,
      body: `十月正文-${i}`,
      read: true,
    });
  }
  for (let i = 1; i <= 10; i++) {
    appendMessage(dir, {
      ts: `2026-11-${String(i).padStart(2, '0')}T08:00:00.000Z`,
      kind: 'signal',
      title: `十一月已读情报-${i}`,
      body: `十一月关键字-${i}`,
      read: true,
    });
  }
  for (let i = 1; i <= 42; i++) {
    appendMessage(dir, {
      ts: `2026-12-${String((i % 12) + 1).padStart(2, '0')}T${String(i % 24).padStart(2, '0')}:00:00.000Z`,
      kind: 'signal',
      title: `十二月热消息-${i}`,
      read: true,
    });
  }

  // 热文件应自动滚动归档，未读和置顶必须保留在热文件中
  const hot = listMessages(dir, { includeArchived: true });
  assert.ok(hot.messages.some((m) => m.id === unreadOld.id), '旧未读消息绝不能移出热文件');
  assert.ok(hot.messages.some((m) => m.id === pinnedOld.id), '旧置顶消息绝不能移出热文件');
  assert.equal(hot.counts.unread, 1);
  assert.equal(hot.counts.pinned, 1);

  const months = listArchiveMonths(dir);
  assert.ok(months.length >= 2);
  const archivedSum = months.reduce((sum, item) => sum + item.count, 0);
  // 总消息数 62 条 100% 守恒（只归档不删除）
  assert.equal(hot.messages.length + archivedSum, 62);
  assert.ok(fs.existsSync(path.join(dir, ARCHIVE_DIRNAME, '2026-10.jsonl')));

  const oct = readArchivedMonth(dir, '2026-10');
  assert.equal(oct.messages.length, 8);
  const octSearch = readArchivedMonth(dir, '2026-10', { query: '十月已读情报-3' });
  assert.equal(octSearch.messages.length, 1);

  // 非法月份名必须被拦截
  assert.throws(() => readArchivedMonth(dir, '../secrets'), /无效的归档月份/);

  // 显式调用 archiveOldMessages 支持更小窗口二次归档
  const manualRot = archiveOldMessages(dir, { hotWindowLimit: 30 });
  assert.ok(manualRot.archivedCount > 0);
  const totalAfterManual =
    listMessages(dir, { includeArchived: true }).messages.length +
    listArchiveMonths(dir).reduce((s, m) => s + m.count, 0);
  assert.equal(totalAfterManual, 62);

  // MCP 端到端翻查冷归档 + ifNoneMatch 校验
  const client = startMcpServer(path.join(REPO_ROOT, 'scripts', 'mcp-server.mjs'), dir);
  t.after(() => client.close());
  await client.rpc('initialize', { protocolVersion: '2024-11-05' });

  const snapRes = await client.rpc('tools/call', {
    name: 'pulse_ui_snapshot',
    arguments: { archiveMonth: '2026-10' },
  });
  const snap = snapRes.result.structuredContent;
  assert.equal(snap.archiveMonth, '2026-10');
  assert.equal(snap.messages.length, 8);
  assert.ok(snap.archiveMonths.some((m) => m.month === '2026-10'));

  const unchangedRes = await client.rpc('tools/call', {
    name: 'pulse_ui_snapshot',
    arguments: { archiveMonth: '2026-10', ifNoneMatch: snap.revision },
  });
  assert.equal(unchangedRes.result.structuredContent.unchanged, true);
});

test('5. 直聊默认模型预设已更新为主流新模型，且完整保留任意模型 ID 与自定义 Base URL', async () => {
  assert.equal(DEFAULT_GEMINI_MODEL, 'gemini-3.8-flash');
  assert.equal(DEFAULT_OPENAI_MODEL, 'gpt-5.4-mini');

  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(init.body) });
    const isGemini = String(url).includes(':generateContent');
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      body: new ReadableStream({
        start(controller) {
          const payload = isGemini
            ? { candidates: [{ content: { parts: [{ text: 'OK' }] } }] }
            : { choices: [{ message: { content: 'OK' } }] };
          controller.enqueue(new TextEncoder().encode(JSON.stringify(payload)));
          controller.close();
        },
      }),
    };
  };

  const gDefault = await callChatApi({
    provider: 'gemini',
    apiKey: 'demo-g-key',
    systemPrompt: 'sys',
    turns: [{ role: 'user', text: 'hi' }],
    fetchImpl: fakeFetch,
  });
  assert.equal(gDefault.model, 'gemini-3.8-flash');
  assert.match(calls[0].url, /gemini-3\.8-flash:generateContent$/);

  const oDefault = await callChatApi({
    provider: 'openai',
    apiKey: 'demo-o-key',
    systemPrompt: 'sys',
    turns: [{ role: 'user', text: 'hi' }],
    fetchImpl: fakeFetch,
  });
  assert.equal(oDefault.model, 'gpt-5.4-mini');
  assert.equal(calls[1].body.model, 'gpt-5.4-mini');

  const custom = await callChatApi({
    provider: 'openai',
    baseUrl: 'https://relay.example.com/v1',
    model: 'vendor/custom-model:latest',
    apiKey: 'demo-custom-key',
    systemPrompt: 'sys',
    turns: [{ role: 'user', text: 'hi' }],
    fetchImpl: fakeFetch,
  });
  assert.equal(custom.model, 'vendor/custom-model:latest');
  assert.equal(calls[2].url, 'https://relay.example.com/v1/chat/completions');

  const appSrc = fs.readFileSync(path.join(REPO_ROOT, 'ui', 'src', 'app.js'), 'utf8');
  assert.match(appSrc, /data-preset-model="gemini-3\.8-flash"/);
  assert.match(appSrc, /data-preset-model="gemini-4-neon"/);
  assert.match(appSrc, /data-preset-model="gpt-5\.4-mini"/);
  assert.match(appSrc, /data-preset-model="gpt-6\.1-terra"/);
  assert.doesNotMatch(appSrc, /gemini-2\.5-flash|gpt-4o-mini|gpt-5-mini/);
});

test('6. 零依赖 MCP App 桥接协议握手完整，且 ui/pulse.html 实测体积 <= 120 KiB 无 zod 残留', async () => {
  // 1) 构建产物与依赖断言
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.devDependencies?.['@modelcontextprotocol/ext-apps'], undefined);

  const htmlPath = path.join(REPO_ROOT, 'ui', 'pulse.html');
  // Measure the shipped file before decoding, normalizing line endings or rebuilding it.
  const file = fs.readFileSync(htmlPath);
  const bytes = file.length;
  assert.equal(MAX_UI_BYTES, 122_880);
  assert.ok(bytes > 0 && bytes <= MAX_UI_BYTES, `ui/pulse.html 体积 ${bytes} bytes 超过上限 ${MAX_UI_BYTES} bytes`);
  assert.ok(bytes <= 120 * 1024, `ui/pulse.html 体积 ${bytes} bytes 超过 120 KiB 目标`);
  const html = new TextDecoder('utf-8', { fatal: true }).decode(file);
  assert.match(html, /<meta charset="utf-8"/i);
  assert.match(html, /追踪清单/);
  assert.doesNotMatch(html, /\r|<script\b[^>]*\bsrc\s*=|<link\b[^>]*\brel=["']stylesheet/i);
  assert.equal(html.match(/<script\b/gi)?.length, 1);
  assert.equal(html.match(/<\/script\b/gi)?.length, 1);
  assert.equal(html.match(/<\/style\b/gi)?.length, 1);
  assert.doesNotMatch(html, /@modelcontextprotocol\/ext-apps|zod\/v4|cfWorkerProvider/);

  // 2) 零依赖 mcp-bridge 协议握手、工具调用、通知与 teardown 闭环验证
  const listeners = new Set();
  const prevWindow = globalThis.window;
  const sentToHost = [];
  const hostTarget = {
    postMessage(msg) {
      sentToHost.push(msg);
      queueMicrotask(() => {
        if (msg.method === 'ui/initialize') {
          dispatchFromHost({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: LATEST_PROTOCOL_VERSION,
              hostInfo: { name: 'antigravity-test', version: '2.0.0' },
              hostCapabilities: { message: { text: {} }, openLinks: {} },
              hostContext: { theme: 'dark', styles: { variables: { '--color-background-primary': '#111' } } },
            },
          });
        } else if (msg.method === 'tools/call') {
          dispatchFromHost({
            jsonrpc: '2.0',
            method: 'notifications/progress',
            params: { progressToken: msg.id, progress: 1, total: 2 },
          });
          dispatchFromHost({
            jsonrpc: '2.0',
            id: msg.id,
            result: { structuredContent: { ok: true, echo: msg.params.name } },
          });
        } else if (msg.method === 'ui/open-link' || msg.method === 'ui/message') {
          dispatchFromHost({ jsonrpc: '2.0', id: msg.id, result: {} });
        }
      });
    },
  };
  function dispatchFromHost(data) {
    for (const fn of [...listeners]) fn({ source: hostTarget, data });
  }
  globalThis.window = {
    parent: hostTarget,
    addEventListener(type, fn) {
      if (type === 'message') listeners.add(fn);
    },
    removeEventListener(type, fn) {
      if (type === 'message') listeners.delete(fn);
    },
  };

  try {
    const app = new App({ name: 'agy-pulse', version: '0.4.2' }, {}, { autoResize: false });
    const events = [];
    app.ontoolresult = (p) => events.push(['toolresult', p]);
    app.onhostcontextchanged = (p) => events.push(['ctx', p]);
    app.onteardown = async () => {
      events.push(['teardown']);
      return { ok: true };
    };

    await app.connect();
    assert.equal(app.getHostContext()?.theme, 'dark');
    assert.equal(Boolean(app.getHostCapabilities()?.message), true);
    assert.equal(Boolean(app.getHostCapabilities()?.openLinks), true);
    assert.ok(sentToHost.some((m) => m.method === 'ui/notifications/initialized'));

    const toolRes = await app.callServerTool({ name: 'pulse_ui_snapshot', arguments: { filter: 'all' } });
    assert.equal(toolRes.structuredContent.ok, true);
    assert.equal(toolRes.structuredContent.echo, 'pulse_ui_snapshot');

    await app.openLink({ url: 'https://github.com/cishengfu/agy-pulse' });
    await app.sendMessage({ role: 'user', content: [{ type: 'text', text: 'hello' }] });

    dispatchFromHost({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { content: [] } });
    dispatchFromHost({ jsonrpc: '2.0', method: 'ui/notifications/host-context-changed', params: { theme: 'light' } });
    dispatchFromHost({ jsonrpc: '2.0', id: 99, method: 'ui/resource-teardown', params: {} });
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(app.getHostContext()?.theme, 'light');
    assert.equal(events.length, 3);
    assert.ok(sentToHost.some((m) => m.id === 99 && m.result?.ok === true));

    app.close();
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }
});
