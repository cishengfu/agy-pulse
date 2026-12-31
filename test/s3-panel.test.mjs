import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import vm from 'node:vm';
import { buildUi, MAX_UI_BYTES } from '../scripts/build-ui.mjs';

const read = (file) => fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const script = (html) => html.match(/<script>([\s\S]*?)<\/script>/i)[1];

test('UTF-8 保留中文、结束标签与链接，CRLF 模板生成 LF，超限一字节不覆盖旧成品', async (t) => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'pulse-s3-ui-'));
  const src = path.join(dir, 'src');
  const out = path.join(dir, 'pulse.html');
  const template = path.join(src, 'template.html');
  fs.mkdirSync(src);
  t.after(() => {
    for (const file of [out, template, path.join(src, 'app.js'), path.join(src, 'styles.css')]) {
      if (fs.existsSync(file)) fs.unlinkSync(file);
    }
    fs.rmdirSync(src);
    fs.rmdirSync(dir);
  });
  const value = '中文</ScRiPt> https://github.com/demo/example?x=1&y=2';
  fs.writeFileSync(path.join(src, 'app.js'), `globalThis.value = ${JSON.stringify(value)};`);
  fs.writeFileSync(path.join(src, 'styles.css'), '.x::before { content: "文字"; }');
  const lf = read('ui/src/template.html').replace(/\r\n?/g, '\n');
  fs.writeFileSync(template, lf.replaceAll('\n', '\r\n'));
  const bytes = await buildUi(dir);
  const html = fs.readFileSync(out, 'utf8');
  assert.equal(bytes, Buffer.byteLength(html));
  assert.ok(html.includes('中文') && html.includes('文字'));
  assert.doesNotMatch(html, /\r/);
  assert.equal(html.match(/<\/script/gi)?.length, 1);
  const context = {};
  vm.runInNewContext(script(html), context);
  assert.equal(context.value, value);
  fs.writeFileSync(template, lf);
  await buildUi(dir);
  assert.equal(fs.readFileSync(out, 'utf8'), html);

  const edge = lf + ' '.repeat(MAX_UI_BYTES - bytes);
  fs.writeFileSync(template, edge);
  assert.equal(await buildUi(dir), 122_880);
  const good = fs.readFileSync(out);
  fs.writeFileSync(template, edge + ' ');
  await assert.rejects(buildUi(dir), /122881 bytes.*122880 bytes/);
  assert.deepEqual(fs.readFileSync(out), good);
});

// Run the shipped script and MCP bridge. Only the host transport and DOM are simulated.
async function panel(openLinks = true) {
  let receive, controls, html;
  const calls = [];
  const opened = [];
  const toast = { remove() {} };
  const host = { postMessage(msg) { calls.push(structuredClone(msg)); } };
  const root = {
    querySelector() { return null; },
    set innerHTML(markup) {
      html = markup;
      controls = [...markup.matchAll(/<(?:button|input|select|div)\b[^>]*>/gi)].map(([tag]) => {
        const attrs = Object.fromEntries([...tag.matchAll(/\s([\w-]+)(?:="([^"]*)")?/g)].map(([, key, val]) => [key, val ?? '']));
        const handlers = {};
        return {
          checked: Object.hasOwn(attrs, 'checked'),
          classList: { toggle() {} },
          getAttribute(key) { return attrs[key] ?? null; },
          addEventListener(type, fn) { handlers[type] = fn; },
          fire(type) { return handlers[type]({ target: this, stopPropagation() {} }); },
        };
      });
    },
  };
  const byId = (id) => controls.find((el) => el.getAttribute('id') === id);
  const byAttr = (key) => controls.filter((el) => el.getAttribute(key) !== null);
  vm.runInNewContext(script(read('ui/pulse.html')), {
    URL, setTimeout() {}, clearTimeout() {},
    window: {
      parent: host,
      addEventListener(type, fn) { if (type === 'message') receive = fn; },
      open(...args) { opened.push(args); },
    },
    document: {
      documentElement: { style: { setProperty() {} } },
      addEventListener() {},
      getElementById(id) { return id === 'app' ? root : id === 'pulse-toast' ? toast : byId(id); },
      querySelectorAll(selector) { return byAttr(selector.slice(1, -1)); },
    },
  });
  const event = (data) => receive({ source: host, data: { jsonrpc: '2.0', ...structuredClone(data) } });
  const reply = (req, result) => event({ id: req.id, result });
  const init = calls.shift();
  assert.equal(init.method, 'ui/initialize');
  reply(init, { hostCapabilities: openLinks ? { openLinks: {} } : {} });
  await setImmediate();
  assert.equal(calls.shift().method, 'ui/notifications/initialized');
  return {
    byId, byAttr, reply, calls, opened, toast, version: init.params.appInfo.version,
    reject(req) { event({ id: req.id, error: { code: -32603, message: 'mock host error' } }); },
    get html() { return html; },
    show(snapshot) { event({ method: 'ui/notifications/tool-result', params: { structuredContent: snapshot } }); },
  };
}

function snapshot() {
  return {
    view: 'watchlist',
    state: { githubUser: 'old-user', githubSync: { login: 'demo-user', coveredRepos: 37, nextCursor: 40, retryAfter: null } },
    config: {
      github: { enabled: true, autoTrackStarred: true, autoDiscoverMyIssues: true, includeOwnRepoIssues: false,
        myIssueLookbackDays: 45, maxStarredRepos: 70, excludeRepos: ['demo/keep'] },
      watchlist: [{ repo: 'demo/keep', trackReleases: true, note: '<手动追更>' }],
    },
  };
}

test('成品握手与版本清单一致，优先展示本轮账号、累计基线和手动仓，兼容旧快照', async () => {
  const p = await panel();
  const lock = JSON.parse(read('package-lock.json'));
  for (const version of [p.version, JSON.parse(read('plugin.json')).version, JSON.parse(read('package.json')).version,
    lock.version, lock.packages[''].version]) assert.equal(version, '0.6.0');
  const snap = snapshot();
  p.show(snap);
  for (const label of ['@demo-user', '已覆盖 37 个仓库', '上限 70 个', '排除 1 个', '下轮继续巡检', '&lt;手动追更&gt;', '最近 45 天']) {
    assert.ok(p.html.includes(label), label);
  }
  assert.ok(!p.html.includes('old-user'));
  assert.equal(p.byAttr('data-watch-track')[0].checked, true);
  snap.state.githubSync = { login: '<fake>', coveredRepos: 0, retryAfter: new Date(Date.now() + 900_000).toISOString() };
  p.show(snap);
  assert.ok(p.html.includes('@&lt;fake&gt;') && p.html.includes('已覆盖 0 个仓库') && p.html.includes('后可重试'));
  p.show({ view: 'watchlist', state: { githubUser: 'legacy' }, config: { watchlist: [], github: {} } });
  assert.ok(p.html.includes('@legacy') && p.html.includes('覆盖数待同步') && p.html.includes('上限 100 个'));
  assert.equal(p.byId('chk-auto-starred').checked, true);
  assert.deepEqual(p.calls, []);
});

test('总闸、标星、Issue、手动追更分别提交单个设置，保留备注及其他选项', async () => {
  const p = await panel();
  const snap = snapshot();
  p.show(snap);
  for (const [id, args] of [
    ['chk-auto-starred', { action: 'toggleStarred', autoTrackStarred: false }],
    ['chk-auto-issues', { action: 'toggleGithub', autoDiscoverMyIssues: false }],
    ['chk-own-repo-issues', { action: 'toggleGithub', includeOwnRepoIssues: true }],
    ['sel-lookback-days', { action: 'toggleGithub', myIssueLookbackDays: 30 }],
    [null, { action: 'add', repo: 'demo/keep', trackReleases: false }],
    ['chk-github-enabled', { action: 'toggleGithub', enabled: false }],
  ]) {
    const input = id ? p.byId(id) : p.byAttr('data-watch-track')[0];
    if (args.myIssueLookbackDays) input.value = '30';
    else input.checked = !input.checked;
    const change = input.fire('change');
    assert.equal(input.disabled, true);
    const req = p.calls.shift();
    assert.deepEqual(req.params, { name: 'pulse_ui_watchlist', arguments: args });
    const { action, repo, ...patch } = args;
    Object.assign(repo ? snap.config.watchlist[0] : snap.config.github, patch);
    p.reply(req, { structuredContent: snap });
    await change;
    assert.ok(p.toast.textContent.includes('已更新'));
  }
  assert.ok(p.html.includes('巡检已暂停') && p.html.includes('&lt;手动追更&gt;'));
  assert.equal(p.byId('chk-auto-starred').checked, false);
  assert.equal(p.byId('chk-github-enabled').checked, false);
  assert.equal(p.byAttr('data-watch-track')[0].checked, false);
  assert.deepEqual(p.calls, []);
});

test('保存报错、缺快照或开关回执不符时，恢复最后确认的值', async () => {
  const p = await panel();
  p.show(snapshot());
  for (const [getInput, result] of [
    [() => p.byId('chk-auto-starred'), { isError: true, content: [{ text: 'mock failure' }] }],
    [() => p.byId('chk-github-enabled'), {}],
    [() => p.byAttr('data-watch-track')[0], { structuredContent: snapshot() }],
  ]) {
    const input = getInput();
    input.checked = false;
    const change = input.fire('change');
    p.reply(p.calls.shift(), result);
    await change;
    assert.equal(getInput().checked, true);
    assert.ok(p.toast.textContent.includes('未能确认'));
  }
});

const repoUrl = 'https://github.com/demo/project';
const message = {
  id: 'card', kind: 'signal', source: 'github-issue', title: '项目更新', body: '新回复',
  url: `${repoUrl}/issues/2`, meta: { repo: 'demo/project', starHint: true, repoUrl },
};

test('单次提醒只在点击时打开仓库，气泡与详情均可直达，原始链接仍可用，绝不代点 Star', async () => {
  for (const useHost of [true, false]) {
    const p = await panel(useHost);
    p.show({ view: 'feed', messages: [message] });
    assert.ok(p.html.includes('手动标星'));
    assert.deepEqual(p.calls, []);
    assert.deepEqual(p.opened, []);
    const click = async (url) => {
      const btn = p.byAttr('data-open-url').find((el) => el.getAttribute('data-open-url') === url);
      const pending = btn.fire('click');
      if (useHost) {
        const req = p.calls.shift();
        assert.equal(req.method, 'ui/open-link');
        assert.deepEqual(req.params, { url });
        p.reply(req, {});
      } else {
        assert.deepEqual(p.opened.shift(), [url, '_blank', 'noopener,noreferrer']);
      }
      await pending;
    };
    await click(repoUrl);
    await p.byAttr('data-toggle-expand')[0].fire('click');
    assert.equal(p.byAttr('data-open-url').length, 2);
    await click(message.url);
    await click(repoUrl);
    assert.deepEqual(p.calls, []);
    assert.deepEqual(p.opened, []);
  }
});

test('宿主拒绝打开时提示失败，不自动重试或改走浏览器', async () => {
  const p = await panel();
  p.show({ view: 'feed', messages: [message] });
  const pending = p.byAttr('data-open-url')[0].fire('click');
  const request = p.calls.shift();
  assert.equal(request.method, 'ui/open-link');
  p.reject(request);
  await pending;
  assert.ok(p.toast.textContent.includes('无法在宿主外打开链接'));
  assert.deepEqual(p.calls, []);
  assert.deepEqual(p.opened, []);
});

test('旧卡、伪造来源、非布尔标记、不匹配或危险的仓库链接均不出现提醒', async () => {
  const p = await panel();
  const show = (meta, source = 'github-release') => p.show({ view: 'feed', messages: [{ ...message, source, meta }] });
  show(message.meta);
  assert.equal(p.byAttr('data-open-url').length, 1);
  show(message.meta, 'rss');
  assert.equal(p.byAttr('data-open-url').length, 0);
  for (const patch of [
    { starHint: undefined }, { starHint: 'true' }, { starHint: false }, { repo: 123 },
    { repo: 'demo/..', repoUrl: 'https://github.com/demo/..' }, { repoUrl: 'javascript:alert(1)' },
    { repoUrl: 'https://github.com.evil.invalid/demo/project' }, { repoUrl: 'https://github.com/demo/other' },
    { repoUrl: 'https://user@github.com/demo/project' }, { repoUrl: `${repoUrl}/star` }, { repoUrl: undefined },
  ]) {
    show({ ...message.meta, ...patch });
    assert.equal(p.byAttr('data-open-url').length, 0);
    assert.ok(!p.html.includes('手动标星'));
  }
  assert.deepEqual(p.calls, []);
  assert.deepEqual(p.opened, []);
});
