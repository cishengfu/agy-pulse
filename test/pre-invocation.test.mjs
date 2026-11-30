import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { MAX_NOTIFY_CONVERSATIONS, NOTIFY_STATE_FILENAME, evaluatePreInvocationNotice } from '../lib/notifier.mjs';
import { appendMessage, markAllRead, markMessagesRead } from '../lib/store.mjs';
import { installPlugin } from '../scripts/install.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'pulse-pre-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function mockBuiltPanel(t) {
  const panel = path.join(ROOT, 'ui', 'pulse.html');
  const source = path.join(ROOT, 'ui', 'src', 'template.html');
  for (const name of ['statSync', 'lstatSync', 'readFileSync']) {
    const original = fs[name];
    t.mock.method(fs, name, (file, ...rest) => original(file === panel ? source : file, ...rest));
  }
}

test('无未读与缺少 conversationId 时静默，且不创建 notify-state.json', (t) => {
  const dir = makeTempDir(t);
  const statePath = path.join(dir, NOTIFY_STATE_FILENAME);

  const noConv = evaluatePreInvocationNotice(dir, {});
  assert.equal(noConv.emit, false);
  assert.equal(noConv.systemMessage, '');

  const noUnread = evaluatePreInvocationNotice(dir, { conversationId: 'conv-empty' });
  assert.equal(noUnread.emit, false);
  assert.equal(noUnread.unreadCount, 0);
  assert.equal(fs.existsSync(statePath), false);
});

test('首次来信报信且不泄露远端标题/仓库元数据；同批未读单会话不刷屏；新未读再提醒；已读即静默', (t) => {
  const dir = makeTempDir(t);
  const first = appendMessage(dir, {
    kind: 'signal',
    title: 'secret-remote-release-title',
    meta: { repo: 'private-owner/secret-repo' },
    read: false,
  }).message;

  const r1 = evaluatePreInvocationNotice(dir, { conversationId: 'conv-1' });
  assert.equal(r1.emit, true);
  assert.equal(r1.unreadCount, 1);
  assert.equal(r1.newCount, 1);
  assert.match(r1.systemMessage, /有新的消息来啦！给你放到信箱里了！/);
  assert.match(r1.systemMessage, /1 条未读/);
  assert.doesNotMatch(r1.systemMessage, /secret-remote-release-title|private-owner\/secret-repo/);

  // 同一批未读再次触发时静默防刷屏
  const r2 = evaluatePreInvocationNotice(dir, { conversationId: 'conv-1' });
  assert.equal(r2.emit, false);

  // 中途再来 1 条未读，同一会话应再次轻提醒并告知新增与总数
  appendMessage(dir, { kind: 'signal', title: 'second-release', read: false });
  const r3 = evaluatePreInvocationNotice(dir, { conversationId: 'conv-1' });
  assert.equal(r3.emit, true);
  assert.equal(r3.newCount, 1);
  assert.equal(r3.unreadCount, 2);
  assert.match(r3.systemMessage, /又有新的消息来啦！给你放到信箱里了！/);
  assert.match(r3.systemMessage, /新增 1 条，共 2 条未读/);

  // 只读掉第 1 条旧消息，第 2 条已提醒过，不应重复提醒
  markMessagesRead(dir, [first.id]);
  const r4 = evaluatePreInvocationNotice(dir, { conversationId: 'conv-1' });
  assert.equal(r4.emit, false);

  // 全部标已读后清空该会话游标并静默，后续再来新消息可重新提醒
  markAllRead(dir);
  const r5 = evaluatePreInvocationNotice(dir, { conversationId: 'conv-1' });
  assert.equal(r5.emit, false);
  assert.equal(r5.unreadCount, 0);

  const savedAfterClear = JSON.parse(fs.readFileSync(path.join(dir, NOTIFY_STATE_FILENAME), 'utf8'));
  assert.equal(Object.hasOwn(savedAfterClear.conversations, 'conv-1'), false);
  assert.equal(savedAfterClear.latestUnread.count, 0);

  appendMessage(dir, { kind: 'signal', title: 'third-release', read: false });
  const r6 = evaluatePreInvocationNotice(dir, { conversationId: 'conv-1' });
  assert.equal(r6.emit, true);
  assert.equal(r6.unreadCount, 1);
  assert.equal(r6.newCount, 1);
});

test('notify-state.json 损坏自动容错，且超过 50 个会话自动裁剪', (t) => {
  const dir = makeTempDir(t);
  fs.writeFileSync(path.join(dir, NOTIFY_STATE_FILENAME), '{corrupt-json', 'utf8');
  appendMessage(dir, { kind: 'signal', title: 'msg-1', read: false });

  for (let i = 0; i < MAX_NOTIFY_CONVERSATIONS + 5; i++) {
    const res = evaluatePreInvocationNotice(
      dir,
      { conversationId: `conv-${String(i).padStart(3, '0')}` },
      { now: new Date(1700000000000 + i * 1000) }
    );
    assert.equal(res.emit, true);
  }

  const state = JSON.parse(fs.readFileSync(path.join(dir, NOTIFY_STATE_FILENAME), 'utf8'));
  const keys = Object.keys(state.conversations);
  assert.equal(keys.length, MAX_NOTIFY_CONVERSATIONS);
  assert.equal(keys.includes('conv-000'), false);
  assert.equal(keys.includes(`conv-${String(MAX_NOTIFY_CONVERSATIONS + 4).padStart(3, '0')}`), true);
});

test('installPlugin 合并写入 PreInvocation（保留已有条目并校验坏格式）且已安装钩子端到端可跑通', (t) => {
  const dir = makeTempDir(t);
  const target = path.join(dir, 'plugin');
  const data = path.join(dir, 'data');
  mockBuiltPanel(t);

  // 先预置一个自定义 PreInvocation 条目验证重装合并保留
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, 'plugin.json'), '{"name":"agy-pulse"}');
  const customHook = { type: 'command', command: 'custom-pre-hook' };
  fs.writeFileSync(
    path.join(target, 'hooks.json'),
    JSON.stringify({
      other: { PreInvocation: [customHook] },
      'agy-pulse': { PreInvocation: [customHook] },
    })
  );

  installPlugin({ targetDir: target, dataDir: data });
  const hooksDoc = JSON.parse(fs.readFileSync(path.join(target, 'hooks.json'), 'utf8'));
  assert.deepEqual(hooksDoc.other, { PreInvocation: [customHook] });
  assert.equal(hooksDoc['agy-pulse'].PreInvocation.length, 2);
  assert.deepEqual(hooksDoc['agy-pulse'].PreInvocation[0], customHook);
  assert.match(hooksDoc['agy-pulse'].PreInvocation[1].command, /scripts\/hook-pre-invocation\.mjs$/);
  assert.equal(hooksDoc['agy-pulse'].PreInvocation[1].timeout, 5);

  // 端到端运行已安装 hook-pre-invocation.mjs
  appendMessage(data, { kind: 'signal', title: 'e2e-secret-title', read: false });
  const runHook = () =>
    spawnSync(process.execPath, [path.join(target, 'scripts', 'hook-pre-invocation.mjs')], {
      input: JSON.stringify({ conversationId: 'e2e-conv' }),
      encoding: 'utf8',
      timeout: 6000,
      env: { ...process.env, NODE_OPTIONS: '', AGY_PULSE_HOME: '' },
    });

  const firstRun = runHook();
  assert.equal(firstRun.status, 0, firstRun.stderr);
  const firstOut = JSON.parse(firstRun.stdout);
  assert.match(firstOut.injectSteps[0].systemMessage.systemMessage, /有新的消息来啦！给你放到信箱里了！/);
  assert.doesNotMatch(firstRun.stdout, /e2e-secret-title/);

  const secondRun = runHook();
  assert.equal(secondRun.status, 0, secondRun.stderr);
  assert.deepEqual(JSON.parse(secondRun.stdout), {});

  // PreInvocation 格式损坏时拒绝覆盖并保留原文件
  fs.writeFileSync(path.join(target, 'hooks.json'), JSON.stringify({ 'agy-pulse': { PreInvocation: 'invalid' } }));
  assert.throws(() => installPlugin({ targetDir: target, dataDir: data }), /PreInvocation 格式无效/);
});
