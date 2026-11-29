import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { sendPulseChat, testChatConnection } from '../lib/chat.mjs';
import { buildReadOnlyContextSummary } from '../lib/context-bridge.mjs';
import { saveConfig, saveSecrets } from '../lib/store.mjs';

const key = 'local-test-credential-1234';
const success = (text) => new Response(JSON.stringify({ choices: [{ message: { content: text } }] }));
const testArgs = { provider: 'openai', model: 'demo/team:small', apiKey: key };

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'pulse-r1-'));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  return dir;
}

test('两个直聊协议只返回固定错误和 HTTP 状态，成功预览与持久回复屏蔽原密钥', async t => {
  for (const provider of ['openai', 'gemini']) {
    await assert.rejects(testChatConnection({
      ...testArgs, provider,
      fetchImpl: async () => new Response(JSON.stringify({ error: { message: key } }), { status: 401 }),
    }), error => error.message.includes('401') && !error.message.includes(key));
    await assert.rejects(testChatConnection({
      ...testArgs, provider,
      fetchImpl: async () => { throw new Error(key); },
    }), error => !error.message.includes(key));
  }
  const fetchImpl = async (_url, init) => {
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers.Authorization, 'Bearer ' + key);
    assert.ok(!init.body.includes(key));
    return success('模拟服务回复 ' + key);
  };
  const preview = await testChatConnection({ ...testArgs, fetchImpl });
  assert.match(preview.preview, /模拟服务回复/);
  assert.ok(!JSON.stringify(preview).includes(key));
  const dir = fixture(t);
  saveConfig(dir, { chat: { provider: 'openai', includeMemoryContext: false } });
  saveSecrets(dir, { apiKey: key });
  const sent = await sendPulseChat({ dataDir: dir, fetchImpl, userText: '备注 ' + key });
  assert.equal(sent.mode, 'api');
  assert.ok(!JSON.stringify(sent).includes(key));
  saveConfig(dir, { chat: { provider: 'none' } });
  const note = await sendPulseChat({ dataDir: dir, userText: '备忘 ' + key,
    fetchImpl: async () => { throw new Error('note-only must not contact a provider'); } });
  assert.equal(note.mode, 'note-only');
  assert.ok(!JSON.stringify(note).includes(key));
  assert.ok(!fs.readFileSync(path.join(dir, 'messages.jsonl'), 'utf8').includes(key));
});

test('保存的凭证只适用于已配置来源，本机兼容服务及命名空间模型可用', async t => {
  const dir = fixture(t);
  const baseUrl = 'http://127.0.0.1:8000/v1';
  saveConfig(dir, { chat: { provider: 'openai', baseUrl } });
  saveSecrets(dir, { apiKey: key });
  let called = 0;
  const fetchImpl = async (url, init) => {
    called++;
    assert.equal(url, baseUrl + '/chat/completions');
    assert.equal(init.headers.Authorization, 'Bearer ' + key);
    return success('OK');
  };
  const saved = { ...testArgs, apiKey: '', dataDir: dir, fetchImpl };
  assert.equal((await testChatConnection({ ...saved, baseUrl })).ok, true);
  assert.equal((await testChatConnection({ ...saved, baseUrl: 'https://second.invalid/v1' })).ok, false);
  for (const invalid of [
    { baseUrl: 'http://example.invalid' },
    { baseUrl: 'https://user:pass@example.invalid' },
    { baseUrl: 'https://example.invalid/v1?token=example' },
    { model: 'line one\nline two' },
  ]) await assert.rejects(testChatConnection({ ...saved, baseUrl, ...invalid }));
  assert.equal(called, 1);
});

test('声明长度和分块正文均有限额，超限与无效 JSON 之后仍能继续测试', async () => {
  const check = fetchImpl => testChatConnection({ ...testArgs, fetchImpl });
  await assert.rejects(check(async () => new Response('', { headers: { 'content-length': '1048577' } })), /1 MiB/);
  let cancelled = false;
  const body = new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(600000)); },
    cancel() { cancelled = true; },
  });
  await assert.rejects(check(async () => new Response(body)), /1 MiB/);
  assert.equal(cancelled, true);
  await assert.rejects(check(async () => new Response('not JSON')), /JSON/);
  assert.equal((await check(async () => success('OK'))).ok, true);
});

test('HTTP 等待及正文读取均受同一超时约束，取消后可再次请求', async t => {
  let expire;
  t.mock.method(globalThis, 'setTimeout', (fn, ms) => {
    assert.equal(ms, 35000);
    expire = fn;
    return {};
  });
  let signal;
  const noHeaders = testChatConnection({ ...testArgs, fetchImpl: async (_url, init) => {
    signal = init.signal;
    return new Promise(() => {});
  } });
  expire();
  await assert.rejects(noHeaders, /超时/);
  assert.ok(signal.aborted);
  let reading;
  const started = new Promise(resolve => { reading = resolve; });
  let cancelled = false;
  const pendingBody = new ReadableStream({
    pull() { reading(); return new Promise(() => {}); },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  const noBody = testChatConnection({ ...testArgs, fetchImpl: async (_url, init) => {
    signal = init.signal;
    return new Response(pendingBody);
  } });
  await started;
  expire();
  await assert.rejects(noBody, /超时/);
  assert.ok(signal.aborted);
  assert.ok(cancelled);
  assert.equal((await testChatConnection({ ...testArgs, fetchImpl: async () => success('OK') })).ok, true);
});

test('外部上下文兼容 Junction 链接与硬链接普通文件，并跳过普通路径外的文件', t => {
  const dir = fixture(t);
  const memoryDir = path.join(dir, 'memory');
  const scratchpadDir = path.join(dir, 'scratch');
  const other = path.join(dir, 'elsewhere');
  for (const folder of [memoryDir, scratchpadDir, other]) fs.mkdirSync(folder);
  fs.writeFileSync(path.join(memoryDir, 'projects.md'), '- local-project');
  fs.writeFileSync(path.join(other, 'preferences.md'), '- cloud-pref');
  fs.linkSync(path.join(other, 'preferences.md'), path.join(memoryDir, 'preferences.md'));
  fs.writeFileSync(path.join(other, 'note.md'), '---\ntitle: synced-note\n---\n');
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(other, path.join(scratchpadDir, 'notes'), linkType);

  const summary = buildReadOnlyContextSummary({ memoryDir, scratchpadDir });
  assert.match(summary, /local-project/);
  assert.match(summary, /cloud-pref/);
  assert.match(summary, /synced-note/);

  const linkedRoot = path.join(dir, 'linked-memory');
  fs.writeFileSync(path.join(other, 'projects.md'), '- linked-root-project');
  fs.symlinkSync(other, linkedRoot, linkType);
  const linkedSummary = buildReadOnlyContextSummary({ memoryDir: linkedRoot, scratchpadDir });
  assert.match(linkedSummary, /linked-root-project/);
});

test('不同隐私标记与陈旧 JSON 回退均不会暴露影子标题，旧格式可读', t => {
  const dir = fixture(t);
  const opts = { memoryDir: dir, scratchpadDir: dir };
  const legacy = path.join(dir, 'notes.json');
  fs.writeFileSync(legacy, JSON.stringify({ notes: [
    { title: 'visible legacy' }, { title: 'private string', shadowPinned: 'true' },
    { title: 'private unknown', shadowPinned: 1 }, { title: 'private boolean', shadowPinned: true },
  ] }));
  const oldSummary = buildReadOnlyContextSummary(opts);
  assert.match(oldSummary, /visible legacy/);
  assert.doesNotMatch(oldSummary, /private/);
  const notes = path.join(dir, 'notes');
  fs.mkdirSync(notes);
  for (const [index, flag] of ['"true"', 'true # private', 'true\nshadowPinned: false'].entries()) {
    fs.writeFileSync(path.join(notes, index + '.md'), '---\ntitle: private note\nshadowPinned: ' + flag + '\n---\nprivate body');
  }
  const read = fs.readSync;
  const reads = [];
  t.mock.method(fs, 'readSync', (fd, buffer, offset, ...rest) => {
    const size = read(fd, buffer, offset, ...rest);
    reads.push(buffer.toString('utf8', offset, offset + size));
    return size;
  });
  assert.equal(buildReadOnlyContextSummary(opts), '');
  fs.writeFileSync(path.join(notes, 'visible.md'), '---\ntitle: visible Markdown\nshadowPinned: false\n---\nprivate body');
  const summary = buildReadOnlyContextSummary(opts);
  assert.match(summary, /visible Markdown/);
  assert.doesNotMatch(summary, /private|legacy/);
  assert.doesNotMatch(reads.join(''), /private body/);
});
