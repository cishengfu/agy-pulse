import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { collectRssSignals } from '../lib/collectors/rss.mjs';
import { runPulsePoll } from '../lib/collectors/index.mjs';
import { parseGmailLink } from '../lib/collectors/gmail.mjs';
import {
  addLocalRepo,
  addRssFeed,
  appendMessage,
  listMessages,
  parseRssFeedUrl,
  readConfig,
  removeLocalRepo,
  removeRssFeed,
  saveConfig,
} from '../lib/store.mjs';

function temporaryStore(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-audit-collectors-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('RSS URL policy blocks local/private targets while preserving Fake-IP 198.18.0.0/15 and ordinary query params', async (t) => {
  for (const blockedUrl of [
    'http://127.0.0.1/feed',
    'https://169.254.1.1/feed',
    'https://10.0.0.1/feed',
    'https://[::1]/feed',
    'https://[fe90::1]/feed',
    'https://[fc00::1]/feed',
    'https://[::ffff:7f00:1]/feed',
    'https://localhost./feed',
    'https://user:pass@example.org/feed',
  ]) {
    assert.equal(parseRssFeedUrl(blockedUrl), null);
  }

  assert.equal(parseRssFeedUrl('https://198.18.0.1/feed'), 'https://198.18.0.1/feed');
  assert.equal(
    parseRssFeedUrl('https://example.org/feed?token=public&sig=123'),
    'https://example.org/feed?token=public&sig=123'
  );

  const dir = temporaryStore(t);
  saveConfig(dir, {
    collectors: { rss: { enabled: true, feeds: [{ id: 'legacy', url: 'https://127.0.0.1/feed' }] } },
  });
  assert.equal(readConfig(dir).collectors.rss.feeds[0].url, 'https://127.0.0.1/feed');
  assert.equal(removeRssFeed(dir, 'legacy').removed, true);

  const redirects = await collectRssSignals({
    config: {
      collectors: {
        rss: {
          feeds: [
            { url: 'https://direct.example/feed' },
            { url: 'https://redirect.example/feed' },
          ],
        },
      },
    },
    state: {},
    fetchImpl: async (url) => {
      if (url.startsWith('https://redirect.example/')) {
        return new Response('', {
          status: 302,
          headers: { location: 'https://127.0.0.1/feed' },
        });
      }
      return new Response('<rss><channel><item><title>样例</title><guid>1</guid></item></channel></rss>');
    },
  });
  assert.equal(redirects.signals.length, 1);
  assert.equal(redirects.warnings.length, 1);
  assert.match(redirects.warnings[0], /安全策略/);
});

test('Gmail card links use the exact HTTPS origin and preserve standard mailbox navigation', () => {
  assert.equal(parseGmailLink('https://mail.google.com:8443/mail/'), '');
  assert.equal(parseGmailLink('https://user:pass@mail.google.com/mail/'), '');
  assert.equal(parseGmailLink('https://mail.google.com:443/mail/u/0/#inbox'), 'https://mail.google.com/mail/u/0/#inbox');
  assert.equal(
    parseGmailLink('https://mail.google.com/mail/u/0/?tab=rm#inbox'),
    'https://mail.google.com/mail/u/0/?tab=rm#inbox'
  );
});

test('case-sensitive RSS paths retain distinct subscriptions and notes', (t) => {
  const dir = temporaryStore(t);
  const original = addRssFeed(dir, { url: 'https://example.org/News', note: '上游甲' });
  const other = addRssFeed(dir, { url: 'https://EXAMPLE.org/news', note: '上游乙' });
  assert.equal(other.added, true);
  assert.notEqual(original.item.id, other.item.id);
  assert.equal(removeRssFeed(dir, 'https://EXAMPLE.org/news').removed, true);
  assert.deepEqual(readConfig(dir).collectors.rss.feeds, [original.item]);
});

test('after the initial baseline, a later poll commits matching overflow entries once', async (t) => {
  const dir = temporaryStore(t);
  saveConfig(dir, { github: { enabled: false }, collectors: { rss: { maxItemsPerFeed: 2 } } });
  addRssFeed(dir, { url: 'https://example.org/feed' });
  let names = ['baseline'];
  const fetchImpl = async () => new Response('<rss><channel>' + names.map(name =>
    `<item><title>${name}</title><guid>${name}</guid></item>`).join('') + '</channel></rss>');
  assert.equal((await runPulsePoll(dir, { fetchImpl })).addedCount, 1);
  names = ['new-a', 'new-b', 'new-c', 'baseline'];
  assert.equal((await runPulsePoll(dir, { fetchImpl })).addedCount, 2);
  assert.equal((await runPulsePoll(dir, { fetchImpl })).addedCount, 1);
  assert.equal((await runPulsePoll(dir, { fetchImpl })).addedCount, 0);
  assert.equal(listMessages(dir).counts.total, 4);
});

test('unlinked RSS items retain separate identities across polls and retain the prior pinned card', async (t) => {
  const dir = temporaryStore(t);
  const url = 'https://example.org/stories';
  saveConfig(dir, { github: { enabled: false } });
  addRssFeed(dir, { url });
  const fetchImpl = async () => new Response('<rss><channel><title>Stories</title>' +
    '<item><title>甲</title></item><item><title>乙</title></item></channel></rss>');
  const previous = await collectRssSignals({ config: readConfig(dir), state: {}, fetchImpl });
  assert.equal(previous.signals.length, 2);
  const digest = createHash('sha256').update(url).digest('hex');
  const existing = appendMessage(dir, {
    ...previous.signals[0],
    pinned: true,
    dedupeKey: `rss:${digest.slice(0, 12)}:${digest.slice(0, 16)}`,
  }).message;
  assert.equal((await runPulsePoll(dir, { fetchImpl })).addedCount, 1);
  assert.equal((await runPulsePoll(dir, { fetchImpl, now: new Date('2030-01-01') })).addedCount, 0);
  const cards = listMessages(dir).messages;
  assert.equal(cards.length, 2);
  assert.equal(cards.find(m => m.id === existing.id)?.pinned, true);
});

test('ambiguous repository alias preserves both records; exact path removes one', (t) => {
  const dir = temporaryStore(t);
  const first = addLocalRepo(dir, { path: path.join(dir, 'first'), name: 'src' });
  const second = addLocalRepo(dir, { path: path.join(dir, 'second'), name: 'src' });
  assert.throws(() => removeLocalRepo(dir, 'src'), /完整仓库路径/);
  assert.deepEqual(readConfig(dir).collectors.local.repos, [first.item, second.item]);
  assert.equal(removeLocalRepo(dir, second.item.path).removed, true);
  assert.deepEqual(readConfig(dir).collectors.local.repos, [first.item]);
});

test('Git status is launched with optional writes and fsmonitor disabled, with no real process', async (t) => {
  const dir = temporaryStore(t);
  let invocation;
  const original = childProcess.execFile;
  childProcess.execFile = (cmd, args, options, callback) => {
    invocation = { cmd, args, options };
    callback(null, { stdout: ' M main.js\n' });
  };
  syncBuiltinESMExports();
  try {
    const { defaultGitExec } = await import('../lib/collectors/local.mjs?mocked-git');
    assert.equal(await defaultGitExec(dir, ['status', '--porcelain']), ' M main.js\n');
    assert.equal(invocation.cmd, 'git');
    assert.deepEqual(invocation.args, ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', dir, 'status', '--porcelain']);
    assert.equal(invocation.options.shell, false);
  } finally {
    childProcess.execFile = original;
    syncBuiltinESMExports();
  }
});
