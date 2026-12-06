import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { runPulsePoll } from '../lib/collectors/index.mjs';
import { classifyLearningCandidate, extractBvid, normalizeSourceUrlKey } from '../lib/learn-triage.mjs';
import {
  addBilibiliSource,
  appendMessage,
  listMessages,
  readConfig,
  saveConfig,
  updateBilibiliSource,
} from '../lib/store.mjs';
import { sendMessageToEngineer } from '../lib/transfer.mjs';

const SERVER_PATH = fileURLToPath(new URL('../scripts/mcp-server.mjs', import.meta.url));

function tempDirs(t, prefix = 'pulse-v35-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pulseDir = path.join(root, 'pulse');
  const engineerDir = path.join(root, 'engineer');
  return { root, pulseDir, engineerDir };
}

function makeFavResponse(medias) {
  return Response.json({
    code: 0,
    data: {
      info: { title: 'V3.5 测试收藏夹' },
      medias,
    },
  });
}

function readInbox(engineerDir) {
  const dir = path.join(engineerDir, 'inbox');
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')));
}

test('1. B 站源向后兼容加载默认 nonPluginPolicy=skip_auto，支持三态更新与非法拦截', (t) => {
  const { pulseDir } = tempDirs(t);
  const added = addBilibiliSource(pulseDir, {
    target: '11223344',
    title: '旧版兼容源',
    autoLearn: true,
  });
  assert.equal(added.item.nonPluginPolicy, 'skip_auto');

  // 模拟旧版无 nonPluginPolicy 字段的 config.json
  const cfgPath = path.join(pulseDir, 'config.json');
  const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  delete raw.collectors.bilibili.sources[0].nonPluginPolicy;
  fs.writeFileSync(cfgPath, JSON.stringify(raw, null, 2));
  assert.equal(readConfig(pulseDir).collectors.bilibili.sources[0].nonPluginPolicy, 'skip_auto');

  assert.equal(
    updateBilibiliSource(pulseDir, added.item.id, { nonPluginPolicy: 'tag_only' }).item.nonPluginPolicy,
    'tag_only'
  );
  assert.equal(
    updateBilibiliSource(pulseDir, added.item.id, { nonPluginPolicy: 'allow' }).item.nonPluginPolicy,
    'allow'
  );
  assert.throws(
    () => updateBilibiliSource(pulseDir, added.item.id, { nonPluginPolicy: 'invalid' }),
    /nonPluginPolicy/
  );
});

test('2. runPulsePoll 按 nonPluginPolicy 执行 skip_auto / tag_only / allow 与显式分类优先', async (t) => {
  const { pulseDir, engineerDir } = tempDirs(t);
  saveConfig(pulseDir, {
    github: { enabled: false },
    collectors: { bilibili: { enabled: true, maxItemsPerSource: 20 } },
  });

  const srcAuto = addBilibiliSource(pulseDir, {
    target: '4833536290',
    title: '混杂收藏夹',
    autoLearn: true,
  }).item;

  let round = 1;
  const mockFetch = async () => {
    if (round === 1) {
      return makeFavResponse([{ bvid: 'BV1base000001', title: '基线视频', upper: { name: 'UP' }, duration: 60 }]);
    }
    if (round === 2) {
      return makeFavResponse([
        { bvid: 'BV1game000001', title: 'Godot 类银河恶魔城动作游戏打击感调优', upper: { name: 'UP1' }, duration: 300 },
        { bvid: 'BV1vid0000002', title: '14层板视频详细制作教程：AI读板 + Blender + 剪辑', upper: { name: 'UP2' }, duration: 400 },
        { bvid: 'BV1bgm0000003', title: '2小时循环纯音乐歌单 BGM合集 听歌助眠', upper: { name: 'UP3' }, duration: 7200 },
        { bvid: 'BV1pcb0000004', title: '零基础四层PCB画板焊接电路板入门', upper: { name: 'UP4' }, duration: 600 },
      ]);
    }
    if (round === 3) {
      return makeFavResponse([
        { bvid: 'BV1pcb0000005', title: '模电数电基础与硬件DIY装机开箱', upper: { name: 'UP5' }, duration: 500 },
      ]);
    }
    return makeFavResponse([
      { bvid: 'BV1bgm0000006', title: '纯音乐合集循环歌单听歌放松', upper: { name: 'UP6' }, duration: 3600 },
    ]);
  };

  // 第 1 轮建基线
  await runPulsePoll(pulseDir, { fetchImpl: mockFetch, engineerDir });

  // 第 2 轮：默认 skip_auto，2 条主线自动入队（且自动分类），2 条非主线进时间线打标但被拦截不进 inbox
  round = 2;
  const r2 = await runPulsePoll(pulseDir, { fetchImpl: mockFetch, engineerDir });
  assert.equal(r2.addedCount, 4);
  assert.equal(r2.stats.autoLearned, 2);
  assert.equal(r2.stats.autoLearnFiltered, 2);
  assert.match(r2.summary, /自动送入工程师待学队列 2 条，分流非主线 2 条/);

  const blockedMsgs = listMessages(pulseDir).messages.filter((m) => m.meta?.autoLearnBlocked);
  assert.equal(blockedMsgs.length, 2);
  assert.ok(blockedMsgs.every((m) => m.meta.inferredCategory === 'non-plugin' && m.meta.nonPluginReason));

  const inbox2 = readInbox(engineerDir);
  assert.equal(inbox2.length, 2);
  assert.equal(inbox2.find((i) => i.sourceUrl.includes('BV1game000001'))?.targetCategory, 'game-craft');
  const vidItem = inbox2.find((i) => i.sourceUrl.includes('BV1vid0000002'));
  assert.ok(vidItem && vidItem.targetCategory !== 'non-plugin');

  // 第 3 轮：切换为 tag_only，非主线视频自动入队并打标 non-plugin + [非主线待分流]
  updateBilibiliSource(pulseDir, srcAuto.id, { nonPluginPolicy: 'tag_only' });
  round = 3;
  const r3 = await runPulsePoll(pulseDir, { fetchImpl: mockFetch, engineerDir });
  assert.equal(r3.stats.autoLearned, 1);
  assert.equal(r3.stats.autoLearnFiltered, 0);
  const taggedItem = readInbox(engineerDir).find((i) => i.sourceUrl.includes('BV1pcb0000005'));
  assert.equal(taggedItem?.targetCategory, 'non-plugin');
  assert.match(taggedItem?.notes || '', /\[非主线待分流\]/);

  // 第 4 轮：切换为 allow，非主线视频按 general 入队
  updateBilibiliSource(pulseDir, srcAuto.id, { nonPluginPolicy: 'allow' });
  round = 4;
  const r4 = await runPulsePoll(pulseDir, { fetchImpl: mockFetch, engineerDir });
  assert.equal(r4.stats.autoLearned, 1);
  const allowedItem = readInbox(engineerDir).find((i) => i.sourceUrl.includes('BV1bgm0000006'));
  assert.equal(allowedItem?.targetCategory, 'general');

  // 显式指定 defaultCategory 非 general/non-plugin 时，即使内容像歌单也不拦截
  const explicitSrc = addBilibiliSource(pulseDir, {
    target: '99887766',
    title: '音乐制作专题源',
    autoLearn: true,
    defaultCategory: 'music-craft',
    nonPluginPolicy: 'skip_auto',
  }).item;
  let roundExp = 1;
  const fetchExp = async (url) => {
    if (!url.includes('99887766')) return makeFavResponse([]);
    if (roundExp === 1) return makeFavResponse([{ bvid: 'BV1exp0000001', title: '基线' }]);
    return makeFavResponse([{ bvid: 'BV1exp0000002', title: '参考歌单 playlist 灵感素材' }]);
  };
  await runPulsePoll(pulseDir, { fetchImpl: fetchExp, engineerDir });
  roundExp = 2;
  const rExp = await runPulsePoll(pulseDir, { fetchImpl: fetchExp, engineerDir });
  assert.equal(rExp.stats.autoLearned, 1);
  assert.equal(rExp.stats.autoLearnFiltered, 0);
  const expItem = readInbox(engineerDir).find((i) => i.sourceUrl.includes('BV1exp0000002'));
  assert.equal(expItem?.targetCategory, 'music-craft');
  assert.equal(explicitSrc.nonPluginPolicy, 'skip_auto');
});

test('3. sendMessageToEngineer 跨状态（含 discarded）BV/URL/标题强去重、手动送学与 force 开关', (t) => {
  const { pulseDir, engineerDir } = tempDirs(t);
  assert.equal(extractBvid('BV1Xy9Z8w7V6'), 'bv1xy9z8w7v6');
  assert.equal(
    normalizeSourceUrlKey('https://www.bilibili.com/video/BV1Xy9Z8w7V6/?spm_id_from=123'),
    'https://bilibili.com/video/bv1xy9z8w7v6'
  );
  assert.equal(classifyLearningCandidate({ title: 'AI 编程工作流与 MCP 编排实战' }).category, 'workflow');

  const m1 = appendMessage(pulseDir, {
    role: 'pulse',
    kind: 'signal',
    source: 'bilibili',
    dedupeKey: 'bili:test:BV1Xy9Z8w7V6',
    title: '知遥收藏 · Godot 游戏角色手感调优十讲',
    body: '讲解顿帧与残影效果',
    url: 'https://www.bilibili.com/video/BV1Xy9Z8w7V6?spm_id_from=333',
    meta: { sourceName: '知遥收藏', author: 'UP主A' },
  }).message;

  const r1 = sendMessageToEngineer(pulseDir, m1.id, { engineerDir });
  assert.equal(r1.duplicate, false);
  assert.equal(r1.targetCategory, 'game-craft');

  // 将该条改为 discarded，依然应该被跨状态强去重命中
  const recPath = r1.filePath;
  const saved = JSON.parse(fs.readFileSync(recPath, 'utf8'));
  saved.status = 'discarded';
  const discardedBytes = JSON.stringify(saved, null, 2) + '\n';
  fs.writeFileSync(recPath, discardedBytes);

  // 同 BV（小写 + m.bilibili.com + 追踪参数）
  const m2 = appendMessage(pulseDir, {
    role: 'pulse',
    kind: 'signal',
    source: 'rss',
    dedupeKey: 'rss:dup-bv',
    title: '完全不同的 RSS 标题',
    body: '转发',
    url: 'https://m.bilibili.com/video/bv1xy9z8w7v6?vd_source=abc',
  }).message;
  const r2 = sendMessageToEngineer(pulseDir, m2.id, { engineerDir });
  assert.equal(r2.duplicate, true);
  assert.equal(r2.duplicateStatus, 'discarded');
  assert.equal(r2.id, r1.id);
  assert.equal(fs.readFileSync(recPath, 'utf8'), discardedBytes);

  // 同 >=6 字规范化标题（无 URL）
  const m3 = appendMessage(pulseDir, {
    role: 'pulse',
    kind: 'signal',
    source: 'user',
    dedupeKey: 'user:dup-title',
    title: 'Godot：游戏角色手感调优十讲！',
    body: '本地笔记',
  }).message;
  const r3 = sendMessageToEngineer(pulseDir, m3.id, { engineerDir });
  assert.equal(r3.duplicate, true);
  assert.equal(r3.id, r1.id);

  // force: true 强行入队
  const rForce = sendMessageToEngineer(pulseDir, m2.id, { engineerDir, force: true });
  assert.equal(rForce.duplicate, false);
  assert.notEqual(rForce.id, r1.id);

  // 手动送学非插件主线消息仍允许写入，并打标 isNonPlugin: true
  const mNon = appendMessage(pulseDir, {
    role: 'pulse',
    kind: 'signal',
    source: 'bilibili',
    dedupeKey: 'bili:test:BV1NonPlug01',
    title: '歌单 · 纯音乐合集听歌',
    body: '纯音乐歌单',
    url: 'https://www.bilibili.com/video/BV1NonPlug01',
    meta: { sourceName: '歌单' },
  }).message;
  const rNon = sendMessageToEngineer(pulseDir, mNon.id, { engineerDir });
  assert.equal(rNon.duplicate, false);
  assert.equal(rNon.isNonPlugin, true);
  assert.equal(rNon.targetCategory, 'non-plugin');
});

test('4. MCP 端到端验证 nonPluginPolicy 读写、lastPollSummary 与 pulse_ui_send_engineer 去重/强制入队', (t) => {
  const { pulseDir, engineerDir } = tempDirs(t, 'pulse-v35-mcp-');

  const msg = appendMessage(pulseDir, {
    role: 'pulse',
    kind: 'signal',
    source: 'bilibili',
    dedupeKey: 'bili:mcp:BV1McpV35ab12',
    title: 'V35 MCP 验证：UI 设计系统实战',
    body: 'Tailwind 与 Figma 组件库',
    url: 'https://www.bilibili.com/video/BV1McpV35ab12',
  }).message;

  const ops = [
    ['pulse_sources', {
      action: 'add_bilibili',
      target: '11223344',
      title: 'MCP策略源',
      autoLearn: true,
      nonPluginPolicy: 'tag_only',
    }],
    ['pulse_sources', { action: 'list' }],
    ['pulse_ui_send_engineer', { messageId: msg.id }],
    ['pulse_ui_send_engineer', { messageId: msg.id }],
    ['pulse_ui_send_engineer', { messageId: msg.id, force: true }],
  ];

  const lines = [
    JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2024-11-05' } }),
    ...ops.map(([name, args], idx) =>
      JSON.stringify({ jsonrpc: '2.0', id: idx + 1, method: 'tools/call', params: { name, arguments: args } })
    ),
  ].join('\n') + '\n';

  const res = spawnSync(process.execPath, [SERVER_PATH], {
    input: lines,
    encoding: 'utf8',
    timeout: 10000,
    windowsHide: true,
    env: {
      ...process.env,
      AGY_PULSE_HOME: pulseDir,
      AGY_ENGINEER_DATA_DIR: engineerDir,
      AGY_PULSE_NO_STARTUP_POLL: '1',
    },
  });
  assert.equal(res.status, 0, res.stderr);
  const replies = res.stdout.trim().split('\n').map(JSON.parse);
  assert.equal(replies.length, ops.length + 1);

  assert.match(replies[2].result.content[0].text, /非主线:tag_only/);

  const send1 = replies[3].result.structuredContent.engineerResult;
  assert.equal(send1.duplicate, false);
  assert.equal(send1.targetCategory, 'ui-craft');

  const send2 = replies[4].result.structuredContent.engineerResult;
  assert.equal(send2.duplicate, true);
  assert.equal(send2.id, send1.id);
  assert.equal(send2.duplicateStatus, 'queued');

  const send3 = replies[5].result.structuredContent.engineerResult;
  assert.equal(send3.duplicate, false);
  assert.notEqual(send3.id, send1.id);
});
