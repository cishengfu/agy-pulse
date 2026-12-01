import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { appendMessage, saveSecrets } from '../lib/store.mjs';
import { sendMessageToEngineer } from '../lib/transfer.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-queue-regression-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pulseDir = path.join(root, 'pulse');
  const engineerDir = path.join(root, 'engineer');
  const send = (fields) => {
    const { message } = appendMessage(pulseDir, { role: 'pulse', kind: 'signal', source: 'rss', ...fields });
    return sendMessageToEngineer(pulseDir, message.id, { engineerDir });
  };
  return { pulseDir, send };
}

test('送学同时清理来源链接、直接 OAuth fragment、嵌入文字中的链接与元数据', (t) => {
  const { pulseDir, send } = fixture(t);
  const key = 'fixture_config_key';
  const marker = 'opaque-fixture-value';
  saveSecrets(pulseDir, { apiKey: key });
  const result = send({
    title: '资料与普通链接',
    body: `资料 https://example.invalid/docs?lang=zh&signature=${marker} 和 https://example.invalid/raw%20text`,
    url: `https://example.invalid/page?api_key=${marker}&p=1#access_token=${marker}&view=reader`,
    meta: { sourceName: `书签 ${key}`, author: `作者 ${key}`, durationText: key },
  });
  const item = JSON.parse(fs.readFileSync(result.filePath, 'utf8'));
  assert.equal(item.sourceUrl, 'https://example.invalid/page?p=1#view=reader');
  assert.ok(item.notes.includes('https://example.invalid/docs?lang=zh'));
  assert.ok(item.notes.includes('https://example.invalid/raw%20text'));
  assert.ok(item.notes.includes('书签'));
  assert.ok(item.sourceAuthor.includes('作者'));
  assert.equal(item.status, 'queued');
  for (const secret of [key, marker]) assert.ok(!JSON.stringify(item).includes(secret));
});

test('正文代标题时先脱敏再截断，非标准来源字段内的已知凭据不会随链接落盘', (t) => {
  const { pulseDir, send } = fixture(t);
  const key = 'fixture_key_inside';
  saveSecrets(pulseDir, { apiKey: key });
  const result = send({
    body: `摘要 ${key} 后续内容`,
    url: 'https://example.invalid/resource/fixture%5Fkey_inside',
  });
  const item = JSON.parse(fs.readFileSync(result.filePath, 'utf8'));
  assert.equal(item.sourceUrl, '');
  assert.equal(item.title, '摘要 •••• 后续内容');
  assert.equal(result.title, item.title);
});

test('重复点击可认出旧链接并清洗回执，原有学习资料保持完整', (t) => {
  const { send } = fixture(t);
  const sourceUrl = 'https://example.invalid/course#chapter?lang=zh';
  const first = send({ title: '学习资料', url: sourceUrl });
  const item = JSON.parse(fs.readFileSync(first.filePath, 'utf8'));
  const oldTitle = '旧资料 Bearer fixture-token-value';
  const oldSource = sourceUrl + '&access_token=legacy-fixture-value';
  const oldBytes = JSON.stringify({ ...item, title: oldTitle, sourceUrl: oldSource, notes: '保留人工批注' });
  fs.writeFileSync(first.filePath, oldBytes);
  const duplicate = send({ title: '同一条资料', url: sourceUrl });
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.id, first.id);
  assert.equal(duplicate.title, '旧资料 Bearer ••••');
  assert.equal(fs.readFileSync(first.filePath, 'utf8'), oldBytes);
  assert.deepEqual(fs.readdirSync(path.dirname(first.filePath)), [path.basename(first.filePath)]);
});

test('明确赋值的其他系统凭据和旧回执编号会打码，普通密码说明保留', (t) => {
  const { send } = fixture(t);
  const url = 'https://example.invalid/lesson';
  const result = send({
    title: '如何修改密码',
    url,
    body: '日常说明：密码请在设置中修改。 password="fixture pass" api_key=opaque-fixture-value {"client_secret":"json fixture"}\npassword: fixture-only',
  });
  const item = JSON.parse(fs.readFileSync(result.filePath, 'utf8'));
  assert.equal(item.title, '如何修改密码');
  assert.ok(item.notes.includes('密码请在设置中修改'));
  assert.ok(item.notes.includes('password="••••"'));
  assert.ok(item.notes.includes('api_key=••••'));
  assert.ok(item.notes.includes('"client_secret":"••••"'));
  assert.ok(item.notes.includes('password: ••••'));
  assert.doesNotMatch(item.notes, /fixture/);

  const legacyId = ['ghp', 'A'.repeat(20)].join('_');
  const dir = path.dirname(result.filePath);
  const legacyFile = path.join(dir, legacyId + '.json');
  fs.renameSync(result.filePath, legacyFile);
  const historical = JSON.stringify({ ...item, id: legacyId, title: 'password="old fixture"' });
  fs.writeFileSync(legacyFile, historical);
  const duplicate = send({ title: '同一条资料', url });
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.id, '••••');
  assert.equal(path.basename(duplicate.filePath), '••••.json');
  assert.equal(duplicate.title, 'password="••••"');
  assert.ok(!JSON.stringify(duplicate).includes(legacyId));
  assert.equal(fs.readFileSync(legacyFile, 'utf8'), historical);
});
