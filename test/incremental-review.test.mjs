import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { runPulsePoll } from '../lib/collectors/index.mjs';
import { normalizeSourceUrlKey } from '../lib/learn-triage.mjs';
import {
  addBilibiliSource, appendMessage, listMessages, readState, saveConfig, saveSecrets, updateBilibiliSource,
} from '../lib/store.mjs';
import { sendMessageToEngineer } from '../lib/transfer.mjs';

function fixture(t) {
  const base = path.resolve(os.tmpdir());
  let dir = path.parse(base).root;
  for (const part of path.relative(dir, base).split(path.sep).filter(Boolean)) {
    dir = path.join(dir, part);
    assert.equal(fs.lstatSync(dir).isSymbolicLink(), false);
  }
  const root = fs.mkdtempSync(path.join(base, 'pulse-review-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pulse = path.join(root, 'pulse');
  const engineer = path.join(root, 'engineer');
  saveConfig(pulse, { github: { enabled: false }, autoPollEnabled: false });
  const poll = (medias) => runPulsePoll(pulse, {
    engineerDir: engineer, fetchImpl: async () => Response.json({ code: 0, data: { medias } }),
  });
  return { root, pulse, engineer, poll };
}

function inbox(engineer) {
  const dir = path.join(engineer, 'inbox');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((file) => file.endsWith('.json'))
    .map((file) => JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')));
}

function callMcpTool(root, pulse, engineer, name, args) {
  const request = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } };
  const reply = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/mcp-server.mjs', import.meta.url))], {
    cwd: root, input: JSON.stringify(request) + '\n', encoding: 'utf8', timeout: 10000, windowsHide: true,
    env: {
      ...process.env,
      NODE_OPTIONS: '',
      NODE_PATH: '',
      HOME: root,
      USERPROFILE: root,
      AGY_PULSE_HOME: pulse,
      AGY_ENGINEER_DATA_DIR: engineer,
      AGY_MEMORY_HOME: path.join(root, 'memory'),
      AGY_SCRATCHPAD_HOME: path.join(root, 'scratchpad'),
      AGY_PROJECTS_DIR: path.join(root, 'projects'),
      AGY_PULSE_NO_STARTUP_POLL: '1',
    },
  });
  assert.ifError(reply.error);
  assert.equal(reply.status, 0, reply.stderr);
  return { reply, result: JSON.parse(reply.stdout).result };
}

// 以正常的订阅更新操作，确定性地安排一次发生在时间线提交后的配置变更。
function afterTimelineCommit(t, pulse, apply) {
  const ledger = path.join(pulse, 'messages.jsonl');
  const ticketDir = path.join(pulse, '.write-locks');
  const rename = fs.renameSync, remove = fs.rmSync;
  let committed = false, changed = false;
  t.mock.method(fs, 'renameSync', (from, to) => {
    const result = rename(from, to);
    if (to === ledger) committed = true;
    return result;
  });
  t.mock.method(fs, 'rmSync', (file, options) => {
    const result = remove(file, options);
    if (committed && !changed && path.dirname(file) === ticketDir) {
      changed = true;
      apply();
    }
    return result;
  });
  return () => assert.equal(changed, true);
}

for (const scenario of ['关闭直通', '改为分流', '更新分类']) {
  test('时间线提交后、自动送学前' + scenario + '，执行已保存的设置', async (t) => {
    const { pulse, engineer, poll } = fixture(t);
    const { item } = addBilibiliSource(pulse, { target: '123456', autoLearn: true, nonPluginPolicy: 'allow' });
    await poll([]);
    const patch = scenario === '关闭直通' ? { autoLearn: false } :
      scenario === '改为分流' ? { nonPluginPolicy: 'skip_auto' } : { defaultCategory: 'music-craft' };
    const assertChanged = afterTimelineCommit(t, pulse, () => updateBilibiliSource(pulse, item.id, patch));
    const result = await poll([{ bvid: 'BV1review1234', title: '纯音乐合集 循环歌单' }]);
    assertChanged();
    assert.equal(result.ok, true);
    assert.equal(result.addedCount, 1);
    assert.equal(listMessages(pulse).messages.length, 1);
    const expected = scenario === '更新分类' ? ['music-craft'] : [];
    assert.deepEqual(inbox(engineer).map((rec) => rec.targetCategory), expected);
    assert.equal(result.stats.autoLearned, expected.length);
    assert.equal(result.stats.autoLearnFiltered, scenario === '改为分流' ? 1 : 0);
    assert.equal((await poll([{ bvid: 'BV1review1234', title: '纯音乐合集 循环歌单' }])).addedCount, 0);
  });
}

test('来源 URL、嵌入链接与去重比较保留普通字段，移除明确命名的凭据', (t) => {
  const { pulse, engineer } = fixture(t);
  const marker = 'synthetic-private-value';
  const url = 'https://catalog.invalid/course?lang=zh&auth_token=' + marker +
    '#chapter?api_secret=' + marker + '&view=full';
  const expected = 'https://catalog.invalid/course?lang=zh#chapter?view=full';
  const { message } = appendMessage(pulse, { title: '课程甲', url, body: '资料 ' + url });
  const first = sendMessageToEngineer(pulse, message.id, { engineerDir: engineer });
  const before = fs.readFileSync(first.filePath, 'utf8');
  assert.equal(JSON.parse(before).sourceUrl, expected);
  assert.ok(JSON.parse(before).notes.includes(expected));
  assert.ok(!before.includes(marker));
  assert.equal(normalizeSourceUrlKey(url), expected);
  const other = appendMessage(pulse, { title: '另一标题', url: expected }).message;
  assert.equal(sendMessageToEngineer(pulse, other.id, { engineerDir: engineer }).id, first.id);
  assert.equal(fs.readFileSync(first.filePath, 'utf8'), before);
  assert.equal(inbox(engineer).length, 1);
});

test('旧版订阅标题和备注在巡检的消息与诊断中脱敏，读取保留原配置字节', async (t) => {
  const { pulse, engineer, poll } = fixture(t);
  const key = 'review-local-fixture';
  const token = 'ghp_' + 'synthetic'.repeat(3);
  saveSecrets(pulse, { apiKey: key });
  const { item } = addBilibiliSource(pulse, { target: '123456', title: '收藏', autoLearn: true });
  const configFile = path.join(pulse, 'config.json');
  const cfg = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  Object.assign(cfg.collectors.bilibili.sources[0], { title: '收藏 ' + key, note: '说明 ' + token });
  const initial = JSON.stringify(cfg, null, 2);
  fs.writeFileSync(configFile, initial);
  await poll([]);
  const result = await poll([{ bvid: 'BV1lesson0001', title: 'Godot 课程' }]);
  assert.equal(result.stats.autoLearned, 1);
  const failed = await runPulsePoll(pulse, {
    engineerDir: engineer, fetchImpl: async () => Response.json({ code: -403 }),
  });
  assert.equal(failed.warnings.length, 1);
  for (const value of [key, token]) {
    assert.ok(!fs.readFileSync(path.join(pulse, 'messages.jsonl'), 'utf8').includes(value));
    assert.ok(!JSON.stringify(result).includes(value));
    assert.ok(!JSON.stringify(inbox(engineer)).includes(value));
    assert.ok(!JSON.stringify(failed.warnings).includes(value));
    assert.ok(!readState(pulse).lastPollError.includes(value));
  }
  assert.equal(fs.readFileSync(configFile, 'utf8'), initial);
  const saved = updateBilibiliSource(pulse, item.id, { title: '收藏 ' + token, note: '说明 ' + key }).item;
  assert.equal(saved.title, '收藏 ••••');
  assert.equal(saved.note, '说明 ••••');
  const bytes = fs.readFileSync(configFile, 'utf8');
  assert.ok(!bytes.includes(token) && !bytes.includes(key));
});

test('MCP 公共回执清洗高置信度第三方凭据与本机 Key，同时不误伤普通文本与正常 URL', (t) => {
  const { root, pulse, engineer } = fixture(t);
  const apiKey = 'review-local-api-key';
  const token = 'ghp_' + 'dummyvalue'.repeat(2);
  const bearer = 'bearer-secret-99887766';
  saveSecrets(pulse, { apiKey });
  const { message } = appendMessage(pulse, {
    title: '示例课程 ' + token + ' ' + apiKey,
    body: [
      'Input token: 4096',
      'Authorization: Bearer ' + bearer,
      'https://alice:hunter2@catalog.invalid/doc',
    ].join('\n'),
    url: 'https://example.org/feed?token=public&sig=123',
  });
  const ledger = path.join(pulse, 'messages.jsonl');
  const before = fs.readFileSync(ledger, 'utf8');
  const { reply, result } = callMcpTool(root, pulse, engineer, 'pulse_ui_send_engineer', {
    messageId: message.id,
  });
  assert.ok(!result.isError);
  const data = result.structuredContent;
  assert.deepEqual(JSON.parse(result.content[0].text), data);
  assert.equal(data.engineerResult.duplicate, false);
  assert.equal(data.messages[0].id, message.id);
  assert.equal(data.messages[0].url, 'https://example.org/feed?token=public&sig=123');
  assert.equal(
    data.messages[0].body,
    'Input token: 4096\nAuthorization: Bearer ••••\nhttps://••••@catalog.invalid/doc'
  );
  assert.equal(data.messages[0].title, '示例课程 •••• ••••');
  for (const leaked of [token, bearer, 'alice:hunter2', apiKey]) {
    assert.ok(!reply.stdout.includes(leaked));
  }
  assert.equal(fs.readFileSync(ledger, 'utf8'), before);

  // 短 Key 场景下 pulse_ui_snapshot 不应整段擦除正常 URL 或误伤普通字段
  const shortFixture = fixture(t);
  saveSecrets(shortFixture.pulse, { apiKey: 'e' });
  appendMessage(shortFixture.pulse, {
    title: '短 Key 正常链接',
    url: 'https://www.bilibili.com/video/BV1abc',
    body: 'Input token: 4096\nhttps://b23.tv/BV1xyz\nhttps://example.org/feed?token=public&sig=123',
  });
  const snap = callMcpTool(shortFixture.root, shortFixture.pulse, shortFixture.engineer, 'pulse_ui_snapshot', {
    filter: 'all',
  }).result.structuredContent;
  assert.notEqual(snap.messages[0].url, '••••');
  assert.ok(snap.messages[0].url.includes('https://www.bilibili.com/'));
  assert.ok(snap.messages[0].url.includes('BV1abc'));
  assert.ok(snap.messages[0].body.includes('Input tok••••n: 4096'));
  assert.ok(snap.messages[0].body.includes('https://b23.tv/BV1xyz'));
  assert.ok(snap.messages[0].body.includes('sig=123'));
});

// 既有工程师数据锁协议（withEngineerDataLock）的补充回归测试
test('工程师锁暂时不可读或无法确认持有者时保留锁及数据，对端释放后能重试', (t) => {
  const { pulse, engineer } = fixture(t);
  const { message } = appendMessage(pulse, { title: '互斥恢复测试' });
  fs.mkdirSync(engineer);
  const lock = path.join(engineer, '.lock');
  const samplePid = process.pid === 2048 ? 2049 : 2048;
  const lockText = String(samplePid) + '\n';
  fs.writeFileSync(lock, lockText);
  const old = new Date(Date.now() - 30 * 86400000);
  fs.utimesSync(lock, old, old);
  const send = () => sendMessageToEngineer(pulse, message.id, { engineerDir: engineer });
  const read = fs.readFileSync;
  const busy = t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === lock) throw Object.assign(new Error('合成的共享冲突'), { code: 'EBUSY' });
    return read(file, ...args);
  });
  assert.throws(send, /无法读取哈基工程师数据锁/);
  busy.mock.restore();
  let now = Date.now();
  const clock = t.mock.method(Date, 'now', () => { now += 4000; return now; });
  const alive = t.mock.method(process, 'kill', (pid, signal) => {
    assert.equal(pid, samplePid);
    assert.equal(signal, 0);
    throw Object.assign(new Error('合成的权限状态'), { code: 'EPERM' });
  });
  assert.throws(send, /正忙/);
  clock.mock.restore();
  alive.mock.restore();
  assert.equal(fs.readFileSync(lock, 'utf8'), lockText);
  assert.deepEqual(inbox(engineer), []);
  fs.unlinkSync(lock); // 模拟合法持有者结束临界区。
  assert.equal(send().duplicate, false);
  assert.equal(inbox(engineer).length, 1);
});
