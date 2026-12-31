import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';

import { collectBilibiliSignals, parseBilibiliSourceInput } from '../lib/collectors/bilibili.mjs';
import { MAX_AUTO_PORTER_PER_POLL, runPulsePoll } from '../lib/collectors/index.mjs';
import {
  addBilibiliSource,
  appendMessage,
  readConfig,
  saveConfig,
  saveSecrets,
  updateBilibiliSource,
} from '../lib/store.mjs';
import { sendMessageToPorter } from '../lib/transfer.mjs';

const SERVER_PATH = fileURLToPath(new URL('../scripts/mcp-server.mjs', import.meta.url));
const PORTER_BRIDGE_URL = pathToFileURL(
  fileURLToPath(new URL('../../agy-porter/lib/pulse-bridge.mjs', import.meta.url))
).href;

function makeSeriesResponse(archives, total = archives.length) {
  return new Response(
    JSON.stringify({
      code: 0,
      message: '0',
      data: {
        archives,
        page: { total, num: 1, size: 10 },
      },
    }),
    { status: 200 }
  );
}

test('1. parseBilibiliSourceInput 支持旧版视频列表 series 多种格式并拦截冲突/非法输入', () => {
  const s1 = parseBilibiliSourceInput('https://space.bilibili.com/946974/lists/2046621?type=series');
  assert.equal(s1?.kind, 'series');
  assert.equal(s1?.mid, '946974');
  assert.equal(s1?.targetId, '2046621');
  assert.equal(s1?.sourceKey, 'series:946974:2046621');

  const s2 = parseBilibiliSourceInput('https://space.bilibili.com/946974/channel/seriesdetail?sid=334455');
  assert.equal(s2?.kind, 'series');
  assert.equal(s2?.targetId, '334455');
  assert.equal(s2?.canonicalUrl, 'https://space.bilibili.com/946974/lists/334455?type=series');

  const s3 = parseBilibiliSourceInput('series:1001:2002');
  assert.equal(s3?.kind, 'series');
  assert.equal(s3?.mid, '1001');
  assert.equal(s3?.targetId, '2002');

  const s4 = parseBilibiliSourceInput('1001:2002', 'series');
  assert.equal(s4?.kind, 'series');

  assert.equal(parseBilibiliSourceInput('https://space.bilibili.com/1/lists/2?type=series', 'season'), null);
  assert.equal(parseBilibiliSourceInput('series:1:2', 'fav'), null);
  assert.equal(parseBilibiliSourceInput('https://evil.com/1/lists/2?type=series'), null);
});

test('2. B 站 series 采集零 Cookie 建基线追更 + autoPorter / porterTargetSubdir 安全持久化', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-v05-series-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  saveSecrets(dir, { apiKey: 'sk-testsecretkeyvalue9999' });
  saveConfig(dir, { github: { enabled: false } });

  assert.throws(
    () =>
      addBilibiliSource(dir, {
        target: 'series:946974:2046621',
        porterTargetSubdir: '../outside',
      }),
    /路径穿越/
  );
  assert.throws(
    () =>
      addBilibiliSource(dir, {
        target: 'series:946974:2046621',
        porterTargetSubdir: 'C:\\Windows',
      }),
    /相对路径/
  );
  assert.throws(
    () =>
      addBilibiliSource(dir, {
        target: 'series:946974:2046621',
        porterTargetSubdir: 'B站/sk-testsecretkeyvalue9999',
      }),
    /敏感凭据/
  );

  const added = addBilibiliSource(dir, {
    target: 'https://space.bilibili.com/946974/channel/seriesdetail?sid=2046621',
    title: '老列表测试',
    autoPorter: true,
    porterTargetSubdir: 'B站 - up主合集\\样片工作室/Series01',
  });
  assert.equal(added.item.kind, 'series');
  assert.equal(added.item.autoPorter, true);
  assert.equal(added.item.porterTargetSubdir, 'B站 - up主合集/样片工作室/Series01');

  const reloaded = readConfig(dir).collectors.bilibili.sources[0];
  assert.equal(reloaded.kind, 'series');
  assert.equal(reloaded.autoPorter, true);
  assert.equal(reloaded.porterTargetSubdir, 'B站 - up主合集/样片工作室/Series01');

  const updated = updateBilibiliSource(dir, added.item.id, { autoPorter: false });
  assert.equal(updated.item.autoPorter, false);

  let round = 1;
  const mockFetch = async (url, init = {}) => {
    assert.equal(Object.hasOwn(init.headers || {}, 'Cookie'), false);
    assert.match(url, /api\.bilibili\.com\/x\/series\/archives/);
    if (round === 1) {
      return makeSeriesResponse([
        { bvid: 'BV1SerOld001', title: '列表旧视频', duration: 300, pubdate: 1700000000, owner: { name: '老列表UP' } },
      ]);
    }
    return makeSeriesResponse([
      { bvid: 'BV1SerNew002', title: '列表新增视频', duration: 640, pubdate: 1733040000, owner: { name: '老列表UP' } },
      { bvid: 'BV1SerOld001', title: '列表旧视频', duration: 300, pubdate: 1700000000, owner: { name: '老列表UP' } },
    ]);
  };

  const r1 = await collectBilibiliSignals({
    config: readConfig(dir),
    state: {},
    fetchImpl: mockFetch,
    now: new Date('2026-12-16T08:00:00Z'),
  });
  assert.equal(r1.signals.length, 0);

  round = 2;
  const r2 = await collectBilibiliSignals({
    config: readConfig(dir),
    state: r1.statePatch,
    fetchImpl: mockFetch,
    now: new Date('2026-12-16T08:15:00Z'),
  });
  assert.equal(r2.signals.length, 1);
  assert.equal(r2.signals[0].meta.kind, 'series');
  assert.equal(r2.signals[0].meta.author, '老列表UP');
  assert.match(r2.signals[0].body, /来源：B站视频列表「老列表测试」/);
});

test('3. sendMessageToPorter 友好探测缺失、跨状态去重(inbox/jobs/adopted)、防 symlink 逃逸与 agy-porter 互读', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-v05-porter-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const pulseDir = path.join(tmp, 'pulse');
  const missingPorterDir = path.join(tmp, 'not-installed-porter');
  const porterDir = path.join(tmp, 'porter');

  const ins1 = appendMessage(pulseDir, {
    role: 'pulse',
    kind: 'signal',
    source: 'bilibili',
    dedupeKey: 'bili:test:BV184DQBWEFh',
    title: 'STN快报 第01期',
    body: '来源：B站合集｜说明 token=ghp_1234567890abcdefghijklmnop',
    url: 'https://www.bilibili.com/video/BV184DQBWEFh?token=secret_tok',
    meta: {
      sourceName: 'STN快报',
      author: 'STN工作室',
      bvid: 'BV184DQBWEFh',
      porterTargetSubdir: 'B站 - up主合集/STN工作室',
    },
  });

  // 未安装 agy-porter 时给出友好提示，且绝不静默创建目录
  assert.throws(
    () => sendMessageToPorter(pulseDir, ins1.message.id, { porterDir: missingPorterDir }),
    /未检测到哈基搬运工/
  );
  assert.equal(fs.existsSync(missingPorterDir), false);

  // 初始化搬运工数据目录并投递
  fs.mkdirSync(porterDir, { recursive: true });
  const r1 = sendMessageToPorter(pulseDir, ins1.message.id, { porterDir });
  assert.equal(r1.ok, true);
  assert.equal(r1.duplicate, false);
  assert.match(r1.id, /^req-\d+-[0-9a-f]{8}$/);
  assert.equal(r1.targetSubdir, 'B站 - up主合集/STN工作室');

  // inbox 去重
  const rDupInbox = sendMessageToPorter(pulseDir, ins1.message.id, { porterDir });
  assert.equal(rDupInbox.duplicate, true);
  assert.equal(rDupInbox.duplicateStatus, 'inbox_queued');

  // 搬运工查看有效派单后仍需等任务落盘才确认收件。
  const bridge = await import(PORTER_BRIDGE_URL);
  const drained = bridge.drainInboxRequests({ dataDir: porterDir });
  assert.equal(drained.length, 1);
  assert.equal(drained[0].payload.input, 'https://www.bilibili.com/video/BV184DQBWEFh');
  assert.equal(drained[0].payload.adapter, 'bilibili');
  assert.equal(drained[0].payload.targetSubdir, path.join('B站 - up主合集', 'STN工作室'));
  assert.equal(drained[0].payload.series, 'STN快报');
  assert.equal(drained[0].payload.creator, 'STN工作室');
  assert.equal(fs.existsSync(drained[0].filePath), true);

  // jobs.json 已存在时去重（cancelled 状态不阻断）
  fs.writeFileSync(
    path.join(porterDir, 'jobs.json'),
    JSON.stringify({
      schemaVersion: 1,
      items: [{ id: 'job-cancelled', status: 'cancelled', dedupeKey: 'bilibili:video:BV184DQBWEFh' }],
    }),
    'utf8'
  );
  drained[0].acknowledge();
  assert.equal(fs.existsSync(drained[0].filePath), false);
  const rAfterCancel = sendMessageToPorter(pulseDir, ins1.message.id, { porterDir });
  assert.equal(rAfterCancel.duplicate, false);
  const reissued = bridge.drainInboxRequests({ dataDir: porterDir });
  assert.equal(reissued.length, 1);
  assert.equal(reissued[0].payload.requestId, rAfterCancel.id);

  fs.writeFileSync(
    path.join(porterDir, 'jobs.json'),
    JSON.stringify({
      schemaVersion: 1,
      items: [{ id: 'job-active', status: 'pending', dedupeKey: 'bilibili:video:BV184DQBWEFh' }],
    }),
    'utf8'
  );
  reissued[0].acknowledge();
  assert.equal(fs.existsSync(reissued[0].filePath), false);
  const rDupJob = sendMessageToPorter(pulseDir, ins1.message.id, { porterDir });
  assert.equal(rDupJob.duplicate, true);
  assert.equal(rDupJob.duplicateStatus, 'pending');

  // adopted.json 存量认领去重
  fs.writeFileSync(path.join(porterDir, 'jobs.json'), JSON.stringify({ schemaVersion: 1, items: [] }), 'utf8');
  fs.writeFileSync(
    path.join(porterDir, 'adopted.json'),
    JSON.stringify({
      schemaVersion: 1,
      entries: { 'bilibili:video:BV184DQBWEFh': { dedupeKey: 'bilibili:video:BV184DQBWEFh', bvid: 'BV184DQBWEFh' } },
    }),
    'utf8'
  );
  const rDupAdopted = sendMessageToPorter(pulseDir, ins1.message.id, { porterDir });
  assert.equal(rDupAdopted.duplicate, true);
  assert.equal(rDupAdopted.duplicateStatus, 'adopted');

  // 子目录 inbox 若为符号链接必须拦截
  const badPorterDir = path.join(tmp, 'bad-porter');
  const evilTarget = path.join(tmp, 'evil');
  fs.mkdirSync(badPorterDir, { recursive: true });
  fs.mkdirSync(evilTarget, { recursive: true });
  try {
    fs.symlinkSync(evilTarget, path.join(badPorterDir, 'inbox'), process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(
      () => sendMessageToPorter(pulseDir, ins1.message.id, { porterDir: badPorterDir, force: true }),
      /inbox 目录异常|超出数据根目录/
    );
  } catch (err) {
    if (err?.code !== 'EPERM' && err?.code !== 'EACCES') throw err;
  }
});

test('4. runPulsePoll autoPorter 白名单自动入队、跳过存量、单轮上限与在途关闭防护', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-v05-autoporter-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const pulseDir = path.join(tmp, 'pulse');
  const porterDir = path.join(tmp, 'porter');

  saveConfig(pulseDir, {
    github: { enabled: false },
    collectors: { bilibili: { enabled: true, maxItemsPerSource: 20 } },
  });
  const s1 = addBilibiliSource(pulseDir, {
    target: 'series:1001:2002',
    title: '自动搬运列表',
    autoPorter: true,
    porterTargetSubdir: 'B站 - up主合集/测试UP',
  }).item;

  let round = 1;
  const mockFetch = async () => {
    if (round === 1) {
      return makeSeriesResponse([
        { bvid: 'BV1AutoOld01', title: '基线旧视频', duration: 100, pubdate: 1700000000 },
      ]);
    }
    if (round === 2) {
      return makeSeriesResponse([
        { bvid: 'BV1AutoAdopt', title: '已在本地存量视频', duration: 120, pubdate: 1700000100 },
        { bvid: 'BV1AutoNew02', title: '真正新增视频', duration: 220, pubdate: 1700000200 },
        { bvid: 'BV1AutoOld01', title: '基线旧视频', duration: 100, pubdate: 1700000000 },
      ]);
    }
    if (round === 3) {
      const items = [];
      for (let i = 1; i <= MAX_AUTO_PORTER_PER_POLL + 2; i++) {
        items.push({
          bvid: `BV1Cap00000${String(i).padStart(2, '0')}`,
          title: `上限测试${i}`,
          duration: 60,
          pubdate: 1700001000 + i,
        });
      }
      return makeSeriesResponse(items);
    }
    return makeSeriesResponse([
      { bvid: 'BV1Inflight0', title: '在途关闭视频', duration: 90, pubdate: 1700002000 },
    ]);
  };

  // 第 1 轮：建基线且搬运工未安装也不报错
  const r1 = await runPulsePoll(pulseDir, { fetchImpl: mockFetch, porterDir });
  assert.equal(r1.ok, true);
  assert.equal(fs.existsSync(porterDir), false);

  // 初始化搬运工目录并预置存量账本
  fs.mkdirSync(porterDir, { recursive: true });
  fs.writeFileSync(
    path.join(porterDir, 'adopted.json'),
    JSON.stringify({
      schemaVersion: 1,
      entries: { 'bilibili:video:BV1AutoAdopt': { dedupeKey: 'bilibili:video:BV1AutoAdopt' } },
    }),
    'utf8'
  );

  // 第 2 轮：仅投递真正新增的视频，存量视频跳过
  round = 2;
  const r2 = await runPulsePoll(pulseDir, { fetchImpl: mockFetch, porterDir });
  assert.equal(r2.ok, true);
  assert.equal(r2.stats.autoPorterQueued, 1);
  assert.equal(r2.stats.autoPorterDuplicates, 1);
  assert.match(r2.summary, /自动入队搬运工 1 条/);
  const inboxAfterR2 = fs.readdirSync(path.join(porterDir, 'inbox')).filter((f) => f.endsWith('.json'));
  assert.equal(inboxAfterR2.length, 1);
  const reqObj = JSON.parse(fs.readFileSync(path.join(porterDir, 'inbox', inboxAfterR2[0]), 'utf8'));
  assert.equal(reqObj.bvid, 'BV1AutoNew02');
  assert.equal(reqObj.targetSubdir, 'B站 - up主合集/测试UP');

  // 第 3 轮：验证单轮上限 10 条
  round = 3;
  const r3 = await runPulsePoll(pulseDir, { fetchImpl: mockFetch, porterDir });
  assert.equal(r3.stats.autoPorterQueued, MAX_AUTO_PORTER_PER_POLL);
  assert.ok(r3.warnings.some((w) => w.includes('超出单轮上限')));

  // 第 4 轮：请求在途时关闭 autoPorter，按最新保存配置不投递
  round = 4;
  const countBefore = fs.readdirSync(path.join(porterDir, 'inbox')).filter((f) => f.endsWith('.json')).length;
  const inflightFetch = async (url, init) => {
    const res = await mockFetch(url, init);
    updateBilibiliSource(pulseDir, s1.id, { autoPorter: false });
    return res;
  };
  const r4 = await runPulsePoll(pulseDir, { fetchImpl: inflightFetch, porterDir });
  assert.equal(r4.stats.autoPorterQueued, 0);
  const countAfter = fs.readdirSync(path.join(porterDir, 'inbox')).filter((f) => f.endsWith('.json')).length;
  assert.equal(countAfter, countBefore);
});

test('5. MCP Server 端到端验证 pulse_sources (series/autoPorter)、pulse_ui_send_porter（含短 Key）与 UI 渲染', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-v05-mcp-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const pulseDir = path.join(tmp, 'pulse');
  const porterDir = path.join(tmp, 'porter');
  fs.mkdirSync(porterDir, { recursive: true });
  saveConfig(pulseDir, { chat: { provider: 'openai', includeMemoryContext: false } });
  saveSecrets(pulseDir, { apiKey: 'e' }); // 1 字符短 Key 保护测试

  const biliMsg = appendMessage(pulseDir, {
    id: 'pls-20261216-beef01',
    role: 'pulse',
    kind: 'signal',
    source: 'bilibili',
    dedupeKey: 'bili:mcp:BV1McpSeries',
    title: '列表更新视频',
    body: '来源：B站视频列表「样片列表」',
    url: 'https://www.bilibili.com/video/BV1McpSeries',
    meta: { sourceName: '样片列表', bvid: 'BV1McpSeries', author: 'UP作者' },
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
            target: 'series:888999:112233',
            title: 'MCP列表测试',
            autoPorter: true,
            porterTargetSubdir: 'B站 - up主合集/UP作者',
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
  assert.equal(out1.length, 4);
  assert.match(out1[2].result.content[0].text, /视频列表/);
  assert.match(out1[2].result.content[0].text, /自动搬运:开启/);
  const snap = out1[3].result.structuredContent;
  assert.equal(snap.config.collectors.bilibili.sources[0].kind, 'series');
  const maskedMsgId = snap.messages[0].id;
  assert.notEqual(maskedMsgId, biliMsg.id);

  const callSend = spawnSync(process.execPath, [SERVER_PATH], {
    input:
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'pulse_ui_send_porter', arguments: { messageId: maskedMsgId } },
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
  assert.equal(callSend.status, 0, callSend.stderr);
  const sendParsed = JSON.parse(callSend.stdout);
  assert.ok(!sendParsed.result?.isError, sendParsed.result?.content?.[0]?.text || callSend.stdout);
  const sendPayload = sendParsed.result.structuredContent;
  assert.equal(sendPayload.porterResult.ok, true);
  assert.match(sendPayload.porterResult.bvid, /^BV1/);

  // UI 沙盒渲染校验：source==='porter' 样式、series 列表徽标与「交给搬运工」按钮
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
  ui.state.config = {
    watchlist: [],
    github: { autoDiscoverMyIssues: true },
    collectors: {
      bilibili: {
        enabled: true,
        sources: [
          {
            id: 'bili-s1',
            kind: 'series',
            targetId: '112233',
            canonicalUrl: 'https://space.bilibili.com/888999/lists/112233?type=series',
            title: '列表<XSS>',
            autoPorter: true,
            porterTargetSubdir: 'B站/合集',
          },
        ],
      },
      gmail: { enabled: true },
    },
  };
  ui.state.messages = [
    {
      id: 'm-bili',
      kind: 'signal',
      role: 'pulse',
      source: 'bilibili',
      ts: '2026-12-16T08:00:00Z',
      title: 'B站新视频',
      body: '正文',
      url: 'https://www.bilibili.com/video/BV1McpSeries',
      meta: { sourceName: '样片列表', bvid: 'BV1McpSeries' },
    },
    {
      id: 'm-porter',
      kind: 'signal',
      role: 'pulse',
      source: 'porter',
      ts: '2026-12-16T08:05:00Z',
      title: '哈基搬运工本批入库 1 项',
      body: '- ✅ 测试视频',
      meta: { brief: '已完成 1 项搬运入库' },
    },
  ];
  ui.state.expandedIds.add('m-bili');

  const feedHtml = ui.renderFeedView();
  assert.ok(feedHtml.includes('data-send-porter="m-bili"'));
  assert.ok(feedHtml.includes('交给搬运工'));
  assert.ok(feedHtml.includes('source-chip porter'));
  assert.ok(feedHtml.includes('搬运'));

  const watchHtml = ui.renderWatchlistView();
  assert.ok(watchHtml.includes('视频列表'));
  assert.ok(watchHtml.includes('自动搬运 · B站/合集'));
  assert.ok(watchHtml.includes('列表&lt;XSS&gt;'));
  assert.ok(!watchHtml.includes('列表<XSS>'));
});

test('6. B 站 season 合集默认携带 sort_reverse=true，并在原生倒序大合集下自动回查 sort_reverse=false', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-season-sort-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  saveConfig(dir, { github: { enabled: false } });
  const addedAsc = addBilibiliSource(dir, {
    target: 'https://space.bilibili.com/7349/lists/4800416?type=season',
    title: '正序大合集',
  });

  // 场景 A：正序大合集（total > maxItems，sort_reverse=true 返回最新在前，pubdate 递减）仅发 1 次请求
  const ascUrls = [];
  let ascRound = 1;
  const ascFetch = async (url) => {
    ascUrls.push(url);
    assert.match(url, /seasons_archives_list/);
    assert.match(url, /sort_reverse=true/);
    const archives =
      ascRound === 1
        ? [
            { bvid: 'BV1AscEp030', title: '第30期', duration: 600, pubdate: 1796568834 },
            { bvid: 'BV1AscEp029', title: '第29期', duration: 600, pubdate: 1795955162 },
          ]
        : [
            { bvid: 'BV1AscEp031', title: '第31期', duration: 600, pubdate: 1797157888 },
            { bvid: 'BV1AscEp030', title: '第30期', duration: 600, pubdate: 1796568834 },
          ];
    return new Response(
      JSON.stringify({
        code: 0,
        message: '0',
        data: {
          meta: { name: '正序大合集', ptime: ascRound === 1 ? 1796568834 : 1797157888, total: 82 },
          page: { page_num: 1, page_size: 10, total: 82 },
          archives,
        },
      }),
      { status: 200 }
    );
  };

  const a1 = await collectBilibiliSignals({
    config: readConfig(dir),
    state: {},
    fetchImpl: ascFetch,
    now: new Date('2026-12-23T12:00:00Z'),
  });
  assert.equal(a1.signals.length, 0);
  assert.equal(ascUrls.length, 1);

  ascRound = 2;
  const a2 = await collectBilibiliSignals({
    config: readConfig(dir),
    state: a1.statePatch,
    fetchImpl: ascFetch,
    now: new Date('2026-12-23T12:15:00Z'),
  });
  assert.equal(a2.signals.length, 1);
  assert.equal(a2.signals[0].meta.bvid, 'BV1AscEp031');
  assert.equal(ascUrls.length, 2);

  // 场景 B：原生倒序大合集（sort_reverse=true 反而返回从旧到新且早于 meta.ptime）自动回查 sort_reverse=false
  const revDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-season-rev-'));
  t.after(() => fs.rmSync(revDir, { recursive: true, force: true }));
  saveConfig(revDir, { github: { enabled: false } });
  addBilibiliSource(revDir, {
    target: 'https://space.bilibili.com/9999/lists/8888?type=season',
    title: '原生倒序合集',
  });

  const revUrls = [];
  let revRound = 1;
  const revFetch = async (url) => {
    revUrls.push(url);
    const u = new URL(url);
    const rev = u.searchParams.get('sort_reverse');
    const latestPtime = revRound === 1 ? 1796568834 : 1797157888;
    if (rev === 'true') {
      return new Response(
        JSON.stringify({
          code: 0,
          message: '0',
          data: {
            meta: { name: '原生倒序合集', ptime: latestPtime, total: 50 },
            page: { page_num: 1, page_size: 10, total: 50 },
            archives: [
              { bvid: 'BV1OldEp001', title: '第01期', duration: 300, pubdate: 1700000000 },
              { bvid: 'BV1OldEp002', title: '第02期', duration: 300, pubdate: 1700600000 },
            ],
          },
        }),
        { status: 200 }
      );
    }
    assert.equal(rev, 'false');
    const archives =
      revRound === 1
        ? [
            { bvid: 'BV1RevEp050', title: '最新50期', duration: 500, pubdate: 1796568834 },
            { bvid: 'BV1RevEp049', title: '第49期', duration: 500, pubdate: 1795955162 },
          ]
        : [
            { bvid: 'BV1RevEp051', title: '最新51期', duration: 500, pubdate: 1797157888 },
            { bvid: 'BV1RevEp050', title: '最新50期', duration: 500, pubdate: 1796568834 },
          ];
    return new Response(
      JSON.stringify({
        code: 0,
        message: '0',
        data: {
          meta: { name: '原生倒序合集', ptime: latestPtime, total: 51 },
          page: { page_num: 1, page_size: 10, total: 51 },
          archives,
        },
      }),
      { status: 200 }
    );
  };

  const b1 = await collectBilibiliSignals({
    config: readConfig(revDir),
    state: {},
    fetchImpl: revFetch,
    now: new Date('2026-12-23T12:00:00Z'),
  });
  assert.equal(b1.signals.length, 0);
  assert.equal(revUrls.length, 2);
  assert.match(revUrls[0], /sort_reverse=true/);
  assert.match(revUrls[1], /sort_reverse=false/);

  revRound = 2;
  const b2 = await collectBilibiliSignals({
    config: readConfig(revDir),
    state: b1.statePatch,
    fetchImpl: revFetch,
    now: new Date('2026-12-23T12:15:00Z'),
  });
  assert.equal(b2.signals.length, 1);
  assert.equal(b2.signals[0].meta.bvid, 'BV1RevEp051');
  assert.equal(revUrls.length, 4);

  // 场景 C：手动微调顺序的正序大合集（sort_reverse=true 最新页略非单调），回查 sort_reverse=false 仅返回更老视频时绝不误退回老期
  const reorderedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-season-reorder-'));
  t.after(() => fs.rmSync(reorderedDir, { recursive: true, force: true }));
  saveConfig(reorderedDir, { github: { enabled: false } });
  addBilibiliSource(reorderedDir, {
    target: 'https://space.bilibili.com/7777/lists/6666?type=season',
    title: '微调顺序大合集',
  });
  let reorderedRound = 1;
  const reorderedFetch = async (url) => {
    const rev = new URL(url).searchParams.get('sort_reverse');
    if (rev === 'true') {
      const archives =
        reorderedRound === 1
          ? [
              { bvid: 'BV1OrdEp079', title: '第79期(置顶微调)', duration: 400, pubdate: 1796000000 },
              { bvid: 'BV1OrdEp080', title: '第80期(最新)', duration: 400, pubdate: 1796568834 },
            ]
          : [
              { bvid: 'BV1OrdEp079', title: '第79期(置顶微调)', duration: 400, pubdate: 1796000000 },
              { bvid: 'BV1OrdEp081', title: '第81期(新更)', duration: 400, pubdate: 1797157888 },
            ];
      return new Response(
        JSON.stringify({
          code: 0,
          message: '0',
          data: {
            meta: { name: '微调顺序大合集', ptime: reorderedRound === 1 ? 1796568834 : 1797157888, total: 81 },
            page: { page_num: 1, page_size: 10, total: 81 },
            archives,
          },
        }),
        { status: 200 }
      );
    }
    return new Response(
      JSON.stringify({
        code: 0,
        message: '0',
        data: {
          meta: { name: '微调顺序大合集', ptime: 1797157888, total: 81 },
          page: { page_num: 1, page_size: 10, total: 81 },
          archives: [
            { bvid: 'BV1OldEp001', title: '第01期(老视频)', duration: 300, pubdate: 1700000000 },
            { bvid: 'BV1OldEp002', title: '第02期(老视频)', duration: 300, pubdate: 1700600000 },
          ],
        },
      }),
      { status: 200 }
    );
  };
  const c1 = await collectBilibiliSignals({
    config: readConfig(reorderedDir),
    state: {},
    fetchImpl: reorderedFetch,
    now: new Date('2026-12-23T12:00:00Z'),
  });
  assert.equal(c1.signals.length, 0);
  reorderedRound = 2;
  const c2 = await collectBilibiliSignals({
    config: readConfig(reorderedDir),
    state: c1.statePatch,
    fetchImpl: reorderedFetch,
    now: new Date('2026-12-23T12:15:00Z'),
  });
  assert.equal(c2.signals.length, 1);
  assert.equal(c2.signals[0].meta.bvid, 'BV1OrdEp081');

  assert.ok(addedAsc.item.id);
});
