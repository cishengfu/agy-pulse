import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

test('清空密钥按钮在失败后保留保存状态，重试成功后才更新面板', async () => {
  const source = fs.readFileSync(new URL('../ui/src/app.js', import.meta.url), 'utf8')
    .replace(/^import\s*\{[^}]*\}\s*from '@modelcontextprotocol\/ext-apps';/, '');
  let click;
  let outcome = 'transport';
  const calls = [];
  const toast = {};
  class MockApp {
    connect() { return new Promise(() => {}); }
    async callServerTool(call) {
      calls.push(JSON.parse(JSON.stringify(call)));
      if (outcome === 'transport') throw new Error('private-transport-fixture');
      if (outcome === 'server') {
        return { isError: true, content: [{ type: 'text', text: '数据文件正忙，请稍后重试。' }] };
      }
      return { structuredContent: { config: { chat: { hasApiKey: false, apiKeyHint: '' } } } };
    }
  }
  const button = { addEventListener(event, fn) { if (event === 'click') click = fn; } };
  const document = {
    getElementById(id) {
      if (id === 'btn-clear-key') return button;
      if (id === 'pulse-toast') return toast;
      return null;
    },
    addEventListener() {},
    querySelectorAll() { return []; },
  };
  const panel = vm.runInNewContext(source + '\n;({ state, bindEvents, syncSettingsFormFromConfig })', {
    App: MockApp, document, setTimeout() { return 1; }, clearTimeout() {},
  });
  panel.syncSettingsFormFromConfig({ chat: { hasApiKey: true, apiKeyHint: '****5678' } });
  panel.bindEvents();
  await click();
  assert.equal(toast.textContent, '无法连接哈基信使服务，请重试。');
  assert.equal(panel.state.settingsForm.hasApiKey, true);
  outcome = 'server';
  await click();
  assert.equal(toast.textContent, '数据文件正忙，请稍后重试。');
  assert.equal(panel.state.settingsForm.hasApiKey, true);
  outcome = 'success';
  await click();
  assert.equal(toast.textContent, '已清空本机 API Key');
  assert.equal(panel.state.settingsForm.hasApiKey, false);
  assert.equal(panel.state.settingsForm.apiKeyHint, '');
  const expected = { name: 'pulse_ui_config', arguments: { clearApiKey: true } };
  assert.deepEqual(calls, [expected, expected, expected]);
});
