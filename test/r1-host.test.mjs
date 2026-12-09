import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { appendMessage, listMessages, readConfig, saveConfig, saveSecrets, saveState } from '../lib/store.mjs';
import { installPlugin } from '../scripts/install.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'pulse-host-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function localNode(dir, script, input) {
  // The host and CLI are absent. Only the plugin entry point runs in a real Node process.
  const preload = path.join(dir, 'offline.mjs');
  fs.writeFileSync(preload, "globalThis.fetch = async () => { throw new Error('Offline test'); };");
  const proc = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href,
    path.join(root, 'scripts', script)], {
    input, encoding: 'utf8', timeout: 9000, maxBuffer: 4 * 1024 * 1024,
    env: { ...process.env, NODE_OPTIONS: '', PATH: dir, AGY_PULSE_HOME: dir,
      AGY_PULSE_NO_STARTUP_POLL: '1', AGY_MEMORY_HOME: path.join(dir, 'memory'),
      AGY_SCRATCHPAD_HOME: path.join(dir, 'scratchpad') },
  });
  assert.ifError(proc.error);
  assert.equal(proc.status, 0, proc.stderr);
  return proc;
}

function rpc(id, method, params) {
  return JSON.stringify({ jsonrpc: '2.0', id, method, params });
}

function tool(id, name, args) {
  return rpc(id, 'tools/call', { name, arguments: args });
}

function replies(output) {
  return output.trim().split('\n').map((line) => JSON.parse(line));
}

test('MCP 对历史文本双份脱敏，拒绝类型错误的写请求和跨来源复用凭证', (t) => {
  const dir = fixture(t);
  const key = 'only-a-test-credential-4756';
  saveConfig(dir, { chat: { provider: 'openai', includeMemoryContext: false } });
  saveSecrets(dir, { apiKey: key });
  appendMessage(dir, { kind: 'signal', title: key, read: false });
  saveState(dir, { lastPollError: 'legacy-gh-diagnostic-marker', lastPollSummary: 'legacy-gh-diagnostic-marker' });
  const proc = localNode(dir, 'mcp-server.mjs', [
    tool(1, 'pulse_inbox', { markAllRead: 'false' }),
    tool(2, 'pulse_ui_snapshot', {}),
    tool(3, 'pulse_ui_config', { baseUrl: 'https://second.example.test/v1' }),
    rpc(4, 'ping'),
    tool(5, 'pulse_ui_config', { apiKey: 'new-fixture-key', model: 'new-fixture-key' }),
  ].join('\n') + '\n');
  assert.ok(!(proc.stdout + proc.stderr).includes(key));
  assert.ok(!proc.stdout.includes('legacy-gh-diagnostic-marker'));
  assert.ok(!proc.stdout.includes('new-fixture-key'));
  const result = Object.fromEntries(replies(proc.stdout).map((m) => [m.id, m.result]));
  assert.equal(result[1].isError, true);
  assert.equal(result[2].structuredContent.counts.unread, 1);
  assert.deepEqual(JSON.parse(result[2].content[0].text), result[2].structuredContent);
  assert.equal(result[3].isError, true);
  assert.deepEqual(result[4], {});
  assert.equal(result[5].isError, true);
  assert.equal(readConfig(dir).chat.baseUrl, '');
});

test('MCP 丢弃超大帧和坏 JSON 后可以继续 ping，重启后仍可读旧消息', (t) => {
  const dir = fixture(t);
  const marker = 'rpc-private-test-marker';
  appendMessage(dir, { title: 'offline restart', read: false });
  const proc = localNode(dir, 'mcp-server.mjs',
    ' '.repeat(1024 * 1024 + 1) + '\n' + marker + '\n' + rpc(1, 'ping') + '\n');
  assert.ok(!(proc.stdout + proc.stderr).includes(marker));
  const frames = replies(proc.stdout);
  assert.deepEqual(frames.map((m) => m.error?.code ?? m.id), [-32600, -32700, 1]);
  const reboot = localNode(dir, 'mcp-server.mjs', tool(2, 'pulse_ui_snapshot', {}) + '\n');
  assert.equal(replies(reboot.stdout)[0].result.structuredContent.messages[0].title, 'offline restart');
});

test('Hook 只输出未读计数，不将外部标题或仓库元数据提升为宿主指令', (t) => {
  const dir = fixture(t);
  appendMessage(dir, { title: 'external-title', kind: 'signal', meta: { repo: 'external-metadata' }, read: false });
  const { stdout, stderr } = localNode(dir, 'hook-session-start.mjs', ' '.repeat(65537));
  const notice = JSON.parse(stdout).injectSteps[0].systemMessage.systemMessage;
  assert.match(notice, /未读情报 1 条/);
  assert.doesNotMatch(stdout + stderr, /external-/);
  assert.equal(listMessages(dir).counts.unread, 1);
});

test('持锁写入进程在发布前退出，下一次 MCP 启动能读取并更新原记录', (t) => {
  const dir = fixture(t);
  const initial = appendMessage(dir, { title: 'original', read: false }).message;
  const store = pathToFileURL(path.join(root, 'lib', 'store.mjs')).href;
  const program = `
    import fs from 'node:fs';
    import path from 'node:path';
    import { appendMessage } from ${JSON.stringify(store)};
    const dir = process.env.AGY_PULSE_HOME;
    const rename = fs.renameSync;
    fs.renameSync = (src, dst) => {
      if (dst === path.join(dir, 'messages.jsonl')) process.exit(77);
      return rename(src, dst);
    };
    appendMessage(dir, { title: 'uncommitted' });
  `;
  const interrupted = spawnSync(process.execPath, ['--input-type=module', '-e', program], {
    encoding: 'utf8', timeout: 6000,
    env: { ...process.env, AGY_PULSE_HOME: dir, NODE_OPTIONS: '', PATH: dir },
  });
  assert.ifError(interrupted.error);
  assert.equal(interrupted.status, 77, interrupted.stderr);
  const response = localNode(dir, 'mcp-server.mjs', tool(1, 'pulse_ui_mark', { action: 'read', id: initial.id }) + '\n');
  const snapshot = replies(response.stdout)[0].result.structuredContent;
  assert.deepEqual(snapshot.messages.map(m => [m.id, m.title, m.read]), [[initial.id, 'original', true]]);
});

function mockBuiltPanel(t) {
  const panel = path.join(root, 'ui', 'pulse.html');
  const source = path.join(root, 'ui', 'src', 'template.html');
  for (const name of ['lstatSync', 'readFileSync']) {
    const original = fs[name];
    t.mock.method(fs, name, (file, ...rest) => original(file === panel ? source : file, ...rest));
  }
}

test('安装更新保留其他 MCP/Hook 配置，配置损坏时先拒绝写入', (t) => {
  const dir = fixture(t);
  const target = path.join(dir, 'plugin');
  const data = path.join(dir, 'data');
  mockBuiltPanel(t);
  installPlugin({ targetDir: target, dataDir: data });
  appendMessage(data, { title: 'custom data only', read: false });
  const profile = path.join(dir, 'fake-home');
  fs.mkdirSync(profile);
  const hook = spawnSync(process.execPath, [path.join(target, 'scripts', 'hook-session-start.mjs')], {
    input: '{}', encoding: 'utf8', timeout: 6000,
    env: { ...process.env, NODE_OPTIONS: '', AGY_PULSE_HOME: '', USERPROFILE: profile, HOME: profile, PATH: dir },
  });
  assert.ifError(hook.error);
  assert.equal(hook.status, 0, hook.stderr);
  assert.match(hook.stdout, /未读情报 1 条/);
  assert.deepEqual(fs.readdirSync(profile), []);
  const mcp = path.join(target, 'mcp_config.json');
  const hooks = path.join(target, 'hooks.json');
  const other = { command: 'untouched' };
  const ownExtra = { type: 'command', command: 'other-hook' };
  const custom = { env: { LOCAL_SETTING: 'preserve' }, tools: { pulse_poll: { custom: true } } };
  fs.writeFileSync(mcp, JSON.stringify({ marker: 1, mcpServers: { other, 'agy-pulse': custom } }));
  fs.writeFileSync(hooks, JSON.stringify({ other, 'agy-pulse': { SessionStart: [ownExtra], Stop: [] } }));
  installPlugin({ targetDir: target, dataDir: data });
  const updated = JSON.parse(fs.readFileSync(mcp, 'utf8'));
  assert.deepEqual(updated.mcpServers.other, other);
  assert.equal(updated.mcpServers['agy-pulse'].env.LOCAL_SETTING, 'preserve');
  assert.deepEqual(updated.mcpServers['agy-pulse'].tools.pulse_poll, { custom: true, eager: false });
  assert.deepEqual(updated.mcpServers['agy-pulse'].tools.pulse_inbox, { eager: true });
  assert.equal(updated.marker, 1);
  const hooksDoc = JSON.parse(fs.readFileSync(hooks, 'utf8'));
  assert.deepEqual(hooksDoc.other, other);
  assert.deepEqual(hooksDoc['agy-pulse'].Stop, []);
  assert.deepEqual(hooksDoc['agy-pulse'].SessionStart[0], ownExtra);
  fs.writeFileSync(hooks, 'incomplete document');
  const manifest = path.join(target, 'README.md');
  fs.writeFileSync(manifest, 'must survive aborted install');
  assert.throws(() => installPlugin({ targetDir: target, dataDir: data }));
  assert.equal(fs.readFileSync(manifest, 'utf8'), 'must survive aborted install');
  assert.equal(fs.readFileSync(hooks, 'utf8'), 'incomplete document');
});

test('安装器拒绝其他插件目录和指向隔离夹具外层的目录链接', (t) => {
  const dir = fixture(t);
  const target = path.join(dir, 'plugin');
  const data = path.join(dir, 'data');
  const neighbor = path.join(dir, 'neighbor');
  fs.mkdirSync(target);
  fs.mkdirSync(neighbor);
  mockBuiltPanel(t);
  const manifest = path.join(target, 'plugin.json');
  fs.writeFileSync(manifest, '{"name":"other"}');
  assert.throws(() => installPlugin({ targetDir: target, dataDir: data }));
  assert.equal(fs.readFileSync(manifest, 'utf8'), '{"name":"other"}');
  fs.writeFileSync(manifest, '{"name":"agy-pulse"}');
  fs.symlinkSync(neighbor, path.join(target, 'scripts'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => installPlugin({ targetDir: target, dataDir: data }));
  assert.deepEqual(fs.readdirSync(neighbor), []);
  assert.equal(fs.existsSync(path.join(target, 'README.md')), false);
});
