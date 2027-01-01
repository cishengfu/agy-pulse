import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { runPulsePoll, MAX_AUTO_PORTER_PER_POLL } from '../lib/collectors/index.mjs';
import { appendTriageNote, readTriageNotes } from '../lib/fav-triage.mjs';
import {
  addBilibiliSource, appendMessage, archiveOldMessages, deleteMessage,
  dismissBilibiliSeriesCandidate, getMessageById, ingestPorterBatchResult,
  MAX_PENDING_TRIAGE, readConfig, readState, saveConfig, saveSecrets, saveState,
  TRIAGE_TTL_MS, updateBilibiliSource, updateMessage,
} from '../lib/store.mjs';
import { syncTriageQueue } from '../lib/triage-reconcile.mjs';
import { sendMessageToPorter, upgradeBilibiliSeries } from '../lib/transfer.mjs';

const base = Date.now() - 3600_000;
const at = (tick) => new Date(base + 1000 * tick);
const bv = (i = 1) => 'BV1Rc' + String(i).padStart(7, '0');
const owner = { mid: '1729', name: '合成 UP' };
const season = { id: 73, title: '海上日记', ep_count: 6, mid: owner.mid };
const detected = { seasonId: '73', seasonTitle: season.title, epCount: 6, mid: owner.mid };
const page = data => Response.json({ code: 0, data });
const limited = () => Response.json({ code: -412, message: 'SESSDATA=fixture-credential' }, { status: 412 });
const good = bvid => page({ View: { bvid, owner, title: '第二期', ugc_season: season } });
const single = bvid => bvid ? page({ View: { bvid, owner, title: '第二期' } }) : page({ series_list: [] });

function fixture(t, config = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-recheck-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pulse = path.join(root, 'pulse');
  const porter = path.join(root, 'porter');
  const engineer = path.join(root, 'engineer');
  fs.mkdirSync(porter);
  fs.mkdirSync(engineer);
  saveConfig(pulse, { github: { enabled: false }, collectors: { bilibili: { maxItemsPerSource: 20 } } });
  const { item: src } = addBilibiliSource(pulse, {
    target: '7854432', triageMode: 'three_way', autoPorter: true, title: '合成收藏夹', ...config,
  });
  saveState(pulse, { bilibiliSourceInit: { [src.id]: at(0).toISOString() } });
  const file = path.join(pulse, 'messages.jsonl');
  const card = (i = 1) => ({
    role: 'pulse', kind: 'signal', source: 'bilibili', id: 'legacy-' + i,
    dedupeKey: 'bili:' + src.id + ':' + bv(i), ts: at(i).toISOString(), title: '普通片段',
    url: 'https://www.bilibili.com/video/' + bv(i),
    meta: { bvid: bv(i), ownerMid: owner.mid, author: owner.name, sourceId: src.id,
      autoPorter: true, triageMode: 'three_way', triageDegraded: true, triageRoute: 'single_download' },
  });
  const poll = (tick, ids = [], lookup = limited, opts = {}) => runPulsePoll(pulse, {
    porterDir: porter, engineerDir: engineer, now: at(tick), sleepImpl: async () => {},
    fetchImpl: url => {
      const u = new URL(url);
      if (u.pathname.endsWith('/resource/list')) {
        return page({ medias: ids.map(i => ({ bvid: bv(i), title: '游记第' + i + '期', upper: owner })) });
      }
      if (u.pathname.endsWith('/archives') || u.pathname.endsWith('/seasons_archives_list')) {
        return page({ archives: [] });
      }
      return lookup(u.searchParams.get('bvid'), u);
    },
    ...opts,
  });
  const inbox = (dir = porter) => {
    const name = path.join(dir, 'inbox');
    if (!fs.existsSync(name)) return [];
    return fs.readdirSync(name).filter(f => f.endsWith('.json'))
      .map(f => JSON.parse(fs.readFileSync(path.join(name, f), 'utf8')));
  };
  const receive = (msg, change = {}) => ingestPorterBatchResult(pulse, {
    succeededItems: [{
      pulseMessageId: msg.id, pulseDedupeKey: msg.dedupeKey, bvid: msg.meta.bvid,
      triageDegraded: true, detectedSeason: detected, ...change,
    }],
  });
  return { pulse, porter, engineer, src, card, file, poll, inbox, receive };
}

test('降级单在发出时绑定发送信箱，仅带摘要，正常单不附加信箱标识', async t => {
  const f = fixture(t);
  const { addedMessages: [msg] } = await f.poll(1, [1]);
  const dir = process.platform === 'win32' ? f.pulse.toLowerCase() : f.pulse;
  const expected = createHash('sha256').update(dir).digest('hex').slice(0, 16);
  const sent = f.inbox()[0];
  assert.equal(sent.pulseMailbox, expected);
  assert.ok(!JSON.stringify(sent).includes(path.basename(path.dirname(f.pulse))));
  const alternate = process.platform === 'win32' ? f.pulse.toUpperCase() : f.pulse;
  sendMessageToPorter(alternate + path.sep, msg.id, { porterDir: f.porter, force: true });
  assert.ok(f.inbox().every(r => r.pulseMailbox === expected));
  await f.poll(2, [2], single);
  const ordinary = f.inbox().find(r => r.bvid === bv(2));
  assert.ok(ordinary);
  assert.equal(Object.hasOwn(ordinary, 'pulseMailbox'), false);
});

test('首次有详情而旧列表暂时失败，新卡共用失败记录，L3 恢复后只提级一次', async t => {
  const f = fixture(t, { autoLearn: true, defaultCategory: 'video-craft' });
  const initial = await f.poll(1, [1, 2], id => id ? page({ View: { bvid: id, owner, tid: 47 } }) : limited());
  assert.equal(initial.stats.autoPorterQueued, 2);
  assert.equal(initial.stats.autoLearned, 2);
  assert.ok(initial.addedMessages.every(({ meta }) => meta.tid === 47 && meta.triageDegraded &&
    meta.triageRoute === 'single_download' && !meta.triageDispatchPending));
  assert.equal(Object.keys(readState(f.pulse).pendingTriageReconcile).length, 2);
  assert.match(readState(f.pulse).lastBilibiliFailure.warnings[0], /412/);
  const follow = await f.poll(2, [], id => id ? single(id) : page({ items_lists: { series_list: [{
    meta: { mid: owner.mid, series_id: 74, total: 4, name: '合集·海上余篇' },
    archives: [{ bvid: bv(1) }, { bvid: bv(2) }],
  }] } }));
  assert.equal(follow.stats.triageSeriesUpgrade, 1);
  assert.equal(follow.addedMessages[0].meta.upgradeCandidate.kind, 'series');
  assert.equal(f.inbox().length, 2);
  assert.equal(f.inbox(f.engineer).length, 2);
  assert.deepEqual(readState(f.pulse).pendingTriageReconcile, {});
});

test('先全 412，次轮仅恢复匿名详情，第三轮恢复列表后补旧 series 卡', async t => {
  const f = fixture(t);
  const { addedMessages: [msg] } = await f.poll(1, [1]);
  await f.poll(2, [], id => id ? single(id) : limited());
  assert.equal(readState(f.pulse).pendingTriageReconcile[msg.dedupeKey].attempts, 1);
  const result = await f.poll(3, [], id => id ? single(id) : page({ series_list: [{
    meta: { mid: owner.mid, series_id: 75, total: 4, name: '江海' }, archives: [{ bvid: bv(1) }],
  }] }));
  assert.equal(result.stats.triageSeriesUpgrade, 1);
  assert.equal(result.addedMessages[0].meta.upgradeCandidate.kind, 'series');
  assert.equal(f.inbox().length, 1);
  assert.deepEqual(readState(f.pulse).pendingTriageReconcile, {});
});

test('全链路失败后 L1 先恢复，L3 风控、异常结构均不结案，合法空列表才按单期结案', async t => {
  const f = fixture(t);
  const { addedMessages: [msg] } = await f.poll(1, [1]);
  for (const [tick, response] of [[2, limited()], [3, page({ items_lists: {} })], [4, page({ series_list: {}, seasons_list: [] })]]) {
    const result = await f.poll(tick, [], id => id ? single(id) : response);
    assert.equal(result.addedCount, 0);
    assert.equal(getMessageById(f.pulse, msg.id).meta.triageReconciledAt, undefined);
    assert.equal(readState(f.pulse).pendingTriageReconcile[msg.dedupeKey].attempts, tick - 1);
  }
  await f.poll(5, [], single);
  assert.deepEqual(readState(f.pulse).pendingTriageReconcile, {});
  assert.equal(getMessageById(f.pulse, msg.id).meta.triageResolution, 'single_download');
  assert.equal(f.inbox().length, 1);
});

test('L3 预算耗尽仍保留有效详情、原卡补检及唯一投递', async t => {
  const f = fixture(t);
  let time = Date.now();
  const now = t.mock.method(Date, 'now', () => time);
  const first = await f.poll(1, [1], id => {
    time += 60_000;
    return single(id);
  });
  now.mock.restore();
  const msg = first.addedMessages[0];
  assert.equal(msg.meta.author, owner.name);
  assert.ok(msg.meta.detailErrors.some(e => e.stage === 'L3' && e.code === 'BILI_DEADLINE'));
  assert.ok(readState(f.pulse).pendingTriageReconcile[msg.dedupeKey]);
  f.receive(msg);
  const next = await f.poll(2);
  assert.equal(next.addedMessages[0].meta.triageVia, 'porter');
  assert.equal(f.inbox().length, 1);
});

test('仅留索引时只统一 BV 前缀，正文大小写不同的两条各自落账，L3 异常不触发补派', async t => {
  const f = fixture(t);
  const ids = ['BV1AB12cde34', 'BV1aB12cde34'];
  const now = await f.poll(1, [], limited, { fetchImpl: url => {
    const u = new URL(url);
    if (u.pathname.endsWith('/resource/list')) {
      return page({ medias: ids.map(bvid => ({ bvid, title: '软件教程', upper: owner })) });
    }
    const id = u.searchParams.get('bvid');
    return id ? single(id) : limited();
  } });
  assert.equal(now.addedMessages.length, 2);
  assert.ok(now.addedMessages.every(({ meta }) => meta.triageRoute === 'note_only' &&
    !meta.triageDegraded && !meta.triageDispatchPending && !meta.autoPorter));
  assert.equal(now.stats.triageNoteOnly, 2);
  assert.deepEqual(readTriageNotes(f.pulse).map(row => row.bvid), ids);
  for (const id of ids) {
    assert.ok(readState(f.pulse).seenKeys['bili:' + f.src.id + ':' + id]);
    assert.equal(appendTriageNote(f.pulse, { bvid: 'bv' + id.slice(2) }).inserted, false);
  }
  assert.deepEqual(readState(f.pulse).pendingTriageReconcile, {});
  assert.equal((await f.poll(2, [], good)).addedCount, 0);
  assert.equal(f.inbox().length, 0);
});

test('失败记录落盘、离开首页仍复查，按同合集只补一张，不重复投递或送学', async t => {
  const f = fixture(t, { autoLearn: true, defaultCategory: 'video-craft' });
  const first = await f.poll(1, [1, 2]);
  assert.equal(first.stats.autoPorterQueued, 2);
  assert.equal(first.stats.autoLearned, 2);
  const requests = f.inbox();
  assert.ok(requests.every(r => r.triageDegraded && r.ownerMid === owner.mid && r.pulseDedupeKey));
  const failed = readState(f.pulse);
  assert.equal(failed.lastBilibiliFailure.warnings.length, 2);
  assert.match(failed.lastBilibiliFailure.warnings[0], /412.*-412/);
  assert.doesNotMatch(JSON.stringify(failed) + fs.readFileSync(f.file, 'utf8'), /fixture-credential/);
  assert.equal(Object.keys(failed.pendingTriageReconcile).length, 2);
  await f.poll(2);
  assert.equal(readState(f.pulse).pendingTriageReconcile[first.addedMessages[0].dedupeKey].attempts, 1);
  const next = await f.poll(3, [], good);
  assert.equal(next.ok, true);
  assert.equal(next.addedCount, 1);
  const prompt = next.addedMessages[0];
  assert.equal(prompt.meta.triageFollowup, true);
  assert.equal(prompt.meta.triageVia, 'public');
  assert.equal(prompt.read, false);
  assert.equal(next.stats.autoLearned + next.stats.autoPorterQueued, 0);
  assert.deepEqual(f.inbox(), requests);
  assert.equal(f.inbox(f.engineer).length, 2);
  assert.throws(() => sendMessageToPorter(f.pulse, prompt.id, { porterDir: f.porter }), /不重复派单/);
  assert.deepEqual(readState(f.pulse).pendingTriageReconcile, {});
  assert.equal(readState(f.pulse).bilibiliUpgradeCandidates['73'].messageId, prompt.id);
  assert.equal((await f.poll(4, [1, 2], good)).addedCount, 0);
  assert.equal(readState(f.pulse).lastBilibiliFailure.warnings.length, 2);
  upgradeBilibiliSeries(f.pulse, { messageId: prompt.id, autoPorter: false });
  const later = await f.poll(5, [3], good);
  assert.equal(later.stats.triageAlreadyTracked, 1);
  assert.equal(later.stats.triageSeriesUpgrade, 0);
  assert.equal(f.inbox().length, 2);
});

test('旧版热卡不补发下载，已读可追认，归档、删除、过期、错源、错 BV 和重复 ID 都不参与', async t => {
  const f = fixture(t);
  const cards = Array.from({ length: 8 }, (_, i) => f.card(i + 1));
  cards[0].read = true;
  cards[1].archived = true;
  cards[2].ts = new Date(base - TRIAGE_TTL_MS).toISOString();
  cards[3].meta.triageSourceKey = 'fav:999';
  cards[4].url = 'https://www.bilibili.com/video/' + bv(1);
  cards[5].id = cards[6].id;
  fs.writeFileSync(f.file, cards.map(m => JSON.stringify(m)).join('\n') + '\n');
  deleteMessage(f.pulse, cards[7].id);
  const calls = [];
  const result = await f.poll(10, [], id => { calls.push(id); return good(id); });
  assert.equal(result.ok, true);
  assert.deepEqual(calls, [bv(1)]);
  assert.equal(result.stats.triageSeriesUpgrade, 1);
  assert.equal(f.inbox().length, 0);
  assert.equal(getMessageById(f.pulse, cards[0].id).read, true);
});

test('100 条窗口、14 天 TTL 与单轮 4 条补查上限独立，过期保留原卡', async t => {
  const f = fixture(t);
  const cards = Array.from({ length: MAX_PENDING_TRIAGE + 2 }, (_, i) => f.card(i + 1));
  fs.writeFileSync(f.file, cards.map(m => JSON.stringify(m)).join('\n') + '\n');
  const open = syncTriageQueue(f.pulse, at(200));
  assert.equal(open.length, MAX_PENDING_TRIAGE);
  assert.ok(!open.some(m => m.id === cards[0].id));
  const first = await f.poll(201);
  assert.equal(first.warnings.length, 4);
  const attempted = () => Object.values(readState(f.pulse).pendingTriageReconcile).filter(m => m.attempts > 0);
  assert.equal(attempted().length, 4);
  await f.poll(202);
  assert.equal(attempted().length, 8);
  assert.deepEqual(syncTriageQueue(f.pulse, new Date(at(203).getTime() + TRIAGE_TTL_MS)), []);
  assert.ok(getMessageById(f.pulse, cards[0].id));
});

test('在途停用及手动归档不会被旧轮覆盖，重新启用后只追认有效消息', async t => {
  const f = fixture(t);
  const { addedMessages: [first, second] } = await f.poll(1, [1, 2]);
  let requests = 0;
  const disabled = await f.poll(2, [], id => {
    requests++;
    updateBilibiliSource(f.pulse, f.src.id, { enabled: false });
    updateMessage(f.pulse, second.id, { archived: true });
    return good(id);
  });
  assert.equal(disabled.addedCount, 0);
  assert.equal(requests, 1);
  assert.equal(getMessageById(f.pulse, first.id).meta.triageReconciledAt, undefined);
  const calls = [];
  await f.poll(3, [], id => { calls.push(id); return good(id); });
  assert.equal(calls.length, 0);
  updateBilibiliSource(f.pulse, f.src.id, { enabled: true });
  assert.equal((await f.poll(4, [], good)).addedCount, 1);
  assert.equal(getMessageById(f.pulse, second.id).archived, true);
});

test('同时巡检仅一张提级卡，迟到的公开结果不能覆盖回执或用户忽略', async t => {
  const f = fixture(t);
  const { addedMessages: [msg] } = await f.poll(1, [1]);
  let release, started;
  const start = new Promise(resolve => { started = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const slow = f.poll(2, [], async id => { started(); await gate; return good(id); });
  await start;
  f.receive(msg);
  let network = 0;
  const fast = await f.poll(3, [], () => { network++; return limited(); });
  release();
  assert.equal(fast.addedCount, 1);
  assert.equal(fast.addedMessages[0].meta.triageVia, 'porter');
  assert.equal(network, 0);
  dismissBilibiliSeriesCandidate(f.pulse, { messageId: fast.addedMessages[0].id });
  assert.equal((await slow).addedCount, 0);
  const state = readState(f.pulse);
  assert.deepEqual(state.pendingTriageReconcile, {});
  assert.equal(state.bilibiliUpgradeCandidates['73'].status, 'dismissed');
  assert.equal(state.lastPollAt, at(3).toISOString());
  assert.equal((await f.poll(4, [2], good)).stats.triageSeriesUpgrade, 0);
});

test('补查期间到达的权属正确回执优先；错误 MID 无法挂靠；自动已读关闭也会回流', async t => {
  const f = fixture(t);
  saveConfig(f.pulse, { collectors: { bilibili: { autoReadOnPorterSuccess: false } } });
  const { addedMessages: [msg] } = await f.poll(1, [1]);
  f.receive(msg, { detectedSeason: { ...detected, mid: '99' } });
  assert.equal(getMessageById(f.pulse, msg.id).meta.detectedSeason, undefined);
  const result = await f.poll(2, [], id => {
    f.receive(msg);
    return page({ View: { bvid: id, owner, ugc_season: { ...season, id: 88 } } });
  });
  assert.equal(result.addedMessages[0].meta.seasonId, '73');
  assert.equal(result.addedMessages[0].meta.triageVia, 'porter');
  assert.equal(getMessageById(f.pulse, msg.id).read, false);
});

test('先按单期结案、后到的搬运工确证仍能唤醒一次，读过的原卡不提前转入冷库', async t => {
  const f = fixture(t);
  const { addedMessages: [msg] } = await f.poll(1, [1]);
  updateMessage(f.pulse, msg.id, { read: true });
  await f.poll(2, [], single);
  assert.deepEqual(readState(f.pulse).pendingTriageReconcile, {});
  appendMessage(f.pulse, { role: 'user', title: '新消息', ts: at(3).toISOString() });
  archiveOldMessages(f.pulse, { hotWindowLimit: 1 });
  f.receive(msg);
  const result = await f.poll(4);
  assert.equal(result.addedCount, 1);
  assert.equal(result.addedMessages[0].meta.triageVia, 'porter');
  f.receive(msg);
  assert.equal((await f.poll(5)).addedCount, 0);
});

test('落提级卡后 state 原子替换中断，下一轮另一期发现同合集也不重复推卡', async t => {
  const f = fixture(t);
  await f.poll(1, [1]);
  let interrupted = false;
  const original = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (!interrupted && to === path.join(f.pulse, 'state.json') && fs.readFileSync(f.file, 'utf8').includes('bili-upgrade:73')) {
      interrupted = true;
      throw Object.assign(new Error('failure-private'), { code: 'EBUSY' });
    }
    return original(from, to);
  });
  const stopped = await f.poll(2, [], good);
  assert.ok(interrupted);
  assert.equal(stopped.ok, false);
  assert.doesNotMatch(stopped.error, /failure-private/);
  const next = await f.poll(3, [2], good);
  assert.equal(next.ok, true);
  const prompts = fs.readFileSync(f.file, 'utf8').trim().split('\n').map(JSON.parse).filter(m => m.meta.upgradePrompted);
  assert.equal(prompts.length, 1);
  assert.equal(readState(f.pulse).bilibiliUpgradeCandidates['73'].messageId, prompts[0].id);
  assert.deepEqual(readState(f.pulse).pendingTriageReconcile, {});
});

test('派单写入后原卡标记中断，跨轮按已在 inbox 的同一 BV 恢复', async t => {
  const f = fixture(t);
  let interrupted = false;
  const original = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (!interrupted && to === f.file && f.inbox().length) {
      interrupted = true;
      throw Object.assign(new Error('failure-private'), { code: 'EBUSY' });
    }
    return original(from, to);
  });
  const { addedMessages: [msg] } = await f.poll(1, [1]);
  assert.ok(interrupted);
  assert.equal(getMessageById(f.pulse, msg.id).meta.triageDispatchPending, true);
  const next = await f.poll(2, [], single);
  assert.equal(next.stats.autoPorterDuplicates, 1);
  assert.equal(f.inbox().length, 1);
  assert.equal(getMessageById(f.pulse, msg.id).meta.triageDispatchPending, false);
  assert.deepEqual(readState(f.pulse).pendingTriageReconcile, {});
});

test('搬运工去重账不可读时暂停降级投递，用户关闭时不续投，恢复后依当前目标目录续投', async t => {
  const f = fixture(t);
  const jobs = path.join(f.porter, 'jobs.json');
  fs.writeFileSync(jobs, '{"items":[');
  const first = await f.poll(1, [1]);
  assert.equal(first.stats.autoPorterQueued, 0);
  assert.equal(f.inbox().length, 0);
  assert.equal(fs.readFileSync(jobs, 'utf8'), '{"items":[');
  fs.writeFileSync(jobs, '{"items":[]}');
  updateBilibiliSource(f.pulse, f.src.id, { autoPorter: false });
  await f.poll(2, [], single);
  assert.equal(f.inbox().length, 0);
  updateBilibiliSource(f.pulse, f.src.id, { autoPorter: true, singleSubdir: '新的收藏' });
  const next = await f.poll(3);
  assert.equal(next.stats.autoPorterQueued, 1);
  assert.equal(f.inbox()[0].targetSubdir, '新的收藏');
});

test('同轮超出派单上限的降级卡下轮续投，补查本身不产生单视频请求', async t => {
  const f = fixture(t);
  const ids = Array.from({ length: MAX_AUTO_PORTER_PER_POLL + 1 }, (_, i) => i + 1);
  await f.poll(1, ids);
  assert.equal(f.inbox().length, MAX_AUTO_PORTER_PER_POLL);
  const next = await f.poll(2, [], good);
  assert.equal(next.stats.autoPorterQueued, 1);
  assert.equal(f.inbox().length, ids.length);
  assert.equal(new Set(f.inbox().map(r => r.bvid)).size, ids.length);
  assert.equal(next.stats.triageSeriesUpgrade, 1);
});

test('提级登记与原卡 UP、来源、BV、消息角色、归档或唯一性冲突时拒绝，其他任务仍可办', async t => {
  const f = fixture(t);
  const { addedMessages: [msg] } = await f.poll(1, [1], good);
  const original = fs.readFileSync(f.file, 'utf8');
  for (const patch of [
    { meta: { ...msg.meta, ownerMid: '123' } }, { meta: { ...msg.meta, sourceId: 'fav-wrong' } },
    { meta: { ...msg.meta, bvid: bv(2) } }, { role: 'user' }, { archived: true },
  ]) {
    fs.writeFileSync(f.file, JSON.stringify({ ...msg, ...patch }) + '\n');
    assert.throws(() => upgradeBilibiliSeries(f.pulse, { messageId: msg.id }), /不一致/);
  }
  fs.writeFileSync(f.file, original + original);
  assert.throws(() => upgradeBilibiliSeries(f.pulse, { messageId: msg.id }), /相同 ID/);
  assert.equal(readConfig(f.pulse).collectors.bilibili.sources.length, 1);
  const other = await f.poll(2, [2], id => page({ View: { bvid: id, owner, ugc_season: { ...season, id: 89 } } }));
  assert.equal(other.stats.triageSeriesUpgrade, 1);
  assert.equal(upgradeBilibiliSeries(f.pulse, { messageId: other.addedMessages[0].id }).source.targetId, '89');
});

test('旧版原卡包含凭据形态时不复制到补卡和候选账，不改写旧标题', async t => {
  const f = fixture(t);
  const card = f.card();
  card.title += ' SESSDATA=private-title';
  card.meta.author = '作者 Cookie: private-author';
  card.meta.sourceName = '收藏夹 access_key=private-access token=private-token';
  appendMessage(f.pulse, card);
  f.receive(card);
  const result = await f.poll(2);
  assert.equal(result.addedCount, 1);
  assert.doesNotMatch(JSON.stringify(result.addedMessages) + JSON.stringify(readState(f.pulse)), /private-/);
  assert.equal(getMessageById(f.pulse, card.id).title, card.title);
});

test('脚本巡检遵守绝对截止时间，脱敏落盘，保留未处理原卡', t => {
  const f = fixture(t);
  appendMessage(f.pulse, f.card());
  const script = fileURLToPath(new URL('../scripts/poll-once.mjs', import.meta.url));
  const denyFetch = 'globalThis.fetch = () => { console.log("unexpected-fetch"); throw new Error() }';
  const run = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(denyFetch), script], {
    encoding: 'utf8', timeout: 8000,
    env: { ...process.env, NODE_OPTIONS: '', AGY_PULSE_HOME: f.pulse, AGY_PULSE_DEADLINE_MS: '1',
      AGY_PORTER_HOME: f.porter, AGY_ENGINEER_DATA_DIR: f.engineer },
  });
  assert.equal(run.status, 0, run.stderr);
  assert.doesNotMatch(run.stdout, /unexpected-fetch/);
  assert.match(run.stderr, /BILI_DEADLINE/);
  assert.match(readState(f.pulse).lastBilibiliFailure.warnings[0], /BILI_DEADLINE/);
  assert.equal(readState(f.pulse).pendingTriageReconcile[f.card().dedupeKey].attempts, 0);
  assert.equal(f.inbox().length, 0);
});

function mcp(f, name, args) {
  const script = fileURLToPath(new URL('../scripts/mcp-server.mjs', import.meta.url));
  const run = spawnSync(process.execPath, [script], {
    input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) + '\n',
    encoding: 'utf8', timeout: 8000,
    env: { ...process.env, NODE_OPTIONS: '', AGY_PULSE_HOME: f.pulse, AGY_PULSE_NO_STARTUP_POLL: '1',
      AGY_PORTER_HOME: f.porter, AGY_ENGINEER_DATA_DIR: f.engineer },
  });
  assert.equal(run.status, 0, run.stderr);
  const result = JSON.parse(run.stdout).result;
  assert.ok(result && !result.isError, run.stdout.slice(0, 180));
  return result.structuredContent;
}

test('旧 series 与同号 season 独立，短 Key 下 MCP 快照和面板可提级，回补走正确类型及审批', async t => {
  const f = fixture(t);
  const { addedMessages: [official] } = await f.poll(1, [1], good);
  dismissBilibiliSeriesCandidate(f.pulse, { messageId: official.id });
  await f.poll(2, [2]);
  const result = await f.poll(3, [], id => id ? limited() : page({ series_list: [{
    meta: { mid: owner.mid, series_id: 73, name: '旧列表', total: 6 }, archives: [{ bvid: bv(2) }],
  }] }));
  assert.equal(result.addedCount, 1);
  const prompt = result.addedMessages[0];
  const key = 'series:' + owner.mid + ':73';
  assert.equal(prompt.meta.upgradeCandidate.candidateKey, key);
  assert.throws(() => upgradeBilibiliSeries(f.pulse, { seasonId: '99', messageId: prompt.id }), /不一致/);
  assert.throws(() => upgradeBilibiliSeries(f.pulse, { mid: '999', messageId: prompt.id }), /不一致/);
  saveSecrets(f.pulse, { apiKey: 'e' });
  const snap = mcp(f, 'pulse_ui_snapshot', {});
  const shown = snap.messages.find(m => m.triage?.triageFollowup || m.meta.triageFollowup);
  assert.ok(shown);
  assert.equal(shown.meta.triageFollowup, undefined, '短密钥仍会保护动态字段名称');
  assert.equal(Object.hasOwn(snap.state.bilibiliUpgradeCandidates, key), false, '候选动态主键也需遮蔽');
  const code = fs.readFileSync(new URL('../ui/src/app.js', import.meta.url), 'utf8')
    .replace(/^import\s*\{[^}]*\}\s*from\s*['"][^'"]+['"];/, '');
  const ui = vm.runInNewContext(code + '\n;({state,renderFeedView})', {
    App: class { connect() { return new Promise(() => {}); } },
    URL, document: { addEventListener() {}, getElementById() { return null; } },
  });
  Object.assign(ui.state, { loading: false, config: snap.config, messages: [shown], pollState: snap.state });
  ui.state.expandedIds.add(shown.id);
  const html = ui.renderFeedView();
  assert.ok(html.includes('data-upgrade-series="' + shown.id + '"'));
  assert.ok(!html.includes('data-send-porter='));
  assert.ok(!html.includes('data-send-engineer='));
  const promoted = mcp(f, 'pulse_ui_sources', { action: 'upgrade_series', messageId: shown.id, backfillHistory: true });
  assert.ok(promoted.actionInfo.upgraded);
  const states = readState(f.pulse).bilibiliUpgradeCandidates;
  assert.equal(states['73'].status, 'dismissed');
  assert.equal(states[key].status, 'promoted');
  const source = readConfig(f.pulse).collectors.bilibili.sources.find(s => s.kind === 'series');
  assert.equal(source.sourceKey, key);
  const backfill = f.inbox().filter(r => r.backfillHistory);
  assert.equal(backfill.length, 1);
  assert.equal(backfill[0].kind, 'series');
  assert.equal(backfill[0].autoApprove, false);
  assert.equal(new URL(backfill[0].input).searchParams.get('type'), 'series');
  ui.state.messages = promoted.messages.filter(m => m.triage?.triageFollowup || m.meta.triageFollowup);
  assert.equal(ui.state.messages.length, 1);
  ui.state.pollState = promoted.state;
  assert.ok(!ui.renderFeedView().includes('data-upgrade-series='));
});
