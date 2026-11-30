import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { appendMessage, listMessages, saveConfig, saveSecrets } from '../lib/store.mjs';
import { commitTransfer, organizeTransferWithAi } from '../lib/transfer.mjs';
import { redactHighConfidenceCredentials } from '../lib/credential-text.mjs';
import { redactSecrets } from '../lib/redact.mjs';
import { sendPulseChat } from '../lib/chat.mjs';

function dirs(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-transfer-audit-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const scratchpadDir = path.join(root, 'scratchpad');
  const memoryDir = path.join(root, 'memory');
  const dataDir = path.join(root, 'pulse');
  for (const dir of [scratchpadDir, memoryDir, dataDir]) fs.mkdirSync(dir);
  return { root, dataDir, scratchpadDir, memoryDir };
}

test('仅拦截高置信度真凭据，外发 AI 脱敏，日常中文讨论与普通 URL 参数放行不误杀', async (t) => {
  const fixture = dirs(t);
  const { dataDir } = fixture;
  const sampleCred = 'ghp_1234567890abcdef123456';
  const marker = 'EXAMPLE-CHAT-KEY-456';
  saveConfig(dataDir, { chat: { provider: 'openai' } });
  saveSecrets(dataDir, { apiKey: marker });
  let body;
  const result = await organizeTransferWithAi({
    dataDir,
    knownWorkspaces: [marker],
    messages: [{ id: 'a', body: 'b'.repeat(1590) + ' ' + sampleCred, replyToId: 'r' }],
    replyToMap: new Map([['r', { title: 'Authorization: Basic YTpi' }]]),
    fetchImpl: async (_url, init) => {
      body = init.body;
      return Response.json({ choices: [{ message: { content: JSON.stringify({ title: '例', body: '摘要' }) } }] });
    },
  });
  assert.equal(result.draft.draftMode, 'ai');
  assert.ok(body && !body.includes(marker) && !body.includes(sampleCred) && !body.includes('YTpi'));

  const highConfidenceSnippets = [
    marker,
    'ghp_1234567890abcdef123456',
    'AIzaSyA1234567890123456789012345',
    'sk-proj-1234567890abcdef123456',
    'AKIA1234567890ABCDEF',
    '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----',
    'Authorization: Basic YTpi',
    'Authorization: Bearer token12345678',
    'https://alice:secret@example.org/hook',
  ];
  for (const snippet of highConfidenceSnippets) {
    assert.throws(() => commitTransfer({ ...fixture, payload: { target: 'both', title: '测试', body: snippet } }), /已拦截/);
  }
  assert.deepEqual(fs.readdirSync(fixture.memoryDir), []);
  assert.deepEqual(fs.readdirSync(fixture.scratchpadDir), []);
  assert.equal(redactHighConfidenceCredentials('Basic configuration'), 'Basic configuration');

  const safeTexts = [
    '密码：请在设置中修改',
    '口令：下周核对清单',
    '参考 https://example.org/feed?sig=demo&token=public',
  ];
  for (const text of safeTexts) {
    assert.equal(redactSecrets(text), text);
    const saved = commitTransfer({ ...fixture, payload: { target: 'scratchpad', title: '常规笔记', body: text } });
    assert.match(saved.noteId, /^note-/);
  }

  saveConfig(dataDir, { chat: { provider: 'none' } });
  const memo = '密码：请在设置中修改';
  await sendPulseChat({ dataDir, userText: memo });
  assert.equal(listMessages(dataDir).messages[0].body, memo);
});

test('随笔写入遵循实际根边界，根 Junction 可用，双写在记忆落盘前核对随笔目录', t => {
  const f = dirs(t);
  const sibling = path.join(f.root, 'sibling');
  const alias = path.join(f.root, 'cloud');
  const kind = process.platform === 'win32' ? 'junction' : 'dir';
  fs.mkdirSync(sibling);
  try { fs.symlinkSync(f.scratchpadDir, alias, kind); }
  catch (error) { if (error.code === 'EPERM') return t.skip('系统禁止创建测试目录链接'); throw error; }
  const allowed = commitTransfer({ ...f, scratchpadDir: alias, payload: { target: 'scratchpad', title: '根别名' } });
  assert.ok(fs.existsSync(path.join(f.scratchpadDir, 'notes', allowed.noteId + '.md')));
  const otherRoot = path.join(f.root, 'second-profile');
  fs.mkdirSync(otherRoot);
  fs.symlinkSync(sibling, path.join(otherRoot, 'notes'), kind);
  assert.throws(() => commitTransfer({ ...f, scratchpadDir: otherRoot,
    payload: { target: 'both', title: '检查范围' } }), /超出数据根目录/);
  assert.deepEqual(fs.readdirSync(sibling), []);
  assert.deepEqual(fs.readdirSync(f.memoryDir), []);
});

test('多链接分片追加仅修改指定分片，双写第二步失败给出已保存编号并保留未读', t => {
  const f = dirs(t);
  const first = commitTransfer({ ...f, payload: { target: 'memory', summary: '第一条' } });
  const shards = path.join(f.memoryDir, 'memories');
  const shard = path.join(shards, fs.readdirSync(shards)[0]);
  const backup = path.join(f.root, 'snapshot');
  fs.linkSync(shard, backup);
  const start = fs.readFileSync(backup);
  const message = appendMessage(f.dataDir, { kind: 'signal', title: '待整理', read: false }).message;
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', function (src, dest) {
    if (path.dirname(dest) === path.join(f.scratchpadDir, 'notes')) throw Object.assign(new Error(), { code: 'ENOSPC' });
    return rename.call(this, src, dest);
  });
  const rows = () => fs.readFileSync(shard, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.throws(() => commitTransfer({ ...f,
    payload: { target: 'both', title: '第二条', sourceMessageIds: [message.id] } }),
    (e) => /随笔写入失败/.test(e.message) && e.message.includes(rows()[1].id));
  assert.equal(rows()[0].id, first.memoryId);
  assert.equal(rows().length, 2);
  assert.deepEqual(fs.readFileSync(backup), start);
  assert.equal(listMessages(f.dataDir).counts.unread, 1);
});

test('两种锁的临时释放失败均能在原进程内恢复，且保留实际记忆写入结果', t => {
  const f = dirs(t);
  const rename = fs.renameSync;
  const unlink = fs.unlinkSync;
  let scratchBusy = true;
  let memoryBusy = true;
  const busy = () => Object.assign(new Error(), { code: 'EBUSY' });
  t.mock.method(fs, 'renameSync', function (from, to) {
    if ((scratchBusy && path.basename(from) === '.scratchpad.lock') ||
        (memoryBusy && path.basename(from).startsWith('owner-'))) throw busy();
    return rename.call(this, from, to);
  });
  t.mock.method(fs, 'unlinkSync', function (file) {
    if (memoryBusy && path.basename(file).startsWith('owner-')) throw busy();
    return unlink.call(this, file);
  });
  const save = () => commitTransfer({ ...f, payload: { target: 'both', title: '同步保存' } });
  assert.match(save().memoryId, /^mem-/);
  scratchBusy = false;
  memoryBusy = false;
  const again = save();
  assert.match(again.noteId, /^note-/);
  assert.match(again.memoryId, /^mem-/);
  assert.ok(!fs.existsSync(path.join(f.scratchpadDir, '.scratchpad.lock')));
  assert.ok(!fs.existsSync(path.join(f.memoryDir, '.agy-memory.lock')));
});

function panel() {
  let finish;
  class MockApp {
    connect() { return new Promise(() => {}); }
    callServerTool() { return new Promise(resolve => { finish = p => resolve({ structuredContent: p }); }); }
  }
  const code = fs.readFileSync(new URL('../ui/src/app.js', import.meta.url), 'utf8')
    .replace(/^import\s*\{[^}]*\}\s*from '@modelcontextprotocol\/ext-apps';/, '');
  const toast = {};
  const document = { getElementById(id) { return id === 'pulse-toast' ? toast : null; }, querySelectorAll() { return []; }, addEventListener() {} };
  const ui = vm.runInNewContext(code + '\n;({state, openTransferModal, handleCommitTransfer, closeTransferModal})',
    { App: MockApp, document, setTimeout() {}, clearTimeout() {} });
  return { ui, finish: (result) => finish(result) };
}

test('AI 回退、关闭后的迟到回复与提交中的编辑均保留当前草稿', async () => {
  const { ui, finish } = panel();
  const draft = { title: '手改标题', summary: '摘要', body: '初稿', workspace: '', tagsText: '', category: 'note',
    source: 'user', target: 'both', sourceMessageIds: ['a'], markSignalsRead: true, knownWorkspaces: [] };
  ui.state.transferModal = draft;
  const ai = ui.openTransferModal(['a'], true);
  draft.body = '整理中继续写';
  finish({ draft: { body: '自动模板', draftMode: 'fallback' }, warning: '模拟超时' });
  await ai;
  assert.equal(ui.state.transferModal.body, '整理中继续写');
  const late = ui.openTransferModal(['a'], true);
  ui.closeTransferModal();
  finish({ draft: { body: '已关闭的请求', draftMode: 'ai' } });
  await late;
  assert.equal(ui.state.transferModal, null);
  ui.state.transferModal = draft;
  const save = ui.handleCommitTransfer();
  draft.body = '提交后继续写';
  finish({ transferResult: { ok: true, target: 'both', noteId: 'note-a', memoryId: 'mem-a' } });
  await save;
  assert.equal(ui.state.transferModal.body, '提交后继续写');
  const earlierSave = ui.handleCommitTransfer();
  ui.closeTransferModal();
  const replacement = { ...draft, title: '另一条草稿' };
  ui.state.transferModal = replacement;
  finish({ transferResult: { ok: true, target: 'scratchpad', noteId: 'note-b' } });
  await earlierSave;
  assert.equal(ui.state.transferModal, replacement);
});
