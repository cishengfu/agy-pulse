import assert from 'node:assert/strict';
import test from 'node:test';
import { collectBilibiliSignals, createBiliDetailLookup } from '../lib/collectors/bilibili.mjs';

const bvid = 'BV1Abc123456';
const mid = '3707000697391372';
const fav = { id: 'fav-a', kind: 'fav', targetId: '100', triageMode: 'three_way', autoPorter: true };
const source = { id: 'season-a', kind: 'season', targetId: '101', mid };
const item = { bvid, ownerMid: mid };
const view = { bvid, owner: { mid, name: 'UP' }, title: '夜景', tid: 47 };
const season = { mid, title: '夜游记', id: 12, ep_count: 9 };
const group = { meta: { mid, season_id: 12, name: '合集·夜游记', total: 9 }, archives: [{ bvid }] };
const json = (data, code = 0, status = 200) =>
  Response.json({ code, data, message: 'Cookie: response-value' }, { status });

function runner(fetch, options = {}) {
  const calls = [];
  const delays = [];
  const lookup = createBiliDetailLookup({
    fetchImpl: (url, init) => {
      calls.push({ url: new URL(url), init });
      return fetch(calls.length, calls.at(-1).url);
    },
    sleepImpl: async ms => { delays.push(ms); },
    ...options,
  });
  return { lookup, calls, delays };
}

function scan(fetchImpl, overrides = {}) {
  return collectBilibiliSignals({
    state: { bilibiliSourceInit: { [fav.id]: '2026-12-29' } },
    config: { collectors: { bilibili: { sources: [fav] } } },
    fetchImpl, sleepImpl: async () => {},
    ...overrides,
  });
}

test('详情 L1 验明 BV 与 MID，单次成功即停止，首条也等待', async () => {
  const { lookup, calls, delays } = runner(() =>
    json({ View: { ...view, ugc_season: season, desc: '简介 SESSDATA=demo-only' } }));
  const { detail, errors } = await lookup(item);
  assert.deepEqual(errors, []);
  assert.equal(detail.ugcSeason.id, '12');
  assert.equal(detail.tid, 47);
  assert.doesNotMatch(JSON.stringify(detail), /demo-only/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url.pathname, '/x/web-interface/view/detail');
  assert.equal(calls[0].url.searchParams.get('bvid'), bvid);
  assert.ok(delays[0] >= 750 && delays[0] <= 950);
});

test('L2 HTTP 412 或业务 -412 只退避一次，成功仍留逐次脱敏错误', async () => {
  for (const status of [200, 412]) {
    const { lookup, calls, delays } = runner(n => {
      if (n === 1) return json({ View: { ...view, bvid: bvid.toLowerCase() } });
      if (n === 2) return json(null, -412, status);
      return json({ ...view, ugc_season: season });
    });
    const { detail, errors } = await lookup(item);
    assert.equal(detail.ugcSeason.title, season.title);
    assert.deepEqual(calls.map(c => c.url.pathname), [
      '/x/web-interface/view/detail', '/x/web-interface/view', '/x/web-interface/view',
    ]);
    assert.deepEqual(errors.map(e => e.stage), ['L1', 'L2']);
    assert.equal(errors[0].code, 'BILI_INVALID_VIEW');
    assert.equal(errors[1].apiCode, -412);
    assert.ok(delays[2] >= 2250 && delays[2] <= 2450);
  }
});

test('L3 官方合集与旧列表按同一 MID 共用一次预览，风控冷却只在本轮生效', async () => {
  const second = 'BV1XaY000001';
  const fetch = n => n < 4 ? json(null, -412, 412) : json({
    items_lists: {
      seasons_list: [group],
      series_list: [{
        meta: { mid, series_id: 12, name: '白日行', total: 6 },
        archives: [{ bvid }, { bvid: second }],
      }],
    },
  });
  const { lookup, calls, delays } = runner(fetch);
  const one = await lookup(item);
  const two = await lookup({ ...item, bvid: second });
  assert.deepEqual(one.detail.ugcSeason, { kind: 'season', mid, title: '夜游记', id: '12', ep_count: 9 });
  assert.deepEqual(two.detail.ugcSeason, { kind: 'series', mid, title: '白日行', id: '12', ep_count: 6 });
  assert.deepEqual(one.errors.map(e => e.status), [412, 412, 412]);
  assert.deepEqual(two.errors.map(e => e.code), ['BILI_COOLDOWN', 'BILI_COOLDOWN']);
  assert.equal(calls.length, 4);
  assert.equal(delays.length, 4);
  assert.equal(calls[3].url.pathname, '/x/polymer/web-space/seasons_series_list');
  assert.equal(calls[3].url.searchParams.get('mid'), mid);
  for (const { url, init } of calls) {
    assert.equal(url.origin, 'https://api.bilibili.com');
    assert.equal(init.method, 'GET');
    assert.equal(init.credentials, 'omit');
    assert.equal(init.redirect, 'manual');
    assert.doesNotMatch(JSON.stringify(init.headers), /cookie|authorization|buvid|response-value/i);
  }
  const nextPoll = runner(() => json({ View: { ...view, ugc_season: season } }));
  assert.equal((await nextPoll.lookup(item)).errors.length, 0);
});

test('两级详情不可用时，预览缺失、权属冲突、BV 大小写不合或多个同类归属均不能当单期成功', async () => {
  for (const groups of [
    [],
    [{ ...group, meta: { ...group.meta, mid: '777' } }],
    [{ ...group, archives: [{ bvid, owner: { mid: 123 } }] }],
    [{ ...group, archives: [{ bvid: 'BV1abc123456' }] }],
    [group, { ...group, meta: { ...group.meta, season_id: 14 } }],
  ]) {
    const { lookup } = runner(n => {
      if (n === 1) return json({ View: { ...view, owner: { mid: 1 } } });
      if (n === 2) return json({ ...view, ugc_season: { ...season, mid: 1 } });
      return json({ seasons_list: groups });
    });
    const { detail, errors } = await lookup(item);
    assert.equal(detail, null);
    assert.deepEqual(errors.map(e => e.code), ['BILI_INVALID_VIEW', 'BILI_INVALID_VIEW', 'BILI_PREVIEW_MISS']);
  }
});

test('有有效详情但没有官方合集时查旧列表，不把系列当同号季，L3 异常不抹掉已有详情', async () => {
  const legacy = { meta: { mid, series_id: 12, name: '夜景', total: 3 }, archives: [{ bvid }] };
  const result = await scan(url => {
    if (url.includes('resource/list')) return json({ medias: [{ bvid, title: '夜景', upper: view.owner }] });
    if (url.includes('/view/detail')) return json({ View: view });
    return json({ series_list: [legacy] });
  }, { state: { bilibiliSourceInit: { [fav.id]: '2026-12-29' },
    bilibiliUpgradeCandidates: { 12: { status: 'dismissed' } } } });
  const meta = result.signals[0].meta;
  assert.equal(meta.triageRoute, 'series_upgrade');
  assert.equal(meta.upgradePrompted, true);
  assert.equal(meta.upgradeCandidate.kind, 'series');
  assert.equal(result.statePatch.bilibiliUpgradeCandidates['series:' + mid + ':12'].status, 'pending');
  assert.equal(result.statePatch.bilibiliUpgradeCandidates[12].status, 'dismissed');
  const { lookup } = runner(n => n === 1 ? json({ View: view }) : json(null, -352));
  const { detail, errors } = await lookup(item);
  assert.equal(detail.tid, 47);
  assert.equal(detail.ugcSeason, null);
  assert.equal(errors[0].apiCode, -352);
});

test('缺少有效 MID 时不发空间请求，敏感错误及非标准响应不穿透', async () => {
  const { lookup, calls } = runner(n => {
    if (n === 1) throw Object.assign(new Error('SESSDATA=bad-msg'), { code: 'BILI_BAD_SECRET_123' });
    return new Response('token=bad-payload');
  });
  const result = await lookup({ bvid, ownerMid: 'bad-mid' });
  assert.equal(calls.length, 2);
  assert.equal(result.detail, null);
  assert.deepEqual(result.errors.map(e => e.code), ['BILI_NETWORK', 'BILI_PARSE_FAILED', 'BILI_NO_MID']);
  assert.doesNotMatch(JSON.stringify(result), /bad-|SECRET/);
});

test('拒绝凭据、异常端口与变更请求目标的跳转，流式大响应受到上限保护', async () => {
  for (const location of [
    'https://example.com/',
    'https://account:secret@api.bilibili.com/x/web-interface/view/detail?bvid=' + bvid,
    'https://api.bilibili.com:8080/x/web-interface/view/detail?bvid=' + bvid,
    '/x/web-interface/view/detail?bvid=BV1NotMyItem',
  ]) {
    const { lookup, calls } = runner(n => n === 1
      ? new Response(null, { status: 302, headers: { location } })
      : new Response('x'.repeat(1024 * 1024 + 1)));
    const { detail, errors } = await lookup({ bvid });
    assert.equal(detail, null);
    assert.equal(calls.length, 2);
    assert.deepEqual(errors.map(e => e.code), ['BILI_REDIRECT_BLOCKED', 'BILI_TOO_LARGE', 'BILI_NO_MID']);
    assert.doesNotMatch(JSON.stringify(errors), /secret|account/);
  }
});

test('三路收藏夹稳定前置，首条详情、源间与逆向回查均节流，原配置顺序不动', async () => {
  const sources = [source, { id: 'ordinary', kind: 'fav', targetId: '200' }, fav];
  const events = [];
  const result = await scan(url => {
    const query = new URL(url).searchParams;
    if (query.has('media_id')) {
      events.push(query.get('media_id'));
      return json({ medias: [{ bvid, title: '郊游', upper: view.owner }] });
    }
    if (url.includes('/view/detail')) {
      events.push('view');
      return json({ View: { ...view, ugc_season: season } });
    }
    events.push(query.get('sort_reverse'));
    if (query.get('sort_reverse') === 'false') return json(null, -352);
    return json({ page: { total: 24 }, archives: [{ bvid, pubdate: 123 }, { bvid: 'BV1Other0001', pubdate: 456 }] });
  }, {
    config: { collectors: { bilibili: { sources } } },
    sleepImpl: async ms => { events.push(ms >= 750 ? 'detail-wait' : 'source-wait'); },
  });
  assert.deepEqual(events, [
    '100', 'detail-wait', 'view', 'source-wait', 'true', 'source-wait', 'false', 'source-wait', '200',
  ]);
  assert.equal(sources[0].id, source.id);
  assert.equal(result.stats.checkedBilibiliSources, 3);
  assert.equal(result.signals.length, 1);
  assert.match(result.warnings[0], /反向回查.*-352/);
});

test('拒绝错源与含路径的 BV，保留 HTTP 和业务码，降级元数据不含上游秘密', async () => {
  const foreign = await scan(() => json({ info: { id: 99 }, medias: [{ bvid }] }));
  assert.equal(foreign.signals.length, 0);
  assert.match(foreign.warnings[0], /BILI_INVALID_LIST/);
  const blocked = await scan(() => json(null, -412, 412));
  assert.match(blocked.warnings[0], /HTTP 412.*-412/);
  const result = await scan(url => url.includes('resource/list') ? json({ medias: [
    { bvid: 'BV1/foreign/path' },
    { bvid, upper: { mid, name: 'Cookie: private-header' }, title: '游历 token=private-title',
      intro: '来自 SESSDATA=private-intro' },
  ] }) : json(null, -352));
  assert.equal(result.signals.length, 1);
  const meta = result.signals[0].meta;
  assert.equal(meta.triageDegraded, true);
  assert.equal(meta.autoPorter, true);
  assert.match(meta.triageTitle, /游历/);
  assert.match(meta.triageIntro, /来自/);
  assert.deepEqual(meta.detailErrors.map(e => e.apiCode), [-352, -352, -352]);
  assert.doesNotMatch(JSON.stringify(result), /private-|response-value|foreign/);
});

test('预算将尽时已发现的 BV 保底，不发新请求，未扫描的源保留水位', async t => {
  const start = 1_800_000_000_000;
  t.mock.method(Date, 'now', () => start);
  const calls = [];
  const result = await scan(url => {
    calls.push(url);
    return json({ medias: [{ bvid, title: '活动', upper: view.owner }] });
  }, {
    config: { collectors: { bilibili: { sources: [source, fav] } } },
    deadlineMs: start + 200, sleepImpl: async ms => { calls.push(ms); },
  });
  assert.equal(calls.length, 1);
  assert.equal(result.stats.checkedBilibiliSources, 1);
  assert.equal(result.statePatch.bilibiliSourceInit[source.id], undefined);
  assert.equal(result.signals[0].meta.triageDegraded, true);
  assert.ok(result.signals[0].meta.detailErrors.every(e => e.code === 'BILI_DEADLINE'));
  assert.match(result.warnings.at(-1), /BILI_DEADLINE/);
});

test('累计预算按实际耗时扣减，截止点中止正在进行的 HTTP 请求', async t => {
  let time = 1_800_000_000_000;
  const clock = t.mock.method(Date, 'now', () => time);
  const first = runner(() => {
    time += 60_000;
    return json({ View: { ...view, ugc_season: season } });
  });
  await first.lookup(item);
  const result = await first.lookup({ ...item, bvid: 'BV1Other0001' });
  assert.equal(first.calls.length, 1);
  assert.ok(result.errors.every(e => e.code === 'BILI_DEADLINE'));
  clock.mock.restore();

  let aborted = false;
  const late = await scan((_url, init) => new Promise((_, reject) => {
    init.signal.addEventListener('abort', () => {
      aborted = true;
      reject(init.signal.reason);
    });
  }), { deadlineMs: Date.now() + 100 });
  assert.ok(aborted);
  assert.match(late.warnings[0], /BILI_DEADLINE/);
});
