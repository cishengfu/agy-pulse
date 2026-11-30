import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { getActiveMemories } from '../../agy-memory/lib/store.mjs';
import { listNotes } from '../../agy-scratchpad/lib/store.mjs';
import { appendMessage, listMessages, saveConfig, saveSecrets } from '../lib/store.mjs';
import {
  buildTransferDraft,
  commitTransfer,
  listKnownWorkspaces,
  organizeTransferWithAi,
} from '../lib/transfer.mjs';

const serverPath = fileURLToPath(new URL('../scripts/mcp-server.mjs', import.meta.url));

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('1. 零 Token 模板草稿：单条带引用备忘与多条合并顺序、链接保留均正确', () => {
  const signal = {
    id: 'pls-sig-1',
    ts: '2026-11-30T10:00:00+08:00',
    kind: 'signal',
    source: 'github-release',
    title: 'openai/codex 发布 v0.12.0',
    url: 'https://github.com/openai/codex/releases/tag/v0.12.0',
    body: '新增轻量工具调用能力。',
    meta: { repo: 'openai/codex' },
  };
  const memo = {
    id: 'pls-memo-1',
    ts: '2026-11-30T11:00:00+08:00',
    kind: 'chat',
    role: 'user',
    source: 'user',
    replyToId: 'pls-sig-1',
    body: '记得周末测一下这个版本的工具参数。',
  };

  const single = buildTransferDraft([memo], { replyToMap: new Map([[signal.id, signal]]) });
  assert.equal(single.recommendedTarget, 'scratchpad');
  assert.equal(single.draftMode, 'template');
  assert.ok(single.title.includes('记得周末测一下'));
  assert.ok(single.body.includes('关联引用：openai/codex 发布 v0.12.0'));
  assert.ok(single.preservedUrls.includes(signal.url));

  const merged = buildTransferDraft([memo, signal]);
  assert.ok(merged.title.includes('等 2 条信使整理'));
  assert.ok(merged.body.indexOf('openai/codex 发布 v0.12.0') < merged.body.indexOf('记得周末测一下'));
  assert.ok(merged.tags.includes('Release'));
  assert.ok(merged.tags.includes('codex'));
});

test('2. 跨插件真实互读：写入哈基随笔、哈基秘书及双写互绑，协议/锁/字段 100% 兼容', (t) => {
  const pulseDir = mkTmp('pulse-v02-p-');
  const scratchDir = mkTmp('pulse-v02-s-');
  const memoryDir = mkTmp('pulse-v02-m-');
  t.after(() => {
    fs.rmSync(pulseDir, { recursive: true, force: true });
    fs.rmSync(scratchDir, { recursive: true, force: true });
    fs.rmSync(memoryDir, { recursive: true, force: true });
  });

  const sig = appendMessage(pulseDir, {
    kind: 'signal',
    source: 'github-issue',
    title: '【Issue 回复】demo/repo#7',
    url: 'https://github.com/demo/repo/issues/7',
    body: '维护者确认该问题已在主分支修复。',
    read: false,
  }).message;

  const bothRes = commitTransfer({
    dataDir: pulseDir,
    scratchpadDir: scratchDir,
    memoryDir,
    payload: {
      target: 'both',
      title: '跟进 demo/repo#7 主分支修复验证',
      summary: 'demo/repo#7 维护者确认主分支已修复，待升级复测',
      body: '来源：https://github.com/demo/repo/issues/7\n\n下一步：拉取最新主分支跑回归。',
      workspace: 'Gemini的插件',
      tags: ['哈基信使', 'Issue'],
      category: 'workflow',
      source: 'ai',
      sourceMessageIds: [sig.id],
      markSignalsRead: true,
    },
  });

  assert.equal(bothRes.ok, true);
  assert.equal(bothRes.target, 'both');
  assert.match(bothRes.memoryId, /^mem-\d{8}-[a-f0-9]{32}$/);
  assert.match(bothRes.noteId, /^note-\d{8}-[a-f0-9]{6}$/);

  // 不残留任何锁目录
  assert.equal(fs.existsSync(path.join(scratchDir, '.scratchpad.lock')), false);
  assert.equal(fs.existsSync(path.join(memoryDir, '.agy-memory.lock')), false);

  // 直接用 agy-scratchpad 原生读取
  const { notes } = listNotes(scratchDir);
  assert.equal(notes.length, 1);
  assert.equal(notes[0].id, bothRes.noteId);
  assert.equal(notes[0].linkedMemoryId, bothRes.memoryId);
  assert.equal(notes[0].workspace, 'Gemini的插件');
  assert.equal(notes[0].source, 'ai');
  assert.equal(notes[0].shadowPinned, false);

  // 直接用 agy-memory 原生读取
  const mems = getActiveMemories(memoryDir);
  assert.equal(mems.length, 1);
  assert.equal(mems[0].id, bothRes.memoryId);
  assert.equal(mems[0].category, 'workflow');
  assert.equal(mems[0].workspace, 'Gemini的插件');
  assert.equal(mems[0].summary, 'demo/repo#7 维护者确认主分支已修复，待升级复测');

  // 源情报已自动标为已读
  const after = listMessages(pulseDir);
  assert.equal(after.counts.unread, 0);
});

test('3. 凭据红线拦截与已知工作区发现（跳过 sidecar）', (t) => {
  const pulseDir = mkTmp('pulse-v02-sec-p-');
  const scratchDir = mkTmp('pulse-v02-sec-s-');
  const memoryDir = mkTmp('pulse-v02-sec-m-');
  const projectsDir = mkTmp('pulse-v02-proj-');
  t.after(() => {
    fs.rmSync(pulseDir, { recursive: true, force: true });
    fs.rmSync(scratchDir, { recursive: true, force: true });
    fs.rmSync(memoryDir, { recursive: true, force: true });
    fs.rmSync(projectsDir, { recursive: true, force: true });
  });

  saveSecrets(pulseDir, { apiKey: 'my-secret-pulse-token-999' });

  assert.throws(
    () =>
      commitTransfer({
        dataDir: pulseDir,
        scratchpadDir: scratchDir,
        memoryDir,
        payload: {
          target: 'scratchpad',
          title: '测试防泄露',
          body: '不小心粘贴了 my-secret-pulse-token-999 在正文里',
        },
      }),
    /已拦截写入以防泄露/
  );

  assert.throws(
    () =>
      commitTransfer({
        dataDir: pulseDir,
        scratchpadDir: scratchDir,
        memoryDir,
        payload: {
          target: 'memory',
          summary: 'ghp_1234567890abcdef123456',
          body: 'test',
        },
      }),
    /已拦截写入以防泄露/
  );

  fs.writeFileSync(path.join(projectsDir, 'a.json'), JSON.stringify({ name: '插件工作区' }), 'utf8');
  fs.writeFileSync(path.join(projectsDir, 'b.json'), JSON.stringify({ name: '内部面板', sidecar: true }), 'utf8');
  fs.writeFileSync(path.join(memoryDir, 'projects.md'), '# 项目\n\n## [老游戏优化]\n- **现状**：进行中\n', 'utf8');

  const workspaces = listKnownWorkspaces({ memoryDir, projectsDir });
  assert.deepEqual(workspaces, ['插件工作区', '老游戏优化'].sort((a, b) => a.localeCompare(b, 'zh-CN')));
});

test('4. AI 整理分流：未配 Key 优雅降级、成功解析 JSON 且自动补回遗漏链接、请求异常安全回退', async (t) => {
  const pulseDir = mkTmp('pulse-v02-ai-');
  t.after(() => fs.rmSync(pulseDir, { recursive: true, force: true }));

  const msg = {
    id: 'pls-ai-1',
    ts: '2026-11-30T12:00:00+08:00',
    kind: 'signal',
    source: 'github-release',
    title: 'owner/tool v2.0.0',
    url: 'https://github.com/owner/tool/releases/tag/v2.0.0',
    body: '修复 Windows Junction 目录读取兼容性。',
    meta: { repo: 'owner/tool' },
  };

  // 未配置 Key -> 平滑回退模板
  const noKeyRes = await organizeTransferWithAi({ dataDir: pulseDir, messages: [msg] });
  assert.equal(noKeyRes.aiAvailable, false);
  assert.equal(noKeyRes.draft.draftMode, 'fallback');
  assert.ok(noKeyRes.warning.includes('未配置直聊 API'));

  // 已配置 OpenAI 兼容协议 -> 剥离 ```json 围栏并补回缺失 URL
  saveConfig(pulseDir, { chat: { provider: 'openai', model: 'gpt-4o-mini' } });
  saveSecrets(pulseDir, { apiKey: 'sk-test-pulse-key-abcdef123456' });

  const okRes = await organizeTransferWithAi({
    dataDir: pulseDir,
    messages: [msg],
    knownWorkspaces: ['Gemini的插件'],
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content:
                  '```json\n' +
                  JSON.stringify({
                    recommendedTarget: 'both',
                    title: '评估 owner/tool v2.0.0 兼容改动',
                    summary: 'owner/tool v2.0.0 修复了 Windows Junction 兼容性',
                    category: 'lesson',
                    workspace: 'Gemini的插件',
                    tags: ['Windows', 'Junction'],
                    body: '建议参考其对 Windows Junction 的放行方案（已附带在正文）。',
                    reason: '既可沉淀兼容经验，又需要跟进排查自身插件。',
                  }) +
                  '\n```',
              },
            },
          ],
        })
      ),
  });

  assert.equal(okRes.aiAvailable, true);
  assert.equal(okRes.warning, '');
  assert.equal(okRes.draft.draftMode, 'ai');
  assert.equal(okRes.draft.recommendedTarget, 'both');
  assert.equal(okRes.draft.category, 'lesson');
  assert.equal(okRes.draft.workspace, 'Gemini的插件');
  assert.ok(okRes.draft.body.includes(msg.url), 'AI 遗漏原链接时应自动补回参考链接');

  // API 故障 -> 不抛错，安全回退草稿
  const errRes = await organizeTransferWithAi({
    dataDir: pulseDir,
    messages: [msg],
    fetchImpl: async () => new Response('boom', { status: 502 }),
  });
  assert.equal(errRes.aiAvailable, true);
  assert.equal(errRes.draft.draftMode, 'fallback');
  assert.ok(errRes.warning.includes('HTTP 502'));
});

test('5. MCP Server 端到端：短 key 投影下 prepare -> commit 闭环与跨插件落盘', (t) => {
  const pulseDir = mkTmp('pulse-v02-mcp-p-');
  const scratchDir = mkTmp('pulse-v02-mcp-s-');
  const memoryDir = mkTmp('pulse-v02-mcp-m-');
  t.after(() => {
    fs.rmSync(pulseDir, { recursive: true, force: true });
    fs.rmSync(scratchDir, { recursive: true, force: true });
    fs.rmSync(memoryDir, { recursive: true, force: true });
  });

  saveSecrets(pulseDir, { apiKey: 'e' });
  const rawId = 'pls-20261130-beef00';
  appendMessage(pulseDir, {
    id: rawId,
    kind: 'signal',
    source: 'github-release',
    title: 'demo/lib v1.2',
    body: '新增批量处理接口',
    url: 'https://github.com/demo/lib/releases/tag/v1.2',
    read: false,
  });

  function callMcp(name, args = {}) {
    const proc = spawnSync(process.execPath, [serverPath], {
      input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) + '\n',
      timeout: 8000,
      encoding: 'utf8',
      env: {
        ...process.env,
        NODE_OPTIONS: '',
        AGY_PULSE_HOME: pulseDir,
        AGY_SCRATCHPAD_HOME: scratchDir,
        AGY_MEMORY_HOME: memoryDir,
        AGY_PULSE_NO_STARTUP_POLL: '1',
      },
    });
    assert.ifError(proc.error);
    assert.equal(proc.status, 0, proc.stderr);
    const { result } = JSON.parse(proc.stdout);
    assert.ok(!result.isError, result.content?.[0]?.text);
    return result.structuredContent;
  }

  const snap = callMcp('pulse_ui_snapshot');
  const presentedId = snap.messages[0].id;
  assert.notEqual(presentedId, rawId);

  const prep = callMcp('pulse_ui_transfer_prepare', { messageIds: [presentedId], useAi: false });
  assert.equal(prep.draft.sourceMessageIds[0], presentedId);
  assert.ok(!JSON.stringify(prep).includes(rawId));

  const commit = callMcp('pulse_ui_transfer_commit', {
    target: 'scratchpad',
    title: prep.draft.title,
    body: prep.draft.body,
    workspace: '测试区',
    tags: ['哈基信使'],
    sourceMessageIds: prep.draft.sourceMessageIds,
    markSignalsRead: true,
  });

  assert.equal(commit.transferResult.ok, true);
  assert.equal(commit.counts.unread, 0);
  const { notes } = listNotes(scratchDir);
  assert.equal(notes.length, 1);
  assert.equal(notes[0].id, commit.transferResult.noteId);
});

test('6. 前端交互回归：多选整理状态与确认弹窗提交失败后保留用户输入草稿', async () => {
  const source = fs
    .readFileSync(new URL('../ui/src/app.js', import.meta.url), 'utf8')
    .replace(/^import\s*\{[^}]*\}\s*from '@modelcontextprotocol\/ext-apps';/, '');

  const calls = [];
  const toast = {};
  const elements = new Map([
    ['btn-tf-commit', { addEventListener(ev, fn) { if (ev === 'click') this.onClick = fn; } }],
    ['tf-title', { value: '我的手工调整标题', addEventListener() {} }],
    ['tf-summary', { value: '核心总结', addEventListener() {} }],
    ['tf-workspace', { value: 'Gemini的插件', addEventListener() {} }],
    ['tf-tags', { value: '哈基信使, 测试', addEventListener() {} }],
    ['tf-body', { value: '手工补充的正文内容', addEventListener() {} }],
    ['tf-mark-read', { checked: true, addEventListener() {} }],
    ['pulse-toast', toast],
  ]);

  let shouldFail = true;
  class MockApp {
    connect() { return new Promise(() => {}); }
    async callServerTool(call) {
      calls.push(call);
      if (shouldFail) throw new Error('transport-fail');
      return {
        structuredContent: {
          messages: [],
          counts: { total: 0, unread: 0, signals: 0, pinned: 0, archived: 0 },
          transferResult: { ok: true, target: 'both', noteId: 'note-1', memoryId: 'mem-1' },
        },
      };
    }
  }

  const document = {
    getElementById(id) {
      return elements.get(id) || null;
    },
    addEventListener() {},
    querySelectorAll() { return []; },
  };

  const panel = vm.runInNewContext(
    source + '\n;({ state, bindEvents, handleCommitTransfer })',
    {
      App: MockApp,
      document,
      setTimeout() { return 1; },
      clearTimeout() {},
    }
  );

  panel.state.transferModal = {
    target: 'both',
    title: '初始标题',
    summary: '',
    body: '',
    workspace: '',
    tagsText: '',
    category: 'note',
    source: 'user',
    sourceMessageIds: ['m1'],
    knownWorkspaces: [],
    markSignalsRead: true,
    loadingAi: false,
    committing: false,
  };

  // 第一次失败：保留弹窗和用户刚编辑的值，且解除 committing 锁
  await panel.handleCommitTransfer();
  assert.ok(panel.state.transferModal !== null);
  assert.equal(panel.state.transferModal.committing, false);
  assert.equal(panel.state.transferModal.title, '我的手工调整标题');
  assert.equal(panel.state.transferModal.body, '手工补充的正文内容');

  // 第二次成功：关闭弹窗并提示双写互绑结果
  shouldFail = false;
  await panel.handleCommitTransfer();
  assert.equal(panel.state.transferModal, null);
  assert.ok(toast.textContent.includes('mem-1 ↔ note-1'));
});
