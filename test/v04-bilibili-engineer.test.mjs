import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { collectBilibiliSignals, parseBilibiliSourceInput } from '../lib/collectors/bilibili.mjs';
import { runPulsePoll } from '../lib/collectors/index.mjs';
import {
  addBilibiliSource,
  appendMessage,
  readConfig,
  readState,
  removeBilibiliSource,
  saveConfig,
} from '../lib/store.mjs';
import { sendMessageToEngineer } from '../lib/transfer.mjs';

const SERVER_PATH = fileURLToPath(new URL('../scripts/mcp-server.mjs', import.meta.url));
const ENGINEER_STORE_URL = pathToFileURL(
  fileURLToPath(new URL('../../agy-engineer/lib/store.mjs', import.meta.url))
).href;

test('1. parseBilibiliSourceInput 准确解析公开收藏夹与合集，并拦截非法域名/凭据', () => {
  const fav1 = parseBilibiliSourceInput('119370692');
  assert.equal(fav1?.kind, 'fav');
  assert.equal(fav1?.targetId, '119370692');

  const fav2 = parseBilibiliSourceInput('ml987654');
  assert.equal(fav2?.kind, 'fav');
  assert.equal(fav2?.targetId, '987654');

  const fav3 = parseBilibiliSourceInput('https://space.bilibili.com/12345/favlist?fid=556677&ftype=create');
  assert.equal(fav3?.kind, 'fav');
  assert.equal(fav3?.targetId, '556677');
  assert.equal(fav3?.mid, '12345');

  const season1 = parseBilibiliSourceInput('https://space.bilibili.com/946974/lists/2046621?type=season');
  assert.equal(season1?.kind, 'season');
  assert.equal(season1?.mid, '946974');
  assert.equal(season1?.targetId, '2046621');

  const season2 = parseBilibiliSourceInput('946974:2046621');
  assert.equal(season2?.kind, 'season');
  assert.equal(season2?.targetId, '2046621');

  for (const bad of [
    '',
    'https://evil.com/favlist?fid=12345',
    'https://user:pass@space.bilibili.com/123/favlist?fid=456',
    'javascript:alert(1)',
    '12',
  ]) {
    assert.equal(parseBilibiliSourceInput(bad), null, `应拦截非法输入: ${bad}`);
  }
});

test('2. collectBilibiliSignals 严格零 Cookie 请求，首轮建基线不刷屏、次轮增量入流并优雅告警风控', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-v04-bili-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  saveConfig(dir, { github: { enabled: false } });
  addBilibiliSource(dir, {
    target: 'https://space.bilibili.com/12345/favlist?fid=556677',
    title: '知遥收藏夹',
    note: 'AI 工程干货',
  });
  addBilibiliSource(dir, {
    target: 'https://space.bilibili.com/946974/lists/2046621?type=season',
    title: '样片日记合集',
  });

  const seenHeaders = [];
  let round = 1;
  const mockFetch = async (url, init = {}) => {
    seenHeaders.push(init.headers || {});
    assert.equal(Object.hasOwn(init.headers || {}, 'Cookie'), false);
    assert.equal(Object.hasOwn(init.headers || {}, 'cookie'), false);

    if (url.includes('x/v3/fav/resource/list')) {
      const medias = [
        {
          bvid: 'BV1OldVideo01',
          title: '旧收藏视频',
          duration: 605,
          upper: { name: '老UP' },
          fav_time: 1700000000,
          intro: '已有历史条目',
        },
      ];
      if (round >= 2) {
        medias.unshift({
          bvid: 'BV1NewVideo02',
          title: '60分钟彻底讲透 MCP App 架构',
          duration: 3665,
          upper: { name: '硬核老师' },
          fav_time: 1733040000,
          intro: '全流程实战讲解',
        });
      }
      return new Response(
        JSON.stringify({ code: 0, message: '0', data: { info: { title: '知遥收藏夹' }, medias } }),
        { status: 200 }
      );
    }

    if (url.includes('seasons_archives_list')) {
      if (round >= 3) {
        return new Response('', { status: 412 });
      }
      const archives = [
        {
          bvid: 'BV1SeasonOld1',
          title: '合集第一期',
          duration: 420,
          pubdate: 1700000000,
        },
      ];
      if (round === 2) {
        archives.unshift({
          bvid: 'BV1SeasonNew2',
          title: '合集最新一期',
          duration: 974,
          pubdate: 1733041000,
        });
      }
      return new Response(
        JSON.stringify({ code: 0, message: '0', data: { meta: { title: '样片日记' }, archives } }),
        { status: 200 }
      );
    }

    throw new Error(`unexpected url: ${url}`);
  };

  // 第 1 轮：建基线，不产生信号刷屏
  const r1 = await runPulsePoll(dir, {
    fetchImpl: mockFetch,
    now: new Date('2026-12-01T10:00:00.000Z'),
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.addedCount, 0);
  assert.equal(r1.stats.checkedBilibiliSources, 2);
  assert.equal(Object.keys(readState(dir).bilibiliSourceInit).length, 2);

  // 第 2 轮：各自新增 1 条
  round = 2;
  const r2 = await runPulsePoll(dir, {
    fetchImpl: mockFetch,
    now: new Date('2026-12-01T10:15:00.000Z'),
  });
  assert.equal(r2.ok, true);
  assert.equal(r2.addedCount, 2);
  const favMsg = r2.addedMessages.find((m) => m.meta?.bvid === 'BV1NewVideo02');
  assert.ok(favMsg);
  assert.equal(favMsg.source, 'bilibili');
  assert.equal(favMsg.meta.author, '硬核老师');
  assert.equal(favMsg.meta.durationText, '01:01:05');
  assert.equal(favMsg.url, 'https://www.bilibili.com/video/BV1NewVideo02');

  // 第 3 轮：合集触发 412 风控时优雅记录 warning 不崩溃
  round = 3;
  const r3 = await runPulsePoll(dir, {
    fetchImpl: mockFetch,
    now: new Date('2026-12-01T10:30:00.000Z'),
  });
  assert.equal(r3.ok, true);
  assert.equal(r3.warnings.length, 1);
  assert.match(r3.warnings[0], /412/);
  assert.ok(seenHeaders.length >= 4);

  // 移除验证
  const cfgBefore = readConfig(dir);
  assert.equal(cfgBefore.collectors.bilibili.sources.length, 2);
  const rem = removeBilibiliSource(dir, cfgBefore.collectors.bilibili.sources[0].id);
  assert.equal(rem.removed, true);
  assert.equal(rem.sources.length, 1);
});

test('3. sendMessageToEngineer 安全写入 inbox/、防重复入队、清洗凭据且与 agy-engineer 完全互读', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-v04-eng-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const pulseDir = path.join(tmp, 'pulse');
  const engineerDir = path.join(tmp, 'engineer');

  const inserted = appendMessage(pulseDir, {
    role: 'pulse',
    kind: 'signal',
    source: 'bilibili',
    dedupeKey: 'bili:test:BV1Course99',
    title: '60分钟彻底讲透 MCP App',
    body: '来源：B站公开收藏夹｜附带说明 token=ghp_1234567890abcdefghijklmnop',
    url: 'https://www.bilibili.com/video/BV1Course99?token=secret_tok#section?api_key=abc',
    meta: {
      sourceName: 'AI 收藏夹',
      author: '硬核UP',
      durationText: '01:00:12',
    },
  });

  const res1 = sendMessageToEngineer(pulseDir, inserted.message.id, { engineerDir });
  assert.equal(res1.ok, true);
  assert.equal(res1.duplicate, false);
  assert.match(res1.id, /^learn-\d{8}-[0-9a-f]{8}$/);

  // 重复点击同一条消息返回 duplicate: true，不重复生成文件
  const res2 = sendMessageToEngineer(pulseDir, inserted.message.id, { engineerDir });
  assert.equal(res2.ok, true);
  assert.equal(res2.duplicate, true);
  assert.equal(res2.id, res1.id);

  // 写入 inbox/ 前后均绝未创建或写入 cards/
  assert.equal(fs.existsSync(path.join(engineerDir, 'cards')), false);

  // 交叉使用 agy-engineer/lib/store.mjs 读取 inbox，确认 100% 兼容且未写任何正式卡
  const engStore = await import(ENGINEER_STORE_URL);
  const items = engStore.listLearningItems(engineerDir, { status: 'all' });
  assert.equal(items.length, 1);
  assert.equal(items[0].id, res1.id);
  assert.equal(items[0].status, 'queued');
  assert.equal(items[0].sourceType, 'pulse');
  assert.equal(items[0].sourceAuthor, '硬核UP');
  assert.equal(items[0].sourceLength, '01:00:12');
  assert.equal(items[0].sourceUrl, 'https://www.bilibili.com/video/BV1Course99#section');
  assert.doesNotMatch(items[0].notes, /ghp_1234567890/);
  assert.equal(
    fs.readdirSync(path.join(engineerDir, 'cards')).filter((f) => f.endsWith('.md')).length,
    0
  );
});

test('4. MCP 真进程端到端验证 pulse_sources (bilibili) 与 pulse_ui_send_engineer', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-v04-mcp-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const pulseDir = path.join(tmp, 'pulse');
  const engineerDir = path.join(tmp, 'engineer');

  const inserted = appendMessage(pulseDir, {
    role: 'pulse',
    kind: 'signal',
    source: 'bilibili',
    dedupeKey: 'bili:mcp:BV1McpTest',
    title: 'MCP 联合验证视频',
    body: '演示信使直投工程师队列',
    url: 'https://www.bilibili.com/video/BV1McpTest',
    meta: { author: '测试UP', durationText: '12:34' },
  });

  const inputLines = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }),
    JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'pulse_sources',
        arguments: {
          action: 'add_bilibili',
          target: 'https://space.bilibili.com/12345/favlist?fid=889900',
          title: 'MCP测试收藏夹',
        },
      },
    }),
    JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'pulse_sources', arguments: { action: 'list' } },
    }),
    JSON.stringify({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'pulse_ui_send_engineer',
        arguments: { messageId: inserted.message.id },
      },
    }),
  ].join('\n') + '\n';

  const res = spawnSync(process.execPath, [SERVER_PATH], {
    input: inputLines,
    encoding: 'utf8',
    env: {
      ...process.env,
      AGY_PULSE_HOME: pulseDir,
      AGY_ENGINEER_DATA_DIR: engineerDir,
      AGY_PULSE_NO_STARTUP_POLL: '1',
    },
    timeout: 8000,
  });

  assert.equal(res.status, 0, res.stderr);
  const responses = res.stdout
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));

  assert.equal(responses.length, 4);
  assert.match(responses[1].result.content[0].text, /add_bilibili/);
  assert.match(responses[2].result.content[0].text, /B 站公开雷达/);
  assert.match(responses[2].result.content[0].text, /MCP测试收藏夹/);
  assert.equal(responses[3].result.structuredContent.engineerResult.ok, true);
  assert.equal(responses[3].result.structuredContent.engineerResult.duplicate, false);

  const inboxFiles = fs.readdirSync(path.join(engineerDir, 'inbox')).filter((f) => f.endsWith('.json'));
  assert.equal(inboxFiles.length, 1);
});

test('5. withEngineerDataLock 自动清理同 PID 残留 .lock 防止常驻 MCP 自锁', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-v04-lock-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const pulseDir = path.join(tmp, 'pulse');
  const engineerDir = path.join(tmp, 'engineer');
  fs.mkdirSync(engineerDir, { recursive: true });
  // 模拟上次瞬时解锁失败或同 PID 重启后残留的当前进程 PID 锁文件
  fs.writeFileSync(path.join(engineerDir, '.lock'), `${process.pid}\n`, 'utf8');

  const inserted = appendMessage(pulseDir, {
    role: 'pulse',
    kind: 'signal',
    source: 'bilibili',
    dedupeKey: 'bili:lock:BV1LockFix',
    title: '自锁回归验证视频',
    body: '验证同 PID 残留锁不会导致永久死锁',
    url: 'https://www.bilibili.com/video/BV1LockFix',
  });

  const res = sendMessageToEngineer(pulseDir, inserted.message.id, { engineerDir });
  assert.equal(res.ok, true);
  assert.equal(fs.existsSync(path.join(engineerDir, '.lock')), false);
  assert.equal(fs.existsSync(res.filePath), true);
});

test('6. sendMessageToEngineer 允许根目录为目录联接/符号链接，但仍拦截 inbox 子目录符号链接', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-v04-junc-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const pulseDir = path.join(tmp, 'pulse');
  const realEngDir = path.join(tmp, 'real-engineer');
  const linkEngDir = path.join(tmp, 'link-engineer');
  fs.mkdirSync(realEngDir, { recursive: true });

  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  try {
    fs.symlinkSync(realEngDir, linkEngDir, linkType);
  } catch (err) {
    if (err?.code === 'EPERM' || err?.code === 'EACCES') {
      t.skip('当前环境无权创建目录符号链接/Junction');
      return;
    }
    throw err;
  }

  const inserted = appendMessage(pulseDir, {
    role: 'pulse',
    kind: 'signal',
    source: 'bilibili',
    dedupeKey: 'bili:junc:BV1JuncOk',
    title: '根目录 Junction 兼容验证',
    body: '允许数据根目录使用目录联接同步',
    url: 'https://www.bilibili.com/video/BV1JuncOk',
  });

  const res = sendMessageToEngineer(pulseDir, inserted.message.id, { engineerDir: linkEngDir });
  assert.equal(res.ok, true);
  assert.equal(fs.existsSync(path.join(realEngDir, 'inbox', `${res.id}.json`)), true);

  // 子目录 inbox 若被替换为符号链接仍必须拦截
  const badEngDir = path.join(tmp, 'bad-engineer');
  const evilTarget = path.join(tmp, 'evil-target');
  fs.mkdirSync(badEngDir, { recursive: true });
  fs.mkdirSync(evilTarget, { recursive: true });
  try {
    fs.symlinkSync(evilTarget, path.join(badEngDir, 'inbox'), linkType);
  } catch (err) {
    if (err?.code === 'EPERM' || err?.code === 'EACCES') return;
    throw err;
  }

  const inserted2 = appendMessage(pulseDir, {
    role: 'pulse',
    kind: 'signal',
    source: 'bilibili',
    dedupeKey: 'bili:junc:BV1JuncBad',
    title: '子目录符号链接拦截验证',
    body: '不应写入恶意符号链接子目录',
    url: 'https://www.bilibili.com/video/BV1JuncBad',
  });

  assert.throws(
    () => sendMessageToEngineer(pulseDir, inserted2.message.id, { engineerDir: badEngDir }),
    /inbox 目录异常|符号链接|超出数据根目录/
  );
});
