import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { sendPulseChat } from '../lib/chat.mjs';
import { runPulsePoll } from '../lib/collectors/index.mjs';
import { buildReadOnlyContextSummary } from '../lib/context-bridge.mjs';
import {
  addWatchItem,
  appendMessage,
  deleteMessage,
  ensureStore,
  getPublicConfig,
  listMessages,
  markAllRead,
  parseRepoSlug,
  readConfig,
  readSecrets,
  saveConfig,
  saveSecrets,
  updateMessage,
} from '../lib/store.mjs';
import { installPlugin, resolveNodeRuntime } from '../scripts/install.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeTempDir(prefix = 'agy-pulse-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('1. 存储初始化、UTF-8 BOM 容错、dedupeKey 防重复与已读置顶归档统计', () => {
  const dir = makeTempDir();
  try {
    ensureStore(dir);
    assert.ok(fs.existsSync(path.join(dir, 'config.json')));
    assert.ok(fs.existsSync(path.join(dir, 'state.json')));
    assert.ok(fs.existsSync(path.join(dir, 'messages.jsonl')));

    // 写入带 UTF-8 BOM 的 config.json 验证容错
    const rawCfg = fs.readFileSync(path.join(dir, 'config.json'), 'utf8');
    fs.writeFileSync(path.join(dir, 'config.json'), '\uFEFF' + rawCfg, 'utf8');
    const cfg = readConfig(dir);
    assert.equal(cfg.pollIntervalMinutes, 60);
    assert.deepEqual(cfg.ui, { contentWidthPercent: 100, leftMarginPx: 0, rightMarginPx: 0, privacyMode: false });
    const clampedCfg = saveConfig(dir, { ui: { contentWidthPercent: 20, leftMarginPx: -10, rightMarginPx: 999 } });
    assert.deepEqual(clampedCfg.ui, { contentWidthPercent: 55, leftMarginPx: 0, rightMarginPx: 280, privacyMode: false });
    const clampedLeftCfg = saveConfig(dir, { ui: { leftMarginPx: 500 } });
    assert.deepEqual(clampedLeftCfg.ui, { contentWidthPercent: 55, leftMarginPx: 280, rightMarginPx: 280, privacyMode: false });

    const first = appendMessage(dir, {
      dedupeKey: 'gh:release:foo/bar:v1.0.0',
      source: 'github-release',
      title: 'v1.0.0 发布',
      body: '更新说明',
      read: false,
    });
    assert.equal(first.inserted, true);

    const dup = appendMessage(dir, {
      dedupeKey: 'gh:release:foo/bar:v1.0.0',
      source: 'github-release',
      title: 'v1.0.0 重复',
      body: '不应插入',
    });
    assert.equal(dup.inserted, false);
    assert.equal(dup.message.id, first.message.id);

    const second = appendMessage(dir, {
      dedupeKey: 'gh:issue:foo/bar#1:comment:99',
      source: 'github-issue',
      title: '新回复',
      body: '收到',
      read: false,
    });

    let snap = listMessages(dir);
    assert.equal(snap.counts.total, 2);
    assert.equal(snap.counts.unread, 2);

    updateMessage(dir, first.message.id, { pinned: true, read: true });
    snap = listMessages(dir);
    assert.equal(snap.counts.unread, 1);
    assert.equal(snap.counts.pinned, 1);

    updateMessage(dir, second.message.id, { archived: true });
    snap = listMessages(dir);
    assert.equal(snap.counts.total, 1);
    assert.equal(snap.counts.archived, 1);
    assert.equal(snap.counts.unread, 0);

    updateMessage(dir, second.message.id, { archived: false });
    const marked = markAllRead(dir);
    assert.equal(marked, 1);
    assert.equal(listMessages(dir).counts.unread, 0);

    assert.equal(deleteMessage(dir, second.message.id), true);
    assert.equal(listMessages(dir).counts.total, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('2. parseRepoSlug 合法提取与非法注入拦截', () => {
  assert.equal(parseRepoSlug('Leon-Ning-san/HomuraReader'), 'Leon-Ning-san/HomuraReader');
  assert.equal(parseRepoSlug('https://github.com/Cyletix/CyIME/releases/tag/1.15.107'), 'Cyletix/CyIME');
  assert.equal(parseRepoSlug('https://github.com/cishengfu/agy-pocket.git'), 'cishengfu/agy-pocket');

  assert.equal(parseRepoSlug('../evil/repo'), null);
  assert.equal(parseRepoSlug('owner/repo; rm -rf /'), null);
  assert.equal(parseRepoSlug('https://example.com/owner/repo'), null);
  assert.equal(parseRepoSlug('onlyowner'), null);
  assert.equal(parseRepoSlug(''), null);
});

test('3. 密钥隔离存储在 secrets.json，getPublicConfig 绝不泄漏明文 Key', () => {
  const dir = makeTempDir();
  try {
    ensureStore(dir);
    saveConfig(dir, { chat: { provider: 'gemini', model: 'gemini-2.5-flash' } });
    saveSecrets(dir, { apiKey: 'AIzaSyTestSecretKey123456' });

    assert.equal(readSecrets(dir).apiKey, 'AIzaSyTestSecretKey123456');
    const pub = getPublicConfig(dir);
    assert.equal(pub.chat.hasApiKey, true);
    assert.equal(pub.chat.apiKeyHint, '****3456');
    assert.equal('apiKey' in pub.chat, false);
    assert.equal(JSON.stringify(pub).includes('AIzaSyTestSecretKey123456'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('4. GitHub Collector Mock：Watchlist + 外部 Issue 评论/关闭 + 关联仓库 Release + 首次基线与幂等去重', async () => {
  const dir = makeTempDir();
  try {
    ensureStore(dir);
    addWatchItem(dir, { repo: 'owner-a/tool-a', note: '主力工具' });

    const now = new Date('2026-11-29T10:00:00Z');
    const mockGh = async (endpoint) => {
      if (endpoint === 'user') return { login: 'cishengfu' };
      if (endpoint.startsWith('user/starred?')) return [];
      if (endpoint === 'repos/owner-a/tool-a/releases/latest') {
        return {
          tag_name: 'v2.0.0',
          name: 'v2.0.0 Major',
          published_at: '2026-11-28T09:00:00Z',
          html_url: 'https://github.com/owner-a/tool-a/releases/tag/v2.0.0',
          body: '新增批量导入支持。',
        };
      }
      if (endpoint.startsWith('search/issues?')) {
        return {
          items: [
            {
              number: 16,
              title: '支持整文件夹 ZIP 导入',
              state: 'open',
              comments: 2,
              updated_at: '2026-11-27T12:00:00Z',
              html_url: 'https://github.com/ext-dev/homura/issues/16',
              repository_url: 'https://api.github.com/repos/ext-dev/homura',
            },
            {
              number: 8,
              title: '我自己仓库的 Issue 应默认跳过',
              state: 'open',
              comments: 1,
              updated_at: '2026-11-27T12:00:00Z',
              html_url: 'https://github.com/cishengfu/agy-pocket/issues/8',
              repository_url: 'https://api.github.com/repos/cishengfu/agy-pocket',
            },
            {
              number: 42,
              title: '修复旧问题',
              state: 'closed',
              comments: 0,
              closed_at: '2026-11-26T08:00:00Z',
              updated_at: '2026-11-26T08:00:00Z',
              html_url: 'https://github.com/ext-dev/closed-app/issues/42',
              repository_url: 'https://api.github.com/repos/ext-dev/closed-app',
            },
          ],
        };
      }
      if (endpoint.startsWith('repos/ext-dev/homura/issues/16/comments')) {
        return [
          {
            id: 1001,
            user: { login: 'cishengfu' },
            created_at: '2026-11-26T10:00:00Z',
            body: '我自己的提问',
            html_url: 'https://github.com/ext-dev/homura/issues/16#issuecomment-1001',
          },
          {
            id: 1002,
            user: { login: 'ext-dev' },
            created_at: '2026-11-28T11:00:00Z',
            body: '已在 v2.3.3 中支持按子文件夹保留层级导入。',
            html_url: 'https://github.com/ext-dev/homura/issues/16#issuecomment-1002',
          },
        ];
      }
      if (endpoint === 'repos/ext-dev/homura/releases/latest') {
        return {
          tag_name: 'v2.3.3',
          published_at: '2026-11-28T12:00:00Z',
          html_url: 'https://github.com/ext-dev/homura/releases/tag/v2.3.3',
          body: '支持保留层级导入多部漫画。',
        };
      }
      if (endpoint === 'repos/ext-dev/closed-app/releases/latest') {
        const e = new Error('HTTP 404 Not Found');
        e.status = 404;
        throw e;
      }
      if (endpoint === 'repos/ext-dev/closed-app/releases?per_page=10') {
        return [];
      }
      throw new Error(`Unexpected endpoint: ${endpoint}`);
    };

    const res1 = await runPulsePoll(dir, { ghExec: mockGh, now });
    assert.equal(res1.ok, true);
    assert.deepEqual(res1.warnings, []);
    assert.equal(res1.addedCount, 4);
    assert.ok(res1.addedMessages.some((m) => m.dedupeKey === 'gh:release:owner-a/tool-a:v2.0.0'));
    assert.ok(res1.addedMessages.some((m) => m.dedupeKey === 'gh:issue:ext-dev/homura#16:comment:1002'));
    assert.ok(res1.addedMessages.some((m) => m.dedupeKey === 'gh:release:ext-dev/homura:v2.3.3'));
    assert.ok(res1.addedMessages.some((m) => m.dedupeKey === 'gh:issue:ext-dev/closed-app#42:closed:2026-11-26T08:00:00Z'));
    assert.equal(res1.addedMessages.some((m) => m.meta?.repo === 'cishengfu/agy-pocket'), false);
    assert.ok(res1.addedMessages.every((m) => typeof m.meta?.brief === 'string' && m.meta.brief.length > 8));
    const issueMsg = res1.addedMessages.find((m) => m.dedupeKey === 'gh:issue:ext-dev/homura#16:comment:1002');
    assert.ok(issueMsg.meta.brief.includes('@ext-dev') && issueMsg.meta.brief.includes('ext-dev/homura #16'));

    // 二次巡检幂等去重：零新增
    const res2 = await runPulsePoll(dir, { ghExec: mockGh, now });
    assert.equal(res2.ok, true);
    assert.equal(res2.addedCount, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('5. 跨插件只读上下文桥：读取摘要且严格跳过 shadowPinned 隐私小抄', () => {
  const memDir = makeTempDir('agy-mem-');
  const spDir = makeTempDir('agy-sp-');
  try {
    fs.writeFileSync(path.join(memDir, 'projects.md'), '# 地图\n## [demo]\n- 正在推进测试\n', 'utf8');
    fs.writeFileSync(path.join(memDir, 'preferences.md'), '# 偏好\n- 喜欢简洁回答\n', 'utf8');

    const notesDir = path.join(spDir, 'notes');
    fs.mkdirSync(notesDir, { recursive: true });
    fs.writeFileSync(
      path.join(notesDir, 'note-1.md'),
      '---\ntitle: "公开待办-适配老游戏"\nstatus: "pending"\nshadowPinned: false\nworkspace: "demo"\nupdatedAt: "2026-11-29T10:00:00+08:00"\n---\n\n正文\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(notesDir, 'note-2.md'),
      '---\ntitle: "绝密影子小抄密码"\nstatus: "pending"\nshadowPinned: true\nworkspace: "demo"\nupdatedAt: "2026-11-29T11:00:00+08:00"\n---\n\n绝不可暴露\n',
      'utf8'
    );

    const summary = buildReadOnlyContextSummary({ memoryDir: memDir, scratchpadDir: spDir });
    assert.ok(summary.includes('正在推进测试'));
    assert.ok(summary.includes('喜欢简洁回答'));
    assert.ok(summary.includes('公开待办-适配老游戏'));
    assert.equal(summary.includes('绝密影子小抄密码'), false);
  } finally {
    fs.rmSync(memDir, { recursive: true, force: true });
    fs.rmSync(spDir, { recursive: true, force: true });
  }
});

test('6. 直聊引擎：未配置时平滑降级；Gemini/OpenAI 协议携带正确请求头与落盘', async () => {
  const dir = makeTempDir();
  try {
    ensureStore(dir);
    const sig = appendMessage(dir, {
      source: 'github-release',
      title: 'HOMURA v2.3.3',
      body: '支持保留层级导入',
    }).message;

    // 未配置密钥 -> note-only
    const noteRes = await sendPulseChat({
      dataDir: dir,
      userText: '先记一下周末试试',
      replyToId: sig.id,
    });
    assert.equal(noteRes.mode, 'note-only');
    assert.equal(noteRes.assistantMessage, null);

    // Gemini 协议
    saveConfig(dir, { chat: { provider: 'gemini', model: 'gemini-2.5-flash', includeMemoryContext: false } });
    saveSecrets(dir, { apiKey: 'gemini-test-key' });

    let capturedGeminiReq = null;
    const gemRes = await sendPulseChat({
      dataDir: dir,
      userText: '新版有什么要注意的？',
      replyToId: sig.id,
      fetchImpl: async (url, init) => {
        capturedGeminiReq = { url, init };
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: '建议先用两部漫画测试保留层级导入。' }] } }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      },
    });
    assert.equal(gemRes.mode, 'api');
    assert.equal(capturedGeminiReq.init.headers['x-goog-api-key'], 'gemini-test-key');
    assert.equal(capturedGeminiReq.url.includes('gemini-test-key'), false);
    assert.ok(gemRes.assistantMessage.body.includes('两部漫画测试'));

    // OpenAI 协议
    saveConfig(dir, { chat: { provider: 'openai', model: 'gpt-4o-mini', includeMemoryContext: false } });
    saveSecrets(dir, { apiKey: 'sk-openai-test' });
    let capturedOpenAiReq = null;
    const oaiRes = await sendPulseChat({
      dataDir: dir,
      userText: '好的收到',
      fetchImpl: async (url, init) => {
        capturedOpenAiReq = { url, init };
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: '不客气，随时喊我。' } }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      },
    });
    assert.equal(oaiRes.mode, 'api');
    assert.equal(capturedOpenAiReq.init.headers.Authorization, 'Bearer sk-openai-test');
    assert.equal(oaiRes.assistantMessage.meta.model, 'gpt-4o-mini');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function runHookProcess(dataDir) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(REPO_ROOT, 'scripts', 'hook-session-start.mjs')], {
      env: { ...process.env, AGY_PULSE_HOME: dataDir },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({ code, stdout, stderr });
    });
    child.stdin.write(JSON.stringify({ conversationId: 'conv-1', cwd: REPO_ROOT }));
    // 故意不立刻关闭 stdin，验证非阻塞立即退出
  });
}

test('7. SessionStart Hook：无未读时 0 注入，有未读时注入极薄路标且不阻塞 stdin', async () => {
  const dir = makeTempDir();
  try {
    ensureStore(dir);
    const emptyRes = await runHookProcess(dir);
    assert.equal(emptyRes.code, 0);
    assert.deepEqual(JSON.parse(emptyRes.stdout), {});

    appendMessage(dir, {
      source: 'github-release',
      title: '【新版发布】owner/repo v1.2.0',
      body: '详情',
      meta: { repo: 'owner/repo' },
      read: false,
    });

    const noticeRes = await runHookProcess(dir);
    assert.equal(noticeRes.code, 0);
    const parsed = JSON.parse(noticeRes.stdout);
    const msgText = parsed?.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.ok(msgText.includes('[AGY-Pulse 哈基信使 | 未读情报 1 条]'));
    assert.ok(msgText.length <= 350);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function panelForTest(t, tempDir) {
  const published = path.join(REPO_ROOT, 'ui', 'pulse.html');
  if (fs.existsSync(published)) return published;
  t.diagnostic('源码包缺少 ui/pulse.html，使用临时 HTML 夹具验证资源传输。');
  const stub = path.join(tempDir, 'pulse-fixture.html');
  fs.writeFileSync(stub, '<!doctype html><meta charset="utf-8"><title>哈基信使离线测试夹具</title>');
  return stub;
}

test('8. MCP Server 异步 stdio 往返测试（含工具、面板资源与密钥脱敏）', async t => {
  const dir = makeTempDir();
  const html = panelForTest(t, dir);
  const child = spawn(process.execPath, [path.join(REPO_ROOT, 'scripts', 'mcp-server.mjs')], {
    env: {
      ...process.env,
      AGY_PULSE_HOME: dir,
      AGY_PULSE_APP_HTML: html,
      AGY_PULSE_NO_STARTUP_POLL: '1',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const pending = new Map();
  let buf = '';
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString();
    const lines = buf.split('\n');
    buf = lines.pop() || '';
    for (const line of lines) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });

  const rpc = (id, method, params = {}) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`RPC timeout: ${method}`)), 5000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  try {
    const initRes = await rpc(1, 'initialize', { protocolVersion: '2024-11-05' });
    assert.equal(initRes.result.serverInfo.name, 'agy-pulse');

    const toolsRes = await rpc(2, 'tools/list');
    const names = toolsRes.result.tools.map((t) => t.name);
    assert.ok(names.includes('pulse_open'));
    assert.ok(names.includes('pulse_inbox'));
    assert.ok(names.includes('pulse_poll'));
    assert.ok(names.includes('pulse_watchlist'));

    const resRead = await rpc(3, 'resources/read', { uri: 'ui://agy-pulse/app.html' });
    assert.equal(resRead.result.contents[0].mimeType, 'text/html;profile=mcp-app');
    assert.ok(resRead.result.contents[0].text.includes('哈基信使'));

    const watchAdd = await rpc(4, 'tools/call', {
      name: 'pulse_watchlist',
      arguments: { action: 'add', repo: 'https://github.com/cishengfu/agy-pocket', note: '随身包' },
    });
    assert.ok(watchAdd.result.content[0].text.includes('cishengfu/agy-pocket'));

    const cfgSave = await rpc(5, 'tools/call', {
      name: 'pulse_ui_config',
      arguments: {
        provider: 'openai',
        model: 'gpt-4o-mini',
        apiKey: 'sk-super-secret-9988',
        contentWidthPercent: 80,
        leftMarginPx: 48,
        rightMarginPx: 175,
        view: 'feed',
      },
    });
    const cfgSnap = cfgSave.result.structuredContent;
    assert.equal(cfgSnap.config.chat.hasApiKey, true);
    assert.equal(cfgSnap.config.chat.apiKeyHint, '****9988');
    assert.deepEqual(cfgSnap.config.ui, { contentWidthPercent: 80, leftMarginPx: 48, rightMarginPx: 175, privacyMode: false });
    assert.equal(cfgSnap.view, 'feed');
    assert.equal(JSON.stringify(cfgSave).includes('sk-super-secret-9988'), false);

    const uiSnap = await rpc(6, 'tools/call', {
      name: 'pulse_ui_snapshot',
      arguments: {},
    });
    assert.equal(uiSnap.result.structuredContent.config.watchlist.length, 1);
  } finally {
    child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('9. installPlugin 安装脚本：文件完整性与 mcp_config/hooks 生成校验', async t => {
  const targetDir = makeTempDir('agy-pulse-inst-');
  const dataDir = makeTempDir('agy-pulse-data-');
  try {
    let runInstaller = installPlugin;
    const publishedLogo = path.join(REPO_ROOT, 'assets', 'logo.png');
    if (!fs.existsSync(path.join(REPO_ROOT, 'ui', 'pulse.html')) || !fs.existsSync(publishedLogo)) {
      const source = makeTempDir('agy-pulse-source-');
      t.after(() => fs.rmSync(source, { recursive: true, force: true }));
      t.diagnostic('使用临时源包验证真实安装脚本的复制与配置生成；缺失发行资源使用测试夹具。');
      for (const name of ['lib', 'scripts', 'README.md', 'plugin.json', 'rules']) {
        fs.cpSync(path.join(REPO_ROOT, name), path.join(source, name), { recursive: true });
      }
      fs.mkdirSync(path.join(source, 'ui'));
      fs.copyFileSync(panelForTest(t, source), path.join(source, 'ui', 'pulse.html'));
      const assets = path.join(source, 'assets');
      fs.mkdirSync(assets);
      const logo = path.join(assets, 'logo.png');
      if (fs.existsSync(publishedLogo)) fs.copyFileSync(publishedLogo, logo);
      else {
        t.diagnostic('缺少 assets/logo.png，使用临时 1×1 PNG 检查安装文件复制。');
        fs.writeFileSync(logo, Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j6lkAAAAASUVORK5CYII=',
          'base64'));
      }
      ({ installPlugin: runInstaller } = await import(pathToFileURL(path.join(source, 'scripts', 'install.mjs')).href));
    }
    const res = runInstaller({ targetDir, dataDir });
    assert.ok(fs.existsSync(path.join(res.targetDir, 'plugin.json')));
    assert.ok(fs.existsSync(path.join(res.targetDir, 'assets', 'logo.png')));
    assert.ok(fs.existsSync(path.join(res.targetDir, 'ui', 'pulse.html')));
    assert.ok(fs.existsSync(path.join(res.targetDir, 'rules', 'AGENTS.md')));
    assert.ok(fs.existsSync(path.join(res.targetDir, 'scripts', 'hook-session-start.mjs')));
    assert.ok(fs.existsSync(path.join(res.targetDir, 'scripts', 'mcp-server.mjs')));
    assert.ok(fs.existsSync(path.join(res.targetDir, 'scripts', 'poll-once.mjs')));

    const mcpCfg = JSON.parse(fs.readFileSync(path.join(res.targetDir, 'mcp_config.json'), 'utf8'));
    assert.equal(mcpCfg.mcpServers['agy-pulse'].env.AGY_PULSE_HOME, dataDir);
    assert.equal(mcpCfg.mcpServers['agy-pulse'].tools.pulse_inbox.eager, true);
    assert.equal(mcpCfg.mcpServers['agy-pulse'].tools.pulse_open.eager, false);

    const hooksCfg = JSON.parse(fs.readFileSync(path.join(res.targetDir, 'hooks.json'), 'utf8'));
    assert.equal(hooksCfg['agy-pulse'].SessionStart.length, 1);
    assert.ok(hooksCfg['agy-pulse'].SessionStart[0].command.includes('scripts/hook-session-start.mjs'));
  } finally {
    fs.rmSync(targetDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('10. resolveNodeRuntime 在 agy-node 模式下正确生成 MCP 与 Hook 运行时信息', () => {
  const normal = resolveNodeRuntime({}, '/usr/bin/node');
  assert.deepEqual(normal, {
    mcpCommand: '/usr/bin/node',
    mcpEnvExtra: {},
    hookExecPath: '/usr/bin/node',
  });

  const missingAppData = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-pulse-rt-'));
  try {
    const agyMode = resolveNodeRuntime(
      { ELECTRON_RUN_AS_NODE: '1', APPDATA: missingAppData },
      'C:\\Fake\\Antigravity.exe'
    );
    assert.equal(agyMode.mcpCommand, 'C:\\Fake\\Antigravity.exe');
    assert.deepEqual(agyMode.mcpEnvExtra, { ELECTRON_RUN_AS_NODE: '1' });
    assert.equal(agyMode.hookExecPath, 'agy-node');
  } finally {
    fs.rmSync(missingAppData, { recursive: true, force: true });
  }
});
