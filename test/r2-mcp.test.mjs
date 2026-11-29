import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { appendMessage, listMessages, saveConfig, saveSecrets } from '../lib/store.mjs';

const server = fileURLToPath(new URL('../scripts/mcp-server.mjs', import.meta.url));

test('a short local key preserves MCP types, chat roles and actionable IDs without disclosing user text', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-r2-mcp-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  saveConfig(dir, { chat: { provider: 'openai', includeMemoryContext: false } });
  saveSecrets(dir, { apiKey: 'e' });
  const original = 'pls-20261129-beef00';
  appendMessage(dir, { id: original, title: '_e_', kind: 'signal', meta: { role: 'user' } });
  const mock = path.join(dir, 'offline.mjs');
  fs.writeFileSync(mock, `
    globalThis.fetch = async (_, init) => {
      const { messages } = JSON.parse(init.body);
      if (!messages.every(m => ['system', 'user', 'assistant'].includes(m.role))) throw Error('invalid role');
      if (!messages.some(m => m.content.includes('引用情报上下文'))) throw Error('missing reference');
      return new Response(JSON.stringify({choices: [{ message: { content: 'OK' } }]}));
    };
  `);
  function call(name, args = {}) {
    const proc = spawnSync(process.execPath, ['--import', pathToFileURL(mock).href, server], {
      input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) + '\n',
      timeout: 6000, encoding: 'utf8',
      env: { ...process.env, NODE_OPTIONS: '', PATH: dir, AGY_PULSE_HOME: dir, AGY_PULSE_NO_STARTUP_POLL: '1' },
    });
    assert.ifError(proc.error);
    assert.equal(proc.status, 0, proc.stderr);
    const { result } = JSON.parse(proc.stdout);
    assert.ok(!result.isError, result.content[0].text);
    assert.equal(result.content[0].type, 'text');
    return result;
  }
  const snap = call('pulse_ui_snapshot').structuredContent;
  assert.equal(snap.view, 'feed');
  assert.equal(snap.config.chat.provider, 'openai');
  const [row] = snap.messages;
  assert.equal(row.title, '_••••_');
  assert.notEqual(row.meta.role, 'user'); // Arbitrary metadata is still untrusted.
  assert.notEqual(row.id, original);
  const inbox = call('pulse_inbox').content[0].text;
  assert.ok(inbox.includes(row.id));
  assert.ok(!inbox.includes(original) && !inbox.includes('_e_'));
  call('pulse_inbox', { markReadIds: [row.id] });
  assert.equal(listMessages(dir).counts.unread, 0);
  const { chatResult } = call('pulse_ui_chat', { text: 'hi', replyToId: row.id }).structuredContent;
  assert.equal(chatResult.userMessage.role, 'user');
  assert.equal(chatResult.assistantMessage.body, 'OK');
  assert.equal(chatResult.userMessage.replyToId, row.id);
  // A legacy row can have any string ID, including a value shown for a different row.
  appendMessage(dir, { id: row.id, title: 'keep this row' });
  saveSecrets(dir, { apiKey: '' });
  call('pulse_ui_mark', { action: 'delete', id: row.id });
  const left = listMessages(dir).messages;
  assert.ok(!left.some(m => m.id === original));
  assert.ok(left.some(m => m.id === row.id && m.title === 'keep this row'));
});
