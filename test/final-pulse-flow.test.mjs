import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runPulsePoll } from '../lib/collectors/index.mjs';
import {
  addBilibiliSource, appendMessage, listMessages, readConfig, readState,
  removeBilibiliSource, saveConfig, saveSecrets, updateBilibiliSource,
} from '../lib/store.mjs';
import { sendMessageToEngineer } from '../lib/transfer.mjs';

function fixture(t) {
  const base = path.resolve(os.tmpdir());
  if (process.platform === 'win32') assert.match(base, /^C:\\/i);
  let dir = path.parse(base).root;
  for (const name of path.relative(dir, base).split(path.sep).filter(Boolean)) {
    dir = path.join(dir, name);
    assert.equal(fs.lstatSync(dir).isSymbolicLink(), false, '临时目录须使用本地实体路径');
  }
  const root = fs.mkdtempSync(path.join(base, 'pulse-final-'));
  const pulse = path.join(root, 'pulse'), engineer = path.join(root, 'engineer');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  saveConfig(pulse, { github: { enabled: false } });
  const poll = (fetchImpl) => runPulsePoll(pulse, { engineerDir: engineer, fetchImpl });
  const inbox = () => {
    const folder = path.join(engineer, 'inbox');
    if (!fs.existsSync(folder)) return [];
    return fs.readdirSync(folder).filter((file) => file.endsWith('.json'))
      .map((file) => JSON.parse(fs.readFileSync(path.join(folder, file), 'utf8')));
  };
  return { root, pulse, engineer, poll, inbox };
}

const page = (data) => Response.json({ code: 0, data });
const lesson = (bvid) => ({ bvid, title: '课程 ' + bvid });

test('首次缺页不会建立水位，后续完整首轮只建基线，两类源只投递真正新增条目', async (t) => {
  const { pulse, poll, inbox } = fixture(t);
  addBilibiliSource(pulse, { target: '654321', autoLearn: true });
  addBilibiliSource(pulse, { target: '654321:123', autoLearn: true });
  for (const bad of [null, {}, { medias: null, archives: null }]) {
    const res = await poll(() => page(bad));
    assert.equal(res.ok, true);
    assert.equal(res.warnings.length, 2);
    assert.deepEqual(readState(pulse).bilibiliSourceInit, {});
  }
  const deliver = (extra) => poll((url) => {
    const season = url.includes('seasons_archives_list');
    const prefix = season ? 'Season' : 'Fav';
    const rows = [lesson(prefix + 'Old')];
    if (extra) rows.unshift(lesson(prefix + 'New'));
    return page(season ? { archives: rows } : { medias: rows });
  });
  assert.equal((await deliver(false)).addedCount, 0);
  assert.deepEqual(inbox(), []);
  assert.equal((await deliver(true)).stats.autoLearned, 2);
  assert.ok(inbox().every((row) => row.title.endsWith('New')));
  assert.equal(listMessages(pulse).messages.length, 2);
});

test('确认为空的收藏夹/合集仍可建立基线', async (t) => {
  const { pulse, poll } = fixture(t);
  addBilibiliSource(pulse, { target: '654321' });
  addBilibiliSource(pulse, { target: '654321:123' });
  const res = await poll((url) => page(url.includes('seasons_archives_list')
    ? { archives: null, page: { total: 0 } }
    : { medias: null, info: { media_count: 0 } }));
  assert.deepEqual(res.warnings, []);
  assert.equal(Object.keys(readState(pulse).bilibiliSourceInit).length, 2);
});

for (const change of ['关闭直通', '停用源', '删除源', '关闭采集器', '修改分类', '清空分类']) {
  test('请求在途时' + change + '，按用户已保存的设置投递', async (t) => {
    const { pulse, poll, inbox } = fixture(t);
    const { item } = addBilibiliSource(pulse, { target: '654321', autoLearn: true, defaultCategory: 'old' });
    await poll(() => page({ medias: [] }));
    const res = await poll(() => {
      if (change === '关闭直通') updateBilibiliSource(pulse, item.id, { autoLearn: false });
      if (change === '停用源') updateBilibiliSource(pulse, item.id, { enabled: false });
      if (change === '删除源') removeBilibiliSource(pulse, item.id);
      if (change === '关闭采集器') saveConfig(pulse, { collectors: { bilibili: { enabled: false } } });
      if (change === '修改分类') updateBilibiliSource(pulse, item.id, { defaultCategory: 'new-category' });
      if (change === '清空分类') updateBilibiliSource(pulse, item.id, { defaultCategory: '' });
      return page({ medias: [lesson('BVnew')] });
    });
    assert.equal(res.addedCount, 1);
    const expected = change === '修改分类' ? ['new-category'] : change === '清空分类' ? ['general'] : [];
    assert.deepEqual(inbox().map((record) => record.targetCategory), expected);
  });
}

test('分类栏经过凭据检查，合法自定义分类保留，旧消息手工送学也使用同一检查', (t) => {
  const { pulse, engineer, inbox } = fixture(t);
  const privateValue = 'fixture-local-key';
  saveSecrets(pulse, { apiKey: privateValue });
  const { item } = addBilibiliSource(pulse, { target: '654321', defaultCategory: privateValue });
  assert.equal(item.defaultCategory, '');
  for (const category of ['queue-' + privateValue + '-old', 'queue-fixture/local-key-old']) {
    assert.equal(updateBilibiliSource(pulse, item.id, { defaultCategory: category }).item.defaultCategory, '');
    assert.ok(!fs.readFileSync(path.join(pulse, 'config.json'), 'utf8').includes(privateValue));
  }
  const sampleToken = 'ghp_' + 'fixture'.repeat(3);
  const result = updateBilibiliSource(pulse, item.id, { defaultCategory: sampleToken });
  assert.equal(result.item.defaultCategory, '');
  const config = fs.readFileSync(path.join(pulse, 'config.json'), 'utf8');
  assert.ok(!config.includes(privateValue) && !config.includes(sampleToken));
  updateBilibiliSource(pulse, item.id, { defaultCategory: 'Video-Craft' });
  assert.equal(readConfig(pulse).collectors.bilibili.sources[0].defaultCategory, 'video-craft');
  const { message } = appendMessage(pulse, { title: '课程', meta: { defaultCategory: sampleToken } });
  sendMessageToEngineer(pulse, message.id, { engineerDir: engineer, targetCategory: 'topic-' + privateValue });
  assert.equal(inbox()[0].targetCategory, 'general');
  assert.ok(!JSON.stringify(inbox()).includes(privateValue) && !JSON.stringify(inbox()).includes(sampleToken));
});

test('远端异常及投递内部报错在巡检告警与持久状态中保留源标题并剔除凭据与底层异常', async (t) => {
  const { pulse, poll } = fixture(t);
  const marker = 'fixture-diagnostic-marker';
  const tokenInTitle = 'ghp_' + 'fixture'.repeat(3);
  const { item } = addBilibiliSource(pulse, { target: '654321', title: '我的公开收藏夹', autoLearn: true });
  for (const code of [-400, marker]) {
    const result = await poll(() => Response.json({ code, message: marker }));
    assert.equal(result.warnings.length, 1);
    assert.match(result.warnings[0], /我的公开收藏夹/);
    assert.ok(!result.warnings[0].includes(marker));
    assert.ok(!readState(pulse).lastPollError.includes(marker));
    if (typeof code === 'number') assert.match(result.warnings[0], /-400/);
  }
  updateBilibiliSource(pulse, item.id, { title: '带凭据标题 ' + tokenInTitle });
  const tokenRes = await poll(() => Response.json({ code: -400, message: marker }));
  assert.ok(!tokenRes.warnings[0].includes(tokenInTitle));
  assert.match(tokenRes.warnings[0], /带凭据标题 ••••/);
  updateBilibiliSource(pulse, item.id, { title: '我的公开收藏夹' });

  await poll(() => page({ medias: [] }));
  const openSync = fs.openSync;
  t.mock.method(fs, 'openSync', function (file, ...args) {
    if (path.basename(String(file)) === '.lock') throw new Error(marker);
    return openSync.call(fs, file, ...args);
  });
  const result = await poll(() => page({ medias: [lesson('BVnew')] }));
  assert.equal(result.addedCount, 1);
  assert.equal(result.stats.autoLearned, 0);
  assert.match(result.warnings[0], /工程师数据目录/);
  assert.ok(!result.warnings.join('').includes(marker));
  assert.ok(!readState(pulse).lastPollError.includes(marker));
});

test('延后解锁只认当次取得的文件身份', (t) => {
  const { pulse, engineer } = fixture(t);
  const { message } = appendMessage(pulse, { title: '课程' });
  const lock = path.join(engineer, '.lock');
  const unlink = fs.unlinkSync;
  let attempts = 0, retry;
  t.mock.method(globalThis, 'setTimeout', (callback) => {
    retry = callback;
    return { unref() { return this; } };
  });
  t.mock.method(fs, 'unlinkSync', (file) => {
    if (file === lock) {
      attempts++;
      throw Object.assign(new Error('合成的占用'), { code: 'EBUSY' });
    }
    return unlink(file);
  });
  assert.equal(sendMessageToEngineer(pulse, message.id, { engineerDir: engineer }).ok, true);
  assert.equal(attempts, 1);
  const stat = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (file, opts) => {
    const current = stat(file, opts);
    return file === lock && opts?.bigint
      ? { isFile: () => true, dev: current.dev, ino: current.ino + 1n, birthtimeNs: current.birthtimeNs }
      : current;
  });
  retry();
  assert.equal(attempts, 1);
  assert.ok(fs.existsSync(lock));
});

test('写锁初始化中断并遇短暂占用，主动重试能清理自己的锁', (t) => {
  const { pulse, engineer, inbox } = fixture(t);
  const { message } = appendMessage(pulse, { title: '课程' });
  const lock = path.join(engineer, '.lock');
  const openSync = fs.openSync, writeSync = fs.writeSync, unlinkSync = fs.unlinkSync;
  let fd, failWrite = true, busy = true, retry;
  t.mock.method(globalThis, 'setTimeout', (callback) => {
    retry = callback;
    return { unref() { return this; } };
  });
  t.mock.method(fs, 'openSync', (file, ...args) => {
    const value = openSync(file, ...args);
    if (file === lock) fd = value;
    return value;
  });
  t.mock.method(fs, 'writeSync', (handle, ...args) => {
    if (handle === fd && failWrite) {
      failWrite = false;
      throw Object.assign(new Error('合成的写失败'), { code: 'ENOSPC' });
    }
    return writeSync(handle, ...args);
  });
  t.mock.method(fs, 'unlinkSync', (file) => {
    if (file === lock && busy) {
      busy = false;
      throw Object.assign(new Error('合成的占用'), { code: 'EBUSY' });
    }
    return unlinkSync(file);
  });
  assert.throws(() => sendMessageToEngineer(pulse, message.id, { engineerDir: engineer }), { code: 'ENOSPC' });
  assert.deepEqual(inbox(), []);
  retry();
  assert.equal(fs.existsSync(lock), false);
  assert.equal(sendMessageToEngineer(pulse, message.id, { engineerDir: engineer }).ok, true);
  assert.equal(inbox().length, 1);
});

test('旧配置中的分类不再把现有密钥带进新消息，并保留其他有效分类', async (t) => {
  const { pulse, poll, inbox } = fixture(t);
  const { item } = addBilibiliSource(pulse, { target: '654321', autoLearn: true });
  const value = 'fixture-legacy-key';
  saveSecrets(pulse, { apiKey: value });
  const file = path.join(pulse, 'config.json');
  const original = JSON.parse(fs.readFileSync(file, 'utf8'));
  original.collectors.bilibili.sources[0].defaultCategory = 'legacy-' + value + '-archive';
  const bytes = JSON.stringify(original);
  fs.writeFileSync(file, bytes);
  await poll(() => page({ medias: [] }));
  const res = await poll(() => page({ medias: [lesson('BVLegacy')] }));
  assert.equal(res.addedMessages[0].meta.defaultCategory, '');
  assert.ok(!JSON.stringify(inbox()).includes(value));
  assert.equal(fs.readFileSync(file, 'utf8'), bytes);
  saveSecrets(pulse, { apiKey: 'e' });
  updateBilibiliSource(pulse, item.id, { defaultCategory: 'video-craft' });
  assert.equal(readConfig(pulse).collectors.bilibili.sources[0].defaultCategory, 'video-craft');
});
