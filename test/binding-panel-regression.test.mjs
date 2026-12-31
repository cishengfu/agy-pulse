import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';

test('升级沿用合法绑定，非法绑定写前停机，显式参数可以修正绑定', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-binding-'));
  const target = path.join(root, 'target');
  const home = path.join(root, 'home');
  t.mock.method(os, 'homedir', () => home);
  const dirs = ['src', 'src/lib', 'src/scripts', 'src/rules', 'src/ui', 'target'];
  const files = [];
  t.after(() => {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    for (const entry of [root, ...dirs.map(dir => path.join(root, dir)), ...files]) {
      assert.equal(fs.lstatSync(entry).isSymbolicLink(), false);
    }
    for (const file of files) fs.unlinkSync(file);
    for (const dir of dirs.reverse()) fs.rmdirSync(path.join(root, dir));
    fs.rmdirSync(root);
  });
  for (const dir of dirs) fs.mkdirSync(path.join(root, dir));
  function put(name, content) {
    const file = path.join(root, name);
    fs.writeFileSync(file, content);
    files.push(file);
  }

  // 原样加载安装入口。源包只提供占位资源，数据初始化和安装写入由替身记录。
  put('src/scripts/install.mjs', fs.readFileSync(new URL('../scripts/install.mjs', import.meta.url)));
  for (const file of ['plugin.json', 'README.md', 'rules/AGENTS.md', 'ui/pulse.html',
    'scripts/mcp-server.mjs', 'scripts/hook-session-start.mjs', 'scripts/hook-pre-invocation.mjs', 'scripts/poll-once.mjs']) put('src/' + file, '');
  put('src/lib/store.mjs', `
    export const initialized = [], writes = new Map();
    export function ensureStore(dir) { initialized.push(dir); }
    export function atomicWriteFile(file, data) { writes.set(file, data); }
  `);
  put('target/plugin.json', '{"name":"agy-pulse"}');
  put('target/mcp_config.json', '{}');
  const { parseArgs, installPlugin } = await import(pathToFileURL(path.join(root, 'src/scripts/install.mjs')));
  const { initialized, writes } = await import(pathToFileURL(path.join(root, 'src/lib/store.mjs')));
  const config = path.join(target, 'mcp_config.json');
  const run = (...args) => {
    writes.clear();
    initialized.length = 0;
    return installPlugin(parseArgs(['--target', target, ...args]));
  };
  const previous = path.join(root, '自选 A');
  const next = path.join(root, 'B');
  const bind = value => fs.writeFileSync(config, JSON.stringify({ mcpServers: {
    'agy-pulse': { env: { AGY_PULSE_HOME: value, KEEP: 'local' } }, other: { command: 'untouched' },
  } }));
  assert.equal(run().dataDir, path.join(home, '.agy-pulse'));
  bind(previous);
  for (const args of [[], [], ['--data-dir', next]]) {
    const expected = args.length ? next : previous;
    assert.equal(run(...args).dataDir, expected);
    assert.deepEqual(initialized, [expected]);
    const servers = JSON.parse(writes.get(config)).mcpServers;
    assert.equal(servers['agy-pulse'].env.AGY_PULSE_HOME, expected);
    assert.equal(servers['agy-pulse'].env.KEEP, 'local');
    assert.equal(servers.other.command, 'untouched');
    fs.writeFileSync(config, writes.get(config));
  }

  for (const bad of [null, 0, '', ' ', 'relative', 'C:relative', previous + '\0', target, config, previous + '/../other']) {
    bind(bad);
    assert.throws(() => run(), /AGY_PULSE_HOME|冲突|不是目录/);
    assert.deepEqual(initialized, []);
    assert.equal(writes.size, 0);
  }
  assert.equal(run('--data-dir', next).dataDir, next);
});

function panel() {
  const toast = {};
  const root = { querySelector() { return null; } };
  const box = { addEventListener(type, fn) { if (type === 'change') this.change = fn; } };
  const document = {
    documentElement: { style: { setProperty() {} } },
    querySelectorAll() { return []; },
    getElementById(id) {
      if (id === 'app') return root;
      if (id === 'pulse-toast') return toast;
      if (id === 'chk-bili-autoread-porter') return box;
      return null;
    },
  };
  class App {
    connect() { return new Promise(() => {}); }
    async callServerTool(call) {
      this.lastCall = structuredClone(call);
      if (this.result instanceof Error) throw this.result;
      return this.result;
    }
  }
  const source = fs.readFileSync(new URL('../ui/src/app.js', import.meta.url), 'utf8')
    .replace(/^import\s*\{[^}]*\}\s*from\s*['"][^'"]+['"];/, '');
  const { app, state } = vm.runInNewContext(source + '\n;({ app, state })', {
    App, document, URL, setTimeout() {}, clearTimeout() {},
  });
  return { app, state, root, box, toast };
}

test('搬运自动已读开关双向失败回滚，重试成功按服务端快照回显', async () => {
  const { app, state, root, box, toast } = panel();
  const snapshot = enabled => ({ structuredContent: { view: 'watchlist', config: {
    watchlist: [], collectors: { bilibili: { sources: [], autoReadOnPorterSuccess: enabled } },
  } } });
  app.ontoolresult(snapshot(true));
  for (const next of [false, true]) {
    for (const failure of [new Error('offline'), { isError: true }, { isError: true, ...snapshot(next) }, {}, snapshot(!next)]) {
      box.checked = next;
      app.result = failure;
      const pending = box.change({ target: box });
      const disabledWhileSaving = box.disabled;
      await pending;
      assert.deepEqual(app.lastCall, { name: 'pulse_ui_sources', arguments: {
        action: 'toggle', collector: 'bilibili', autoReadOnPorterSuccess: next,
      } });
      assert.equal(box.checked, !next);
      assert.equal(disabledWhileSaving, true);
      assert.equal(box.disabled, false);
      assert.equal(state.config.collectors.bilibili.autoReadOnPorterSuccess, !next);
      assert.match(toast.textContent, /失败|无法连接/);
    }
    box.checked = next;
    app.result = snapshot(next);
    await box.change({ target: box });
    assert.equal(state.config.collectors.bilibili.autoReadOnPorterSuccess, next);
    const tag = root.innerHTML.match(/<input\b[^>]*id="chk-bili-autoread-porter"[^>]*>/)[0];
    assert.equal(/\bchecked\b/.test(tag), next);
  }
});

test('全败回执折叠时显示搬运工摘要，展开可见失败数和明细', () => {
  const { app, state, root } = panel();
  const receipt = {
    id: 'fixture-receipt', kind: 'signal', source: 'porter', read: false,
    title: '哈基搬运工本批入库 0 项，失败 1 项', body: '- ❌ 虚构样片：校验失败',
    meta: { brief: '本批入库 0 项，失败 1 项。请查看失败明细后重试。' },
  };
  const result = { structuredContent: { messages: [receipt], view: 'feed' } };
  app.ontoolresult(result);
  assert.ok(root.innerHTML.includes(receipt.meta.brief));
  assert.doesNotMatch(root.innerHTML, /全部校验通过/);
  state.expandedIds.add(receipt.id);
  app.ontoolresult(result);
  assert.ok(root.innerHTML.includes(receipt.title));
  assert.match(root.innerHTML, /虚构样片：校验失败/);
});
