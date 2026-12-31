import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';

import { runPulsePoll } from '../lib/collectors/index.mjs';
import { evaluatePreInvocationNotice } from '../lib/notifier.mjs';
import {
  PORTER_RECEIPT_CONTRACT_VERSION,
  addBilibiliSource,
  appendMessage,
  ingestPorterBatchResult,
  listMessages,
  readConfig,
  readUnreadSummary,
  reconcilePorterSuccessReadState,
  saveConfig,
} from '../lib/store.mjs';
import { sendMessageToPorter } from '../lib/transfer.mjs';
import { buildSessionStartNotice } from '../scripts/hook-session-start.mjs';

const SERVER_PATH = fileURLToPath(new URL('../scripts/mcp-server.mjs', import.meta.url));
const PORTER_BRIDGE_URL = pathToFileURL(
  fileURLToPath(new URL('../../agy-porter/lib/pulse-bridge.mjs', import.meta.url))
).href;

function makeTempDir(t, prefix = 'pulse-v051-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function assertZeroLockResidue(dataDir) {
  const lockDir = path.join(dataDir, '.write-locks');
  if (!fs.existsSync(lockDir)) return;
  const leftover = fs.readdirSync(lockDir);
  assert.deepEqual(leftover, [], `期望 .write-locks 零残留，实际残留：${leftover.join(', ')}`);
}

test('1. 精准关联元数据透传（普通合集 + 三路分拣）与默认开关 autoReadOnPorterSuccess 持久化', async (t) => {
  const tmp = makeTempDir(t, 'pulse-v051-meta-');
  const pulseDir = path.join(tmp, 'pulse');
  const porterDir = path.join(tmp, 'porter');
  fs.mkdirSync(porterDir, { recursive: true });

  // 旧配置缺少 autoReadOnPorterSuccess 字段时默认按 true 生效
  saveConfig(pulseDir, { github: { enabled: false } });
  const rawCfgPath = path.join(pulseDir, 'config.json');
  const rawCfg = JSON.parse(fs.readFileSync(rawCfgPath, 'utf8'));
  delete rawCfg.collectors.bilibili.autoReadOnPorterSuccess;
  fs.writeFileSync(rawCfgPath, JSON.stringify(rawCfg, null, 2), 'utf8');
  assert.equal(readConfig(pulseDir).collectors.bilibili.autoReadOnPorterSuccess, true);

  // 支持持久化关闭与重新开启
  assert.equal(
    saveConfig(pulseDir, { collectors: { bilibili: { autoReadOnPorterSuccess: false } } }).collectors.bilibili
      .autoReadOnPorterSuccess,
    false
  );
  assert.equal(readConfig(pulseDir).collectors.bilibili.autoReadOnPorterSuccess, false);
  saveConfig(pulseDir, { collectors: { bilibili: { autoReadOnPorterSuccess: true } } });

  addBilibiliSource(pulseDir, {
    target: 'https://space.bilibili.com/10001/lists/20001?type=season',
    title: '普通合集追更',
    autoPorter: true,
    porterTargetSubdir: 'B站 - up主合集/测试UP/普通合集',
  });
  addBilibiliSource(pulseDir, {
    target: 'https://space.bilibili.com/10002/favlist?fid=30001',
    title: '默认收藏夹三路',
    autoPorter: true,
    triageMode: 'three_way',
  });

  let round = 1;
  const mockFetch = async (url) => {
    if (url.includes('seasons_archives_list')) {
      const archives =
        round === 1
          ? [{ bvid: 'BV1BaseSea01', title: '合集旧期', duration: 120, pubdate: 1700000000 }]
          : [
              { bvid: 'BV1NewSeas02', title: '合集新期', duration: 180, pubdate: 1735600000 },
              { bvid: 'BV1BaseSea01', title: '合集旧期', duration: 120, pubdate: 1700000000 },
            ];
      return new Response(JSON.stringify({ code: 0, data: { meta: { title: '普通合集追更' }, page: { total: archives.length }, archives } }), { status: 200 });
    }
    if (url.includes('x/v3/fav/resource/list')) {
      const medias =
        round === 1
          ? [{ bvid: 'BV1BaseFav01', title: '收藏旧期', duration: 100, upper: { mid: '1', name: 'UP1' }, fav_time: 1700000000 }]
          : [
              { bvid: 'BV1NewFav002', title: '独立创意CG短片', duration: 200, upper: { mid: '2', name: 'UP2' }, fav_time: 1735600100 },
              { bvid: 'BV1BaseFav01', title: '收藏旧期', duration: 100, upper: { mid: '1', name: 'UP1' }, fav_time: 1700000000 },
            ];
      return new Response(JSON.stringify({ code: 0, data: { info: { title: '默认收藏夹三路', media_count: medias.length }, medias } }), { status: 200 });
    }
    if (url.includes('x/web-interface/view')) {
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            bvid: 'BV1NewFav002',
            title: '独立创意CG短片',
            tid: 47,
            tname: '短片·手书',
            duration: 200,
            owner: { mid: 2, name: 'UP2' },
          },
        }),
        { status: 200 }
      );
    }
    throw new Error(`unexpected url: ${url}`);
  };

  await runPulsePoll(pulseDir, { fetchImpl: mockFetch, porterDir, detailDelayMs: 0 });
  round = 2;
  const r2 = await runPulsePoll(pulseDir, { fetchImpl: mockFetch, porterDir, detailDelayMs: 0 });
  assert.equal(r2.ok, true);
  assert.equal(r2.addedCount, 2);
  assert.equal(r2.stats.autoPorterQueued, 2);

  // 校验两条 B 站源消息 meta 均携带 bvid / sourceUrl / dedupeKey
  for (const msg of r2.addedMessages) {
    assert.equal(msg.source, 'bilibili');
    assert.ok(msg.meta.bvid);
    assert.equal(msg.meta.sourceUrl, `https://www.bilibili.com/video/${msg.meta.bvid}`);
    assert.equal(msg.meta.dedupeKey, msg.dedupeKey);
  }

  // 校验派单到 ~/.agy-porter/inbox/*.json 完整透传 pulseMessageId / pulseDedupeKey / pulseSourceId / bvid / sourceUrl
  const inboxFiles = fs.readdirSync(path.join(porterDir, 'inbox')).filter((f) => f.endsWith('.json'));
  assert.equal(inboxFiles.length, 2);
  const payloads = inboxFiles.map((f) => JSON.parse(fs.readFileSync(path.join(porterDir, 'inbox', f), 'utf8')));
  for (const msg of r2.addedMessages) {
    const req = payloads.find((p) => p.pulseMessageId === msg.id);
    assert.ok(req, `缺少对应 ${msg.id} 的派单`);
    assert.equal(req.pulseDedupeKey, msg.dedupeKey);
    assert.equal(req.pulseSourceId, msg.meta.sourceId);
    assert.equal(req.bvid, msg.meta.bvid);
    assert.equal(req.sourceUrl, msg.meta.sourceUrl);
    assert.equal(req.dedupeKey, `bilibili:video:${msg.meta.bvid}`);
  }

  // 验证与当前 agy-porter drainInboxRequests 向后兼容无异常
  const bridge = await import(PORTER_BRIDGE_URL);
  const drained = bridge.drainInboxRequests({ dataDir: porterDir });
  assert.equal(drained.length, 2);

  // 验证手动派单（sendMessageToPorter）同样透传 pulseMessageId / pulseDedupeKey / bvid
  const manualMsg = appendMessage(pulseDir, {
    source: 'bilibili',
    dedupeKey: 'bili:manual:BV1Manu00003',
    title: '手动派单测试视频',
    url: 'https://www.bilibili.com/video/BV1Manu00003',
    meta: { sourceId: 'src-manual', bvid: 'BV1Manu00003', autoPorter: false },
  }).message;
  const manRes = sendMessageToPorter(pulseDir, manualMsg.id, { porterDir });
  assert.equal(manRes.ok, true);
  assert.equal(manRes.pulseMessageId, manualMsg.id);
  assert.equal(manRes.pulseDedupeKey, 'bili:manual:BV1Manu00003');
  assert.equal(manRes.pulseSourceId, 'src-manual');
  assertZeroLockResidue(pulseDir);
});

test('2. 场景 1 & 2：正常自动搬运入库成功（单条/多条）与备用盘溢流成功 → 源消息 + 回执均静默 read:true，未读清零', (t) => {
  const dir = makeTempDir(t, 'pulse-v051-s12-');

  const m1 = appendMessage(dir, {
    source: 'bilibili',
    dedupeKey: 'bili:src-1:BV1Succ00001',
    title: '追更合集 · 第01期',
    body: 'BV1Succ00001',
    url: 'https://www.bilibili.com/video/BV1Succ00001',
    meta: {
      sourceId: 'src-1',
      bvid: 'BV1Succ00001',
      sourceUrl: 'https://www.bilibili.com/video/BV1Succ00001',
      dedupeKey: 'bili:src-1:BV1Succ00001',
      autoPorter: true,
    },
  }).message;

  const m2 = appendMessage(dir, {
    source: 'bilibili',
    dedupeKey: 'bili:src-2:BV1Ovfl00002',
    title: '默认收藏夹 · 溢流单期视频',
    body: 'BV1Ovfl00002',
    url: 'https://www.bilibili.com/video/BV1Ovfl00002',
    meta: {
      sourceId: 'src-2',
      bvid: 'BV1Ovfl00002',
      sourceUrl: 'https://www.bilibili.com/video/BV1Ovfl00002',
      dedupeKey: 'bili:src-2:BV1Ovfl00002',
      autoPorter: true,
      triageRoute: 'single_download',
    },
  }).message;

  assert.equal(listMessages(dir).counts.unread, 2);

  // 场景 1：单条正常入库成功
  const res1 = ingestPorterBatchResult(dir, {
    succeededItems: [
      {
        jobId: 'job-1',
        pulseMessageId: m1.id,
        pulseDedupeKey: m1.dedupeKey,
        bvid: 'BV1Succ00001',
        sourceUrl: 'https://www.bilibili.com/video/BV1Succ00001',
        title: '追更合集 · 第01期',
      },
    ],
    failedItems: [],
    awaitingApprovalCount: 0,
    receipt: {
      title: '哈基搬运工本批入库 1 项',
      body: '- ✅ 追更合集 · 第01期（4K）',
      dedupeKey: 'porter:batch:1735600001:1:0:0',
      meta: { brief: '已完成本批搬运归档', severity: 'info' },
    },
  });

  assert.equal(res1.ok, true);
  assert.equal(res1.isFullSuccess, true);
  assert.equal(res1.receiptRead, true);
  assert.equal(res1.receiptInserted, true);
  assert.equal(res1.receiptMessage.read, true);
  assert.equal(res1.receiptMessage.meta.receiptVersion, PORTER_RECEIPT_CONTRACT_VERSION);
  assert.equal(res1.receiptMessage.meta.autoReadApplied, true);
  assert.deepEqual(res1.markedSourceMessageIds, [m1.id]);
  assert.equal(listMessages(dir).counts.unread, 1); // 仅剩 m2 未读

  // 场景 2：备用盘溢流成功入库（severity 为 warning，但 0 失败 0 待审）→ 照常静默 read:true
  const res2 = ingestPorterBatchResult(dir, {
    succeededItems: [
      {
        jobId: 'job-2',
        pulseMessageId: m2.id,
        pulseDedupeKey: m2.dedupeKey,
        bvid: 'BV1Ovfl00002',
        sourceUrl: 'https://www.bilibili.com/video/BV1Ovfl00002',
        title: '默认收藏夹 · 溢流单期视频',
        usedFallbackRoot: true,
        resolvedWriteRoot: 'E:\\FallbackMedia',
      },
    ],
    failedItems: [],
    awaitingApprovalCount: 0,
    usedFallbackCount: 1,
    receipt: {
      title: '哈基搬运工本批入库 1 项（含 1 项备用盘溢流）',
      body: '- ✅ 默认收藏夹 · 溢流单期视频［主盘余量不足，已自动溢流至备用目录］',
      dedupeKey: 'porter:batch:1735600002:1:0:1',
      meta: { brief: '已自动溢流落盘至备用目录', severity: 'warning' },
    },
  });

  assert.equal(res2.isFullSuccess, true);
  assert.equal(res2.receiptRead, true);
  assert.equal(res2.receiptMessage.read, true);
  assert.equal(res2.receiptMessage.meta.usedFallbackCount, 1);
  assert.deepEqual(res2.markedSourceMessageIds, [m2.id]);

  // 全部 4 条消息完整保留在历史流中，但未读数严格为 0，且 Hook 热路径 0 提醒
  const listing = listMessages(dir);
  assert.equal(listing.counts.total, 4);
  assert.equal(listing.counts.unread, 0);
  assert.equal(readUnreadSummary(dir).unreadCount, 0);
  assert.equal(buildSessionStartNotice(dir), '');
  assert.equal(evaluatePreInvocationNotice(dir, { conversationId: 'conv-quiet' }).emit, false);
  assertZeroLockResidue(dir);
});

test('3. 场景 3：首试失败保持 read:false → 重试成功连带三连销账（源消息 + 旧失败回执 + 新成功回执全为 read:true）', (t) => {
  const dir = makeTempDir(t, 'pulse-v051-s3-');

  const srcMsg = appendMessage(dir, {
    ts: '2026-12-31T08:00:00.000Z',
    source: 'bilibili',
    dedupeKey: 'bili:src-retry:BV1Rtry00001',
    title: '重试测试视频',
    body: 'BV1Rtry00001',
    url: 'https://www.bilibili.com/video/BV1Rtry00001',
    meta: {
      sourceId: 'src-retry',
      bvid: 'BV1Rtry00001',
      sourceUrl: 'https://www.bilibili.com/video/BV1Rtry00001',
      dedupeKey: 'bili:src-retry:BV1Rtry00001',
      autoPorter: true,
    },
  }).message;

  // 第 1 次尝试：失败
  const failRes = ingestPorterBatchResult(
    dir,
    {
      succeededItems: [],
      failedItems: [
        {
          jobId: 'job-r1',
          pulseMessageId: srcMsg.id,
          pulseDedupeKey: srcMsg.dedupeKey,
          bvid: 'BV1Rtry00001',
          sourceUrl: 'https://www.bilibili.com/video/BV1Rtry00001',
          title: '重试测试视频',
          errorCode: 'NETWORK_TIMEOUT',
        },
      ],
      failedCount: 1,
      awaitingApprovalCount: 0,
      receipt: {
        title: '哈基搬运工本批入库 0 项，失败 1 项',
        body: '- ❌ 重试测试视频：网络超时',
        dedupeKey: 'porter:batch:1735601000:0:1:0',
        meta: { brief: '本批搬运失败 1 项', severity: 'warning' },
      },
    },
    { now: new Date('2026-12-31T08:10:00.000Z') }
  );

  assert.equal(failRes.receiptRead, false);
  assert.equal(failRes.receiptMessage.read, false);
  assert.equal(failRes.receiptMessage.meta.failedItems.length, 1);
  assert.equal(failRes.receiptMessage.meta.failedItems[0].bvid, 'BV1Rtry00001');
  assert.equal(failRes.receiptMessage.meta.failedItems[0].pulseMessageId, srcMsg.id);
  assert.equal(listMessages(dir).counts.unread, 2); // 源消息 + 失败回执均为未读强提醒

  // 第 2 次重试：成功入库
  const retryRes = ingestPorterBatchResult(
    dir,
    {
      succeededItems: [
        {
          jobId: 'job-r1',
          pulseMessageId: srcMsg.id,
          pulseDedupeKey: srcMsg.dedupeKey,
          bvid: 'BV1Rtry00001',
          sourceUrl: 'https://www.bilibili.com/video/BV1Rtry00001',
          title: '重试测试视频',
        },
      ],
      failedItems: [],
      awaitingApprovalCount: 0,
      receipt: {
        title: '哈基搬运工本批入库 1 项',
        body: '- ✅ 重试测试视频（4K）',
        dedupeKey: 'porter:batch:1735602800:1:0:0',
        meta: { brief: '重试入库成功', severity: 'info' },
      },
    },
    { now: new Date('2026-12-31T08:40:00.000Z') }
  );

  assert.equal(retryRes.isFullSuccess, true);
  assert.equal(retryRes.receiptRead, true);
  assert.equal(retryRes.receiptMessage.read, true);
  assert.deepEqual(retryRes.markedSourceMessageIds, [srcMsg.id]);
  assert.deepEqual(retryRes.resolvedFailureReceiptIds, [failRes.receiptMessage.id]);

  const after = listMessages(dir);
  assert.equal(after.counts.total, 3);
  assert.equal(after.counts.unread, 0);
  assert.ok(after.messages.every((m) => m.read === true));
  assertZeroLockResidue(dir);
});

test('4. 场景 4：多失败回执部分恢复（A+B 失败，仅 A 成功时旧失败回执保持 read:false，直到 B 也成功才销账）', (t) => {
  const dir = makeTempDir(t, 'pulse-v051-s4-');

  const msgA = appendMessage(dir, {
    ts: '2026-12-31T09:00:00.000Z',
    source: 'bilibili',
    dedupeKey: 'bili:s4:BV1PartA0001',
    title: '多失败视频 A',
    url: 'https://www.bilibili.com/video/BV1PartA0001',
    meta: { bvid: 'BV1PartA0001', sourceUrl: 'https://www.bilibili.com/video/BV1PartA0001', autoPorter: true },
  }).message;

  const msgB = appendMessage(dir, {
    ts: '2026-12-31T09:01:00.000Z',
    source: 'bilibili',
    dedupeKey: 'bili:s4:BV1PartB0002',
    title: '多失败视频 B',
    url: 'https://www.bilibili.com/video/BV1PartB0002',
    meta: { bvid: 'BV1PartB0002', sourceUrl: 'https://www.bilibili.com/video/BV1PartB0002', autoPorter: true },
  }).message;

  // Batch 1：A 与 B 同时失败
  const failBatch = ingestPorterBatchResult(
    dir,
    {
      succeededItems: [],
      failedItems: [
        { jobId: 'job-a', pulseMessageId: msgA.id, bvid: 'BV1PartA0001', errorCode: 'ERR_NET' },
        { jobId: 'job-b', pulseMessageId: msgB.id, bvid: 'BV1PartB0002', errorCode: 'ERR_NET' },
      ],
      failedCount: 2,
      receipt: {
        title: '哈基搬运工本批入库 0 项，失败 2 项',
        body: '- ❌ 多失败视频 A：网络异常\n- ❌ 多失败视频 B：网络异常',
        dedupeKey: 'porter:batch:1735603000:0:2:0',
      },
    },
    { now: new Date('2026-12-31T09:10:00.000Z') }
  );
  assert.equal(failBatch.receiptMessage.read, false);
  assert.equal(listMessages(dir).counts.unread, 3);

  // Batch 2：仅 A 重试成功 → msgA 变已读，新成功回执变已读，但 failBatch 旧失败回执与 msgB 必须保持 read:false！
  const recoverA = ingestPorterBatchResult(
    dir,
    {
      succeededItems: [{ jobId: 'job-a', pulseMessageId: msgA.id, bvid: 'BV1PartA0001' }],
      failedItems: [],
      receipt: {
        title: '哈基搬运工本批入库 1 项',
        body: '- ✅ 多失败视频 A',
        dedupeKey: 'porter:batch:1735604000:1:0:0',
      },
    },
    { now: new Date('2026-12-31T09:20:00.000Z') }
  );
  assert.equal(recoverA.receiptMessage.read, true);
  assert.deepEqual(recoverA.markedSourceMessageIds, [msgA.id]);
  assert.deepEqual(recoverA.resolvedFailureReceiptIds, []);
  assert.deepEqual(recoverA.progressedFailureReceiptIds, [failBatch.receiptMessage.id]);

  const midMsgs = listMessages(dir).messages;
  assert.equal(midMsgs.find((m) => m.id === msgA.id).read, true);
  assert.equal(midMsgs.find((m) => m.id === msgB.id).read, false);
  assert.equal(midMsgs.find((m) => m.id === failBatch.receiptMessage.id).read, false);
  assert.equal(listMessages(dir).counts.unread, 2);

  // Batch 3：B 也重试成功（仅 B 在本批！）→ 结合累计进度，msgB 与 failBatch 旧失败回执终于全部标为 read:true！
  const recoverB = ingestPorterBatchResult(
    dir,
    {
      succeededItems: [{ jobId: 'job-b', pulseMessageId: msgB.id, bvid: 'BV1PartB0002' }],
      failedItems: [],
      receipt: {
        title: '哈基搬运工本批入库 1 项',
        body: '- ✅ 多失败视频 B',
        dedupeKey: 'porter:batch:1735605000:1:0:0',
      },
    },
    { now: new Date('2026-12-31T09:30:00.000Z') }
  );
  assert.equal(recoverB.receiptMessage.read, true);
  assert.deepEqual(recoverB.markedSourceMessageIds, [msgB.id]);
  assert.deepEqual(recoverB.resolvedFailureReceiptIds, [failBatch.receiptMessage.id]);
  assert.equal(listMessages(dir).counts.unread, 0);
  assertZeroLockResidue(dir);
});

test('5. 场景 5：混合批次（1 成功 + 1 失败 / 含待审批）→ 成功项源消息变已读，失败项源消息与混合回执保持 read:false', (t) => {
  const dir = makeTempDir(t, 'pulse-v051-s5-');

  const okMsg = appendMessage(dir, {
    source: 'bilibili',
    dedupeKey: 'bili:s5:BV1MixOk0001',
    title: '混合成功视频',
    url: 'https://www.bilibili.com/video/BV1MixOk0001',
    meta: { bvid: 'BV1MixOk0001', autoPorter: true },
  }).message;

  const failMsg = appendMessage(dir, {
    source: 'bilibili',
    dedupeKey: 'bili:s5:BV1MixFail02',
    title: '混合失败视频',
    url: 'https://www.bilibili.com/video/BV1MixFail02',
    meta: { bvid: 'BV1MixFail02', autoPorter: true },
  }).message;

  const okWithApprovalMsg = appendMessage(dir, {
    source: 'bilibili',
    dedupeKey: 'bili:s5:BV1MixAppr03',
    title: '含待审批批次中的成功视频',
    url: 'https://www.bilibili.com/video/BV1MixAppr03',
    meta: { bvid: 'BV1MixAppr03', autoPorter: true },
  }).message;

  // 5A：1 成功 + 1 失败
  const mixFailRes = ingestPorterBatchResult(dir, {
    succeededItems: [{ pulseMessageId: okMsg.id, bvid: 'BV1MixOk0001' }],
    failedItems: [{ pulseMessageId: failMsg.id, bvid: 'BV1MixFail02', errorCode: 'BBDOWN_ERR' }],
    failedCount: 1,
    awaitingApprovalCount: 0,
    receipt: {
      title: '哈基搬运工本批入库 1 项，失败 1 项',
      body: '- ✅ 混合成功视频\n- ❌ 混合失败视频：下载失败',
      dedupeKey: 'porter:batch:1735606000:1:1:0',
    },
  });

  assert.equal(mixFailRes.isFullSuccess, false);
  assert.equal(mixFailRes.receiptRead, false);
  assert.equal(mixFailRes.receiptMessage.read, false);
  assert.deepEqual(mixFailRes.markedSourceMessageIds, [okMsg.id]);

  let msgs = listMessages(dir).messages;
  assert.equal(msgs.find((m) => m.id === okMsg.id).read, true);
  assert.equal(msgs.find((m) => m.id === failMsg.id).read, false);

  // 5B：1 成功 + 1 待审批（0 失败，但 awaitingApprovalCount > 0）→ 成功项源消息变已读，本次回执仍保持 read:false 强提醒
  const mixApprRes = ingestPorterBatchResult(dir, {
    succeededItems: [{ pulseMessageId: okWithApprovalMsg.id, bvid: 'BV1MixAppr03' }],
    failedItems: [],
    failedCount: 0,
    awaitingApprovalCount: 1,
    receipt: {
      title: '哈基搬运工本批入库 1 项（另有 1 项待人工放行）',
      body: '- ✅ 含待审批批次中的成功视频',
      dedupeKey: 'porter:batch:1735607000:1:0:0',
    },
  });

  assert.equal(mixApprRes.isFullSuccess, false);
  assert.equal(mixApprRes.receiptRead, false);
  assert.equal(mixApprRes.receiptMessage.read, false);
  assert.deepEqual(mixApprRes.markedSourceMessageIds, [okWithApprovalMsg.id]);
  msgs = listMessages(dir).messages;
  assert.equal(msgs.find((m) => m.id === okWithApprovalMsg.id).read, true);
  assertZeroLockResidue(dir);
});

test('6. 场景 6：开关关闭（autoReadOnPorterSuccess: false）→ 回退原行为，源消息、旧失败回执与成功回执均保持 read:false', (t) => {
  const dir = makeTempDir(t, 'pulse-v051-s6-');
  saveConfig(dir, { collectors: { bilibili: { autoReadOnPorterSuccess: false } } });

  const srcMsg = appendMessage(dir, {
    source: 'bilibili',
    dedupeKey: 'bili:s6:BV1Off000001',
    title: '关闭开关视频',
    url: 'https://www.bilibili.com/video/BV1Off000001',
    meta: { bvid: 'BV1Off000001', autoPorter: true },
  }).message;

  const oldFail = appendMessage(dir, {
    source: 'porter',
    dedupeKey: 'porter:batch:1735608000:0:1:0',
    title: '哈基搬运工本批入库 0 项，失败 1 项',
    body: '- ❌ 关闭开关视频：超时',
    meta: {
      category: 'porter-receipt',
      receiptVersion: PORTER_RECEIPT_CONTRACT_VERSION,
      failedCount: 1,
      failedItems: [{ pulseMessageId: srcMsg.id, bvid: 'BV1Off000001' }],
    },
  }).message;

  const res = ingestPorterBatchResult(dir, {
    succeededItems: [{ pulseMessageId: srcMsg.id, bvid: 'BV1Off000001' }],
    failedItems: [],
    awaitingApprovalCount: 0,
    receipt: {
      title: '哈基搬运工本批入库 1 项',
      body: '- ✅ 关闭开关视频',
      dedupeKey: 'porter:batch:1735609000:1:0:0',
    },
  });

  assert.equal(res.autoReadEnabled, false);
  assert.equal(res.receiptRead, false);
  assert.equal(res.receiptMessage.read, false);
  assert.deepEqual(res.markedSourceMessageIds, []);
  assert.deepEqual(res.resolvedFailureReceiptIds, []);

  const listing = listMessages(dir);
  assert.equal(listing.counts.unread, 3);
  assert.equal(listing.messages.find((m) => m.id === srcMsg.id).read, false);
  assert.equal(listing.messages.find((m) => m.id === oldFail.id).read, false);
  assertZeroLockResidue(dir);
});

test('7. 场景 7：跨渠道隔离不误伤 + 历史旧失败回执兼容边界 + 首次合集提级卡与告警保护', (t) => {
  const dir = makeTempDir(t, 'pulse-v051-s7-');

  // 非搬运渠道消息（即使标题或正文偶然提到相同 BV 号，也绝不允许被误伤！）
  const ghMsg = appendMessage(dir, {
    source: 'github-release',
    title: 'owner/repo v2.0.0 发布',
    body: '说明里提到 BV1Isol00001',
    url: 'https://github.com/owner/repo/releases/tag/v2.0.0',
  }).message;
  const rssMsg = appendMessage(dir, {
    source: 'rss',
    title: 'Gitee / 博客更新',
    body: '附带链接 https://www.bilibili.com/video/BV1Isol00001',
    url: 'https://gitee.com/demo/repo/releases',
  }).message;
  const learnOnlyBili = appendMessage(dir, {
    source: 'bilibili',
    dedupeKey: 'bili:fav-learn:BV1Isol00001',
    title: '教程收藏夹 · 未开启搬运送学视频',
    url: 'https://www.bilibili.com/video/BV1Isol00001',
    meta: { bvid: 'BV1Isol00001', autoLearn: true, autoPorter: false },
  }).message;
  const noteOnlyBili = appendMessage(dir, {
    source: 'bilibili',
    dedupeKey: 'bili:fav-note:BV1Isol00001',
    title: '默认收藏夹 · [仅留索引] 工具介绍',
    url: 'https://www.bilibili.com/video/BV1Isol00001',
    meta: { bvid: 'BV1Isol00001', autoPorter: false, triageRoute: 'note_only' },
  }).message;
  const dealMsg = appendMessage(dir, {
    source: 'xianyu-radar',
    title: '好物神漏提醒',
    body: '折扣雷达消息',
    meta: { category: 'xianyu-deal', channel: 'deals' },
  }).message;
  const localMsg = appendMessage(dir, {
    source: 'local-git',
    title: '本地仓库未推送',
    body: '领先 2 个提交',
  }).message;
  const remMsg = appendMessage(dir, {
    source: 'local-reminder',
    title: '到期复查提醒',
    body: '今天复查',
  }).message;
  const gmailMsg = appendMessage(dir, {
    source: 'gmail',
    title: '重要账单邮件',
    body: '本月账单已出',
  }).message;
  // 全盘余量告警与待放行回执绝不能被普通成功批次误销
  const diskAlert = appendMessage(dir, {
    source: 'porter',
    dedupeKey: 'porter:all-disks-low:1735600000:1',
    title: '⚠️ 全盘存储余量告急',
    body: '全部写入盘空间不足',
    meta: { category: 'porter-receipt', severity: 'error' },
  }).message;
  const approvalReceipt = appendMessage(dir, {
    source: 'porter',
    dedupeKey: 'porter:approval:1735600000:1',
    title: '哈基搬运工有 1 项任务等待人工放行',
    body: '- 等待放行视频（BV1Isol00001）',
    meta: { category: 'porter-receipt', severity: 'warning' },
  }).message;
  // 首次发现合集提级确认卡片需要用户拍板，自动收下保底单期后仍应保留未读提醒
  const upgradePromptMsg = appendMessage(dir, {
    source: 'bilibili',
    dedupeKey: 'bili:fav-tri:BV1Upgr00002',
    title: '默认收藏夹 · [发现合集] 《测试连载》 · 第01期',
    url: 'https://www.bilibili.com/video/BV1Upgr00002',
    meta: {
      bvid: 'BV1Upgr00002',
      autoPorter: true,
      triageRoute: 'series_upgrade',
      upgradePrompted: true,
    },
  }).message;
  // 旧版只有文字，即使完整标题相同也不能据此销账。
  const legacySingleFail = appendMessage(dir, {
    source: 'porter',
    dedupeKey: 'porter:batch:1735590000:0:1:0',
    title: '哈基搬运工本批入库 0 项，失败 1 项',
    body: '- ❌ 独立创意隔离测试样片第01期：BBDown 临时超时',
    meta: { category: 'porter-receipt', severity: 'warning' },
  }).message;
  // 历史旧版纯文本多失败回执（缺失 BV，无法证明全部恢复）与标题仅子串相近的旧失败回执绝不误销！
  const legacyAmbiguousFail = appendMessage(dir, {
    source: 'porter',
    dedupeKey: 'porter:batch:1735590001:0:1:0',
    title: '哈基搬运工本批入库 0 项，失败 1 项',
    body: '- ❌ 独立创意隔离测试样片第01期（加长版）：风控失败',
    meta: { category: 'porter-receipt', severity: 'warning' },
  }).message;

  // 真正自动搬运的源消息
  const autoPorterBili = appendMessage(dir, {
    source: 'bilibili',
    dedupeKey: 'bili:season-ok:BV1Isol00001',
    title: '自动搬运合集 · 独立创意隔离测试样片第01期',
    url: 'https://www.bilibili.com/video/BV1Isol00001',
    meta: {
      bvid: 'BV1Isol00001',
      sourceUrl: 'https://www.bilibili.com/video/BV1Isol00001',
      autoPorter: true,
    },
  }).message;

  const res = reconcilePorterSuccessReadState(dir, {
    succeededItems: [
      {
        bvid: 'BV1Isol00001',
        sourceUrl: 'https://www.bilibili.com/video/BV1Isol00001',
        title: '独立创意隔离测试样片第01期',
      },
      {
        pulseMessageId: upgradePromptMsg.id,
        bvid: 'BV1Upgr00002',
      },
    ],
  });

  assert.deepEqual(res.markedSourceMessageIds, [autoPorterBili.id]);
  assert.deepEqual(res.resolvedFailureReceiptIds, []);
  assert.deepEqual(res.skippedUpgradePromptIds, [upgradePromptMsg.id]);

  const all = listMessages(dir, { includeDeals: true }).messages;
  const byId = (id) => all.find((m) => m.id === id);
  assert.equal(byId(autoPorterBili.id).read, true);
  assert.equal(byId(legacySingleFail.id).read, false);

  // 以下全部保持 read: false，绝对零误伤
  for (const preserved of [
    ghMsg,
    rssMsg,
    learnOnlyBili,
    noteOnlyBili,
    dealMsg,
    localMsg,
    remMsg,
    gmailMsg,
    diskAlert,
    approvalReceipt,
    upgradePromptMsg,
    legacyAmbiguousFail,
  ]) {
    assert.equal(byId(preserved.id).read, false, `消息不应被误标已读：${preserved.source} / ${preserved.title}`);
  }
  assertZeroLockResidue(dir);
});

test('8. MCP 端到端验证 v0.6.0 版本号、pulse_sources toggle autoReadOnPorterSuccess 与 UI 沙盒开关渲染', (t) => {
  const tmp = makeTempDir(t, 'pulse-v051-mcp-');
  const pulseDir = path.join(tmp, 'pulse');

  const inputLines =
    [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }),
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'pulse_sources', arguments: { action: 'list' } },
      }),
      JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'pulse_sources',
          arguments: { action: 'toggle', collector: 'bilibili', autoReadOnPorterSuccess: false },
        },
      }),
      JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'pulse_sources', arguments: { action: 'list' } },
      }),
      JSON.stringify({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'pulse_ui_snapshot', arguments: {} },
      }),
    ].join('\n') + '\n';

  const run = spawnSync(process.execPath, [SERVER_PATH], {
    input: inputLines,
    encoding: 'utf8',
    env: {
      ...process.env,
      NODE_OPTIONS: '',
      AGY_PULSE_HOME: pulseDir,
      AGY_PULSE_NO_STARTUP_POLL: '1',
    },
    timeout: 8000,
  });
  assert.equal(run.status, 0, run.stderr);
  const out = run.stdout
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));

  assert.equal(out[0].result.serverInfo.version, '0.6.0');
  assert.match(out[1].result.content[0].text, /搬运入库自动静默已读：开启/);
  assert.ok(!out[2].result.isError);
  assert.match(out[3].result.content[0].text, /搬运入库自动静默已读：关闭/);
  assert.equal(out[4].result.structuredContent.config.collectors.bilibili.autoReadOnPorterSuccess, false);

  // UI 沙盒校验勾选框渲染
  const uiCode = fs
    .readFileSync(new URL('../ui/src/app.js', import.meta.url), 'utf8')
    .replace(/^import\s*\{[^}]*\}\s*from\s*['"][^'"]+['"];/, '');
  class MockApp {
    connect() {
      return new Promise(() => {});
    }
  }
  const ui = vm.runInNewContext(uiCode + '\n;({ state, renderWatchlistView })', {
    App: MockApp,
    URL,
    document: { addEventListener() {}, getElementById() { return null; } },
  });
  ui.state.config = {
    watchlist: [],
    github: { autoDiscoverMyIssues: true },
    collectors: {
      bilibili: { enabled: true, autoReadOnPorterSuccess: true, sources: [] },
      gmail: { enabled: true },
    },
  };
  const html = ui.renderWatchlistView();
  assert.ok(html.includes('id="chk-bili-autoread-porter"'));
  assert.ok(html.includes('搬运入库成功后自动静默已读'));
  assertZeroLockResidue(pulseDir);
});
