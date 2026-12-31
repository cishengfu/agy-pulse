import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import vm from 'node:vm';

import { collectGithubSignals } from '../lib/collectors/github.mjs';
import { runPulsePoll } from '../lib/collectors/index.mjs';
import { listMessages, readState, saveConfig } from '../lib/store.mjs';

function githubWithReleases(release) {
  return async (endpoint) => {
    if (endpoint === 'user') return { login: 'reader' };
    if (endpoint.startsWith('user/starred?')) return [];
    if (endpoint.endsWith('/releases/latest')) return release;
    assert.fail('Unexpected request: ' + endpoint);
  };
}

test('gh runs a bounded GET with literal arguments and does not return subprocess diagnostics', async (t) => {
  const original = childProcess.execFile;
  const invocations = [];
  let failure;
  const fakeExecFile = () => assert.fail('Expected the promisified mock');
  fakeExecFile[promisify.custom] = async (program, args, options) => {
    invocations.push({ program, args, options });
    if (failure) throw failure;
    return { stdout: '{"login":"sample"}' };
  };
  childProcess.execFile = fakeExecFile;
  syncBuiltinESMExports();
  t.after(() => {
    childProcess.execFile = original;
    syncBuiltinESMExports();
  });
  const { defaultGhExec } = await import('../lib/collectors/github.mjs?mock-cli');
  assert.deepEqual(await defaultGhExec('search/issues?q=two%20words'), { login: 'sample' });
  assert.equal(invocations[0].program, 'gh');
  assert.deepEqual(invocations[0].args, ['api', '-X', 'GET', '-f', 'q=two words', '--', 'search/issues']);
  assert.equal(invocations[0].options.shell, false);
  assert.equal(invocations[0].options.timeout, 15_000);
  assert.equal(invocations[0].options.killSignal, 'SIGKILL');
  assert.equal(invocations[0].options.env.GH_PROMPT_DISABLED, '1');
  for (const invalid of ['-h', 'https://example.invalid/user']) await assert.rejects(defaultGhExec(invalid));
  assert.equal(invocations.length, 1);
  failure = Object.assign(new Error('local diagnostic marker'), { stderr: 'private diagnostic marker' });
  await assert.rejects(defaultGhExec('user'), (err) => !err.message.includes('marker'));
  failure.killed = true;
  await assert.rejects(defaultGhExec('user'), { code: 'GH_TIMEOUT' });
});

test('validated issue identifiers select the last comment page and links fall back to GitHub', async () => {
  const calls = [];
  const repository_url = 'https://api.github.com/repos/demo/project';
  const base = { title: 'A <sample> & notes', repository_url, state: 'open', comments: 31 };
  const result = await collectGithubSignals({
    config: { github: { username: 'reader', autoDiscoverMyIssues: true } },
    state: { initialized: true },
    now: new Date('2026-01-10T12:00:00Z'),
    ghExec: async (endpoint) => {
      calls.push(endpoint);
      if (endpoint === 'user') return { login: 'reader' };
      if (endpoint.startsWith('user/starred?')) return [];
      if (endpoint.startsWith('search/issues?')) return { items: [
        null, { ...base, number: 'wrong' },
        { ...base, number: 3, repository_url: 'https://example.invalid/repos/demo/project' },
        { ...base, number: 4, comments: 0.5, state: 'closed', closed_at: '2026-01-08T12:00:00Z', html_url: 'about:blank' },
        { ...base, number: 5 },
      ] };
      if (endpoint === 'repos/demo/project/issues/5/comments?per_page=30&page=2') {
        return [{ id: 100, user: { login: 'helper' }, html_url: 'about:blank', body: 'Thanks!' }];
      }
      if (endpoint === 'repos/demo/project/releases/latest') return {
        tag_name: 'v1.0', published_at: '2026-01-09T12:00:00Z', html_url: 'blob:https://github.com/example',
      };
      assert.fail('Unexpected request: ' + endpoint);
    },
  });
  assert.equal(result.warnings.length, 0);
  assert.equal(calls.length, 5);
  assert.equal(calls[0], 'user');
  assert.equal(result.stats.checkedIssues, 2);
  assert.deepEqual(result.signals.map((s) => s.url).sort(), [
    'https://github.com/demo/project/issues/4',
    'https://github.com/demo/project/issues/5#issuecomment-100',
    'https://github.com/demo/project/releases/tag/v1.0',
  ]);
});

test('a gh timeout stops repeated launches in this poll, and the following poll recovers', async () => {
  const config = { watchlist: [{ repo: 'demo/one' }, { repo: 'demo/two' }] };
  let calls = 0;
  const first = await collectGithubSignals({ config, state: {}, ghExec: async () => {
    calls++;
    throw Object.assign(new Error('private diagnostic marker'), { code: 'GH_TIMEOUT' });
  } });
  assert.equal(calls, 1);
  assert.ok(first.warnings.length > 0);
  assert.ok(!JSON.stringify(first).includes('private diagnostic marker'));
  const next = await collectGithubSignals({ config, state: {}, ghExec: githubWithReleases({ tag_name: 'v1' }) });
  assert.equal(next.signals.length, 2);
  assert.equal(next.warnings.length, 0);
});

test('a slower overlapping poll preserves both committed signals and the latest observation', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-poll-r1-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  saveConfig(dir, { github: { autoDiscoverMyIssues: false }, watchlist: [{ repo: 'demo/project' }] });
  let releaseOlder;
  const olderResponse = new Promise((resolve) => { releaseOlder = resolve; });
  const older = runPulsePoll(dir, { ghExec: githubWithReleases(olderResponse), now: new Date('2026-01-01T10:00Z') });
  const newer = await runPulsePoll(dir, { ghExec: githubWithReleases({ tag_name: 'v2' }), now: new Date('2026-01-01T10:01Z') });
  releaseOlder({ tag_name: 'v1' });
  assert.ok((await older).ok && newer.ok);
  const state = readState(dir);
  assert.deepEqual(Object.keys(state.seenKeys).sort(), ['gh:release:demo/project:v1', 'gh:release:demo/project:v2']);
  assert.equal(state.repoLatestRelease['demo/project'], 'v2');
  assert.equal(state.lastPollAt, newer.polledAt);
  assert.equal(listMessages(dir).counts.total, 2);
});

test('a failed message commit leaves the checkpoint retryable without duplicating previous entries', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-poll-commit-r1-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  saveConfig(dir, {
    github: { autoDiscoverMyIssues: false },
    watchlist: [{ repo: 'demo/one' }, { repo: 'demo/two' }],
  });
  const options = { ghExec: githubWithReleases({ tag_name: 'v1' }) };
  const rename = fs.renameSync;
  let writes = 0;
  const failOneWrite = t.mock.method(fs, 'renameSync', (src, dest) => {
    if (dest === path.join(dir, 'messages.jsonl') && ++writes === 2) throw new Error('private diagnostic marker');
    return rename(src, dest);
  });
  const first = await runPulsePoll(dir, options);
  failOneWrite.mock.restore();
  assert.equal(first.ok, false);
  assert.equal(first.addedCount, 1);
  assert.ok(!JSON.stringify(first).includes('private diagnostic marker'));
  assert.deepEqual(readState(dir).seenKeys, {});
  const retry = await runPulsePoll(dir, options);
  assert.equal(retry.ok, true);
  assert.equal(retry.addedCount, 1);
  assert.equal(listMessages(dir).counts.total, 2);
  assert.equal(Object.keys(readState(dir).seenKeys).length, 2);
});

test('panel escapes remote text and blocks non-web URLs in both open-link implementations, including old records', async () => {
  const calls = [];
  class MockApp {
    connect() { return new Promise(() => {}); }
    openLink({ url }) { calls.push(['host', url]); }
  }
  // Load the actual source. Stub its development-only SDK import and browser/host surfaces.
  const source = fs.readFileSync(new URL('../ui/src/app.js', import.meta.url), 'utf8')
    .replace(/^import\s*\{[^}]*\}\s*from\s*['"][^'"]+['"];/, '');
  const panel = vm.runInNewContext(source + '\n;({ state, renderFeedView, handleOpenUrl })', {
    App: MockApp, URL, document: { addEventListener() {}, getElementById() { return null; } },
    window: { open(url) { calls.push(['browser', url]); } },
  });
  const msg = {
    id: 'sample', source: 'github-issue', kind: 'signal', role: 'pulse',
    title: 'Release <label>', body: 'Hello <reader> & goodbye', meta: { brief: 'By <helper>' }, url: 'about:blank',
  };
  panel.state.messages = [msg];
  panel.state.loading = false;
  assert.match(panel.renderFeedView(), /By &lt;helper&gt;/);
  panel.state.expandedIds.add(msg.id);
  const expanded = panel.renderFeedView();
  assert.match(expanded, /Release &lt;label&gt;/);
  assert.match(expanded, /Hello &lt;reader&gt; &amp; goodbye/);
  assert.ok(!expanded.includes('data-open-url'));
  msg.url = 'https://github.com/demo/project';
  assert.ok(panel.renderFeedView().includes('data-open-url="' + msg.url + '"'));
  for (const host of [true, false]) {
    panel.state.canOpenLinks = host;
    for (const blocked of ['javascript:', 'about:blank', 'relative/path']) await panel.handleOpenUrl(blocked);
    await panel.handleOpenUrl(msg.url);
  }
  assert.deepEqual(calls, [['host', msg.url], ['browser', msg.url]]);
});
