import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { appendMessage } from '../lib/store.mjs';
import { evaluatePreInvocationNotice } from '../lib/notifier.mjs';

const sourceRoot = fileURLToPath(new URL('../', import.meta.url));

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-pulse-audit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function testInstaller(root) {
  const source = path.join(root, 'source');
  fs.mkdirSync(source);
  for (const item of ['lib', 'scripts', 'rules', 'plugin.json', 'README.md']) {
    fs.cpSync(path.join(sourceRoot, item), path.join(source, item), { recursive: true });
  }
  fs.mkdirSync(path.join(source, 'ui'));
  fs.writeFileSync(path.join(source, 'ui', 'pulse.html'), '<!doctype html><title>test fixture</title>');
  const { installPlugin } = await import(pathToFileURL(path.join(source, 'scripts', 'install.mjs')).href);
  return { source, installPlugin };
}

test('通过根目录别名安装时按真实位置核对源码与数据，独立目录可以安装', async (t) => {
  const dir = fixture(t);
  const { source, installPlugin } = await testInstaller(dir);
  const physical = path.join(dir, 'relocated');
  fs.mkdirSync(physical);
  const alias = path.join(dir, 'alias');
  const sourceAlias = path.join(dir, 'source-alias');
  try {
    for (const [original, linked] of [[physical, alias], [source, sourceAlias]]) {
      fs.symlinkSync(original, linked, process.platform === 'win32' ? 'junction' : 'dir');
    }
  } catch (err) {
    if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'].includes(err.code)) throw err;
    t.skip('当前文件系统不支持临时目录链接');
    return;
  }
  const dataDir = path.join(physical, 'data');
  const targetDir = path.join(alias, 'plugin');
  assert.throws(() => installPlugin({ targetDir: sourceAlias, dataDir }), /安装目录与源码/);
  assert.throws(() => installPlugin({ targetDir, dataDir: path.join(physical, 'plugin', 'lib') }), /覆盖其他目录/);
  assert.throws(() => installPlugin({ targetDir, dataDir: path.join(sourceAlias, 'lib', 'profile') }), /数据目录位于要复制/);
  assert.deepEqual(fs.readdirSync(physical), []);
  assert.equal(fs.existsSync(path.join(source, 'lib', 'profile')), false);
  installPlugin({ targetDir, dataDir });
  assert.ok(fs.existsSync(path.join(physical, 'plugin', 'mcp_config.json')));
  assert.ok(fs.existsSync(path.join(dataDir, 'config.json')));
  const nested = path.join(physical, 'plugin', 'private-data');
  installPlugin({ targetDir, dataDir: nested });
  assert.ok(fs.existsSync(path.join(nested, 'config.json')));
});

test('原有安装配置的 JSON 错误只返回中文诊断并保留原件', async (t) => {
  const dir = fixture(t);
  const { installPlugin } = await testInstaller(dir);
  const targetDir = path.join(dir, 'plugin');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(targetDir);
  fs.writeFileSync(path.join(targetDir, 'plugin.json'), '{"name":"agy-pulse"}');
  const bad = '{"env": FIXTURE_VALUE_DO_NOT_ECHO}';
  const config = path.join(targetDir, 'mcp_config.json');
  fs.writeFileSync(config, bad);
  assert.throws(() => installPlugin({ targetDir, dataDir }), err => {
    assert.match(err.message, /mcp_config\.json 不是有效 JSON，已保留原文件/);
    assert.doesNotMatch(err.message, /FIXTURE|Unexpected/);
    return true;
  });
  assert.equal(fs.readFileSync(config, 'utf8'), bad);
  assert.ok(!fs.existsSync(dataDir));
  assert.deepEqual(fs.readdirSync(targetDir).sort(), ['mcp_config.json', 'plugin.json']);
});

test('通知状态的链接和特殊文件在读取内容前静默退出', (t) => {
  const dir = fixture(t);
  appendMessage(dir, { kind: 'signal', title: '测试消息' });
  const state = path.join(dir, 'notify-state.json');
  const lstat = fs.lstatSync;
  const read = fs.readFileSync;
  const denied = [];
  let isLink = true;
  t.mock.method(fs, 'lstatSync', (file, ...args) => file === state
    ? { isFile: () => false, isSymbolicLink: () => isLink }
    : lstat(file, ...args));
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === state) {
      denied.push(file);
      throw new Error('不应读取该成员');
    }
    return read(file, ...args);
  });
  for (isLink of [true, false]) {
    const result = evaluatePreInvocationNotice(dir, { conversationId: 'notice-test' });
    assert.deepEqual(result, { emit: false, unreadCount: 1, newCount: 0, systemMessage: '' });
  }
  assert.deepEqual(denied, []);
  assert.ok(!fs.existsSync(state));
});

test('格式不属于通知游标的旧 JSON 不会被复制进新状态', (t) => {
  const dir = fixture(t);
  appendMessage(dir, { kind: 'signal', title: '测试消息' });
  const state = path.join(dir, 'notify-state.json');
  fs.writeFileSync(state, JSON.stringify({ apiKey: 'FIXTURE_VALUE_DO_NOT_COPY' }));
  const result = evaluatePreInvocationNotice(dir, { conversationId: 'notice-test' });
  assert.ok(result.emit);
  assert.doesNotMatch(result.systemMessage, /FIXTURE|测试消息/);
  assert.doesNotMatch(fs.readFileSync(state, 'utf8'), /FIXTURE|apiKey/);
  assert.equal(evaluatePreInvocationNotice(dir, { conversationId: 'notice-test' }).emit, false);
});
