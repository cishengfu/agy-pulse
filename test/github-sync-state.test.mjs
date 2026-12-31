import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runPulsePoll } from '../lib/collectors/index.mjs';
import { evaluatePreInvocationNotice, NOTIFY_STATE_FILENAME, pruneNotifyState } from '../lib/notifier.mjs';
import {
  appendMessage, ensureStore, listMessages, markAllRead, markMessagesRead, MAX_SEEN_KEYS,
  readConfig, readState, readUnreadSummary, saveConfig, saveState, updateMessage,
} from '../lib/store.mjs';

const now = new Date('2026-12-01T12:00:00Z');
const iso = now.toISOString();
const emptySync = { login: '', starredBaseline: {}, remindedRepos: {}, nextCursor: 0, retryAfter: null };

function fixture(t) {
  const parent = fs.realpathSync(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(parent, 'pulse-gh-sync-'));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync(dir)), parent);
    assert.ok(fs.lstatSync(dir).isDirectory());
    for (const name of ['messages.jsonl', 'state.json', 'config.json', NOTIFY_STATE_FILENAME, 'unread-summary.json']) {
      const file = path.join(dir, name);
      if (fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) fs.unlinkSync(file);
    }
    const locks = path.join(dir, '.write-locks');
    if (fs.lstatSync(locks, { throwIfNoEntry: false })?.isDirectory()) fs.rmdirSync(locks);
    fs.rmdirSync(dir);
  });
  ensureStore(dir);
  return dir;
}

// 只向真实采集器提供合成响应；意外端点即使被采集器转为警告也必须使测试失败。
async function poll(dir, {
  login = 'reader', stars = [], issues = [], comments = [], release = () => ({ tag_name: 'v1' }),
  at = now, calls = [],
} = {}) {
  const unexpected = [];
  const result = await runPulsePoll(dir, { now: at, ghExec: async (endpoint) => {
    calls.push(endpoint);
    if (endpoint === 'user') return { login };
    if (endpoint.startsWith('user/starred?')) {
      if (stars instanceof Error) throw stars;
      return stars.map((full_name) => ({ full_name, private: false }));
    }
    if (endpoint.startsWith('search/issues?')) return { items: issues };
    if (endpoint.includes('/comments?')) return comments;
    const latest = /^repos\/([^/]+\/[^/]+)\/releases\/latest$/.exec(endpoint);
    if (latest) return release(latest[1].toLowerCase());
    if (endpoint.endsWith('/releases?per_page=10')) return [];
    unexpected.push(endpoint);
    throw new Error('unknown endpoint');
  } });
  assert.deepEqual(unexpected, []);
  return result;
}

test('旧版字段往返；标星基线和提醒独立于通用 4000 键裁剪', (t) => {
  const dir = fixture(t);
  const legacy = {
    initialized: true, githubUser: 'old-reader', lastPollAt: iso, lastPollError: '', lastPollSummary: 'old',
    seenKeys: { 'rss:old': iso }, repoLatestRelease: { 'local/old': 'v1' },
    rssFeedInit: { old: iso }, localDirtySince: { changes: iso }, bilibiliSourceInit: { source: iso },
    bilibiliUpgradeCandidates: {}, legacyFlag: 'preserve',
  };
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(legacy));
  assert.deepEqual(readState(dir), { ...legacy, githubSync: emptySync });
  saveState(dir, { githubSync: { ...emptySync, login: 'reader' } });
  const { githubSync, ...rest } = readState(dir);
  assert.deepEqual(rest, legacy);
  const many = Object.fromEntries(Array.from({ length: MAX_SEEN_KEYS + 1 }, (_, i) => ['org/p' + i, iso]));
  saveState(dir, {
    githubSync: { ...githubSync, starredBaseline: { ...many, 'New/Empty': null }, remindedRepos: many },
    seenKeys: many,
  });
  saveState(dir, { lastPollSummary: 'updated' });
  const stored = readState(dir);
  assert.equal(Object.keys(stored.seenKeys).length, MAX_SEEN_KEYS);
  assert.deepEqual(stored.githubSync.remindedRepos, many);
  assert.deepEqual(stored.githubSync.starredBaseline, { ...many, 'new/empty': null });
});

test('坏 JSON 或损坏的水位拒绝巡检和写回，错误不含原文', async (t) => {
  const dir = fixture(t);
  const file = path.join(dir, 'state.json');
  const inputs = ['{"PRIVATE_MARKER":', 'null', '[]', '{"seenKeys":[]}', '{"initialized":"false"}', ...[
    null, [], { ...emptySync, nextCursor: -1 }, { ...emptySync, retryAfter: 'PRIVATE_MARKER' }, { ...emptySync, retryAfter: '0' },
    { ...emptySync, login: 'reader', starredBaseline: { 'org/demo': false } },
    { ...emptySync, login: 'reader', remindedRepos: { 'org/demo': {} } },
  ].map((githubSync) => JSON.stringify({ githubSync }))];
  let calls = 0;
  for (const input of inputs) {
    fs.writeFileSync(file, input);
    await assert.rejects(runPulsePoll(dir, { ghExec: async () => { calls++; } }), (err) => !err.message.includes('PRIVATE_MARKER'));
    assert.throws(() => saveState(dir, { initialized: true }), /state\.json/);
    assert.equal(fs.readFileSync(file, 'utf8'), input);
  }
  assert.equal(calls, 0);
  assert.equal(listMessages(dir).counts.total, 0);
});

test('等待响应期间损坏的状态也不能被覆盖或导致新卡入箱', async (t) => {
  const dir = fixture(t);
  const file = path.join(dir, 'state.json');
  saveConfig(dir, { watchlist: [{ repo: 'org/test' }] });
  const old = appendMessage(dir, { title: 'history' }).message;
  const result = await poll(dir, { release() {
    fs.writeFileSync(file, '{broken');
    return { tag_name: 'v1' };
  } });
  assert.equal(result.ok, false);
  const [snapshot] = watchlistRpc(dir, [null]);
  assert.match(snapshot.state.lastPollError, /state\.json/);
  assert.deepEqual(snapshot.messages, [old]);
  assert.equal(fs.readFileSync(file, 'utf8'), '{broken');
  assert.equal(listMessages(dir).counts.total, 1);
});

test('L1 首次静默可记 null，重合的手动仓和关联 Issue 仍出卡，关闭总闸零请求', async (t) => {
  const dir = fixture(t);
  const { github } = readConfig(dir);
  assert.equal(github.autoTrackStarred, true);
  assert.equal(github.maxStarredRepos, 100);
  assert.deepEqual(github.excludeRepos, []);
  saveConfig(dir, {
    github: { excludeRepos: ['DEMO/Excluded', 'demo/excluded'] },
    watchlist: [{ repo: 'demo/watch' }, { repo: 'demo/excluded', note: 'manual' }],
  });
  const stars = ['demo/first', 'demo/empty', 'DEMO/Watch', 'demo/linked', 'demo/excluded'];
  const issues = [{ number: 5, title: 'linked', state: 'open', repository_url: 'https://api.github.com/repos/demo/linked' }];
  const first = await poll(dir, { stars, issues, release(repo) {
    if (repo === 'demo/empty') throw Object.assign(new Error(), { status: 404 });
    return { tag_name: 'v1', published_at: iso };
  } });
  assert.equal(first.ok, true);
  assert.deepEqual(first.addedMessages.map((m) => m.meta.repo).sort(), ['demo/excluded', 'demo/linked', 'demo/watch']);
  assert.ok(first.addedMessages.every((m) => !m.meta.starHint && !Object.hasOwn(m, 'baselineTag')));
  assert.deepEqual(readState(dir).githubSync.starredBaseline, {
    'demo/first': 'v1', 'demo/empty': null, 'demo/watch': 'v1', 'demo/linked': 'v1',
  });
  const next = await poll(dir, { stars, issues });
  assert.deepEqual(next.addedMessages.map((m) => m.meta.repo), ['demo/empty']);
  assert.equal(readUnreadSummary(dir).unreadCount, 4);
  const saved = readState(dir).githubSync;
  saveConfig(dir, { github: { enabled: false } });
  const calls = [];
  assert.equal((await poll(dir, { login: 'other', calls })).addedCount, 0);
  assert.deepEqual(calls, []);
  assert.deepEqual(readState(dir).githubSync, saved);
});

test('首轮超限的两张卡不记已见、不抢占基线与提醒，下轮补入且再巡幂等', async (t) => {
  const dir = fixture(t);
  const repos = Array.from({ length: 10 }, (_, i) => 'owner/pkg' + i);
  saveConfig(dir, { watchlist: repos.map((repo) => ({ repo })) });
  const params = {
    stars: repos.slice(0, 9),
    release: (repo) => ({ tag_name: 'v1', published_at: new Date(now.getTime() - Number(repo.at(-1)) * 1000).toISOString() }),
  };
  const first = await poll(dir, params);
  assert.equal(first.stats.discoveredSignals, 10);
  assert.equal(first.addedCount, 8);
  const saved = readState(dir);
  assert.equal(Object.keys(saved.seenKeys).length, 8);
  assert.equal(Object.keys(saved.githubSync.starredBaseline).length, 8);
  assert.equal(saved.githubSync.starredBaseline['owner/pkg8'], undefined);
  assert.equal(saved.seenKeys['gh:release:owner/pkg8:v1'], undefined);
  assert.equal(saved.seenKeys['gh:release:owner/pkg9:v1'], undefined);
  assert.deepEqual(saved.githubSync.remindedRepos, {});
  const next = await poll(dir, params);
  assert.deepEqual(next.addedMessages.map((m) => m.meta.repo).sort(), repos.slice(8));
  assert.equal(readState(dir).githubSync.starredBaseline['owner/pkg8'], 'v1');
  assert.deepEqual(readState(dir).githubSync.remindedRepos, { 'owner/pkg9': iso });
  assert.equal((await poll(dir, params)).addedCount, 0);
  assert.equal(listMessages(dir).counts.unread, 10);
});

test('第二张卡写失败时首张提醒有效，失败卡的基线和已见键保留重试机会', async (t) => {
  const dir = fixture(t);
  saveConfig(dir, { watchlist: [{ repo: 'org/hint' }, { repo: 'org/tracked' }] });
  saveState(dir, { githubSync: { ...emptySync, login: 'reader', starredBaseline: { 'org/tracked': 'v1' } } });
  const params = {
    stars: ['org/tracked'],
    release: (repo) => ({ tag_name: 'v2', published_at: repo === 'org/hint' ? '2026-11-30T01:00:00Z' : iso }),
  };
  const rename = fs.renameSync;
  let writes = 0;
  const fail = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === path.join(dir, 'messages.jsonl') && ++writes === 2) throw new Error('PRIVATE_MARKER');
    return rename(from, to);
  });
  const result = await poll(dir, params);
  fail.mock.restore();
  assert.equal(result.ok, false);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_MARKER/);
  assert.equal(result.addedCount, 1);
  assert.equal(result.addedMessages[0].meta.starHint, true);
  const state = readState(dir);
  assert.equal(state.seenKeys['gh:release:org/tracked:v2'], undefined);
  assert.equal(state.githubSync.starredBaseline['org/tracked'], 'v1');
  assert.deepEqual(state.githubSync.remindedRepos, { 'org/hint': iso });
  assert.equal((await poll(dir, params)).addedCount, 1);
  assert.equal(readState(dir).githubSync.starredBaseline['org/tracked'], 'v2');
  assert.equal(listMessages(dir).counts.total, 2);
  assert.equal((await poll(dir, params)).addedCount, 0);
});

test('提醒卡自身入箱失败不记已见或已提醒，再巡可正常提示', async (t) => {
  const dir = fixture(t);
  saveConfig(dir, { watchlist: [{ repo: 'org/manual' }] });
  const rename = fs.renameSync;
  const fail = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === path.join(dir, 'messages.jsonl')) throw new Error('test write failure');
    return rename(from, to);
  });
  const failed = await poll(dir);
  fail.mock.restore();
  assert.equal(failed.ok, false);
  assert.equal(failed.addedCount, 0);
  assert.deepEqual(readState(dir).seenKeys, {});
  assert.deepEqual(readState(dir).githubSync.remindedRepos, {});
  assert.equal((await poll(dir)).addedMessages[0].meta.starHint, true);
  assert.deepEqual(readState(dir).githubSync.remindedRepos, { 'org/manual': iso });
});

test('已有同键卡收口去重但不补提醒；拉星失败也不推测未标星', async (t) => {
  const dir = fixture(t);
  saveConfig(dir, { watchlist: [{ repo: 'Org/Tool' }] });
  const prior = appendMessage(dir, {
    source: 'github-release', dedupeKey: 'gh:release:org/tool:v1', pinned: true, read: true,
    meta: { repo: 'Org/Tool', tag: 'v1' },
  }).message;
  assert.equal((await poll(dir)).addedCount, 0);
  assert.equal(readState(dir).seenKeys[prior.dedupeKey], iso);
  assert.deepEqual(readState(dir).githubSync.remindedRepos, {});
  assert.deepEqual(listMessages(dir).messages, [prior]);
  const partial = await poll(dir, { stars: new Error('PRIVATE_MARKER'), release: () => ({ tag_name: 'v2' }) });
  assert.equal(partial.stats.starredComplete, false);
  assert.equal(partial.addedCount, 1);
  assert.equal(partial.addedMessages[0].meta.starHint, undefined);
  assert.deepEqual(readState(dir).githubSync.remindedRepos, {});
  const later = await poll(dir, { release: () => ({ tag_name: 'v3' }) });
  assert.equal(later.addedMessages[0].meta.starHint, true);
  assert.deepEqual(readState(dir).githubSync.remindedRepos, { 'org/tool': iso });
});

test('换号重建本段，保留旧消息、手动清单和其他来源水位；仅大小写变化不重置', async (t) => {
  const dir = fixture(t);
  const config = saveConfig(dir, {
    github: { username: 'stale' },
    watchlist: [{ repo: 'Demo/Manual', note: 'keep' }, { repo: 'private/disabled', trackReleases: false }],
  });
  const old = appendMessage(dir, { title: 'historical', read: true }).message;
  saveState(dir, {
    githubUser: 'old', seenKeys: { 'rss:previous': iso },
    githubSync: {
      login: 'old', starredBaseline: { 'demo/star': 'old', 'demo/unused': 'v0' },
      remindedRepos: { 'demo/manual': iso, 'demo/unused': iso }, nextCursor: 1, retryAfter: '2026-11-30T10:00:00Z',
    },
  });
  const first = await poll(dir, { login: 'Next', stars: ['demo/star'] });
  assert.deepEqual(first.addedMessages.map((m) => m.meta.repo), ['Demo/Manual']);
  assert.equal(first.addedMessages[0].meta.starHint, true);
  const state = readState(dir);
  assert.equal(state.githubUser, 'Next');
  assert.deepEqual(state.githubSync, {
    ...emptySync, login: 'Next', starredBaseline: { 'demo/star': 'v1' }, remindedRepos: { 'demo/manual': iso },
  });
  assert.equal(state.seenKeys['rss:previous'], iso);
  assert.deepEqual(readConfig(dir).watchlist, config.watchlist);
  assert.equal(readConfig(dir).github.username, 'stale');
  assert.ok(listMessages(dir).messages.some((m) => m.id === old.id && m.read));
  const next = await poll(dir, { login: 'next', stars: ['demo/star'], release: () => ({ tag_name: 'v2' }) });
  assert.equal(next.addedCount, 2);
  assert.ok(next.addedMessages.every((m) => !m.meta.starHint));
});

test('两轮重叠只提醒一次，旧轮不回滚新版本或跨账号串账', async (t) => {
  const dir = fixture(t);
  saveConfig(dir, { watchlist: [{ repo: 'org/one' }] });
  let resolve;
  const delayed = new Promise((r) => { resolve = r; });
  const older = poll(dir, { release: () => delayed });
  const newer = await poll(dir, { at: new Date(now.getTime() + 1000), release: () => ({ tag_name: 'v2' }) });
  resolve({ tag_name: 'v1' });
  const late = await older;
  assert.equal(newer.addedMessages[0].meta.starHint, true);
  assert.equal(late.addedCount, 1);
  assert.equal(late.addedMessages[0].meta.starHint, undefined);
  assert.equal(readState(dir).githubSync.remindedRepos['org/one'], newer.polledAt);
  assert.equal(readState(dir).repoLatestRelease['org/one'], 'v2');
  await poll(dir, { login: 'other', at: new Date(now.getTime() + 2000), stars: ['org/one'] });
  const saved = readState(dir).githubSync;
  const stale = await poll(dir, { login: 'reader', release: () => ({ tag_name: 'v0' }) });
  assert.equal(stale.addedCount, 0);
  assert.deepEqual(readState(dir).githubSync, saved);
});

test('41 个仓库跨轮续扫，限流保留游标，15 分钟内零请求，到期补齐', async (t) => {
  const dir = fixture(t);
  const stars = Array.from({ length: 41 }, (_, i) => 'org/p' + i);
  const first = await poll(dir, { stars });
  assert.equal(first.stats.checkedRepos, 40);
  assert.equal(readState(dir).githubSync.nextCursor, 40);
  const stop = await poll(dir, { stars, release() { throw Object.assign(new Error(), { status: 429 }); } });
  assert.ok(stop.warnings.length);
  const saved = readState(dir).githubSync;
  assert.equal(saved.nextCursor, 40);
  assert.equal(saved.retryAfter, '2026-12-01T12:15:00.000Z');
  const [snap] = watchlistRpc(dir, [null]);
  assert.equal(snap.state.lastPollError, 'GitHub API 限流，15 分钟后重试。');
  assert.deepEqual(snap.state.githubSync, { login: 'reader', coveredRepos: 40, nextCursor: 40, retryAfter: saved.retryAfter });
  assert.deepEqual(snap.state.repoLatestRelease, {});
  const calls = [];
  await poll(dir, { stars, calls, at: new Date('2026-12-01T12:14:59Z') });
  assert.deepEqual(calls, []);
  await poll(dir, { stars, calls, at: new Date(saved.retryAfter) });
  assert.deepEqual(calls.filter((s) => s.startsWith('repos/')), ['repos/org/p40/releases/latest']);
  const sync = readState(dir).githubSync;
  assert.equal(sync.nextCursor, 0);
  assert.equal(sync.retryAfter, null);
  assert.equal(Object.keys(sync.starredBaseline).length, 41);
});

function watchlistRpc(dir, requests) {
  const env = { PATH: dir, AGY_PULSE_HOME: dir, AGY_PULSE_NO_STARTUP_POLL: '1' };
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'TMPDIR',
    'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'AGY_PROJECTS_DIR',
    'AGY_SHELL_SOURCE_ROOT', 'AGY_MEMORY_HOME', 'AGY_SCRATCHPAD_HOME', 'AGY_ENGINEER_HOME',
    'AGY_ENGINEER_DATA_DIR', 'AGY_PORTER_HOME', 'AGY_POCKET_HOME', 'AGY_CTX_GUARD_HOME']) {
    env[key] = path.join(dir, key);
  }
  const server = fileURLToPath(new URL('../scripts/mcp-server.mjs', import.meta.url));
  const input = requests.map((args, id) => JSON.stringify({
    jsonrpc: '2.0', id, method: 'tools/call',
    params: { name: args ? 'pulse_ui_watchlist' : 'pulse_ui_snapshot', arguments: args || {} },
  })).join('\n') + '\n';
  const child = spawnSync(process.execPath, [server], {
    env, input, cwd: dir, encoding: 'utf8', timeout: 12000, windowsHide: true,
  });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  const replies = child.stdout.trim().split('\n').map((s) => JSON.parse(s)).sort((a, b) => a.id - b.id);
  assert.equal(replies.length, requests.length);
  return replies.map(({ result }) => {
    assert.ok(!result.isError);
    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
    return result.structuredContent;
  });
}

test('同一虚构仓的评论、关闭、Release 入箱只提示一次，MCP 快照仅投影覆盖数，私有开关相互独立', async (t) => {
  const dir = fixture(t);
  saveConfig(dir, { watchlist: [{ repo: 'Other/Lib', note: 'keep' }] });
  const params = {
    stars: ['org/silent'],
    issues: [{ number: 7, title: 'Example', state: 'closed', closed_at: iso, comments: 1,
      repository_url: 'https://api.github.com/repos/other/lib' }],
    comments: [{ id: 42, user: { login: 'author' }, body: 'done' }],
  };
  const first = await poll(dir, params);
  assert.equal(first.stats.starredComplete, true);
  assert.equal(first.addedCount, 3);
  const hints = first.addedMessages.filter((m) => m.meta.starHint);
  assert.equal(hints.length, 1);
  assert.equal(hints[0].meta.repoUrl, 'https://github.com/Other/Lib');
  assert.deepEqual(readState(dir).githubSync.remindedRepos, { 'other/lib': iso });
  assert.equal((await poll(dir, params)).addedCount, 0);
  const next = await poll(dir, { ...params, comments: [{ id: 43, user: { login: 'author' }, body: 'followup' }] });
  assert.equal(next.addedCount, 1);
  assert.equal(next.addedMessages[0].meta.starHint, undefined);
  assert.equal(evaluatePreInvocationNotice(dir, { conversationId: 'first' }).newCount, 4);
  assert.equal(evaluatePreInvocationNotice(dir, { conversationId: 'second' }).emit, false);

  const [snap, starred, github, added, resumed] = watchlistRpc(dir, [
    null,
    { action: 'toggleStarred', autoTrackStarred: false, maxStarredRepos: 25, excludeRepos: ['ORG/Test', 'org/test'] },
    { action: 'toggleGithub', enabled: false, autoDiscoverMyIssues: false, myIssueLookbackDays: 30 },
    { action: 'add', repo: 'Other/Lib', trackReleases: false },
    { action: 'toggleGithub', enabled: true },
  ]);
  assert.equal(snap.counts.unread, 4);
  assert.deepEqual(snap.messages.filter((m) => m.meta.starHint), hints);
  assert.equal(snap.state.githubUser, 'reader');
  assert.deepEqual(snap.state.githubSync, { login: 'reader', coveredRepos: 1, nextCursor: 0, retryAfter: null });
  assert.equal(snap.state.seenKeys, undefined);
  assert.deepEqual(snap.state.repoLatestRelease, { 'other/lib': 'v1' });
  assert.equal(readState(dir).repoLatestRelease['org/silent'], 'v1');
  assert.equal(starred.config.github.enabled, true);
  assert.equal(starred.config.github.autoTrackStarred, false);
  assert.equal(github.config.github.enabled, false);
  assert.equal(github.config.github.myIssueLookbackDays, 30);
  assert.equal(added.config.watchlist[0].trackReleases, false);
  assert.equal(added.config.watchlist[0].note, 'keep');
  assert.deepEqual(resumed.config.github, {
    ...github.config.github, enabled: true, autoDiscoverMyIssues: false, autoTrackStarred: false,
    maxStarredRepos: 25, excludeRepos: ['org/test'],
  });
  assert.deepEqual(readConfig(dir).github, resumed.config.github);
});

test('超过 200 条未读跨窗去重，纯缩减静默，手动清理不吞新信，清零逐会话撤单', (t) => {
  const dir = fixture(t);
  const rows = Array.from({ length: 241 }, (_, i) => ({ id: 'msg-' + i, ts: iso, kind: 'signal', read: false }));
  fs.writeFileSync(path.join(dir, 'messages.jsonl'), rows.map((m) => JSON.stringify(m)).join('\n') + '\n');
  const notice = (conversationId) => evaluatePreInvocationNotice(dir, { conversationId });
  const ids = () => JSON.parse(fs.readFileSync(path.join(dir, NOTIFY_STATE_FILENAME), 'utf8')).globalNotifiedIds;
  assert.equal(notice('one').newCount, 241);
  assert.equal(ids().length, 241);
  assert.equal(notice('two').emit, false);
  markMessagesRead(dir, ['msg-0', 'msg-240']);
  assert.equal(notice('two').emit, false);
  assert.equal(ids().length, 239);
  assert.ok(!ids().includes('msg-0'));
  updateMessage(dir, 'msg-0', { read: false });
  markMessagesRead(dir, ['msg-5']);
  pruneNotifyState(dir);
  assert.equal(ids().length, 238);
  assert.equal(notice('two').newCount, 1);
  assert.equal(notice('one').emit, false);
  markAllRead(dir);
  for (const conversation of ['one', 'two']) {
    assert.match(notice(conversation).systemMessage, /状态撤单/);
    assert.equal(notice(conversation).emit, false);
  }
  assert.deepEqual(ids(), []);
});
