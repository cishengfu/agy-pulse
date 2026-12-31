import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { createAutoPoll } from '../lib/auto-poll.mjs';
import { sendPulseChat } from '../lib/chat.mjs';
import { runPulsePoll } from '../lib/collectors/index.mjs';
import { appendTriageNote, DEFAULT_NOTE_INDEX_FILE, readTriageNotes } from '../lib/fav-triage.mjs';
import {
  addBilibiliSource, appendMessage, listMessages, readConfig, readState, saveConfig, saveSecrets,
} from '../lib/store.mjs';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-safety-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('收藏轻索引拒绝损坏行、非记录和无效 UTF-8，原字节不变', t => {
  const dir = fixture(t);
  const file = path.join(dir, DEFAULT_NOTE_INDEX_FILE);
  const first = Buffer.from('\uFEFF{"bvid":"BV1Before001"}\r\n\n');
  const next = { bvid: 'BV1After0001' };
  for (const bad of ['{"title":"private', 'null\n', '[]\n', Buffer.concat([Buffer.from('{"bvid":"'), Buffer.from([255]), Buffer.from('"}')])]) {
    const bytes = Buffer.concat([first, Buffer.from(bad)]);
    fs.writeFileSync(file, bytes);
    assert.throws(() => appendTriageNote(dir, next), err => !err.message.includes('private'));
    assert.deepEqual(fs.readFileSync(file), bytes);
  }
  fs.writeFileSync(file, first);
  assert.equal(appendTriageNote(dir, next).inserted, true);
  assert.deepEqual(readTriageNotes(dir).map(row => row.bvid), ['BV1Before001', next.bvid]);
});

for (const fault of ['readFileSync', 'renameSync']) {
  test('收藏轻索引 ' + fault + ' 失败保原件、不记已见，下轮补索引不重复建卡', async t => {
    const dir = fixture(t);
    const fileName = fault === 'readFileSync' ? DEFAULT_NOTE_INDEX_FILE : 'custom-notes.jsonl';
    const file = path.join(dir, fileName);
    saveConfig(dir, { github: { enabled: false }, collectors: { bilibili: { enabled: true } } });
    const { item } = addBilibiliSource(dir, {
      target: 'https://space.bilibili.com/12345/favlist?fid=67890',
      triageMode: 'three_way', noteIndexFile: fileName,
    });
    const bvid = 'BV1Index0003';
    const key = 'bili:' + item.id + ':' + bvid;
    const medias = [{ bvid: 'BV1History01', title: '存量' }];
    const poll = () => runPulsePoll(dir, {
      fetchImpl: async url => {
        const data = url.includes('/view') ? { ...medias[0], tid: 230 } : { medias };
        return Response.json({ code: 0, data });
      },
    });
    assert.equal((await poll()).addedCount, 0);
    const prior = ['BV1Index0001', 'BV1Index0002'];
    for (const id of prior) appendTriageNote(dir, { bvid: id }, { fileName });
    const before = fs.readFileSync(file);
    medias.unshift({ bvid, title: '开源软件工具箱整合包' });
    let injected = false;
    const original = fs[fault];
    t.mock.method(fs, fault, (...args) => {
      if (!injected && args[fault === 'renameSync' ? 1 : 0] === file) {
        injected = true;
        throw Object.assign(new Error('private detail'), { code: 'EBUSY' });
      }
      return original(...args);
    });

    const failed = await poll();
    assert.equal(injected, true);
    assert.equal(failed.addedCount, 1);
    assert.equal(failed.stats.triageNoteOnly, 0);
    assert.match(failed.warnings.join(), /轻索引/);
    assert.doesNotMatch(failed.warnings.join(), /private detail/);
    assert.equal(readState(dir).seenKeys[key], undefined);
    assert.deepEqual(fs.readFileSync(file), before);

    const retry = await poll();
    assert.deepEqual(retry.warnings, []);
    assert.equal(retry.addedCount, 0);
    assert.equal(retry.stats.triageNoteOnly, 1);
    assert.match(retry.summary, /仅留文字索引 1 条/);
    assert.ok(readState(dir).seenKeys[key]);
    assert.equal((await poll()).stats.triageNoteOnly, 0);
    assert.equal(listMessages(dir).messages.filter(m => m.dedupeKey === key).length, 1);
    assert.deepEqual(readTriageNotes(dir, { fileName }).map(row => row.bvid), [...prior, bvid]);
  });
}

function chatClient(dataDir) {
  const requests = [];
  const send = (userText, replyToId) => sendPulseChat({
    dataDir, userText, replyToId,
    fetchImpl: async (_, { body }) => {
      const req = JSON.parse(body);
      requests.push(req);
      return Response.json(req.contents
        ? { candidates: [{ content: { parts: [{ text: '模拟应答' }] } }] }
        : { choices: [{ message: { content: '模拟应答' } }] });
    },
  });
  return { send, requests };
}

for (const provider of ['openai', 'gemini']) {
  test(provider + ' 仅续接有直聊标记的问答，旧行、停用和缺密钥的备忘不外发', async t => {
    const dir = fixture(t);
    const { send, requests } = chatClient(dir);
    for (const role of ['user', 'assistant']) {
      appendMessage(dir, { kind: 'chat', role, body: '旧行' + role });
    }
    const memo = await send('私人备忘');
    saveConfig(dir, { chat: { provider, includeMemoryContext: false } });
    assert.equal((await send('缺密钥')).mode, 'note-only');
    assert.equal(requests.length, 0);
    saveSecrets(dir, { apiKey: 'local-test-value' });
    const first = await send('正常问题');
    saveConfig(dir, { chat: { provider: 'none' } });
    await send('临时停用');
    saveConfig(dir, { chat: { provider } });
    await send('追问');
    assert.equal(requests.length, 2);
    assert.doesNotMatch(JSON.stringify(requests), /旧行|私人备忘|缺密钥|临时停用/);
    assert.match(JSON.stringify(requests[1]), /正常问题/);
    assert.match(JSON.stringify(requests[1]), /模拟应答/);
    assert.match(JSON.stringify(requests[1]), /追问/);
    assert.equal(listMessages(dir).messages.find(m => m.id === memo.userMessage.id).meta.noteOnly, true);
    await send('显式引用', first.userMessage.id);
    assert.equal(JSON.stringify(requests[2]).split('正常问题').length - 1, 1);
  });
}

test('按 ID 引用近 80 条之外与手动归档的热卡，不扩大发送窗口', async t => {
  const dir = fixture(t);
  saveConfig(dir, { chat: { provider: 'openai', includeMemoryContext: false }, storage: { hotWindowLimit: 0 } });
  saveSecrets(dir, { apiKey: 'local-test-value' });
  const { send, requests } = chatClient(dir);
  const rows = Array.from({ length: 2001 }, (_, i) => ({
    id: 'm-' + i, ts: new Date(1700000000000 + i * 1000).toISOString(),
    body: i < 2 ? ['远处正文', '归档正文'][i] : '无关正文', archived: i === 1,
  }));
  fs.writeFileSync(path.join(dir, 'messages.jsonl'), rows.map(m => JSON.stringify(m)).join('\n') + '\n');
  await send('一', 'm-0');
  await send('二', 'm-1');
  assert.match(JSON.stringify(requests[0]), /远处正文/);
  assert.doesNotMatch(JSON.stringify(requests[0]), /归档正文|无关正文/);
  assert.match(JSON.stringify(requests[1]), /归档正文/);
  assert.doesNotMatch(JSON.stringify(requests[1]), /远处正文|无关正文/);
});

test('引用已删除、重复 ID 或读取失败时不发送无引用的问题，也不提前入账', async t => {
  const dir = fixture(t);
  saveConfig(dir, { chat: { provider: 'openai', includeMemoryContext: false } });
  saveSecrets(dir, { apiKey: 'local-test-value' });
  const { send, requests } = chatClient(dir);
  const file = path.join(dir, 'messages.jsonl');
  const { message } = appendMessage(dir, { body: '唯一正文' });
  await assert.rejects(send('失效', 'missing'));
  const read = fs.readFileSync;
  const busy = t.mock.method(fs, 'readFileSync', (p, ...rest) => {
    if (p === file) throw Object.assign(new Error(), { code: 'EBUSY' });
    return read(p, ...rest);
  });
  await assert.rejects(send('读忙', message.id));
  busy.mock.restore();
  fs.appendFileSync(file, JSON.stringify({ ...message, body: '另一张' }) + '\n');
  const before = fs.readFileSync(file);
  await assert.rejects(send('歧义', message.id));
  assert.deepEqual(fs.readFileSync(file), before);
  assert.equal(listMessages(dir).counts.total, 2);
  assert.equal(requests.length, 0);
});

function panel() {
  const source = fs.readFileSync(new URL('../ui/src/app.js', import.meta.url), 'utf8')
    .replace(/^import\s*\{[^}]*\}\s*from\s*['"][^'"]+['"];/, '');
  const events = new Map();
  const root = { innerHTML: '', querySelector: () => null };
  const control = (id, value) => ({
    addEventListener(type, cb) { events.set(id + ':' + type, cb); },
    getAttribute: () => value, focus() {}, classList: { toggle() {} },
  });
  const document = {
    documentElement: { style: { setProperty() {} } },
    getElementById(id) {
      if (id === 'app') return root;
      if (id === 'pulse-toast') return {};
      return root.innerHTML.includes('id="' + id + '"') ? control(id) : null;
    },
    querySelectorAll(selector) {
      if (selector === '[data-filter]') return [control('filter', 'pinned')];
      if (selector === '[data-reply-id]' && root.innerHTML.includes('data-reply-id="card"')) {
        return [control('reply', 'card')];
      }
      return [];
    },
    addEventListener() {},
  };
  const calls = [];
  let resolve;
  class App {
    connect() { return new Promise(() => {}); }
    callServerTool(call) {
      if (call.name === 'pulse_ui_snapshot') return { structuredContent: { messages: [] } };
      calls.push(call.arguments);
      return new Promise(done => { resolve = done; });
    }
  }
  const ui = vm.runInNewContext(source + '\n;({state, applySnapshot})', {
    App, document, requestAnimationFrame(fn) { fn(); }, setTimeout() {}, clearTimeout() {},
  });
  ui.state.expandedIds.add('card');
  ui.applySnapshot({ messages: [{ id: 'card', kind: 'signal', title: '原卡标题', body: '原卡正文' }] });
  return {
    root, calls, state: ui.state,
    click: id => events.get(id + ':click')(),
    input: value => events.get('input-chat:input')({ target: { value } }),
    finish: (result = { structuredContent: {} }) => resolve(result),
  };
}

test('慢回复不清除在途编辑，即使文字改回原样或只更换引用', async () => {
  const ui = panel();
  ui.input('甲');
  const first = ui.click('btn-send-chat');
  ui.input('乙');
  ui.input('甲');
  ui.finish();
  await first;
  assert.equal(ui.state.draftText, '甲');
  const second = ui.click('btn-send-chat');
  ui.click('reply');
  ui.finish();
  await second;
  assert.equal(ui.state.replyToId, 'card');
  assert.equal(ui.state.draftText, '甲');
  const last = ui.click('btn-send-chat');
  ui.finish();
  await last;
  assert.equal(ui.calls[2].replyToId, 'card');
  assert.equal(ui.state.draftText, '');
  assert.equal(ui.state.replyToId, '');
});

test('筛选使引用离屏后仍显示可取消提示，取消后请求不再带原 ID', async () => {
  const ui = panel();
  ui.click('reply');
  await ui.click('filter');
  assert.doesNotMatch(ui.root.innerHTML, /原卡标题|原卡正文/);
  assert.match(ui.root.innerHTML, /正在引用/);
  assert.match(ui.root.innerHTML, /id="btn-clear-reply"/);
  ui.click('btn-clear-reply');
  assert.doesNotMatch(ui.root.innerHTML, /正在引用/);
  ui.input('无引用');
  const sent = ui.click('btn-send-chat');
  ui.input('下一条');
  ui.finish();
  await sent;
  assert.equal(ui.calls[0].replyToId, '');
  assert.equal(ui.state.draftText, '下一条');
});

test('服务拒绝失效引用时保留原文和可取消的引用', async () => {
  const ui = panel();
  ui.click('reply');
  ui.input('未送出的文字');
  const sent = ui.click('btn-send-chat');
  ui.finish({ isError: true, content: [{ type: 'text', text: '引用已失效' }] });
  await sent;
  assert.equal(ui.state.draftText, '未送出的文字');
  assert.equal(ui.state.replyToId, 'card');
  assert.equal(ui.state.toast, '引用已失效');
  assert.match(ui.root.innerHTML, /id="btn-clear-reply"/);
});

test('锁外读取坏配置拒用默认巡检设置，错误不回显原文', async t => {
  const dir = fixture(t);
  saveConfig(dir, { autoPollEnabled: false });
  const file = path.join(dir, 'config.json');
  const bad = '{"autoPollEnabled": false, "private":';
  fs.writeFileSync(file, bad);
  assert.throws(() => readConfig(dir), e => !e.message.includes('private'));
  let calls = 0;
  await assert.rejects(runPulsePoll(dir, { ghExec: async () => { calls++; } }));
  assert.equal(calls, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), bad);
});

function scheduledPoll(t, dir) {
  const active = new Set();
  const warnings = [];
  const calls = [];
  for (const kind of ['Timeout', 'Interval']) {
    t.mock.method(globalThis, 'set' + kind, (run, ms) => {
      const timer = { run, ms, kind, unref() {} };
      active.add(timer);
      return timer;
    });
    t.mock.method(globalThis, 'clear' + kind, timer => {
      if (timer?.kind === kind) active.delete(timer);
    });
  }
  t.mock.method(process.stderr, 'write', text => { warnings.push(text); return true; });
  const timers = createAutoPoll(async dataDir => { calls.push(dataDir); });
  const start = () => timers.schedule(dir, { startup: true });
  const fire = ms => {
    const timer = [...active].find(timer => timer.ms === ms);
    assert.ok(timer, '应当存在 ' + ms + 'ms 的巡检任务');
    if (timer.kind === 'Timeout') active.delete(timer);
    timer.run();
  };
  return { timers, start, fire, active, warnings, calls };
}

test('关闭、重排和退出都撤销启动任务，保留开启时正常的 8 秒启动及周期巡检', t => {
  const dir = fixture(t);
  saveConfig(dir, { pollIntervalMinutes: 5, github: { enabled: false } });
  const { timers, start, active, calls, fire } = scheduledPoll(t, dir);
  start();
  assert.equal(active.size, 2);
  saveConfig(dir, { autoPollEnabled: false });
  timers.schedule(dir);
  assert.equal(active.size, 0);
  saveConfig(dir, { autoPollEnabled: true });
  start();
  saveConfig(dir, { pollIntervalMinutes: 10 });
  timers.schedule(dir);
  assert.deepEqual([...active].map(timer => timer.ms), [600000]);
  start();
  timers.stop();
  assert.equal(active.size, 0);
  assert.deepEqual(calls, []);
  start();
  fire(8000);
  fire(600000);
  assert.deepEqual(calls, [dir, dir]);
  timers.stop();
  assert.equal(active.size, 0);
});

test('配置在启动前或等待中损坏，两个定时器均停止且告警不泄漏内容', t => {
  const dir = fixture(t);
  saveConfig(dir, { pollIntervalMinutes: 5 });
  const file = path.join(dir, 'config.json');
  const good = fs.readFileSync(file);
  const { start, active, warnings, calls, fire } = scheduledPoll(t, dir);
  for (const wait of [0, 8000, 300000]) {
    if (wait) start();
    fs.writeFileSync(file, '{"private-field":');
    if (wait) fire(wait);
    else start();
    assert.equal(active.size, 0);
    assert.match(warnings.at(-1), /config\.json.*停止/);
    assert.doesNotMatch(warnings.at(-1), /private-field/);
    fs.writeFileSync(file, good);
  }
  assert.equal(warnings.length, 3);
  start();
  saveConfig(dir, { autoPollEnabled: false });
  fire(8000);
  assert.equal(active.size, 0);
  assert.deepEqual(calls, []);
});
