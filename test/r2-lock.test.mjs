import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { appendMessage, atomicWriteFile, ensureStore, listMessages, withStoreLock } from '../lib/store.mjs';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-r2-lock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function busy() {
  return Object.assign(new Error('simulated sharing conflict'), { code: 'EBUSY' });
}

test('after a busy ticket cleanup, a second process writes while the first owner is still alive', (t) => {
  const dir = fixture(t);
  ensureStore(dir);
  const remove = fs.rmSync;
  let blockedTicket;
  const fault = t.mock.method(fs, 'rmSync', (file, options) => {
    if (!blockedTicket && path.dirname(file) === path.join(dir, '.write-locks')) blockedTicket = file;
    if (file === blockedTicket) throw busy();
    return remove(file, options);
  });
  appendMessage(dir, { title: 'one' });
  assert.ok(blockedTicket);
  fault.mock.restore();

  const storeUrl = new URL('../lib/store.mjs', import.meta.url).href;
  const peer = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import { appendMessage } from ${JSON.stringify(storeUrl)};
     appendMessage(process.env.AGY_PULSE_HOME, { title: 'two' });`], {
    encoding: 'utf8', timeout: 7000, env: { ...process.env, NODE_OPTIONS: '', AGY_PULSE_HOME: dir },
  });
  assert.ifError(peer.error);
  assert.equal(peer.status, 0, peer.stderr);
  appendMessage(dir, { title: 'three' });
  assert.deepEqual(listMessages(dir).messages.map(m => m.title).sort(), ['one', 'three', 'two']);
  assert.deepEqual(fs.readdirSync(path.join(dir, '.write-locks')), []);
});

test('if release and its fallback both fail, the next transaction recovers without losing the original error', (t) => {
  const dir = fixture(t);
  ensureStore(dir);
  const write = fs.writeFileSync;
  const remove = fs.rmSync;
  let blocked = true;
  const lockDir = path.join(dir, '.write-locks');
  t.mock.method(fs, 'rmSync', (file, options) => {
    if (blocked && path.dirname(file) === lockDir) throw busy();
    return remove(file, options);
  });
  t.mock.method(fs, 'writeFileSync', (file, ...args) => {
    if (blocked && typeof file === 'string' && path.dirname(file) === lockDir) throw busy();
    return write(file, ...args);
  });
  const primary = new Error('original callback error');
  assert.throws(() => withStoreLock(dir, () => { throw primary; }), err => err === primary);
  blocked = false;
  appendMessage(dir, { title: 'retry' });
  assert.equal(listMessages(dir).messages[0].title, 'retry');
  assert.deepEqual(fs.readdirSync(lockDir), []);
});

test('POSIX directory-close fault preserves the successful flush or original flush error (mock directory fd)', (t) => {
  const dir = fixture(t);
  const file = path.join(dir, 'state.json');
  // Exercise the POSIX branch also on Windows. Only directory operations are simulated.
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
  t.after(() => Object.defineProperty(process, 'platform', platform));
  const open = fs.openSync;
  const close = fs.closeSync;
  const flush = fs.fsyncSync;
  const directoryFd = -1;
  let flushFail = false;
  let closeCalls = 0;
  const original = new Error('simulated directory fsync failure');
  t.mock.method(fs, 'openSync', (name, flags, ...args) =>
    name === dir && flags === 'r' ? directoryFd : open(name, flags, ...args));
  t.mock.method(fs, 'closeSync', (fd) => {
    if (fd === directoryFd) { closeCalls++; throw busy(); }
    return close(fd);
  });
  t.mock.method(fs, 'fsyncSync', (fd) => {
    if (fd !== directoryFd) return flush(fd);
    if (flushFail) throw original;
  });
  assert.doesNotThrow(() => atomicWriteFile(file, '{"ok":true}'));
  assert.equal(fs.readFileSync(file, 'utf8'), '{"ok":true}');
  flushFail = true;
  assert.throws(() => atomicWriteFile(file, '{"next":true}'), err => err === original);
  assert.equal(closeCalls, 2);
});
