import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import { collectGithubSignals } from '../lib/collectors/github.mjs';
import { runPulsePoll } from '../lib/collectors/index.mjs';
import { appendMessage, getMessageById, readState } from '../lib/store.mjs';

const now = new Date('2026-12-31T12:00:00Z');
const retry = '2026-12-31T12:15:00.000Z';
const stars = 'user/starred?per_page=100&page=1';
const login = { login: 'Reader' };
const normal = { user: login, [stars]: [] };
const starred = (full_name, hidden = false) => ({ full_name, private: hidden });
const release = (tag_name, published_at = '2026-12-30T12:00:00Z') => ({ tag_name, published_at });
const latest = (slug) => `repos/${slug}/releases/latest`;
const list = (slug) => `repos/${slug}/releases?per_page=10`;
const watch = (...repos) => repos.map((repo) => ({ repo }));
const issue = (slug, extra) => ({
  number: 7, title: 'Sample', state: 'open', comments: 0,
  repository_url: `https://api.github.com/repos/${slug}`, ...extra,
});
const failure = (status, extra) => Object.assign(new Error('diagnostic-marker'), { status, ...extra });

async function poll(responses, { github = {}, watchlist = [], state = {}, time = now } = {}) {
  const calls = [];
  const unexpected = [];
  const result = await collectGithubSignals({
    config: { github, watchlist }, state, now: time,
    ghExec: async (endpoint) => {
      calls.push(endpoint);
      const key = endpoint.startsWith('search/issues?') ? 'search' : endpoint;
      if (!Object.hasOwn(responses, key)) {
        unexpected.push(endpoint);
        throw new Error('Unexpected request');
      }
      const response = responses[key];
      if (response instanceof Error) throw response;
      return structuredClone(response);
    },
  });
  assert.deepEqual(unexpected, []);
  assert.ok(!JSON.stringify(result).includes('diagnostic-marker'));
  return { ...result, calls, sync: result.statePatch.githubSync };
}

test('总闸关闭零请求，登录无效不得使用旧账号、手填账号或旧清单继续请求', async () => {
  const state = { githubUser: 'old', githubSync: { login: 'old', starredBaseline: { 'org/a': 'v1' } } };
  const options = { state, watchlist: watch('org/a'), github: { username: 'preset', autoDiscoverMyIssues: true } };
  const off = await poll({}, { ...options, github: { ...options.github, enabled: false } });
  assert.deepEqual(off.calls, []);
  for (const user of [failure(401), { login: 'bad login' }, null]) {
    const res = await poll({ user }, options);
    assert.deepEqual(res.calls, ['user']);
    assert.equal(res.warnings.length, 1);
    assert.equal(res.sync.login, 'old');
    assert.equal(res.sync.starredBaseline['org/a'], 'v1');
    assert.equal(res.sync.retryAfter, null);
  }
});

test('每轮仅一次 GET user，切号重置平铺状态并保留手动项、历史已见键', async () => {
  const state = {
    initialized: true, githubUser: 'old', seenKeys: { previous: 'ok' },
    githubSync: {
      login: 'old', starredBaseline: { 'org/a': 'v0' }, remindedRepos: { 'org/b': 'muted' },
      nextCursor: 1, retryAfter: '2026-12-31T11:00:00Z',
    },
  };
  const before = structuredClone(state);
  const res = await poll({
    user: login, [stars]: [starred('Org/A')], search: { items: [] },
    [latest('Org/A')]: release('v1'), [latest('Org/B')]: release('first'),
  }, { state, watchlist: watch('Org/B'), github: { username: 'preset', autoDiscoverMyIssues: true } });
  assert.equal(res.calls[0], 'user');
  assert.equal(res.calls.filter((c) => c === 'user').length, 1);
  const query = res.calls.find((c) => c.startsWith('search/issues?')).split('?')[1];
  assert.equal(new URLSearchParams(query).get('q'), 'involves:Reader is:issue updated:>=2026-10-02');
  assert.equal(res.statePatch.githubUser, 'Reader');
  assert.deepEqual(res.sync, {
    login: 'Reader', starredBaseline: { 'org/a': 'v1' }, remindedRepos: {}, nextCursor: 0, retryAfter: null,
  });
  assert.deepEqual(res.statePatch.seenKeys, state.seenKeys);
  assert.deepEqual(res.signals.map((m) => m.meta.repo), ['Org/B']);
  assert.equal(res.signals[0].meta.starHint, true);
  assert.deepEqual(state, before);
});

test('同一 Issue 的他人评论与关闭独立去重，已推评论不吞关闭，重开后再次关闭可见', async () => {
  const close = '2026-12-30T01:02:03Z';
  const github = { autoDiscoverMyIssues: true };
  const closed = issue('Org/App', { comments: 2, state: 'closed', closed_at: close });
  const data = {
    ...normal, search: { items: [closed] },
    'repos/Org/App/issues/7/comments?per_page=30&page=1': [
      { id: 88, user: { login: 'helper' }, created_at: '2026-12-29T02:00:00Z' },
      { id: 89, user: { login: 'rEaDeR' }, created_at: '2026-12-29T03:00:00Z' },
    ],
    [latest('Org/App')]: release('old', '2026-01-01T00:00:00Z'),
  };
  const commentKey = 'gh:issue:org/app#7:comment:88';
  const closeKey = 'gh:issue:org/app#7:closed:' + close;
  const both = await poll(data, { github });
  assert.deepEqual(both.signals.map((m) => m.dedupeKey), [commentKey, closeKey]);
  assert.ok(both.signals.every((m) => m.meta.starHint && m.meta.repoUrl === 'https://github.com/Org/App'));
  const state = { seenKeys: { [commentKey]: close } };
  const onlyClosed = await poll(data, { github, state });
  assert.deepEqual(onlyClosed.signals.map((m) => m.dedupeKey), [closeKey]);
  state.seenKeys[closeKey] = close;
  assert.deepEqual((await poll(data, { github, state })).signals, []);
  closed.closed_at = '2026-12-31T10:00:00Z';
  assert.deepEqual((await poll(data, { github, state })).signals.map((m) => m.ts), [closed.closed_at]);
  closed.updated_at = '2026-12-31T11:00:00Z';
  for (const bad of [undefined, '', 'bad', '2026', '2026-13-45T00:00:00Z', '2026-02-30T00:00:00Z']) {
    closed.closed_at = bad;
    assert.deepEqual((await poll(data, { github, state })).signals, []);
  }
});

test('L1 按仓首次静默，404 才回退到十条中最新非草稿预发布，可靠无版记 null', async () => {
  const names = ['org/stable', 'org/beta', 'org/empty', 'org/draft', 'org/bad', 'org/denied'];
  const data = {
    user: login, [stars]: names.map((s) => starred(s)),
    [latest('org/stable')]: release('v1'),
    [latest('org/beta')]: failure(404),
    [list('org/beta')]: [
      { ...release('draft'), draft: true, prerelease: true },
      { ...release('beta1', '2026-01-01T00:00:00Z'), prerelease: true },
      { ...release('beta2'), prerelease: true },
    ],
    [latest('org/empty')]: failure(404), [list('org/empty')]: [],
    [latest('org/draft')]: { ...release('draft'), draft: true },
    [latest('org/bad')]: {}, [latest('org/denied')]: failure(403),
  };
  const first = await poll(data, { state: { initialized: true } });
  assert.deepEqual(first.sync.starredBaseline, { 'org/stable': 'v1', 'org/beta': 'beta2', 'org/empty': null });
  assert.equal(first.stats.checkedRepos, names.length);
  assert.deepEqual(first.signals, []);
  assert.equal(first.sync.retryAfter, null);
  data[latest('org/empty')] = release('v0');
  data[latest('org/denied')] = release('first');
  data[latest('org/stable')] = release('v2');
  const next = await poll(data, { state: first.statePatch });
  assert.deepEqual(next.signals.map((m) => m.baselineTag).sort(), ['v0', 'v2']);
  assert.ok(next.signals.every((m) => !m.meta.starHint));
  assert.deepEqual(next.sync.starredBaseline, { ...first.sync.starredBaseline, 'org/denied': 'first' });
  assert.deepEqual(next.statePatch.seenKeys, {});
});

test('三层按小写仓名合并，排除仅作用于 L1，L2 守 60 天边界，L3 保留开关、备注和私有仓', async () => {
  const data = {
    user: login,
    [stars]: [
      starred('ORG/Shared'), starred('org/linked'), starred('org/hidden', true),
      starred('org/private', true), starred('org/excluded'), starred('org/manual'),
    ],
    search: { items: [
      issue('org/SHARED'), issue('ORG/Linked'), issue('org/old'), issue('org/unknown'), issue('Reader/own'),
    ] },
    [latest('Org/Shared')]: release('v1'),
    [latest('ORG/Linked')]: release('v2', '2026-11-01T12:00:00Z'),
    [latest('org/old')]: release('v3', '2026-11-01T11:59:59Z'),
    [latest('org/unknown')]: { tag_name: 'v4' },
    [latest('org/private')]: release('v5', '2025-01-01T00:00:00Z'),
    [latest('org/manual')]: release('v6'),
  };
  const res = await poll(data, {
    github: { autoDiscoverMyIssues: true, excludeRepos: ['Org/Linked', 'org/EXCLUDED', 'ORG/manual'] },
    watchlist: [
      { repo: 'Org/Shared', note: 'manual-note' }, { repo: 'org/off', trackReleases: false },
      ...watch('org/shared', 'org/private', 'org/manual'),
    ],
  });
  assert.equal(res.stats.checkedRepos, 6);
  assert.equal(res.stats.checkedIssues, 4);
  assert.equal(res.calls.filter((c) => c.toLowerCase() === latest('org/shared')).length, 1);
  assert.deepEqual(res.signals.map((s) => s.meta.tag).sort(), ['v1', 'v2', 'v5', 'v6']);
  const shared = res.signals.find((s) => s.meta.tag === 'v1');
  assert.match(shared.body, /manual-note/);
  assert.equal(shared.baselineTag, 'v1');
  assert.ok(res.signals.every((s) => !s.meta.starHint));
  assert.deepEqual(res.sync.starredBaseline, {});
});

test('只在标星列表完整时给未提醒的外部仓候选，排除本人、已标星、已提醒及 muted', async () => {
  const repos = ['Reader/a', 'Org/B', 'org/c', 'org/d', 'org/e'];
  const data = { user: login, [stars]: [starred('ORG/b')] };
  for (const slug of repos) data[latest(slug)] = release('v1');
  const state = { githubSync: { login: 'reader', remindedRepos: { 'org/c': now.toISOString(), 'org/d': 'muted' } } };
  const res = await poll(data, { watchlist: watch(...repos), state });
  assert.equal(res.stats.starredComplete, true);
  assert.equal(res.signals.length, 5);
  assert.deepEqual(res.signals.filter((m) => m.meta.starHint).map((m) => m.meta.repoUrl), ['https://github.com/org/e']);
  assert.deepEqual(res.sync.remindedRepos, state.githubSync.remindedRepos);
  const off = await poll({ user: login, [latest('org/e')]: release('v1') }, {
    watchlist: watch('org/e'), github: { autoTrackStarred: false },
  });
  assert.equal(off.signals.length, 1);
  assert.equal(off.stats.starredComplete, false);
  assert.equal(off.signals[0].meta.starHint, undefined);
});

test('同仓旧评论不补提醒，新关闭和新版同轮入箱时只提醒一次', async (t) => {
  const parent = path.resolve(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(parent, 'pulse-gh-s3-'));
  t.after(() => {
    assert.equal(path.dirname(dir), parent);
    assert.ok(fs.lstatSync(dir).isDirectory());
    for (const name of ['config.json', 'state.json', 'messages.jsonl', 'unread-summary.json']) {
      const file = path.join(dir, name);
      if (fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) fs.unlinkSync(file);
    }
    const locks = path.join(dir, '.write-locks');
    if (fs.lstatSync(locks, { throwIfNoEntry: false })?.isDirectory()) fs.rmdirSync(locks);
    fs.rmdirSync(dir);
  });
  const existing = appendMessage(dir, {
    source: 'github-issue', dedupeKey: 'gh:issue:org/app#7:comment:12',
    title: 'Original', meta: { repo: 'Org/App' }, read: true,
  }).message;
  const closed_at = '2026-12-29T12:00:00Z';
  let id = 12;
  const ghExec = async (endpoint) => {
    if (endpoint === 'user') return login;
    if (endpoint === stars) return [];
    if (endpoint.startsWith('search/issues?')) return {
      items: [issue('Org/App', { comments: 1, state: 'closed', closed_at })],
    };
    if (endpoint === 'repos/Org/App/issues/7/comments?per_page=30&page=1') {
      return [{ id, created_at: '2026-12-28T12:00:00Z', user: { login: 'helper' } }];
    }
    if (endpoint === latest('Org/App')) return release('v1');
    throw new Error('Unexpected request');
  };
  const first = await runPulsePoll(dir, { now, ghExec });
  assert.equal(first.ok, true);
  assert.deepEqual(first.warnings, []);
  assert.equal(first.stats.discoveredSignals, 3);
  assert.equal(first.addedCount, 2);
  assert.equal(first.addedMessages[0].dedupeKey, 'gh:issue:org/app#7:closed:' + closed_at);
  assert.equal(first.addedMessages[0].meta.starHint, true);
  assert.equal(first.addedMessages[0].meta.repoUrl, 'https://github.com/Org/App');
  assert.equal(first.addedMessages[1].meta.starHint, undefined);
  assert.equal(first.addedMessages[1].meta.repoUrl, undefined);
  assert.deepEqual(getMessageById(dir, existing.id), existing);
  id++;
  const later = await runPulsePoll(dir, { now: new Date(now.getTime() + 60000), ghExec });
  assert.equal(later.addedCount, 1);
  assert.equal(later.addedMessages[0].meta.starHint, undefined);
  assert.deepEqual(readState(dir).githubSync.remindedRepos, { 'org/app': now.toISOString() });
});

test('标星页出错、截断、重复或缺行时不推断未标星，不据此清掉旧基线', async () => {
  const state = { githubSync: { login: 'Reader', starredBaseline: { 'org/other': 'keep' } } };
  const options = { state, watchlist: watch('org/manual'), github: { maxStarredRepos: 2 } };
  for (const page of [
    failure(500), null, [null], [starred('a/b'), starred('A/b')],
    [starred('a/b'), starred('a/c')], [starred('a/b'), starred('a/c'), starred('a/d')],
  ]) {
    const res = await poll({
      user: login, 'user/starred?per_page=2&page=1': page, [latest('org/manual')]: release('v1'),
      [latest('a/b')]: release('v1'), [latest('a/c')]: release('v1'),
    }, options);
    assert.equal(res.signals.length, 1);
    assert.equal(res.signals[0].meta.starHint, undefined);
    assert.equal(res.stats.starredComplete, false);
    assert.equal(res.sync.starredBaseline['org/other'], 'keep');
  }
});

test('第二页缺失压住提醒，补齐后才允许提醒，跨页私有仓也能识别已标星', async () => {
  const rows = Array.from({ length: 100 }, (_, i) => starred('org/hidden' + i, true));
  const data = {
    user: login, [stars]: rows, 'user/starred?per_page=100&page=2': failure(500),
    [latest('org/manual')]: release('v1'), [latest('org/missing')]: release('v2'),
  };
  const options = { watchlist: watch('org/manual', 'org/missing'), github: { maxStarredRepos: 120 } };
  const first = await poll(data, options);
  assert.equal(first.stats.starredComplete, false);
  assert.ok(first.signals.every((m) => !m.meta.starHint));
  data['user/starred?per_page=100&page=2'] = [starred('ORG/Manual', true)];
  const second = await poll(data, options);
  assert.equal(second.stats.starredComplete, true);
  assert.deepEqual(second.signals.filter((m) => m.meta.starHint).map((m) => m.meta.repo), ['org/missing']);
});

test('100 个公开标星仓按 40、40、20 轮转，每次 404 回退仍只占一个仓位', async () => {
  const names = Array.from({ length: 100 }, (_, i) => 'org/app' + i);
  const data = { user: login, [stars]: names.map((s) => starred(s)) };
  for (const slug of names) {
    data[latest(slug)] = failure(404);
    data[list(slug)] = [];
  }
  let state = {};
  const observed = [];
  for (const [count, nextCursor] of [[40, 40], [40, 80], [20, 0]]) {
    const res = await poll(data, { state });
    assert.equal(res.stats.starredComplete, false);
    assert.equal(res.stats.checkedRepos, count);
    assert.equal(res.calls.length, 2 + count * 2);
    assert.equal(res.sync.nextCursor, nextCursor);
    assert.deepEqual(res.signals, []);
    observed.push(...res.calls.filter((c) => c.endsWith('/latest')));
    state = res.statePatch;
  }
  assert.deepEqual(observed, names.map(latest));
  assert.equal(Object.keys(state.githubSync.starredBaseline).length, 100);
});

test('首轮截断的版本不写基线或已见，下一轮仍可投递', async () => {
  const names = Array.from({ length: 10 }, (_, i) => 'org/tool' + i);
  const data = { user: login, [stars]: names.map((s) => starred(s)) };
  const baseline = {};
  for (const slug of names) {
    data[latest(slug)] = release('v2');
    baseline[slug] = 'v1';
  }
  const state = { githubSync: { login: 'Reader', starredBaseline: baseline } };
  const res = await poll(data, { state });
  assert.equal(res.stats.discoveredSignals, 10);
  assert.equal(res.signals.length, 8);
  assert.deepEqual(res.statePatch.seenKeys, {});
  assert.deepEqual(res.sync.starredBaseline, baseline);
  const seenKeys = Object.fromEntries(res.signals.map((s) => [s.dedupeKey, now.toISOString()]));
  const next = await poll(data, { state: { ...res.statePatch, initialized: true, seenKeys } });
  assert.equal(next.signals.length, 2);
  assert.equal(new Set([...res.signals, ...next.signals].map((s) => s.dedupeKey)).size, 10);
});

test('429、限流 403 或超时即停，固定 15 分钟后从失败仓续扫，普通 403 不触发退避', async () => {
  const options = { watchlist: watch('org/a', 'org/b', 'org/c') };
  const data = { ...normal, [latest('org/a')]: release('v1'), [latest('org/b')]: failure(404) };
  for (const error of [
    failure(429), failure(403, { message: 'secondary rate limit' }),
    failure(403, { headers: { 'x-ratelimit-remaining': '0' } }), failure(null, { code: 'GH_TIMEOUT' }),
  ]) {
    const first = await poll({ ...data, [list('org/b')]: error }, options);
    assert.equal(first.sync.retryAfter, retry);
    assert.equal(first.sync.nextCursor, 1);
    assert.equal(first.stats.checkedRepos, 2);
    assert.deepEqual(first.signals.map((m) => m.meta.repo), ['org/a']);
    const state = first.statePatch;
    const waiting = await poll({}, { ...options, state, time: new Date('2026-12-31T12:14:59.999Z') });
    assert.deepEqual(waiting.calls, []);
    assert.equal(waiting.sync.retryAfter, retry);
    const after = await poll({
      ...normal, [latest('org/b')]: release('v2'), [latest('org/c')]: release('v3'),
    }, { ...options, state, time: new Date(retry) });
    assert.deepEqual(after.calls, ['user', stars, latest('org/b'), latest('org/c')]);
    assert.equal(after.sync.retryAfter, null);
    assert.equal(after.sync.nextCursor, 0);
  }
  const limitedAccess = await poll({ ...data, [list('org/b')]: failure(403), [latest('org/c')]: release('v3') }, options);
  assert.equal(limitedAccess.sync.retryAfter, null);
  assert.equal(limitedAccess.stats.checkedRepos, 3);
  assert.equal(limitedAccess.signals.length, 2);
});

test('登录、标星页、搜索、评论遇限流均停本轮，评论失败不吞已确认关闭', async () => {
  const options = { github: { autoDiscoverMyIssues: true } };
  const closed = issue('org/a', { comments: 1, state: 'closed', closed_at: '2026-12-30T00:00:00Z' });
  for (const [index, data] of [
    { user: failure(429) },
    { user: login, [stars]: failure(429) },
    { ...normal, search: failure(429) },
    { ...normal, search: { items: [closed] }, 'repos/org/a/issues/7/comments?per_page=30&page=1': failure(429) },
  ].entries()) {
    const res = await poll(data, options);
    assert.equal(res.calls.length, index + 1);
    assert.equal(res.sync.retryAfter, retry);
    assert.equal(res.stats.checkedRepos, 0);
    if (index === 3) assert.deepEqual(res.signals.map((m) => m.ts), [closed.closed_at]);
  }
});

test('实际 CLI 封装只构造 GET，能区分 429、限流 403、权限 403，不回显响应正文', async (t) => {
  const original = childProcess.execFile;
  const calls = [];
  let message;
  const stub = () => assert.fail('expected promisified gh mock');
  stub[promisify.custom] = async (program, args, options) => {
    calls.push({ program, args, shell: options.shell });
    throw Object.assign(new Error('diagnostic-marker'), { stderr: message, stdout: 'diagnostic-marker' });
  };
  childProcess.execFile = stub;
  syncBuiltinESMExports();
  t.after(() => {
    childProcess.execFile = original;
    syncBuiltinESMExports();
  });
  const { defaultGhExec } = await import('../lib/collectors/github.mjs?synthetic-rate-limit');
  for (const [detail, status, code] of [
    ['gh: Too Many Requests (HTTP 429)', 429, 'GH_RATE_LIMIT'],
    ['gh: API rate limit exceeded (HTTP 403)', 403, 'GH_RATE_LIMIT'],
    ['gh: Resource not accessible by token (HTTP 403)', 403, undefined],
    ['gh: Not Found (HTTP 404)', 404, undefined],
    ['{"status":"404","message":"Not Found"}', 404, undefined],
    ['gh: Not Found', undefined, undefined],
  ]) {
    message = detail;
    await assert.rejects(defaultGhExec(stars), (err) =>
      err.status === status && err.code === code && !err.message.includes('diagnostic-marker'));
  }
  assert.equal(calls.length, 6);
  for (const call of calls) assert.deepEqual(call, {
    program: 'gh', shell: false,
    args: ['api', '-X', 'GET', '-f', 'per_page=100', '-f', 'page=1', '--', 'user/starred'],
  });
});
