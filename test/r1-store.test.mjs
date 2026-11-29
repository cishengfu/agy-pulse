import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import { pathToFileURL } from 'node:url';
import {
  addWatchItem, appendMessage, deleteMessage, ensureStore, getPublicConfig, listMessages,
  parseRepoSlug, readChatCredentials, readConfig, readSecrets, readState,
  removeWatchItem, saveConfig, saveSecrets, saveState, withStoreLock,
} from '../lib/store.mjs';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-r1-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('two independent writers retain messages, deduplication, watch entries and poll keys', async (t) => {
  const dir = fixture(t);
  const store = new URL('../lib/store.mjs', import.meta.url).href;
  const gate = new SharedArrayBuffer(4);
  const source = `
    import { workerData } from 'node:worker_threads';
    const { dir, store, index, gate } = workerData;
    const { addWatchItem, appendMessage, saveState } = await import(store);
    const ready = new Int32Array(gate);
    Atomics.add(ready, 0, 1);
    Atomics.notify(ready, 0);
    if (Atomics.load(ready, 0) < 2 && Atomics.wait(ready, 0, 1, 5000) === 'timed-out') {
      throw new Error('worker rendezvous timed out');
    }
    for (let i = 0; i < 8; i++) {
      appendMessage(dir, { title: index + '-' + i, dedupeKey: index + '-' + i });
      appendMessage(dir, { title: 'shared', dedupeKey: 'shared' });
      addWatchItem(dir, { repo: 'owner/repo-' + index + '-' + i });
      saveState(dir, { seenKeys: { [index + '-' + i]: '2026-01-01' } });
    }
  `;
  const url = new URL('data:text/javascript,' + encodeURIComponent(source));
  await Promise.all([0, 1].map((index) => new Promise((resolve, reject) => {
    const worker = new Worker(url, { workerData: { dir, store, index, gate } });
    worker.once('error', reject);
    worker.once('exit', (code) => code ? reject(new Error('worker exit ' + code)) : resolve());
  })));
  assert.equal(listMessages(dir).counts.total, 17);
  assert.equal(readConfig(dir).watchlist.length, 16);
  assert.equal(Object.keys(readState(dir).seenKeys).length, 16);
});

test('interrupted pre-rename writes keep every existing file byte-for-byte and release the lock', (t) => {
  const dir = fixture(t);
  appendMessage(dir, { title: 'saved' });
  saveSecrets(dir, { apiKey: 'fixture-old' });
  const jobs = {
    'config.json': () => saveConfig(dir, { pollIntervalMinutes: 14 }),
    'secrets.json': () => saveSecrets(dir, { apiKey: 'fixture-new' }),
    'state.json': () => saveState(dir, { initialized: true }),
    'messages.jsonl': () => appendMessage(dir, { title: 'new' }),
  };
  const rename = fs.renameSync;
  for (const [name, write] of Object.entries(jobs)) {
    const file = path.join(dir, name);
    const before = fs.readFileSync(file);
    const failure = t.mock.method(fs, 'renameSync', (from, to) => {
      if (to === file) throw new Error('simulated rename failure');
      return rename(from, to);
    });
    assert.throws(write, /simulated rename failure/);
    failure.mock.restore();
    assert.deepEqual(fs.readFileSync(file), before);
    assert.doesNotThrow(write);
  }
  assert.deepEqual(fs.readdirSync(path.join(dir, '.write-locks')), []);
  // A failed data flush must also occur before publication.
  const before = fs.readFileSync(path.join(dir, 'messages.jsonl'));
  t.mock.method(fs, 'fsyncSync', () => { throw new Error('simulated flush failure'); });
  assert.throws(jobs['messages.jsonl'], /simulated flush failure/);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'messages.jsonl')), before);
});

test('failed reads and incomplete legacy rows never authorize replacing existing data', (t) => {
  const dir = fixture(t);
  appendMessage(dir, { title: 'keep' });
  const msgFile = path.join(dir, 'messages.jsonl');
  const read = fs.readFileSync;
  const before = read(msgFile);
  const failure = t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === msgFile) throw new Error('simulated read failure');
    return read(file, ...args);
  });
  assert.throws(() => appendMessage(dir, { title: 'new' }), /simulated read failure/);
  failure.mock.restore();
  assert.deepEqual(read(msgFile), before);
  fs.appendFileSync(msgFile, '{"incomplete"');
  const partial = read(msgFile);
  assert.equal(listMessages(dir).messages[0].title, 'keep');
  assert.throws(() => appendMessage(dir, { title: 'new' }));
  assert.deepEqual(read(msgFile), partial);
  for (const [name, write] of [
    ['config.json', () => saveConfig(dir, { autoPollEnabled: false })],
    ['state.json', () => saveState(dir, { initialized: true })],
    ['secrets.json', () => saveSecrets(dir, { apiKey: 'new' })],
  ]) {
    const file = path.join(dir, name);
    fs.writeFileSync(file, '{"incomplete"');
    assert.throws(write);
    assert.equal(read(file, 'utf8'), '{"incomplete"');
  }
});

test('restart recovers both an interrupted ticket choice and a dead lock holder', (t) => {
  const dir = fixture(t);
  ensureStore(dir);
  const locks = path.join(dir, '.write-locks');
  const oldPid = process.pid + 1;
  const probe = t.mock.method(process, 'kill', (pid, signal) => {
    assert.equal(pid, oldPid);
    assert.equal(signal, 0);
    throw Object.assign(new Error('mocked dead writer'), { code: 'ESRCH' });
  });
  for (const rank of [0, 1]) {
    fs.writeFileSync(path.join(locks, rank + '.' + oldPid + '-1-ab'), '');
    appendMessage(dir, { title: 'recovered ' + rank });
    assert.deepEqual(fs.readdirSync(locks), []);
  }
  assert.equal(probe.mock.callCount(), 2);
  assert.equal(listMessages(dir).counts.total, 2);
  fs.writeFileSync(path.join(locks, '1.' + process.pid + '-1-ab'), '');
  appendMessage(dir, { title: 'same PID, new process' });
  assert.deepEqual(fs.readdirSync(locks), []);
});

test('foreign PID reuse requires positive OS birth evidence and probes only on timeout', (t) => {
  const dir = fixture(t);
  ensureStore(dir);
  const locks = path.join(dir, '.write-locks');
  const pid = process.pid + 1;
  const started = Date.UTC(2026, 0, 1);
  const file = path.join(locks, '1.' + pid + '-' + (started * 1000) + '-ab');
  fs.writeFileSync(file, '');
  t.mock.method(process, 'kill', (queried, signal) => {
    assert.equal(queried, pid);
    assert.equal(signal, 0);
    return true;
  });
  let clock = 0;
  t.mock.method(performance, 'now', () => (clock += 4000));
  let newOwner = false;
  const probe = t.mock.method(childProcess, 'spawnSync', (command, args, opts) => {
    assert.equal(path.isAbsolute(command), true);
    assert.equal(opts.shell, undefined);
    assert.ok(opts.timeout > 0);
    if (process.platform === 'win32') {
      assert.equal(path.basename(command), 'powershell.exe');
      assert.ok(args.includes('-NoProfile') && args.includes('-NonInteractive'));
      assert.match(args.at(-1), new RegExp('Get-Process -Id ' + pid + ' '));
    } else {
      assert.deepEqual(args, ['-p', String(pid), '-o', 'lstart=']);
    }
    if (!newOwner) return { status: 1, stdout: '' };
    return {
      status: 0,
      stdout: process.platform === 'win32' ? String(started + 60000) : 'Thu Jan  1 00:01:00 2026',
    };
  });
  assert.throws(() => appendMessage(dir, { title: 'busy' }), /正忙/);
  assert.equal(fs.existsSync(file), true);
  newOwner = true;
  assert.doesNotThrow(() => appendMessage(dir, { title: 'recovered' }));
  assert.deepEqual(fs.readdirSync(locks), []);
  appendMessage(dir, { title: 'uncontended' });
  assert.equal(probe.mock.callCount(), 2);
});

test('old secrets survive endpoint changes without being issued to the new origin', (t) => {
  const dir = fixture(t);
  saveConfig(dir, { chat: { provider: 'openai', baseUrl: 'https://one.example/v1' } });
  fs.writeFileSync(path.join(dir, 'secrets.json'), '{"apiKey":"legacy-fixture-key"}');
  assert.equal(readChatCredentials(dir).apiKey, 'legacy-fixture-key');
  saveConfig(dir, { chat: { baseUrl: 'https://two.example/v1' } });
  assert.deepEqual(readSecrets(dir), { apiKey: 'legacy-fixture-key' });
  assert.equal(readChatCredentials(dir).apiKey, '');
  assert.equal(readChatCredentials(dir, { provider: 'openai', baseUrl: 'https://one.example/v2' }).apiKey, 'legacy-fixture-key');
  saveSecrets(dir, { apiKey: 'replacement-fixture' });
  assert.equal(readChatCredentials(dir).apiKey, 'replacement-fixture');
  assert.throws(() => saveConfig(dir, { chat: { model: 'replacement-fixture' } }));
  const configBytes = fs.readFileSync(path.join(dir, 'config.json'), 'utf8');
  assert.equal(configBytes.includes('replacement-fixture'), false);
  saveConfig(dir, { chat: { model: 'fixture-model' } });
  assert.throws(() => saveSecrets(dir, { apiKey: 'fixture-model' }));
  assert.equal(readSecrets(dir).apiKey, 'replacement-fixture');
  addWatchItem(dir, { repo: 'owner/tool', note: 'note with replacement-fixture' });
  assert.equal(JSON.stringify(getPublicConfig(dir)).includes('replacement-fixture'), false);
  const cfg = readConfig(dir);
  cfg.chat.baseUrl = 'https://user:fixture-pass@one.example/v1';
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(cfg));
  assert.equal(getPublicConfig(dir).chat.baseUrl, '');
  assert.equal(readChatCredentials(dir).apiKey, '');
});

test('watch inputs normalize valid GitHub URLs, reject ambiguous URLs, and remove by exact slug', (t) => {
  const dir = fixture(t);
  const first = addWatchItem(dir, { repo: 'https://github.com/Owner/Tool/releases' });
  assert.equal(first.item.repo, 'Owner/Tool');
  const invalid = 'https://user:fixture-pass@github.com/Owner/Tool';
  assert.equal(parseRepoSlug(invalid), null);
  assert.throws(() => addWatchItem(dir, { repo: invalid }), (err) => !err.message.includes('fixture-pass'));
  assert.throws(() => saveConfig(dir, { watchlist: [{ repo: invalid }] }));
  assert.equal(removeWatchItem(dir, invalid).removed, false);
  assert.equal(removeWatchItem(dir, 'owner/tool').removed, true);
});

test('single-message deletion protects duplicate legacy IDs and a new random collision is retried', (t) => {
  const dir = fixture(t);
  const rng = crypto.randomBytes;
  let issued = 0;
  t.mock.method(crypto, 'randomBytes', (size) => {
    if (size !== 3) return rng(size);
    return Buffer.alloc(3, ++issued < 3 ? 1 : 2);
  });
  const first = appendMessage(dir, { title: 'one' }).message;
  const second = appendMessage(dir, { title: 'two' }).message;
  assert.notEqual(first.id, second.id);
  assert.throws(() => appendMessage(dir, { id: first.id, title: 'duplicate' }));
  const file = path.join(dir, 'messages.jsonl');
  fs.appendFileSync(file, JSON.stringify({ ...first, title: 'legacy duplicate' }) + '\n');
  const before = fs.readFileSync(file);
  assert.throws(() => deleteMessage(dir, first.id));
  assert.deepEqual(fs.readFileSync(file), before);
  assert.equal(deleteMessage(dir, second.id), true);
  assert.equal(listMessages(dir).counts.total, 2);
});

test('finally cleanup EBUSY never masks business errors or fails a committed write', (t) => {
  const dir1 = fixture(t);
  const dir2 = fixture(t);
  ensureStore(dir1);
  ensureStore(dir2);
  const origRm = fs.rmSync;
  t.mock.method(fs, 'rmSync', (target, opts) => {
    if (String(target).includes('.write-locks')) {
      throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' });
    }
    return origRm(target, opts);
  });

  // 1) 主流程已成功提交时，清理锁票 EBUSY 不应误报整体失败
  const committed = appendMessage(dir1, { title: 'committed despite EBUSY' });
  assert.equal(committed.inserted, true);
  assert.equal(listMessages(dir1).counts.total, 1);

  // 2) 主流程主动抛业务异常时，调用方仍拿到原始异常而非 EBUSY
  assert.throws(
    () => withStoreLock(dir2, () => { throw new Error('primary business error'); }),
    /primary business error/
  );
});

test('getDataDir falls back to home when mcp_config omits AGY_PULSE_HOME and rejects invalid configs', (t) => {
  const dir = fixture(t);
  const pluginDir = path.join(dir, 'plugin');
  const libDir = path.join(pluginDir, 'lib');
  const fakeHome = path.join(dir, 'fake-home');
  fs.mkdirSync(libDir, { recursive: true });
  fs.mkdirSync(fakeHome, { recursive: true });

  for (const file of ['store.mjs', 'chat-settings.mjs', 'redact.mjs']) {
    fs.copyFileSync(
      new URL(`../lib/${file}`, import.meta.url),
      path.join(libDir, file)
    );
  }

  const storeUrl = pathToFileURL(path.join(libDir, 'store.mjs')).href;
  const runGetDataDir = () => childProcess.spawnSync(
    process.execPath,
    ['--input-type=module', '-e', `import { getDataDir } from ${JSON.stringify(storeUrl)}; console.log(getDataDir());`],
    {
      encoding: 'utf8',
      timeout: 5000,
      env: { ...process.env, NODE_OPTIONS: '', AGY_PULSE_HOME: '', HOME: fakeHome, USERPROFILE: fakeHome },
    }
  );

  const expectedDefault = path.join(fakeHome, '.agy-pulse');
  const mcpPath = path.join(pluginDir, 'mcp_config.json');

  // 1) 合法配置省略 AGY_PULSE_HOME -> 回退默认 ~/.agy-pulse
  fs.writeFileSync(mcpPath, JSON.stringify({ mcpServers: { 'agy-pulse': { env: {} } } }));
  let proc = runGetDataDir();
  assert.equal(proc.status, 0, proc.stderr);
  assert.equal(proc.stdout.trim(), expectedDefault);

  // 2) 空串 AGY_PULSE_HOME -> 回退默认 ~/.agy-pulse
  fs.writeFileSync(mcpPath, JSON.stringify({ mcpServers: { 'agy-pulse': { env: { AGY_PULSE_HOME: '' } } } }));
  proc = runGetDataDir();
  assert.equal(proc.status, 0, proc.stderr);
  assert.equal(proc.stdout.trim(), expectedDefault);

  // 3) 相对路径 -> 拒绝
  fs.writeFileSync(mcpPath, JSON.stringify({ mcpServers: { 'agy-pulse': { env: { AGY_PULSE_HOME: 'relative/pulse' } } } }));
  proc = runGetDataDir();
  assert.notEqual(proc.status, 0);

  // 4) JSON 损坏 -> 拒绝
  fs.writeFileSync(mcpPath, '{corrupted json');
  proc = runGetDataDir();
  assert.notEqual(proc.status, 0);
});
