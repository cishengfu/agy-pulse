import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';

import { collectBilibiliSignals } from '../lib/collectors/bilibili.mjs';
import { runPulsePoll } from '../lib/collectors/index.mjs';
import {
  DEFAULT_NOTE_INDEX_FILE,
  DEFAULT_SERIES_ROOT_SUBDIR,
  DEFAULT_SINGLE_SUBDIR,
  FAV_TRIAGE_RULES_FILENAME,
  appendTriageNote,
  buildSeriesTargetSubdir,
  classifyFavoriteVideo,
  loadFavTriageRules,
  readTriageNotes,
  sanitizePathSegment,
} from '../lib/fav-triage.mjs';
import {
  addBilibiliSource,
  appendMessage,
  dismissBilibiliSeriesCandidate,
  promoteBilibiliSeriesCandidate,
  readConfig,
  readState,
  saveConfig,
  saveSecrets,
  updateBilibiliSource,
} from '../lib/store.mjs';
import { upgradeBilibiliSeries } from '../lib/transfer.mjs';

const SERVER_PATH = fileURLToPath(new URL('../scripts/mcp-server.mjs', import.meta.url));
const PORTER_BRIDGE_URL = pathToFileURL(
  fileURLToPath(new URL('../../agy-porter/lib/pulse-bridge.mjs', import.meta.url))
).href;

function makeJsonResponse(data, code = 0, status = 200) {
  return new Response(JSON.stringify({ code, message: String(code), data }), { status });
}

test('1. classifyFavoriteVideo 准确判定 4 种分拣路由并支持伪合集过滤', () => {
  const trackedSources = [
    {
      id: 'bili-tracked-1',
      kind: 'season',
      targetId: '90001',
      mid: '10001',
      title: '已追更连载合集',
      enabled: true,
    },
    {
      id: 'bili-disabled-2',
      kind: 'season',
      targetId: '90002',
      mid: '10002',
      title: '已停用合集',
      enabled: false,
    },
  ];

  // (1) 既有合集去重拦截（最高优先，哪怕标题含工具词也不误归 note_only，更不重复派单）
  const rTracked = classifyFavoriteVideo({
    video: {
      bvid: 'BV1Tracked001',
      title: '测试工具合集第5期',
      author: '示范UP',
      ownerMid: '10001',
      ugcSeason: { id: 90001, title: '已追更连载合集', ep_count: 20, mid: 10001 },
    },
    existingSources: trackedSources,
  });
  assert.equal(rTracked.route, 'already_tracked_series');
  assert.equal(rTracked.shouldDispatchPorter, false);
  assert.equal(rTracked.shouldWriteNoteIndex, false);
  assert.equal(rTracked.matchedSourceId, 'bili-tracked-1');

  // (2) 路径 ③ note_only（软件/整合包/攻略备忘）
  const rNote = classifyFavoriteVideo({
    video: {
      bvid: 'BV1NoteOnly02',
      title: '全新跨平台开源启动器发布！一键安装整合包',
      author: '工具作者',
      ownerMid: '20001',
      tid: 230,
      tname: '软件应用',
      ugcSeason: { id: 88888, title: '启动器更新日志', ep_count: 10, mid: 20001 },
    },
    existingSources: trackedSources,
  });
  assert.equal(rNote.route, 'note_only');
  assert.equal(rNote.shouldDispatchPorter, false);
  assert.equal(rNote.shouldWriteNoteIndex, true);
  assert.ok(rNote.matchedKeywords.includes('开源'));

  // (3) 路径 ② series_upgrade（方案 1A：保底收单期 + 提级候选；已停用的同名合集源不阻断提级）
  const rSeries = classifyFavoriteVideo({
    video: {
      bvid: 'BV1SeriesUp03',
      title: '星海漫游 第08期',
      author: '科幻工作室',
      ownerMid: '10002',
      ugcSeason: { id: 90002, title: '星海漫游', ep_count: 24, mid: 10002 },
    },
    existingSources: trackedSources,
  });
  assert.equal(rSeries.route, 'series_upgrade');
  assert.equal(rSeries.shouldDispatchPorter, true);
  assert.equal(rSeries.shouldWriteNoteIndex, false);
  assert.equal(rSeries.targetSubdir, `${DEFAULT_SERIES_ROOT_SUBDIR}/科幻工作室/星海漫游`);
  assert.equal(rSeries.upgradeCandidate?.seasonId, '90002');
  assert.equal(rSeries.upgradeCandidate?.epCount, 24);
  assert.equal(rSeries.upgradeCandidate?.mid, '10002');

  // (4) 单期伪合集（ep_count < minSeasonEpCount）与杂烩合集（excludeSeasonKeywords）回落为 single_download
  const rSingleEp = classifyFavoriteVideo({
    video: {
      bvid: 'BV1PseudoEp04',
      title: '独立创意短片',
      author: '画师A',
      ownerMid: '30001',
      ugcSeason: { id: 77777, title: '实验作品', ep_count: 1, mid: 30001 },
    },
    existingSources: trackedSources,
  });
  assert.equal(rSingleEp.route, 'single_download');
  assert.equal(rSingleEp.targetSubdir, DEFAULT_SINGLE_SUBDIR);

  const rMiscSeason = classifyFavoriteVideo({
    video: {
      bvid: 'BV1MiscSeas05',
      title: '旅途风景剪影',
      author: '摄影师B',
      ownerMid: '30002',
      ugcSeason: { id: 77778, title: '平时随便发杂烩', ep_count: 15, mid: 30002 },
    },
    existingSources: trackedSources,
  });
  assert.equal(rMiscSeason.route, 'single_download');
  assert.equal(rMiscSeason.targetSubdir, DEFAULT_SINGLE_SUBDIR);
});

test('2. forceDownloadKeywords 白名单防误杀、ASCII 边界匹配与外置 fav-triage-rules.json 覆盖', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-triage-rules-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // 白名单防误杀：标题含“播放器”或简介含网盘，但命中“影院/AI音乐/动画/MV”白名单，仍归可下载
  const rProtected = classifyFavoriteVideo({
    video: {
      bvid: 'BV1Protect001',
      title: '【示例影院】我们自己做了一个播放器！',
      author: '创意团队',
      intro: '项目地址与网盘下载链接见简介',
      tid: 230,
      tname: '软件应用',
    },
  });
  assert.equal(rProtected.route, 'single_download');
  assert.equal(rProtected.shouldDispatchPorter, true);

  // ASCII 词边界校验：model 不触发 mod；vmware 不触发 mv
  const rBoundary = classifyFavoriteVideo({
    video: {
      bvid: 'BV1Bound00002',
      title: 'Exploring Modern Model Architecture in Art',
      author: 'Creator',
    },
  });
  assert.equal(rBoundary.route, 'single_download');

  // 外置 fav-triage-rules.json 增量增删覆盖生效
  fs.writeFileSync(
    path.join(dir, FAV_TRIAGE_RULES_FILENAME),
    JSON.stringify({
      addNoteOnlyKeywords: ['自定义黑名单词'],
      removeNoteOnlyKeywords: ['插件'],
      addForceDownloadKeywords: ['必收特权词'],
      addNoteOnlyTids: [95],
      addExcludeSeasonKeywords: ['测试排除合集'],
    }),
    'utf8'
  );
  const customRules = loadFavTriageRules(dir);
  assert.ok(customRules.noteOnlyKeywords.includes('自定义黑名单词'));
  assert.equal(customRules.noteOnlyKeywords.includes('插件'), false);
  assert.ok(customRules.forceDownloadKeywords.includes('必收特权词'));
  assert.ok(customRules.noteOnlyTids.includes(95));

  const rCustomNote = classifyFavoriteVideo({
    video: { bvid: 'BV1CustNote03', title: '包含自定义黑名单词的视频', author: 'UP' },
    rules: customRules,
  });
  assert.equal(rCustomNote.route, 'note_only');

  const rCustomForce = classifyFavoriteVideo({
    video: { bvid: 'BV1CustForc04', title: '必收特权词 软件合集工具', author: 'UP', tid: 95 },
    rules: customRules,
  });
  assert.equal(rCustomForce.route, 'single_download');

  const rCustomExclSeason = classifyFavoriteVideo({
    video: {
      bvid: 'BV1CustExcl05',
      title: '普通动画作品',
      author: 'UP',
      ugcSeason: { id: 55501, title: '这是测试排除合集', ep_count: 10, mid: 12345 },
    },
    rules: customRules,
  });
  assert.equal(rCustomExclSeason.route, 'single_download');

  // 损坏 JSON 安全回退默认规则，不抛异常
  fs.writeFileSync(path.join(dir, FAV_TRIAGE_RULES_FILENAME), '{broken json', 'utf8');
  const fallbackRules = loadFavTriageRules(dir);
  assert.ok(fallbackRules.noteOnlyKeywords.includes('整合包'));
});

test('3. 原合法符号保留、禁止字符替换、恶意 ../ 路径穿越防护与配置校验', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-triage-path-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // 保留合法符号，仅替换系统禁止字符 < > : " / \ | ? *
  const preserved = buildSeriesTargetSubdir(
    'B站 - up主合集',
    '样片作者-A_01',
    '【AI】如果GPT 6.3出现(第一季) · 《星海》'
  );
  assert.equal(preserved, 'B站 - up主合集/样片作者-A_01/【AI】如果GPT 6.3出现(第一季) · 《星海》');

  const replaced = sanitizePathSegment('A:B<C>D"E/F\\G|H?I*J');
  assert.equal(replaced, 'A_B_C_D_E_F_G_H_I_J');

  // 恶意路径穿越 UP 主名与合集名绝不能逃逸目标目录
  const malicious1 = buildSeriesTargetSubdir('B站 - up主合集', '../../Windows/System32', '..\\..\\secrets');
  assert.ok(malicious1.startsWith('B站 - up主合集/'));
  assert.equal(malicious1.split('/').length, 3);
  assert.equal(malicious1.includes('..'), false);

  const malicious2 = buildSeriesTargetSubdir('B站 - up主合集', '..', 'CON');
  assert.equal(malicious2, 'B站 - up主合集/未知UP主/_CON');

  // 配置层严禁非法 triageMode、非 fav 源开启 three_way 与路径穿越参数
  assert.throws(
    () =>
      addBilibiliSource(dir, {
        target: '10001:20002',
        kind: 'season',
        triageMode: 'three_way',
      }),
    /仅支持 B 站收藏夹源/
  );
  assert.throws(
    () =>
      addBilibiliSource(dir, {
        target: '123456',
        triageMode: 'three_way',
        singleSubdir: '../escape',
      }),
    /路径穿越/
  );
  assert.throws(
    () =>
      addBilibiliSource(dir, {
        target: '123456',
        triageMode: 'three_way',
        noteIndexFile: '../evil.jsonl',
      }),
    /单个相对文件名/
  );
  assert.throws(
    () =>
      addBilibiliSource(dir, {
        target: '123456',
        triageMode: 'three_way',
        seriesRootSubdir: 'C:\\Windows\\Temp',
      }),
    /相对路径/
  );

  const added = addBilibiliSource(dir, {
    target: '123456',
    title: '公开默认收藏夹',
    autoPorter: true,
    triageMode: 'three_way',
    singleSubdir: 'B站 - 我的收藏夹',
    seriesRootSubdir: 'B站 - up主合集',
    noteIndexFile: 'custom-notes.jsonl',
  });
  assert.equal(added.item.triageMode, 'three_way');
  assert.equal(added.item.singleSubdir, 'B站 - 我的收藏夹');
  assert.equal(added.item.seriesRootSubdir, 'B站 - up主合集');
  assert.equal(added.item.noteIndexFile, 'custom-notes.jsonl');
});

test('4. 首次静默建基线 0 详情请求/0 派单/0 写索引；增量全链路四路分流与 agy-porter 互读', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-triage-e2e-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const pulseDir = path.join(tmp, 'pulse');
  const porterDir = path.join(tmp, 'porter');
  fs.mkdirSync(porterDir, { recursive: true });

  saveSecrets(pulseDir, { apiKey: 'sk-triage-secret-key-888888' });
  saveConfig(pulseDir, {
    github: { enabled: false },
    collectors: { bilibili: { enabled: true, maxItemsPerSource: 20 } },
  });

  // 预置 1 个已在监控的合集源（seasonId=60001）
  addBilibiliSource(pulseDir, {
    target: 'https://space.bilibili.com/50001/lists/60001?type=season',
    title: '既追合集',
    autoPorter: true,
    porterTargetSubdir: 'B站 - up主合集/追更UP/既追合集',
  });

  // 添加开启 three_way + autoPorter 的默认收藏夹源
  addBilibiliSource(pulseDir, {
    target: 'https://space.bilibili.com/99999/favlist?fid=70001',
    title: '默认收藏夹',
    autoPorter: true,
    triageMode: 'three_way',
  });

  let round = 1;
  const viewCalls = [];
  const sleepCalls = [];

  const mockFetch = async (url, init = {}) => {
    assert.equal(Object.hasOwn(init.headers || {}, 'Cookie'), false);
    if (url.includes('seasons_archives_list')) {
      return makeJsonResponse({
        meta: { title: '既追合集' },
        page: { total: 1 },
        archives: [{ bvid: 'BV1SeasonBase1', title: '合集旧视频', duration: 120, pubdate: 1700000000 }],
      });
    }
    if (url.includes('x/v3/fav/resource/list')) {
      const baseMedias = [
        { bvid: 'BV1HistOld01', title: '历史存量视频1', duration: 90, upper: { mid: '1', name: '旧UP' }, fav_time: 1700000001 },
        { bvid: 'BV1HistOld02', title: '历史存量软件整合包', duration: 90, upper: { mid: '2', name: '旧UP2' }, fav_time: 1700000002 },
      ];
      if (round === 1) {
        return makeJsonResponse({ info: { title: '默认收藏夹', media_count: 2 }, medias: baseMedias });
      }
      return makeJsonResponse({
        info: { title: '默认收藏夹', media_count: 6 },
        medias: [
          { bvid: 'BV1IncTrak01', title: '既追合集第12期', duration: 180, upper: { mid: '50001', name: '追更UP' }, fav_time: 1735000100 },
          { bvid: 'BV1IncNote02', title: '超强开源桌面工具箱整合包', duration: 300, upper: { mid: '50002', name: '软件UP' }, fav_time: 1735000200, intro: '一键安装 ghp_1234567890abcdefghijklmnop' },
          { bvid: 'BV1IncSeri03', title: '未来遗迹 第03集', duration: 240, upper: { mid: '50003', name: '科幻导演' }, fav_time: 1735000300 },
          { bvid: 'BV1IncSing04', title: '独立创意CG短片《雨夜》', duration: 150, upper: { mid: '50004', name: '动画师' }, fav_time: 1735000400 },
          ...baseMedias,
        ],
      });
    }
    if (url.includes('seasons_series_list')) {
      return makeJsonResponse({ items_lists: { seasons_list: [], series_list: [] } });
    }
    if (url.includes('x/web-interface/view/detail')) {
      const makeView = (View) => makeJsonResponse({ View });
      const bvid = new URL(url).searchParams.get('bvid');
      viewCalls.push(bvid);
      if (bvid === 'BV1IncTrak01') {
        return makeView({
          bvid,
          title: '既追合集第12期',
          tid: 1,
          tname: '动画',
          desc: '连载更新',
          duration: 180,
          owner: { mid: 50001, name: '追更UP' },
          ugc_season: { id: 60001, title: '既追合集', ep_count: 12, mid: 50001 },
        });
      }
      if (bvid === 'BV1IncNote02') {
        return makeView({
          bvid,
          title: '超强开源桌面工具箱整合包',
          tid: 230,
          tname: '软件应用',
          desc: '一键安装工具 sk-triage-secret-key-888888 ghp_1234567890abcdefghijklmnop',
          duration: 300,
          owner: { mid: 50002, name: '软件UP' },
        });
      }
      if (bvid === 'BV1IncSeri03') {
        return makeView({
          bvid,
          title: '未来遗迹 第03集',
          tid: 47,
          tname: '短片·手书',
          desc: '科幻世界观连载',
          duration: 240,
          owner: { mid: 50003, name: '科幻导演' },
          ugc_season: { id: 60099, title: '未来遗迹', ep_count: 18, mid: 50003 },
        });
      }
      if (bvid === 'BV1IncSing04') {
        return makeView({
          bvid,
          title: '独立创意CG短片《雨夜》',
          tid: 47,
          tname: '短片·手书',
          desc: '纯欣赏单期短片',
          duration: 150,
          owner: { mid: 50004, name: '动画师' },
        });
      }
    }
    throw new Error(`unexpected url: ${url}`);
  };

  // 第 1 轮：静默建基线，必须 0 详情请求、0 派单、0 写索引
  const r1 = await runPulsePoll(pulseDir, {
    fetchImpl: mockFetch,
    porterDir,
    sleepImpl: async (ms) => { sleepCalls.push(ms); },
    detailDelayMs: 750,
    now: new Date('2026-12-28T08:00:00Z'),
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.addedCount, 0);
  assert.equal(viewCalls.length, 0);
  assert.equal(fs.existsSync(path.join(pulseDir, DEFAULT_NOTE_INDEX_FILE)), false);
  assert.equal(fs.existsSync(path.join(porterDir, 'inbox')), false);

  // 第 2 轮：增量 4 条分别命中 4 路
  round = 2;
  const r2 = await runPulsePoll(pulseDir, {
    fetchImpl: mockFetch,
    porterDir,
    sleepImpl: async (ms) => { sleepCalls.push(ms); },
    detailDelayMs: 750,
    now: new Date('2026-12-28T10:00:00Z'),
  });
  assert.equal(r2.ok, true);
  assert.equal(r2.addedCount, 4);
  assert.deepEqual(viewCalls, ['BV1IncTrak01', 'BV1IncNote02', 'BV1IncSeri03', 'BV1IncSing04']);
  // 两轮各一次源间等待。增量轮首条也等待，4 条详情 + 两位无官方合集的 UP 主列表补查。
  assert.equal(sleepCalls.length, 8);
  assert.ok([sleepCalls[0], sleepCalls.at(-1)].every(ms => ms >= 300 && ms <= 500));
  assert.ok(sleepCalls.slice(1, -1).every(ms => ms >= 750 && ms <= 950));
  assert.ok(r2.addedMessages.every(m => !m.meta.detailErrors));

  assert.equal(r2.stats.triageAlreadyTracked, 1);
  assert.equal(r2.stats.triageNoteOnly, 1);
  assert.equal(r2.stats.triageSeriesUpgrade, 1);
  assert.equal(r2.stats.triageSingle, 1);
  // 只有 series_upgrade(保底单期) + single_download 共 2 条派单给搬运工！
  assert.equal(r2.stats.autoPorterQueued, 2);

  // 校验轻索引账本 triage-notes.jsonl：写入 1 条、凭据已脱敏、且重复写入按 BV 去重
  const notes = readTriageNotes(pulseDir);
  assert.equal(notes.length, 1);
  assert.equal(notes[0].bvid, 'BV1IncNote02');
  assert.doesNotMatch(notes[0].introSnippet, /ghp_1234567890|sk-triage-secret/);
  const dupNote = appendTriageNote(pulseDir, { bvid: 'bv1IncNote02', title: '重复测试' });
  assert.equal(dupNote.inserted, false);
  assert.equal(readTriageNotes(pulseDir).length, 1);

  // 校验 state.bilibiliUpgradeCandidates 记录了 seasonId=60099 并回填了 messageId
  const st = readState(pulseDir);
  const cand = st.bilibiliUpgradeCandidates['60099'];
  assert.ok(cand);
  assert.equal(cand.status, 'pending');
  assert.equal(cand.seasonTitle, '未来遗迹');
  assert.equal(cand.epCount, 18);
  assert.ok(cand.messageId);

  // 校验搬运工 inbox 真实文件与 agy-porter/lib/pulse-bridge.mjs 100% 兼容互读
  const inboxFiles = fs.readdirSync(path.join(porterDir, 'inbox')).filter((f) => f.endsWith('.json'));
  assert.equal(inboxFiles.length, 2);
  const rawPayloads = inboxFiles.map((f) =>
    JSON.parse(fs.readFileSync(path.join(porterDir, 'inbox', f), 'utf8'))
  );
  const seriesReq = rawPayloads.find((p) => p.bvid === 'BV1IncSeri03');
  const singleReq = rawPayloads.find((p) => p.bvid === 'BV1IncSing04');
  assert.ok(seriesReq);
  assert.equal(seriesReq.triageRoute, 'series_upgrade');
  assert.equal(seriesReq.seasonId, '60099');
  assert.equal(seriesReq.series, '未来遗迹');
  assert.equal(seriesReq.targetSubdir, 'B站 - up主合集/科幻导演/未来遗迹');
  assert.ok(singleReq);
  assert.equal(singleReq.triageRoute, 'single_download');
  assert.equal(singleReq.targetSubdir, 'B站 - 我的收藏夹');

  const bridge = await import(PORTER_BRIDGE_URL);
  const drained = bridge.drainInboxRequests({ dataDir: porterDir });
  assert.equal(drained.length, 2);
  assert.ok(drained.some((d) => d.payload.targetSubdir === path.join('B站 - up主合集', '科幻导演', '未来遗迹')));
  assert.ok(drained.some((d) => d.payload.targetSubdir === 'B站 - 我的收藏夹'));
});

test('5. 同一 seasonId 多次出现防刷屏去重，且仍保底收单期；忽略后不重复打扰', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-triage-dedupe-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const pulseDir = path.join(tmp, 'pulse');
  const porterDir = path.join(tmp, 'porter');
  fs.mkdirSync(porterDir, { recursive: true });

  saveConfig(pulseDir, { github: { enabled: false } });
  addBilibiliSource(pulseDir, {
    target: '70002',
    title: '收藏夹去重测试',
    autoPorter: true,
    triageMode: 'three_way',
  });

  let round = 1;
  const mockFetch = async (url) => {
    if (url.includes('x/v3/fav/resource/list')) {
      if (round === 1) return makeJsonResponse({ info: { title: '收藏夹去重测试', media_count: 0 }, medias: [] });
      if (round === 2) {
        return makeJsonResponse({
          info: { title: '收藏夹去重测试', media_count: 2 },
          medias: [
            { bvid: 'BV1SameSea01', title: '同合集第1期', duration: 100, upper: { mid: '80001', name: '连载UP' }, fav_time: 1735100100 },
            { bvid: 'BV1SameSea02', title: '同合集第2期', duration: 100, upper: { mid: '80001', name: '连载UP' }, fav_time: 1735100200 },
          ],
        });
      }
      return makeJsonResponse({
        info: { title: '收藏夹去重测试', media_count: 3 },
        medias: [
          { bvid: 'BV1SameSea03', title: '同合集第3期', duration: 100, upper: { mid: '80001', name: '连载UP' }, fav_time: 1735100300 },
        ],
      });
    }
    const bvid = new URL(url).searchParams.get('bvid');
    return makeJsonResponse({
      bvid,
      title: `视频 ${bvid}`,
      tid: 47,
      tname: '短片',
      owner: { mid: 80001, name: '连载UP' },
      ugc_season: { id: 88001, title: '长篇连载', ep_count: 30, mid: 80001 },
    });
  };

  await runPulsePoll(pulseDir, { fetchImpl: mockFetch, porterDir, detailDelayMs: 0, now: new Date('2026-12-28T08:00:00Z') });

  round = 2;
  const r2 = await runPulsePoll(pulseDir, { fetchImpl: mockFetch, porterDir, detailDelayMs: 0, now: new Date('2026-12-28T09:00:00Z') });
  assert.equal(r2.addedCount, 2);
  // 同轮 2 期均保底派单搬运工，但只推送 1 次提级确认卡片！
  assert.equal(r2.stats.autoPorterQueued, 2);
  assert.equal(r2.stats.triageSeriesUpgrade, 1);
  const prompted = r2.addedMessages.filter((m) => m.meta?.upgradePrompted === true);
  const suppressed = r2.addedMessages.filter((m) => m.meta?.upgradeSuppressed === true);
  assert.equal(prompted.length, 1);
  assert.equal(suppressed.length, 1);

  // 忽略候选后再来第 3 期，依然不重复推送提级确认卡片
  dismissBilibiliSeriesCandidate(pulseDir, { seasonId: '88001' });
  assert.equal(readState(pulseDir).bilibiliUpgradeCandidates['88001'].status, 'dismissed');
  round = 3;
  const r3 = await runPulsePoll(pulseDir, { fetchImpl: mockFetch, porterDir, detailDelayMs: 0, now: new Date('2026-12-28T10:00:00Z') });
  assert.equal(r3.stats.triageSeriesUpgrade, 0);
  assert.equal(r3.stats.autoPorterQueued, 1);
  assert.equal(r3.addedMessages[0].meta.upgradeSuppressed, true);
});

test('6. 三级详情均失败时优雅降级为 single_download（保底防下架，不丢单不崩溃）', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-triage-degrade-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const pulseDir = path.join(tmp, 'pulse');
  const porterDir = path.join(tmp, 'porter');
  fs.mkdirSync(porterDir, { recursive: true });

  saveConfig(pulseDir, { github: { enabled: false } });
  addBilibiliSource(pulseDir, {
    target: '70003',
    title: '降级测试收藏夹',
    autoPorter: true,
    triageMode: 'three_way',
  });

  let round = 1;
  const mockFetch = async (url) => {
    if (url.includes('x/v3/fav/resource/list')) {
      if (round === 1) return makeJsonResponse({ info: { title: '降级测试收藏夹', media_count: 0 }, medias: [] });
      return makeJsonResponse({
        info: { title: '降级测试收藏夹', media_count: 1 },
        medias: [
          { bvid: 'BV1Degrade01', title: '风控时收藏的新视频', duration: 210, upper: { mid: '123', name: '某UP' }, fav_time: 1735200100 },
        ],
      });
    }
    return makeJsonResponse(null, -412, 412);
  };

  await runPulsePoll(pulseDir, { fetchImpl: mockFetch, porterDir, detailDelayMs: 0 });
  round = 2;
  const r2 = await runPulsePoll(pulseDir, { fetchImpl: mockFetch, porterDir, detailDelayMs: 0 });
  assert.equal(r2.ok, true);
  assert.equal(r2.addedCount, 1);
  assert.equal(r2.addedMessages[0].meta.triageRoute, 'single_download');
  assert.equal(r2.addedMessages[0].meta.triageDegraded, true);
  const detailErrors = r2.addedMessages[0].meta.detailErrors;
  assert.deepEqual(detailErrors.map(e => e.stage), ['L1', 'L2', 'L2', 'L3']);
  assert.ok(detailErrors.every(e => e.status === 412 && e.apiCode === -412));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(pulseDir, 'messages.jsonl'), 'utf8')).meta.detailErrors,
    detailErrors);
  assert.equal(r2.stats.autoPorterQueued, 1);
  assert.ok(r2.warnings.some((w) => w.includes('412')));
  const inboxFiles = fs.readdirSync(path.join(porterDir, 'inbox')).filter((f) => f.endsWith('.json'));
  assert.equal(inboxFiles.length, 1);
  const reqObj = JSON.parse(fs.readFileSync(path.join(porterDir, 'inbox', inboxFiles[0]), 'utf8'));
  assert.equal(reqObj.targetSubdir, 'B站 - 我的收藏夹');
});

test('7. 一键升级候选为正式合集追更源（防重复建源、静默追新/回补历史全集、升级后闭环去重）', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-triage-upgrade-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const pulseDir = path.join(tmp, 'pulse');
  const porterDir = path.join(tmp, 'porter');
  const missingPorterDir = path.join(tmp, 'missing-porter');
  fs.mkdirSync(porterDir, { recursive: true });

  saveConfig(pulseDir, { github: { enabled: false } });
  const fav = addBilibiliSource(pulseDir, {
    target: '70004',
    title: '升级闭环收藏夹',
    autoPorter: true,
    triageMode: 'three_way',
  }).item;

  // 通过消息中嵌入的 upgradeCandidate 测试按 messageId 升级（且本机未装搬运工时不建空目录）
  const msg = appendMessage(pulseDir, {
    role: 'pulse',
    kind: 'signal',
    source: 'bilibili',
    dedupeKey: `bili:${fav.id}:BV1UpCand001`,
    title: '升级闭环收藏夹 · [发现合集] 《异星档案》',
    body: '发现连载合集《异星档案》',
    url: 'https://www.bilibili.com/video/BV1UpCand001',
    meta: {
      sourceId: fav.id,
      triageRoute: 'series_upgrade',
      upgradeCandidate: {
        mid: '66001',
        ownerName: '档案官',
        seasonId: '77001',
        seasonTitle: '异星档案',
        epCount: 42,
        suggestedTargetSubdir: 'B站 - up主合集/档案官/异星档案',
        sampleBvid: 'BV1UpCand001',
      },
    },
  }).message;

  // 1) 默认静默追新（不派发历史回补）
  const up1 = upgradeBilibiliSeries(pulseDir, {
    messageId: msg.id,
    backfillHistory: false,
    porterDir: missingPorterDir,
  });
  assert.equal(up1.ok, true);
  assert.equal(up1.upgraded, true);
  assert.equal(up1.alreadyExists, false);
  assert.equal(up1.source.kind, 'season');
  assert.equal(up1.source.targetId, '77001');
  assert.equal(up1.source.mid, '66001');
  assert.equal(up1.source.autoPorter, true);
  assert.equal(up1.source.porterTargetSubdir, 'B站 - up主合集/档案官/异星档案');
  assert.equal(up1.backfill, null);
  assert.equal(fs.existsSync(missingPorterDir), false);

  // 2) 重复升级同一 seasonId 必须防重复建源，同时按需派发历史全集回补单给搬运工
  const up2 = upgradeBilibiliSeries(pulseDir, {
    seasonId: '77001',
    backfillHistory: true,
    porterDir,
  });
  assert.equal(up2.ok, true);
  assert.equal(up2.upgraded, false);
  assert.equal(up2.alreadyExists, true);
  assert.equal(up2.backfill?.dispatched, true);
  assert.equal(readConfig(pulseDir).collectors.bilibili.sources.filter((s) => s.targetId === '77001').length, 1);

  // 再次请求回补，inbox 去重防重复派单
  const up3 = upgradeBilibiliSeries(pulseDir, {
    seasonId: '77001',
    backfillHistory: true,
    porterDir,
  });
  assert.equal(up3.backfill?.duplicate, true);

  // 校验合集回补单与 agy-porter 互读兼容
  const bridge = await import(PORTER_BRIDGE_URL);
  const drained = bridge.drainInboxRequests({ dataDir: porterDir });
  assert.equal(drained.length, 1);
  assert.equal(drained[0].payload.input, 'https://space.bilibili.com/66001/lists/77001?type=season');
  assert.equal(drained[0].payload.targetSubdir, path.join('B站 - up主合集', '档案官', '异星档案'));

  // 3) 升级后，后续再收藏同一合集的新视频，直接命中 already_tracked_series 拦截！
  const nextRes = await collectBilibiliSignals({
    config: readConfig(pulseDir),
    state: { bilibiliSourceInit: { [fav.id]: '2026-12-28T08:00:00Z' } },
    fetchImpl: async (url) => {
      if (url.includes('seasons_archives_list')) {
        return makeJsonResponse({ meta: { title: '异星档案' }, page: { total: 1 }, archives: [] });
      }
      if (url.includes('x/v3/fav/resource/list')) {
        return makeJsonResponse({
          info: { title: '升级闭环收藏夹', media_count: 1 },
          medias: [{ bvid: 'BV1AfterUp02', title: '异星档案 第43期', duration: 120, upper: { mid: '66001', name: '档案官' }, fav_time: 1735300000 }],
        });
      }
      return makeJsonResponse({
        bvid: 'BV1AfterUp02',
        title: '异星档案 第43期',
        tid: 47,
        owner: { mid: 66001, name: '档案官' },
        ugc_season: { id: 77001, title: '异星档案', ep_count: 43, mid: 66001 },
      });
    },
    detailDelayMs: 0,
  });
  const favSig = nextRes.signals.find((s) => s.meta?.bvid === 'BV1AfterUp02');
  assert.ok(favSig);
  assert.equal(favSig.meta.triageRoute, 'already_tracked_series');
  assert.equal(favSig.meta.autoPorter, false);

  // 未找到候选时明确报错
  assert.throws(() => promoteBilibiliSeriesCandidate(pulseDir, { seasonId: '99999999' }), /缺少有效的 UP 主 mid/);
});

test('8. MCP 端到端验证三路分拣配置、upgrade_series/dismiss_candidate、短 Key 保护与 UI 沙盒渲染', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-triage-mcp-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const pulseDir = path.join(tmp, 'pulse');
  const porterDir = path.join(tmp, 'porter');
  fs.mkdirSync(porterDir, { recursive: true });
  saveConfig(pulseDir, { chat: { provider: 'openai', includeMemoryContext: false } });
  saveSecrets(pulseDir, { apiKey: 'e' }); // 1 字符短 Key 保护回归

  const upMsg = appendMessage(pulseDir, {
    id: 'pls-20261228-c0ffee',
    role: 'pulse',
    kind: 'signal',
    source: 'bilibili',
    dedupeKey: 'bili:mcp:BV1McpTriage',
    title: '默认收藏夹 · [发现合集] 《测试世界观》',
    body: '发现连载合集《测试世界观》（共 12 期）',
    url: 'https://www.bilibili.com/video/BV1McpTriage',
    meta: {
      sourceName: '默认收藏夹',
      bvid: 'BV1McpTriage',
      triageRoute: 'series_upgrade',
      upgradeCandidate: {
        mid: '55112',
        ownerName: '世界观UP',
        seasonId: '99112',
        seasonTitle: '测试世界观',
        epCount: 12,
        suggestedTargetSubdir: 'B站 - up主合集/世界观UP/测试世界观',
        sampleBvid: 'BV1McpTriage',
      },
    },
  }).message;

  const inputLines =
    [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }),
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'pulse_sources',
          arguments: {
            action: 'add_bilibili',
            target: '123456',
            title: '我的收藏夹',
            autoPorter: true,
            triageMode: 'three_way',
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
        params: { name: 'pulse_ui_snapshot', arguments: {} },
      }),
    ].join('\n') + '\n';

  const res1 = spawnSync(process.execPath, [SERVER_PATH], {
    input: inputLines,
    encoding: 'utf8',
    env: {
      ...process.env,
      NODE_OPTIONS: '',
      AGY_PULSE_HOME: pulseDir,
      AGY_PORTER_HOME: porterDir,
      AGY_PULSE_NO_STARTUP_POLL: '1',
    },
    timeout: 8000,
  });
  assert.equal(res1.status, 0, res1.stderr);
  const out1 = res1.stdout
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));
  const pluginPkg = JSON.parse(fs.readFileSync(new URL('../plugin.json', import.meta.url), 'utf8'));
  assert.equal(out1[0].result.serverInfo.version, pluginPkg.version);
  assert.match(out1[2].result.content[0].text, /三路分拣:开启/);
  const snap = out1[3].result.structuredContent;
  assert.equal(snap.config.collectors.bilibili.sources[0].triageMode, 'three_way');
  const presentedMsgId = snap.messages[0].id;
  assert.notEqual(presentedMsgId, upMsg.id);

  // 通过 MCP pulse_sources(action="upgrade_series") 按脱敏后的 messageId 一键升级并回补
  const res2 = spawnSync(process.execPath, [SERVER_PATH], {
    input:
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'pulse_sources',
          arguments: {
            action: 'upgrade_series',
            messageId: presentedMsgId,
            backfillHistory: true,
          },
        },
      }) + '\n',
    encoding: 'utf8',
    env: {
      ...process.env,
      NODE_OPTIONS: '',
      AGY_PULSE_HOME: pulseDir,
      AGY_PORTER_HOME: porterDir,
      AGY_PULSE_NO_STARTUP_POLL: '1',
    },
    timeout: 8000,
  });
  assert.equal(res2.status, 0, res2.stderr);
  const out2 = JSON.parse(res2.stdout);
  assert.ok(!out2.result?.isError, out2.result?.content?.[0]?.text || res2.stdout);
  assert.match(out2.result.content[0].text, /已一键升级为正式 B 站合集自动追更源/);
  assert.match(out2.result.content[0].text, /已向搬运工派发历史全集回补单/);

  // UI 沙盒渲染校验：三路分拣徽标、一键升级按钮与 Watchlist 切换按钮
  const uiCode = fs
    .readFileSync(new URL('../ui/src/app.js', import.meta.url), 'utf8')
    .replace(/^import\s*\{[^}]*\}\s*from\s*['"][^'"]+['"];/, '');
  class MockApp {
    connect() {
      return new Promise(() => {});
    }
  }
  const ui = vm.runInNewContext(uiCode + '\n;({ state, renderFeedView, renderWatchlistView })', {
    App: MockApp,
    URL,
    document: { addEventListener() {}, getElementById() { return null; } },
  });
  ui.state.loading = false;
  ui.state.pollState = { bilibiliUpgradeCandidates: { '99112': { status: 'pending' } } };
  ui.state.config = {
    watchlist: [],
    github: { autoDiscoverMyIssues: true },
    collectors: {
      bilibili: {
        enabled: true,
        sources: [
          {
            id: 'bili-fav-1',
            kind: 'fav',
            targetId: '123456',
            canonicalUrl: 'https://www.bilibili.com/medialist/detail/ml123456',
            title: '默认收藏夹',
            autoPorter: true,
            triageMode: 'three_way',
          },
        ],
      },
      gmail: { enabled: true },
    },
  };
  ui.state.messages = [
    {
      id: 'm-up',
      kind: 'signal',
      role: 'pulse',
      source: 'bilibili',
      ts: '2026-12-28T08:00:00Z',
      title: '发现合集测试',
      body: '正文',
      url: 'https://www.bilibili.com/video/BV1McpTriage',
      meta: {
        triageRoute: 'series_upgrade',
        upgradeCandidate: { seasonId: '99112', epCount: 12 },
      },
    },
    {
      id: 'm-note',
      kind: 'signal',
      role: 'pulse',
      source: 'bilibili',
      ts: '2026-12-28T08:01:00Z',
      title: '仅留索引测试',
      body: '正文',
      meta: { triageRoute: 'note_only' },
    },
  ];
  ui.state.expandedIds.add('m-up');

  const feedHtml = ui.renderFeedView();
  assert.ok(feedHtml.includes('badge-series'));
  assert.ok(feedHtml.includes('合集提级 · 12期'));
  assert.ok(feedHtml.includes('data-upgrade-series="m-up"'));
  assert.ok(feedHtml.includes('升级合集追更'));
  assert.ok(feedHtml.includes('仅留索引'));

  const watchHtml = ui.renderWatchlistView();
  assert.ok(watchHtml.includes('data-bili-toggle-triage="bili-fav-1"'));
  assert.ok(watchHtml.includes('三路分拣：已开'));
});
