import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';

import { collectRssSignals, parseFeedXml } from '../lib/collectors/rss.mjs';
import { collectLocalSignals } from '../lib/collectors/local.mjs';
import { buildGmailSignal, ingestGmailSignals, parseGmailLink } from '../lib/collectors/gmail.mjs';
import { runPulsePoll } from '../lib/collectors/index.mjs';
import {
  addLocalReminder,
  addLocalRepo,
  addRssFeed,
  listMessages,
  normalizeLocalRepoPath,
  parseDueDate,
  parseRssFeedUrl,
  readConfig,
  readState,
  removeLocalReminder,
  removeLocalRepo,
  removeRssFeed,
  saveConfig,
  saveSecrets,
  saveState,
} from '../lib/store.mjs';

const SERVER_PATH = fileURLToPath(new URL('../scripts/mcp-server.mjs', import.meta.url));

test('1. 存储校验：RSS URL 防 SSRF、本地仓库路径安全规范化与公历日期合法性', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-v03-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  assert.equal(parseRssFeedUrl('https://example.com/feed.xml'), 'https://example.com/feed.xml');
  for (const bad of [
    'http://localhost:8080/rss',
    'http://127.0.0.1/rss',
    'http://169.254.169.254/latest/meta-data',
    'http://10.0.0.1/feed',
    'http://192.168.1.1/feed',
    'http://[::1]/feed',
    'http://user:pass@example.com/feed',
    'file:///etc/passwd',
    'javascript:alert(1)',
  ]) {
    assert.equal(parseRssFeedUrl(bad), null, `应拦截非法 RSS URL: ${bad}`);
  }

  assert.equal(normalizeLocalRepoPath('../relative'), null);
  assert.equal(normalizeLocalRepoPath('\\\\?\\C:\\repo'), null);
  assert.equal(normalizeLocalRepoPath('C:relative'), null);
  const validDir = path.join(dir, 'repo-a');
  assert.equal(normalizeLocalRepoPath(validDir), path.resolve(validDir));

  assert.equal(parseDueDate('2026-12-29'), '2026-12-29');
  assert.equal(parseDueDate('2026-02-31'), null);
  assert.equal(parseDueDate('2026-13-01'), null);

  // 旧配置显式关闭 gmail 时升级后必须保持 false
  saveConfig(dir, { collectors: { gmail: { enabled: false } } });
  assert.equal(readConfig(dir).collectors.gmail.enabled, false);

  const r1 = addRssFeed(dir, {
    url: 'https://example.com/rss.xml',
    title: '动画官网',
    keywords: ['汉化', '正式版'],
  });
  assert.equal(r1.added, true);
  assert.equal(readConfig(dir).collectors.rss.enabled, true);
  assert.equal(removeRssFeed(dir, r1.item.id).removed, true);

  const l1 = addLocalRepo(dir, { path: validDir, name: '演示仓库', dirtyAfterHours: 6 });
  assert.equal(l1.added, true);
  assert.equal(readConfig(dir).collectors.local.enabled, true);
  assert.equal(removeLocalRepo(dir, validDir).removed, true);

  const m1 = addLocalReminder(dir, { title: '复查 4 倍扣额', dueDate: '2026-12-29', workspace: 'Gemini的插件' });
  assert.equal(m1.added, true);
  assert.equal(removeLocalReminder(dir, m1.item.id).removed, true);
});

test('2. RSS 解析与安全采集：RSS 2.0/Atom/CDATA、关键词过滤、首次限 3 条、重定向 SSRF 拦截与 1 MiB 限流', async () => {
  const rssXml = `<?xml version="1.0" encoding="utf-8"?>
  <rss version="2.0"><channel><title><![CDATA[独立游戏速报 & 汉化]]></title>
    <item><title>v1.2 正式版发布</title><link>/posts/1</link><guid>g1</guid><description><![CDATA[<p>新增中文支持</p>]]></description><pubDate>2026-11-30T10:00:00Z</pubDate></item>
    <item><title>日常杂谈</title><link>javascript:alert(1)</link><guid>g2</guid><description>无关水文</description><pubDate>2026-11-30T09:00:00Z</pubDate></item>
    <item><title>汉化补丁 2</title><link>https://example.com/p2</link><guid>g3</guid><description>更新文本</description><pubDate>2026-11-30T08:00:00Z</pubDate></item>
    <item><title>汉化补丁 3</title><link>https://example.com/p3</link><guid>g4</guid><description>修复字体</description><pubDate>2026-11-30T07:00:00Z</pubDate></item>
    <item><title>汉化补丁 4</title><link>https://example.com/p4</link><guid>g5</guid><description>早期版本</description><pubDate>2026-11-30T06:00:00Z</pubDate></item>
  </channel></rss>`;

  const parsed = parseFeedXml(rssXml, 'https://example.com/feed.xml');
  assert.equal(parsed.feedTitle, '独立游戏速报 & 汉化');
  assert.equal(parsed.entries.length, 5);
  assert.equal(parsed.entries[0].link, 'https://example.com/posts/1');
  assert.equal(parsed.entries[1].link, 'https://example.com/feed.xml');

  const atomXml = `<feed xmlns="http://www.w3.org/2005/Atom"><title>Atom 博客</title>
    <entry><id>tag:a1</id><title>新框架发布</title><link rel="alternate" href="https://blog.example.org/a1" /><summary>支持零依赖</summary><updated>2026-11-30T11:00:00Z</updated></entry>
  </feed>`;
  const atomParsed = parseFeedXml(atomXml, 'https://blog.example.org/atom.xml');
  assert.equal(atomParsed.entries[0].title, '新框架发布');
  assert.equal(atomParsed.entries[0].link, 'https://blog.example.org/a1');

  const res = await collectRssSignals({
    config: {
      collectors: {
        rss: {
          enabled: true,
          maxItemsPerFeed: 5,
          feeds: [
            { id: 'f1', url: 'https://example.com/feed.xml', title: '速报', keywords: ['正式版', '汉化'], enabled: true },
            { id: 'f2', url: 'https://redirect.example.com/rss', title: '内网重定向', keywords: [], enabled: true },
            { id: 'f3', url: 'https://huge.example.com/rss', title: '超大源', keywords: [], enabled: true },
          ],
        },
      },
    },
    state: { seenKeys: {}, rssFeedInit: {} },
    fetchImpl: async (url) => {
      if (url === 'https://example.com/feed.xml') {
        return new Response(rssXml, { status: 200 });
      }
      if (url === 'https://redirect.example.com/rss') {
        return new Response('', { status: 302, headers: { location: 'http://127.0.0.1/secret' } });
      }
      if (url === 'https://huge.example.com/rss') {
        return new Response('x'.repeat(1024 * 1024 + 16), { status: 200 });
      }
      throw new Error('unexpected url');
    },
    now: new Date('2026-11-30T12:00:00Z'),
  });

  // 首次订阅最多推送 3 条命中关键词条目，且全部条目入 seenKeys
  assert.equal(res.signals.length, 3);
  assert.equal(res.stats.checkedFeeds, 3);
  assert.equal(Object.keys(res.statePatch.seenKeys).length, 5);
  assert.ok(res.signals.every((s) => s.source === 'rss' && !s.title.includes('日常杂谈')));
  assert.equal(res.warnings.length, 2);
  assert.ok(res.warnings[0].includes('安全策略拦截'));
  assert.ok(res.warnings[1].includes('1 MiB'));

  // 再次巡检同一批条目不再重复推送
  const second = await collectRssSignals({
    config: {
      collectors: {
        rss: {
          enabled: true,
          feeds: [{ id: 'f1', url: 'https://example.com/feed.xml', title: '速报', keywords: ['正式版', '汉化'], enabled: true }],
        },
      },
    },
    state: res.statePatch,
    fetchImpl: async () => new Response(rssXml, { status: 200 }),
    now: new Date('2026-11-30T13:00:00Z'),
  });
  assert.equal(second.signals.length, 0);
});

test('3. Local Git 与到期复查：未推送幂等、脏工作区超时阈值与变干净清零、复查日期触发', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-v03-local-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repoA = path.join(dir, 'repo-a');
  fs.mkdirSync(repoA, { recursive: true });

  let dirtyOutput = ' M README.md\n';
  let aheadOutput = '0\t2\n';
  const mockGit = async (_repo, args) => {
    const cmd = args.join(' ');
    if (cmd.startsWith('rev-parse --abbrev-ref')) return 'main\n';
    if (cmd.startsWith('rev-parse --short')) return 'abc1234\n';
    if (cmd.startsWith('status --porcelain')) return dirtyOutput;
    if (cmd.startsWith('rev-list')) {
      if (aheadOutput === 'NO_UPSTREAM') {
        const e = new Error('NO_UPSTREAM');
        e.code = 'NO_UPSTREAM';
        throw e;
      }
      return aheadOutput;
    }
    return '';
  };

  const cfg = {
    collectors: {
      local: {
        enabled: true,
        repos: [{ path: repoA, name: 'repo-a', dirtyAfterHours: 12, enabled: true }],
        reminders: [
          { id: 'rem-1', title: '复查到期事项', dueDate: '2026-11-30', workspace: 'demo', enabled: true },
          { id: 'rem-2', title: '未来事项', dueDate: '2026-12-29', workspace: 'demo', enabled: true },
        ],
      },
    },
  };

  // T0：首次发现未推送（ahead=2）+ 到期复查，但脏工作区刚出现 0 小时未满 12 小时阈值
  const t0 = new Date('2026-11-30T08:00:00');
  const r0 = await collectLocalSignals({ config: cfg, state: {}, gitExec: mockGit, now: t0 });
  assert.equal(r0.warnings.length, 0);
  assert.equal(r0.signals.length, 2);
  assert.ok(r0.signals.some((s) => s.source === 'local-git' && s.title.includes('未推送')));
  assert.ok(r0.signals.some((s) => s.source === 'local-reminder' && s.title.includes('复查到期事项')));

  // T1（13 小时后）：未推送同 HEAD 不重复、复查不重复，脏工作区超过 12 小时触发 1 次
  const t1 = new Date(t0.getTime() + 13 * 3600 * 1000);
  const r1 = await collectLocalSignals({ config: cfg, state: r0.statePatch, gitExec: mockGit, now: t1 });
  assert.equal(r1.signals.length, 1);
  assert.ok(r1.signals[0].title.includes('未提交提醒'));

  // T2：工作区变干净 + 无 upstream，不再报错且清除 localDirtySince 水位
  dirtyOutput = '';
  aheadOutput = 'NO_UPSTREAM';
  const r2 = await collectLocalSignals({ config: cfg, state: r1.statePatch, gitExec: mockGit, now: new Date(t1.getTime() + 3600 * 1000) });
  assert.equal(r2.warnings.length, 0);
  assert.equal(r2.signals.length, 0);
  const saved = saveState(dir, r2.statePatch);
  assert.deepEqual(saved.localDirtySince, {});
});

test('4. Gmail 受控入箱与 runPulsePoll 整合、MCP 脱敏及 UI 快照', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-v03-mcp-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  assert.equal(parseGmailLink('https://evil.example.com/phish'), '');
  assert.equal(parseGmailLink('https://mail.google.com/mail/u/0/#inbox/abc'), 'https://mail.google.com/mail/u/0/#inbox/abc');

  const sig = buildGmailSignal({
    subject: 'GitHub 安全授权变更',
    from: 'noreply@github.com',
    account: 'zhao@example.com',
    category: 'security',
    messageId: 'msg-901',
    url: 'https://evil.example.com/steal',
    summary: '新 OAuth 应用获得只读权限',
  });
  assert.equal(sig.source, 'gmail');
  assert.equal(sig.url, '');
  assert.equal(sig.meta.priorityRank, 1);

  const ingested = ingestGmailSignals(dir, [
    {
      subject: '月度账单通知',
      from: 'billing@example.com',
      messageId: 'bill-001',
      url: 'https://mail.google.com/mail/u/0/#inbox/bill001',
      category: 'billing',
    },
    {
      subject: '月度账单通知（重复）',
      from: 'billing@example.com',
      messageId: 'bill-001',
    },
  ]);
  assert.equal(ingested.insertedCount, 1);
  assert.equal(ingested.skippedCount, 1);

  // 关闭 gmail 开关后应拒绝投递
  saveConfig(dir, { collectors: { gmail: { enabled: false } } });
  assert.throws(() => ingestGmailSignals(dir, [{ subject: 'test' }]), /已关闭/);
  saveConfig(dir, { collectors: { gmail: { enabled: true } } });

  // 端到端 MCP 子进程验证 pulse_sources / pulse_ingest / pulse_ui_snapshot + 短密钥脱敏
  saveConfig(dir, { chat: { provider: 'openai', includeMemoryContext: false } });
  saveSecrets(dir, { apiKey: 'e' });

  const mockEnv = path.join(dir, 'noop.mjs');
  fs.writeFileSync(mockEnv, '');

  function callMcp(name, args = {}) {
    const proc = spawnSync(process.execPath, ['--import', pathToFileURL(mockEnv).href, SERVER_PATH], {
      input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) + '\n',
      timeout: 6000,
      encoding: 'utf8',
      env: { ...process.env, NODE_OPTIONS: '', AGY_PULSE_HOME: dir, AGY_PULSE_NO_STARTUP_POLL: '1' },
    });
    assert.ifError(proc.error);
    assert.equal(proc.status, 0, proc.stderr);
    return JSON.parse(proc.stdout).result;
  }

  const addRes = callMcp('pulse_sources', {
    action: 'add_rss',
    url: 'https://example.com/atom.xml',
    title: '技术博客',
    keywords: ['Gemini'],
  });
  assert.ok(!addRes.isError, addRes.content[0].text);

  const ingestRes = callMcp('pulse_ingest', {
    source: 'gmail',
    items: [
      {
        subject: '重要安全提醒',
        from: 'security@google.com',
        messageId: 'sec-e-1',
        category: 'security',
      },
    ],
  });
  assert.ok(!ingestRes.isError, ingestRes.content[0].text);
  assert.ok(ingestRes.content[0].text.includes('新增 1 条'));

  // 触发一次联合巡检（禁用 github/rss 仅测 summary 格式化与快照白名单放行）
  const repoLocal = path.join(dir, 'local-only');
  fs.mkdirSync(repoLocal, { recursive: true });
  saveConfig(dir, {
    github: { enabled: false },
    collectors: { rss: { enabled: false }, local: { enabled: true, repos: [], reminders: [{ id: 'r1', title: '复查清单', dueDate: '2026-01-01', enabled: true }] } },
  });
  const pollRes = await runPulsePoll(dir, { now: new Date('2026-11-30T10:00:00Z') });
  assert.equal(pollRes.ok, true);
  assert.equal(pollRes.addedCount, 1);

  const snapRes = callMcp('pulse_ui_snapshot');
  assert.ok(!snapRes.isError);
  const snap = snapRes.structuredContent;
  assert.equal(snap.state.lastPollSummary, pollRes.summary);
  assert.ok(listMessages(dir).messages.some((m) => m.source === 'local-reminder'));
});

test('5. UI 沙盒冒烟：渲染多源卡片与清单区块并正确转义文本', () => {
  const source = fs
    .readFileSync(new URL('../ui/src/app.js', import.meta.url), 'utf8')
    .replace(/^import\s*\{[^}]*\}\s*from '@modelcontextprotocol\/ext-apps';/, '');
  class MockApp {
    connect() {
      return new Promise(() => {});
    }
  }
  const ui = vm.runInNewContext(source + '\n;({ state, renderFeedView, renderWatchlistView })', {
    App: MockApp,
    URL,
    document: { addEventListener() {}, getElementById() { return null; } },
  });

  ui.state.loading = false;
  ui.state.config = {
    watchlist: [],
    github: { autoDiscoverMyIssues: true },
    collectors: {
      rss: { enabled: true, feeds: [{ id: 'rss-1', title: '动画<官网>', url: 'https://example.com/rss', keywords: ['PV'] }] },
      local: { enabled: true, repos: [{ path: 'C:\\repo', name: 'my-repo', dirtyAfterHours: 12 }], reminders: [{ id: 'rem-1', title: '到期<检查>', dueDate: '2026-12-29', workspace: 'ws' }] },
      gmail: { enabled: true },
    },
  };
  ui.state.messages = [
    { id: '1', kind: 'signal', role: 'pulse', source: 'rss', ts: '2026-11-30T10:00Z', title: '更新', body: '正文', meta: { feedTitle: '动画<官网>', brief: '新 PV' } },
    { id: '2', kind: 'signal', role: 'pulse', source: 'local-git', ts: '2026-11-30T10:01Z', title: '未推', body: '正文', meta: { repoName: 'my-repo', brief: '领先 1 个提交' } },
    { id: '3', kind: 'signal', role: 'pulse', source: 'local-reminder', ts: '2026-11-30T10:02Z', title: '复查', body: '正文', meta: { dueDate: '2026-12-29', brief: '到期了' } },
    { id: '4', kind: 'signal', role: 'pulse', source: 'gmail', ts: '2026-11-30T10:03Z', title: '安全提醒', body: '正文', meta: { from: 'sec@google.com', brief: '安全告警' } },
  ];

  const feedHtml = ui.renderFeedView();
  assert.ok(feedHtml.includes('RSS') && feedHtml.includes('Git') && feedHtml.includes('复查') && feedHtml.includes('邮件'));
  assert.ok(!feedHtml.includes('<官网>'));

  const watchHtml = ui.renderWatchlistView();
  assert.ok(watchHtml.includes('动画&lt;官网&gt;'));
  assert.ok(watchHtml.includes('到期&lt;检查&gt;'));
  assert.ok(watchHtml.includes('Gmail 重要邮件受控入箱'));
});
