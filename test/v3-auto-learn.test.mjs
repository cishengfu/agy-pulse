import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { MAX_AUTO_LEARN_PER_POLL, runPulsePoll } from '../lib/collectors/index.mjs';
import {
  addBilibiliSource,
  readConfig,
  sanitizeLearnCategory,
  saveConfig,
  updateBilibiliSource,
} from '../lib/store.mjs';

function makeFavResponse(medias) {
  return {
    ok: true,
    status: 200,
    headers: new Headers({ 'content-type': 'application/json' }),
    text: async () =>
      JSON.stringify({
        code: 0,
        data: {
          info: { title: '知遥精选收藏夹' },
          medias,
        },
      }),
  };
}

function readInboxItems(engineerDir) {
  const inboxDir = path.join(engineerDir, 'inbox');
  if (!fs.existsSync(inboxDir)) return [];
  return fs
    .readdirSync(inboxDir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => JSON.parse(fs.readFileSync(path.join(inboxDir, f), 'utf8')));
}

test('1. sanitizeLearnCategory 与 B 站源 autoLearn/defaultCategory 持久化与更新', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-v3-cfg-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  assert.equal(sanitizeLearnCategory('  Video-Craft!! '), 'video-craft');
  assert.equal(sanitizeLearnCategory('../../../etc/passwd'), 'etc-passwd');
  assert.equal(sanitizeLearnCategory('   '), '');

  const added = addBilibiliSource(dir, {
    target: '4833536290',
    title: 'V3学习收藏夹',
    autoLearn: true,
    defaultCategory: 'Video-Craft',
  });
  assert.equal(added.item.autoLearn, true);
  assert.equal(added.item.defaultCategory, 'video-craft');

  const updated = updateBilibiliSource(dir, added.item.id, {
    autoLearn: false,
    defaultCategory: 'web-ux',
  });
  assert.equal(updated.item.autoLearn, false);
  assert.equal(updated.item.defaultCategory, 'web-ux');

  const reloaded = readConfig(dir).collectors.bilibili.sources[0];
  assert.equal(reloaded.autoLearn, false);
  assert.equal(reloaded.defaultCategory, 'web-ux');
});

test('2. runPulsePoll 首轮基线不灌队列，次轮新增 autoLearn=true 自动直通，autoLearn=false 不入队且支持单轮上限', async (t) => {
  const pulseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-v3-poll-'));
  const engineerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-v3-eng-'));
  t.after(() => {
    fs.rmSync(pulseDir, { recursive: true, force: true });
    fs.rmSync(engineerDir, { recursive: true, force: true });
  });

  saveConfig(pulseDir, {
    github: { enabled: false },
    collectors: { bilibili: { enabled: true, maxItemsPerSource: 20 } },
  });

  addBilibiliSource(pulseDir, {
    target: '4833536290',
    title: '自动学习收藏夹',
    autoLearn: true,
    defaultCategory: 'video-craft',
  });
  addBilibiliSource(pulseDir, {
    target: '99887766',
    title: '仅围观收藏夹',
    autoLearn: false,
    defaultCategory: 'game-craft',
  });

  let round = 1;
  const mockFetch = async (url) => {
    if (url.includes('4833536290')) {
      if (round === 1) {
        return makeFavResponse([
          { bvid: 'BV1old000001', title: '历史旧视频', upper: { name: 'UP1' }, duration: 120, fav_time: 1700000000 },
        ]);
      }
      if (round === 2) {
        return makeFavResponse([
          { bvid: 'BV1new000001', title: '新视频1', upper: { name: 'UP1' }, duration: 180, fav_time: 1700000100 },
          { bvid: 'BV1new000002', title: '新视频2', upper: { name: 'UP2' }, duration: 240, fav_time: 1700000200 },
          { bvid: 'BV1old000001', title: '历史旧视频', upper: { name: 'UP1' }, duration: 120, fav_time: 1700000000 },
        ]);
      }
      const batch = [];
      for (let i = 1; i <= MAX_AUTO_LEARN_PER_POLL + 3; i++) {
        batch.push({
          bvid: `BV1cap00000${String(i).padStart(2, '0')}`,
          title: `批量视频${i}`,
          upper: { name: 'UP3' },
          duration: 90,
          fav_time: 1700001000 + i,
        });
      }
      return makeFavResponse(batch);
    }

    if (url.includes('99887766')) {
      if (round === 1) {
        return makeFavResponse([
          { bvid: 'BV1obs000001', title: '围观旧视频', upper: { name: 'UP4' }, duration: 60, fav_time: 1700000000 },
        ]);
      }
      return makeFavResponse([
        { bvid: 'BV1obs000002', title: '围观新视频', upper: { name: 'UP4' }, duration: 90, fav_time: 1700000300 },
      ]);
    }
    throw new Error(`unexpected url: ${url}`);
  };

  // 第1轮初始化：即使 autoLearn=true 也不灌入历史旧视频
  const r1 = await runPulsePoll(pulseDir, { fetchImpl: mockFetch, engineerDir });
  assert.equal(r1.ok, true);
  assert.equal(r1.addedCount, 0);
  assert.equal(r1.stats.autoLearned, 0);
  assert.equal(readInboxItems(engineerDir).length, 0);

  // 第2轮新增：autoLearn=true 的 2 条自动进 inbox，autoLearn=false 的 1 条只留消息流不进 inbox
  round = 2;
  const r2 = await runPulsePoll(pulseDir, { fetchImpl: mockFetch, engineerDir });
  assert.equal(r2.ok, true);
  assert.equal(r2.addedCount, 3);
  assert.equal(r2.stats.autoLearned, 2);
  assert.match(r2.summary, /自动送入工程师待学队列 2 条/);

  const inboxAfterR2 = readInboxItems(engineerDir);
  assert.equal(inboxAfterR2.length, 2);
  for (const rec of inboxAfterR2) {
    assert.equal(rec.status, 'queued');
    assert.equal(rec.sourceType, 'pulse');
    assert.equal(rec.targetCategory, 'video-craft');
    assert.match(rec.notes, /^\[自动直通\]/);
  }
  assert.equal(
    inboxAfterR2.some((r) => r.sourceUrl.includes('BV1obs000002')),
    false
  );

  // 第3轮超限：13 条新视频，仅自动入队 MAX_AUTO_LEARN_PER_POLL (10) 条并附 warning
  round = 3;
  const r3 = await runPulsePoll(pulseDir, { fetchImpl: mockFetch, engineerDir });
  assert.equal(r3.ok, true);
  assert.equal(r3.stats.autoLearned, MAX_AUTO_LEARN_PER_POLL);
  assert.equal(readInboxItems(engineerDir).length, 2 + MAX_AUTO_LEARN_PER_POLL);
  assert.equal(r3.warnings.some((w) => w.includes('超出单轮上限')), true);
});
