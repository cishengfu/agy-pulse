import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import {
  appendMessage,
  archiveOldMessages,
  ensureStore,
  isDealMessage,
  listMessages,
  readArchivedMonth,
  readConfig,
  saveConfig,
} from '../lib/store.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-pulse-deals-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createMcpClient(t, dataDir) {
  const serverPath = path.join(REPO_ROOT, 'scripts', 'mcp-server.mjs');
  const child = spawn(process.execPath, [serverPath], {
    env: {
      ...process.env,
      AGY_PULSE_HOME: dataDir,
      AGY_PULSE_NO_STARTUP_POLL: '1',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdoutBuf = '';
  const pending = new Map();
  let nextId = 1;

  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk.toString('utf8');
    let nl;
    while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
      const line = stdoutBuf.slice(0, nl).trim();
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const resolver = pending.get(msg.id);
      if (resolver) {
        pending.delete(msg.id);
        resolver(msg);
      }
    }
  });

  t.after(() => {
    child.kill();
  });

  const rpc = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`RPC 超时: ${method}`));
      }, 8000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  return { rpc };
}

test('1. isDealMessage 准确识别好物捡漏来源与扩展协议并排除常规情报与对话', () => {
  assert.equal(isDealMessage({ kind: 'signal', source: 'xianyu-radar' }), true);
  assert.equal(isDealMessage({ kind: 'signal', source: 'deal-radar' }), true);
  assert.equal(isDealMessage({ kind: 'signal', source: 'deals' }), true);
  assert.equal(isDealMessage({ kind: 'signal', source: 'rss', meta: { channel: 'deals' } }), true);
  assert.equal(isDealMessage({ kind: 'signal', source: 'custom', meta: { category: 'deal-drop' } }), true);
  assert.equal(isDealMessage({ kind: 'signal', source: 'custom', meta: { category: 'xianyu-discovery' } }), true);

  assert.equal(isDealMessage({ kind: 'signal', source: 'github-release' }), false);
  assert.equal(isDealMessage({ kind: 'signal', source: 'github-issue' }), false);
  assert.equal(isDealMessage({ kind: 'signal', source: 'rss', meta: { category: 'ideal' } }), false);
  assert.equal(isDealMessage({ kind: 'signal', source: 'gmail' }), false);
  assert.equal(isDealMessage({ kind: 'signal', source: 'bilibili' }), false);
  assert.equal(isDealMessage({ kind: 'signal', source: 'porter' }), false);
  assert.equal(isDealMessage({ kind: 'chat', source: 'xianyu-radar' }), false);
  assert.equal(isDealMessage(null), false);
});

test('2. listMessages 隔离好物捡漏与常规情报，支持 counts.deals/dealsUnread 与 meta.brief 搜索', (t) => {
  const dir = makeTempDir(t);
  ensureStore(dir);

  appendMessage(dir, {
    id: 'pls-gh-1',
    ts: '2026-12-18T10:00:00.000Z',
    role: 'pulse',
    kind: 'signal',
    source: 'github-release',
    title: 'v1.0.0',
    body: '发布说明',
    meta: { brief: '常规仓库发版简报' },
    read: false,
  });
  appendMessage(dir, {
    id: 'pls-deal-1',
    ts: '2026-12-18T11:00:00.000Z',
    role: 'pulse',
    kind: 'signal',
    source: 'xianyu-radar',
    title: '🔥 闲鱼神漏｜¥1150 索尼 E 35mm F1.8 镜头',
    body: '判断：低于行情 38%',
    meta: { brief: '独特捡漏关键词Alpha ¥1150', tier: 'S', price: 1150, sourceName: '闲鱼' },
    read: false,
  });
  appendMessage(dir, {
    id: 'pls-deal-2',
    ts: '2026-12-18T12:00:00.000Z',
    role: 'pulse',
    kind: 'signal',
    source: 'custom-radar',
    title: '历史好价｜¥69 机械键盘',
    body: '详情',
    meta: { channel: 'deals', brief: '历史好价关键词Beta', tier: 'A', price: 69 },
    read: true,
  });

  const allRes = listMessages(dir, { filter: 'all' });
  assert.deepEqual(allRes.messages.map((m) => m.id), ['pls-gh-1']);
  assert.equal(allRes.counts.total, 3);
  assert.equal(allRes.counts.unread, 2);
  assert.equal(allRes.counts.signals, 1);
  assert.equal(allRes.counts.deals, 2);
  assert.equal(allRes.counts.dealsUnread, 1);

  const allWithDeals = listMessages(dir, { filter: 'all', includeDeals: true });
  assert.deepEqual(allWithDeals.messages.map((m) => m.id), ['pls-gh-1', 'pls-deal-1', 'pls-deal-2']);

  const sigRes = listMessages(dir, { filter: 'signals' });
  assert.deepEqual(sigRes.messages.map((m) => m.id), ['pls-gh-1']);

  const dealRes = listMessages(dir, { filter: 'deals' });
  assert.deepEqual(dealRes.messages.map((m) => m.id), ['pls-deal-1', 'pls-deal-2']);

  const unreadRes = listMessages(dir, { filter: 'unread' });
  assert.deepEqual(unreadRes.messages.map((m) => m.id), ['pls-gh-1', 'pls-deal-1']);

  const briefSearchAll = listMessages(dir, { filter: 'all', query: '独特捡漏关键词alpha' });
  assert.deepEqual(briefSearchAll.messages, []);

  const briefSearchDeals = listMessages(dir, { filter: 'deals', query: '独特捡漏关键词alpha' });
  assert.deepEqual(briefSearchDeals.messages.map((m) => m.id), ['pls-deal-1']);

  // 验证按月冷归档检索也支持 meta.brief（仅已读且未置顶的较旧消息会被冷归档）
  appendMessage(dir, {
    id: 'pls-gh-arch',
    ts: '2026-12-01T10:00:00.000Z',
    role: 'pulse',
    kind: 'signal',
    source: 'github-release',
    title: 'v0.9.0',
    body: '旧版说明',
    meta: { brief: '冷归档简报检索词Gamma' },
    read: true,
    pinned: false,
  });
  const arch = archiveOldMessages(dir, { hotWindowLimit: 3 });
  assert.equal(arch.archivedCount, 1);
  const archSearch = readArchivedMonth(dir, '2026-12', { query: '冷归档简报检索词gamma' });
  assert.equal(archSearch.total, 1);
  assert.equal(archSearch.messages[0].id, 'pls-gh-arch');
});

test('3. MCP 端到端验证 ui.privacyMode 持久化与 pulse_open(filter=deals)', async (t) => {
  const dir = makeTempDir(t);
  ensureStore(dir);
  assert.equal(readConfig(dir).ui.privacyMode, false);

  saveConfig(dir, { ui: { privacyMode: true } });
  assert.equal(readConfig(dir).ui.privacyMode, true);
  saveConfig(dir, { ui: { privacyMode: false } });

  appendMessage(dir, {
    id: 'pls-sig-mcp',
    kind: 'signal',
    source: 'github-release',
    title: '普通情报',
    body: '内容',
    read: false,
  });
  appendMessage(dir, {
    id: 'pls-deal-mcp',
    kind: 'signal',
    source: 'xianyu-radar',
    title: '🧭 侦探新发现｜¥29.16 Sons Of The Forest',
    body: '判断：超大折扣 -73%',
    meta: { tier: 'S', price: 29.16, category: 'xianyu-discovery' },
    read: false,
  });

  const client = createMcpClient(t, dir);
  const init = await client.rpc('initialize', { protocolVersion: '2024-11-05' });
  assert.equal(init.result.serverInfo.name, 'agy-pulse');

  const toolsList = await client.rpc('tools/list');
  const openTool = toolsList.result.tools.find((x) => x.name === 'pulse_open');
  assert.ok(openTool.inputSchema.properties.filter.enum.includes('deals'));
  const cfgTool = toolsList.result.tools.find((x) => x.name === 'pulse_ui_config');
  assert.equal(cfgTool.inputSchema.properties.privacyMode.type, 'boolean');

  const openedAll = await client.rpc('tools/call', {
    name: 'pulse_open',
    arguments: { filter: 'all' },
  });
  const snapAll = openedAll.result.structuredContent;
  assert.deepEqual(snapAll.messages.map((m) => m.id), ['pls-sig-mcp']);
  assert.equal(snapAll.counts.deals, 1);

  const opened = await client.rpc('tools/call', {
    name: 'pulse_open',
    arguments: { filter: 'deals' },
  });
  const snap = opened.result.structuredContent;
  assert.deepEqual(snap.messages.map((m) => m.id), ['pls-deal-mcp']);
  assert.equal(snap.counts.signals, 1);
  assert.equal(snap.counts.deals, 1);
  assert.equal(snap.counts.dealsUnread, 1);
  assert.equal(snap.config.ui.privacyMode, false);

  const prepared = await client.rpc('tools/call', {
    name: 'pulse_ui_transfer_prepare',
    arguments: { messageIds: ['pls-deal-mcp'], useAi: false },
  });
  assert.equal(prepared.result.isError, undefined);
  assert.deepEqual(prepared.result.structuredContent.draft.sourceMessageIds, ['pls-deal-mcp']);

  const markedDeal = await client.rpc('tools/call', {
    name: 'pulse_ui_mark',
    arguments: { action: 'read', id: 'pls-deal-mcp', filter: 'deals' },
  });
  assert.equal(markedDeal.result.structuredContent.counts.dealsUnread, 0);

  const cfgOn = await client.rpc('tools/call', {
    name: 'pulse_ui_config',
    arguments: { view: 'feed', privacyMode: true },
  });
  assert.equal(cfgOn.result.structuredContent.config.ui.privacyMode, true);
  assert.equal(cfgOn.result.structuredContent.view, 'feed');
  assert.equal(readConfig(dir).ui.privacyMode, true);

  const cfgOff = await client.rpc('tools/call', {
    name: 'pulse_ui_config',
    arguments: { view: 'settings', privacyMode: false },
  });
  assert.equal(cfgOff.result.structuredContent.config.ui.privacyMode, false);
  assert.equal(readConfig(dir).ui.privacyMode, false);
});

test('4. 前端 VM 沙盒：好物老消息明文修复、新消息保留、防偷窥一键切换、引用脱敏与失败回滚', async () => {
  const source = fs
    .readFileSync(new URL('../ui/src/app.js', import.meta.url), 'utf8')
    .replace(/^import\s*\{[^}]*\}\s*from\s*['"][^'"]+['"];/, '');

  const calls = [];
  let failConfig = false;
  const listeners = new Map();
  const root = { innerHTML: '', querySelector: () => null };
  const toast = { textContent: '', remove() {} };

  const makeBtn = (id) => ({
    addEventListener(event, fn) {
      listeners.set(`${id}:${event}`, fn);
    },
  });

  class MockApp {
    connect() { return new Promise(() => {}); }
    async callServerTool(call) {
      calls.push(JSON.parse(JSON.stringify(call)));
      if (call.name === 'pulse_ui_config') {
        if (failConfig) {
          return { isError: true, content: [{ type: 'text', text: '保存失败测试' }] };
        }
        return {
          structuredContent: {
            config: {
              ui: {
                contentWidthPercent: 100,
                leftMarginPx: 0,
                rightMarginPx: 0,
                privacyMode: Boolean(call.arguments.privacyMode),
              },
            },
          },
        };
      }
      return { structuredContent: {} };
    }
  }

  const document = {
    documentElement: {
      style: { setProperty() {} },
      setAttribute() {},
    },
    body: { appendChild() {} },
    getElementById(id) {
      if (id === 'app') return root;
      if (id === 'pulse-toast') return toast;
      if (id === 'btn-toggle-privacy' || id === 'btn-disable-privacy' || id === 'set-privacy-mode') {
        return makeBtn(id);
      }
      return null;
    },
    createElement() { return toast; },
    addEventListener() {},
    querySelectorAll() { return []; },
  };

  const panel = vm.runInNewContext(
    source + '\n;({ state, applySnapshot, render, handleTogglePrivacy, buildConversationalBrief })',
    {
      App: MockApp,
      document,
      setTimeout() { return 1; },
      clearTimeout() {},
      requestAnimationFrame(fn) { fn(); },
    }
  );

  const legacyDeal = {
    id: 'pls-legacy-1',
    ts: '2026-12-18T20:56:35+08:00',
    role: 'pulse',
    kind: 'signal',
    source: 'xianyu-radar',
    title: '🧭 侦探新发现（Steam 国区大幅折扣特惠）｜¥69.75 【-75% 折扣】Red Dead Redemption 2（Steam 国区特惠）',
    body: '来源：Steam 国区大幅折扣特惠\n判断：偏向个人卖家；🔥 超大折扣 -75%（原 ¥279）\n探索来源：公开情报 · Steam 国区大幅折扣特惠',
    meta: {
      brief: '¥69.75 偏向个人卖家；🔥 超大折扣 -75%（原 ¥279）',
      category: 'xianyu-discovery',
      sourceName: 'Steam 国区',
      tier: 'S',
      price: 69.75,
    },
    read: false,
    pinned: true,
    archived: false,
  };

  const newFormatDeal = {
    id: 'pls-new-1',
    ts: '2026-12-19T09:30:00+08:00',
    role: 'pulse',
    kind: 'signal',
    source: 'xianyu-radar',
    title: '🔥 闲鱼神漏｜¥1150 索尼 E 35mm F1.8 镜头 箱说全',
    body: '判断：低于行情 38%',
    meta: {
      brief: '🔥 **¥1150（比行情低38%） 索尼 E 35mm F1.8 镜头 箱说全** — 低于近期行情 38%',
      sourceName: '闲鱼',
      tier: 'S',
      price: 1150,
    },
    read: false,
    pinned: true,
    archived: false,
  };

  const senderMaskedDeal = {
    id: 'pls-sender-mask-1',
    ts: '2026-12-19T09:31:00+08:00',
    role: 'pulse',
    kind: 'signal',
    source: 'xianyu-radar',
    title: '👀 闲鱼好货｜¥880 Switch OLED 日版箱说全',
    body: '来源：闲鱼\n判断：偏向个人卖家；低于近期行情 25%',
    meta: {
      brief: '🔒 **发现 1 件 A 级数码硬件 · ¥880** · 已开启防偷窥，点开查看详情',
      sourceName: '闲鱼',
      tier: 'A',
      price: 880,
    },
    read: false,
    pinned: false,
    archived: false,
  };

  const replyToDeal = {
    id: 'pls-chat-1',
    ts: '2026-12-19T09:32:00+08:00',
    role: 'user',
    kind: 'chat',
    source: 'user',
    body: '这条值得冲吗？',
    replyToId: 'pls-legacy-1',
    read: true,
    pinned: false,
    archived: false,
  };

  panel.applySnapshot({
    view: 'feed',
    filter: 'deals',
    messages: [legacyDeal, newFormatDeal, senderMaskedDeal, replyToDeal],
    counts: { total: 4, unread: 3, signals: 0, deals: 3, dealsUnread: 3, pinned: 2, archived: 0 },
    config: {
      ui: { contentWidthPercent: 100, leftMarginPx: 0, rightMarginPx: 0, privacyMode: false },
      chat: { provider: 'none', hasApiKey: false },
    },
  });

  // 1) 明文态：老消息直接展示商品名并剥离出戏「偏向个人卖家」
  const legacyBrief = panel.buildConversationalBrief(legacyDeal);
  assert.match(legacyBrief, /Red Dead Redemption 2/);
  assert.match(legacyBrief, /¥69\.75/);
  assert.equal(legacyBrief.includes('偏向个人卖家'), false);

  // 2) 新格式消息：保留发件方 brief 不重复拼接
  assert.equal(panel.buildConversationalBrief(newFormatDeal), newFormatDeal.meta.brief);

  // 3) 发送端写了 🔒 脱敏简报，但面板关闭防偷窥时仍恢复明文商品名
  const unmaskedBrief = panel.buildConversationalBrief(senderMaskedDeal);
  assert.match(unmaskedBrief, /Switch OLED/);
  assert.match(unmaskedBrief, /¥880/);
  assert.equal(unmaskedBrief.startsWith('🔒'), false);

  // 渲染态检查：含好物捡漏档位徽章、S 级神漏、未读红点与默认明文
  assert.match(root.innerHTML, /data-filter="deals">好物捡漏 <span class="pill-badge">3<\/span>/);
  assert.match(root.innerHTML, /badge-deal-s">S 级神漏/);
  assert.match(root.innerHTML, /btn-toggle-privacy/);
  assert.match(root.innerHTML, /Red Dead Redemption 2/);
  assert.equal(root.innerHTML.includes('privacy-banner'), false);

  // 4) 点击防偷窥按钮开启：收起展开卡片、隐藏商品名和子来源芯片、展示提示横幅、引用脱敏并保存配置
  panel.state.expandedIds.add('pls-legacy-1');
  panel.state.replyToId = 'pls-legacy-1';
  await listeners.get('btn-toggle-privacy:click')();

  assert.equal(panel.state.privacyMode, true);
  assert.equal(panel.state.expandedIds.size, 0);
  assert.equal(calls.at(-1).name, 'pulse_ui_config');
  assert.deepEqual(calls.at(-1).arguments, { view: 'feed', privacyMode: true });
  assert.match(root.innerHTML, /btn-privacy-on/);
  assert.match(root.innerHTML, /privacy-banner/);
  assert.match(root.innerHTML, /防偷窥中 · 点击临时展开/);
  assert.match(root.innerHTML, /🔒 好物捡漏（防偷窥）/);
  assert.equal(root.innerHTML.includes('Red Dead Redemption 2'), false);
  assert.equal(root.innerHTML.includes('Steam 国区'), false);
  assert.equal(root.innerHTML.includes('索尼 E 35mm F1.8'), false);
  assert.equal(root.innerHTML.includes('Switch OLED'), false);

  // 5) 后端保存失败时自动回滚并提示错误
  failConfig = true;
  await listeners.get('btn-disable-privacy:click')();
  assert.equal(panel.state.privacyMode, true);
  assert.equal(toast.textContent, '保存失败测试');
  assert.equal(panel.state.savingPrivacy, false);

  // 6) 再次关闭防偷窥成功恢复明文
  failConfig = false;
  await listeners.get('btn-toggle-privacy:click')();
  assert.equal(panel.state.privacyMode, false);
  assert.match(root.innerHTML, /Red Dead Redemption 2/);
  assert.equal(root.innerHTML.includes('privacy-banner'), false);

  // 7) 「全部」标签提示已屏蔽好物，且空态下提供直达好物捡漏按钮
  panel.applySnapshot({
    view: 'feed',
    filter: 'all',
    query: '',
    messages: [],
    counts: { total: 3, unread: 0, signals: 0, deals: 3, dealsUnread: 0, pinned: 0, archived: 0 },
  }, { acceptFilter: true, acceptQuery: true });
  assert.match(root.innerHTML, /data-filter="all" title="日常情报与对话备忘（已屏蔽好物捡漏，请在「好物捡漏」标签查看）"/);
  assert.match(root.innerHTML, /当前另有 3 条好物捡漏收纳在「好物捡漏」分类中/);
  assert.match(root.innerHTML, /id="btn-all-show-deals">查看好物捡漏（3）</);
});
