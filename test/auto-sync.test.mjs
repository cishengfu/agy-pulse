import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { appendMessage, saveConfig, saveSecrets } from '../lib/store.mjs';

const SERVER_PATH = fileURLToPath(new URL('../scripts/mcp-server.mjs', import.meta.url));
const APP_SRC = fs
  .readFileSync(new URL('../ui/src/app.js', import.meta.url), 'utf8')
  .replace(/^import\s*\{[^}]*\}\s*from '@modelcontextprotocol\/ext-apps';/, '');

function callMcp(dir, name, args = {}) {
  const proc = spawnSync(process.execPath, [SERVER_PATH], {
    input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) + '\n',
    timeout: 6000,
    encoding: 'utf8',
    env: { ...process.env, NODE_OPTIONS: '', AGY_PULSE_HOME: dir, AGY_PULSE_NO_STARTUP_POLL: '1' },
  });
  assert.ifError(proc.error);
  assert.equal(proc.status, 0, proc.stderr);
  const { result } = JSON.parse(proc.stdout);
  assert.ok(!result.isError, result.content?.[0]?.text);
  return result;
}

function createUiHarness(onToolCall) {
  const docListeners = new Map();
  const winListeners = new Map();
  const elementListeners = new Map();
  const toast = { id: 'pulse-toast', className: 'toast', textContent: '' };
  const appRoot = { innerHTML: '', querySelector() { return null; } };
  const scroller = { scrollHeight: 500, scrollTop: 480, clientHeight: 20 };

  let nextTimerId = 1;
  const timeouts = new Map();
  const intervals = new Map();
  const clearedTimeouts = [];
  const clearedIntervals = [];

  let appInstance = null;
  class MockApp {
    constructor() {
      appInstance = this;
    }
    async connect() {}
    getHostContext() { return {}; }
    getHostCapabilities() { return { message: true, openLinks: true }; }
    async callServerTool(call) {
      return onToolCall(call);
    }
  }

  function makeElement(id) {
    return {
      id,
      addEventListener(ev, fn) {
        const key = `${id}:${ev}`;
        const list = elementListeners.get(key) || [];
        list.push(fn);
        elementListeners.set(key, list);
      },
      getAttribute() { return ''; },
      classList: { toggle() {}, contains() { return false; } },
    };
  }

  const document = {
    visibilityState: 'hidden',
    activeElement: null,
    documentElement: {
      setAttribute() {},
      style: { setProperty() {} },
    },
    body: { appendChild() {} },
    getElementById(id) {
      if (id === 'app') return appRoot;
      if (id === 'pulse-toast') return toast;
      if (id === 'btn-refresh-now' || id === 'btn-toggle-layout' || id === 'btn-close-layout' ||
          id === 'btn-toggle-select' || id === 'btn-exit-select') {
        return makeElement(id);
      }
      return null;
    },
    querySelector(sel) {
      if (sel === '.main-scroll') return scroller;
      return null;
    },
    querySelectorAll() { return []; },
    addEventListener(ev, fn) {
      const list = docListeners.get(ev) || [];
      list.push(fn);
      docListeners.set(ev, list);
    },
  };

  const window = {
    addEventListener(ev, fn) {
      const list = winListeners.get(ev) || [];
      list.push(fn);
      winListeners.set(ev, list);
    },
    open() {},
  };

  const fakeSetTimeout = (fn, ms) => {
    const id = nextTimerId++;
    timeouts.set(id, { fn, ms });
    return id;
  };
  const fakeClearTimeout = (id) => {
    clearedTimeouts.push(id);
    timeouts.delete(id);
  };
  const fakeSetInterval = (fn, ms) => {
    const id = nextTimerId++;
    intervals.set(id, { fn, ms });
    return id;
  };
  const fakeClearInterval = (id) => {
    clearedIntervals.push(id);
    intervals.delete(id);
  };

  const exports = vm.runInNewContext(
    APP_SRC + '\n;({ state, app, syncIfChanged, refreshSnapshot, handleMarkAction, closeTransferModal, scheduleFocusSync })',
    {
      App: MockApp,
      URL,
      Element: function Element() {},
      document,
      window,
      setTimeout: fakeSetTimeout,
      clearTimeout: fakeClearTimeout,
      setInterval: fakeSetInterval,
      clearInterval: fakeClearInterval,
      applyDocumentTheme() {},
      applyHostStyleVariables() {},
    }
  );

  return {
    ...exports,
    appInstance,
    document,
    toast,
    docListeners,
    winListeners,
    elementListeners,
    timeouts,
    intervals,
    clearedTimeouts,
    clearedIntervals,
    async flushTimeouts(predicate = () => true) {
      for (const [id, entry] of [...timeouts.entries()]) {
        if (!predicate(entry)) continue;
        timeouts.delete(id);
        await entry.fn();
      }
      await new Promise((resolve) => setImmediate(resolve));
    },
    async triggerInterval() {
      for (const entry of [...intervals.values()]) {
        await entry.fn();
      }
      await new Promise((resolve) => setImmediate(resolve));
    },
    async clickElement(id) {
      const list = elementListeners.get(`${id}:click`) || [];
      const latest = list.at(-1);
      if (latest) {
        await latest();
      }
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

test('后端 pulse_ui_snapshot 支持 revision 指纹与 ifNoneMatch 增量校验（含 1 字符短密钥保护）', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-sync-mcp-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  appendMessage(dir, { id: 'pls-20261201-000001', kind: 'signal', role: 'pulse', title: '初始消息', read: false });

  const first = callMcp(dir, 'pulse_ui_snapshot', { filter: 'all', query: '' }).structuredContent;
  assert.match(first.revision, /^[a-f0-9]{16}$/);
  assert.equal(first.messages.length, 1);

  const hit = callMcp(dir, 'pulse_ui_snapshot', {
    filter: 'all',
    query: '',
    ifNoneMatch: first.revision,
  }).structuredContent;
  assert.equal(hit.unchanged, true);
  assert.equal(hit.revision, first.revision);
  assert.equal(hit.messages, undefined);

  const otherFilter = callMcp(dir, 'pulse_ui_snapshot', {
    filter: 'unread',
    query: '',
    ifNoneMatch: first.revision,
  }).structuredContent;
  assert.equal(otherFilter.unchanged, undefined);
  assert.notEqual(otherFilter.revision, first.revision);
  assert.equal(otherFilter.messages.length, 1);

  appendMessage(dir, { id: 'pls-20261201-000002', kind: 'signal', role: 'pulse', title: '后台新情报', read: false });
  const updated = callMcp(dir, 'pulse_ui_snapshot', {
    filter: 'all',
    query: '',
    ifNoneMatch: first.revision,
  }).structuredContent;
  assert.equal(updated.unchanged, undefined);
  assert.notEqual(updated.revision, first.revision);
  assert.equal(updated.messages.length, 2);
  assert.ok(updated.messages.some((m) => m.id === 'pls-20261201-000002'));

  saveConfig(dir, { chat: { provider: 'openai' } });
  saveSecrets(dir, { apiKey: 'e' });
  const withShortKey = callMcp(dir, 'pulse_ui_snapshot', { filter: 'all', query: '' }).structuredContent;
  assert.match(withShortKey.revision, /^[a-f0-9]{16}$/);
  const shortKeyHit = callMcp(dir, 'pulse_ui_snapshot', {
    filter: 'all',
    query: '',
    ifNoneMatch: withShortKey.revision,
  }).structuredContent;
  assert.equal(shortKeyHit.unchanged, true);
  assert.equal(shortKeyHit.revision, withShortKey.revision);
});

test('前端切回可见/轮询自动同步新消息、交互防打断、手动刷新与票据防乱序', async () => {
  const calls = [];
  let serverRevision = '1111111111111111';
  let serverMessages = [
    { id: 'm1', kind: 'signal', role: 'pulse', title: '旧消息', body: 'body1', ts: '2026-12-01T00:00:00Z', read: false },
  ];
  let deferredSnapshot = null;

  const ui = createUiHarness(async (call) => {
    calls.push(JSON.parse(JSON.stringify(call)));
    if (call.name === 'pulse_ui_snapshot') {
      if (deferredSnapshot) {
        return new Promise((resolve) => {
          deferredSnapshot.resolve = resolve;
        });
      }
      if (call.arguments?.ifNoneMatch && call.arguments.ifNoneMatch === serverRevision) {
        return { structuredContent: { unchanged: true, revision: serverRevision } };
      }
      return {
        structuredContent: {
          view: 'feed',
          filter: call.arguments?.filter || 'all',
          query: call.arguments?.query || '',
          revision: serverRevision,
          messages: serverMessages.map((m) => ({ ...m })),
          counts: { total: serverMessages.length, unread: serverMessages.filter((m) => !m.read).length },
        },
      };
    }
    if (call.name === 'pulse_ui_mark') {
      serverMessages = serverMessages.map((m) => (m.id === call.arguments.id ? { ...m, read: true } : m));
      serverRevision = '3333333333333333';
      return {
        structuredContent: {
          view: 'feed',
          filter: 'all',
          query: '',
          revision: serverRevision,
          messages: serverMessages.map((m) => ({ ...m })),
          counts: { total: serverMessages.length, unread: 0 },
        },
      };
    }
    return { structuredContent: {} };
  });

  // 等待 boot() 内 await app.connect() 跑完并注册监听与定时器
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ui.toast.textContent, '');

  assert.ok(ui.docListeners.has('visibilitychange'));
  assert.ok(ui.winListeners.has('focus'));
  assert.equal(ui.intervals.size, 1);
  assert.equal([...ui.intervals.values()][0].ms, 3000);

  // 注入初始快照
  ui.app.ontoolresult({
    structuredContent: {
      view: 'feed',
      filter: 'all',
      query: '',
      revision: serverRevision,
      messages: serverMessages.map((m) => ({ ...m })),
      counts: { total: 1, unread: 1 },
    },
  });
  assert.equal(ui.state.lastRevision, '1111111111111111');

  // 1. 后台新增消息后，切回可见态触发防抖同步
  serverMessages = [
    ...serverMessages,
    { id: 'm2', kind: 'signal', role: 'pulse', title: '后台新消息', body: 'body2', ts: '2026-12-01T00:05:00Z', read: false },
  ];
  serverRevision = '2222222222222222';
  ui.document.visibilityState = 'visible';
  for (const fn of ui.docListeners.get('visibilitychange')) fn();
  await ui.flushTimeouts((entry) => entry.ms === 300);

  const autoSyncCall = calls.find((c) => c.name === 'pulse_ui_snapshot' && c.arguments?.ifNoneMatch === '1111111111111111');
  assert.ok(autoSyncCall);
  assert.equal(ui.state.messages.length, 2);
  assert.equal(ui.state.lastRevision, '2222222222222222');
  assert.equal(ui.toast.textContent, '已同步 1 条新动态');

  // 2. 3 秒定时轮询（数据未变时传 ifNoneMatch 命中 unchanged）
  const beforePollCount = calls.length;
  await ui.triggerInterval();
  assert.equal(calls.length, beforePollCount + 1);
  assert.equal(calls.at(-1).arguments.ifNoneMatch, '2222222222222222');

  // 3. 交互防打断：弹窗 / 版面浮窗 / 多选 / 输入框聚焦时暂缓同步并标记 pendingAutoSync
  const guards = [
    () => { ui.state.transferModal = { title: '草稿' }; },
    () => { ui.state.transferModal = null; ui.state.layoutOpen = true; },
    () => { ui.state.layoutOpen = false; ui.state.selectMode = true; },
    () => { ui.state.selectMode = false; ui.document.activeElement = { tagName: 'TEXTAREA' }; },
  ];
  for (const enterGuard of guards) {
    enterGuard();
    ui.state.pendingAutoSync = false;
    const countBefore = calls.length;
    await ui.syncIfChanged('poll');
    assert.equal(calls.length, countBefore);
    assert.equal(ui.state.pendingAutoSync, true);
  }
  ui.document.activeElement = null;

  // 交互结束后（如关闭转存弹窗）自动补刷
  ui.state.transferModal = { title: '草稿' };
  serverMessages = [
    ...serverMessages,
    { id: 'm3', kind: 'signal', role: 'pulse', title: '延迟同步消息', body: 'body3', ts: '2026-12-01T00:06:00Z', read: false },
  ];
  serverRevision = '2222222222222223';
  await ui.syncIfChanged('poll');
  assert.equal(ui.state.pendingAutoSync, true);
  ui.closeTransferModal();
  await ui.flushTimeouts((entry) => entry.ms === 300);
  assert.equal(ui.state.messages.length, 3);
  assert.equal(ui.state.pendingAutoSync, false);

  // 4. 点击顶栏纯本地「刷新」按钮：不传 ifNoneMatch，绝不调用 pulse_ui_poll
  serverMessages = [
    ...serverMessages,
    { id: 'm4', kind: 'signal', role: 'pulse', title: '手动刷新可见', body: 'body4', ts: '2026-12-01T00:07:00Z', read: false },
  ];
  serverRevision = '2222222222222224';
  await ui.clickElement('btn-refresh-now');
  const lastCall = calls.at(-1);
  assert.equal(lastCall.name, 'pulse_ui_snapshot');
  assert.equal(Object.hasOwn(lastCall.arguments, 'ifNoneMatch'), false);
  assert.ok(!calls.some((c) => c.name === 'pulse_ui_poll'));
  assert.equal(ui.state.messages.length, 4);
  assert.equal(ui.toast.textContent, '已刷新，新增 1 条动态');

  // 5. 票据防乱序：syncIfChanged 在途期间用户执行标已读，迟到快照不覆盖新状态
  deferredSnapshot = {};
  const inflightSync = ui.syncIfChanged('poll');
  await ui.handleMarkAction('read', 'm1');
  assert.equal(ui.state.messages.find((m) => m.id === 'm1')?.read, true);

  const resolveStale = deferredSnapshot.resolve;
  deferredSnapshot = null;
  resolveStale({
    structuredContent: {
      view: 'feed',
      filter: 'all',
      query: '',
      revision: 'stale-rev',
      messages: [
        { id: 'm1', kind: 'signal', role: 'pulse', title: '旧消息', body: 'body1', ts: '2026-12-01T00:00:00Z', read: false },
      ],
      counts: { total: 1, unread: 1 },
    },
  });
  await inflightSync;
  assert.equal(ui.state.messages.find((m) => m.id === 'm1')?.read, true);
  assert.equal(ui.state.lastRevision, '3333333333333333');

  // 6. 面板卸载时清理定时器
  await ui.app.onteardown();
  assert.equal(ui.state.autoSyncTimer, null);
  assert.equal(ui.intervals.size, 0);
});

test('侧边栏直进（无 toolresult）首帧 loading 不吞贴底，且切回消息流自动滚到底部', async () => {
  const docListeners = new Map();
  const winListeners = new Map();
  const navHandlers = new Map();
  const scroller = { scrollHeight: 960, scrollTop: 0, clientHeight: 320 };
  const appRoot = {
    innerHTML: '',
    querySelector(sel) {
      return sel === '.main-scroll' ? scroller : null;
    },
  };
  const toast = { id: 'pulse-toast', className: 'toast', textContent: '' };
  const timeouts = new Map();
  const intervals = new Map();
  const rafQueue = [];
  let nextTimerId = 1;

  const serverMessages = [
    { id: 'm1', kind: 'signal', role: 'pulse', title: '旧情报', body: 'b1', ts: '2026-12-01T00:00:00Z', read: false },
    { id: 'm2', kind: 'signal', role: 'pulse', title: '最新情报', body: 'b2', ts: '2026-12-01T00:10:00Z', read: false },
  ];

  class MockApp {
    async connect() {}
    getHostContext() { return {}; }
    getHostCapabilities() { return { message: true, openLinks: true }; }
    async callServerTool(call) {
      if (call.name === 'pulse_ui_snapshot') {
        return {
          structuredContent: {
            view: 'feed',
            filter: call.arguments?.filter || 'all',
            query: call.arguments?.query || '',
            revision: 'rev-sidebar-1',
            messages: serverMessages.map((m) => ({ ...m })),
            counts: { total: 2, unread: 2 },
          },
        };
      }
      return { structuredContent: {} };
    }
  }

  function makeNavBtn(view) {
    return {
      getAttribute(attr) {
        return attr === 'data-nav' ? view : null;
      },
      addEventListener(ev, fn) {
        if (ev === 'click') navHandlers.set(view, fn);
      },
    };
  }

  const document = {
    visibilityState: 'visible',
    activeElement: null,
    documentElement: { setAttribute() {}, style: { setProperty() {} } },
    body: { appendChild() {} },
    getElementById(id) {
      if (id === 'app') return appRoot;
      if (id === 'pulse-toast') return toast;
      return null;
    },
    querySelector(sel) {
      return sel === '.main-scroll' ? scroller : null;
    },
    querySelectorAll(sel) {
      if (sel === '[data-nav]') {
        return [makeNavBtn('feed'), makeNavBtn('watchlist'), makeNavBtn('settings')];
      }
      return [];
    },
    addEventListener(ev, fn) {
      const list = docListeners.get(ev) || [];
      list.push(fn);
      docListeners.set(ev, list);
    },
  };

  const window = {
    addEventListener(ev, fn) {
      const list = winListeners.get(ev) || [];
      list.push(fn);
      winListeners.set(ev, list);
    },
    open() {},
  };

  const ui = vm.runInNewContext(
    APP_SRC + '\n;({ state, app, render })',
    {
      App: MockApp,
      URL,
      Element: function Element() {},
      document,
      window,
      requestAnimationFrame(fn) {
        rafQueue.push(fn);
        return rafQueue.length;
      },
      setTimeout(fn, ms) {
        const id = nextTimerId++;
        timeouts.set(id, { fn, ms });
        return id;
      },
      clearTimeout(id) {
        timeouts.delete(id);
      },
      setInterval(fn, ms) {
        const id = nextTimerId++;
        intervals.set(id, { fn, ms });
        return id;
      },
      clearInterval(id) {
        intervals.delete(id);
      },
      applyDocumentTheme() {},
      applyHostStyleVariables() {},
    }
  );

  // boot() 同步阶段：loading 骨架已渲染，但 shouldScrollBottom 绝不能被提前清掉
  assert.equal(ui.state.loading, true);
  assert.equal(ui.state.shouldScrollBottom, true);

  await new Promise((resolve) => setImmediate(resolve));

  // 触发 350ms 侧边栏直进兜底拉取
  for (const [id, entry] of [...timeouts.entries()]) {
    if (entry.ms === 350) {
      timeouts.delete(id);
      await entry.fn();
    }
  }
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(ui.state.loading, false);
  assert.equal(ui.state.messages.length, 2);
  assert.equal(ui.state.shouldScrollBottom, false);
  assert.equal(scroller.scrollTop, 960);
  assert.equal(rafQueue.length > 0, true);

  // 切到 watchlist 再切回 feed，验证自动贴底且 rAF 补帧生效
  scroller.scrollTop = 120;
  navHandlers.get('watchlist')();
  assert.equal(ui.state.view, 'watchlist');

  scroller.scrollTop = 0;
  scroller.scrollHeight = 1080;
  navHandlers.get('feed')();
  assert.equal(ui.state.view, 'feed');
  assert.equal(scroller.scrollTop, 1080);

  scroller.scrollTop = 50;
  scroller.scrollHeight = 1200;
  while (rafQueue.length > 0) {
    rafQueue.shift()();
  }
  assert.equal(scroller.scrollTop, 1200);

  await ui.app.onteardown();
});
