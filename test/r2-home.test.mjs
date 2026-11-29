import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const source = fileURLToPath(new URL('../', import.meta.url));

test('installed MCP and Hook resolve the same profile, including when the host injects the config as env', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-r2-home-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const plugin = path.join(dir, 'plugin');
  const cwd = path.join(dir, 'host-cwd');
  const home = path.join(dir, 'mock-home');
  for (const folder of [plugin, cwd, home]) fs.mkdirSync(folder);
  for (const part of ['lib', 'scripts']) {
    fs.cpSync(path.join(source, part), path.join(plugin, part), { recursive: true });
  }
  const config = path.join(plugin, 'mcp_config.json');
  function setHome(value) {
    fs.writeFileSync(config, JSON.stringify({ mcpServers: { 'agy-pulse': { env: { AGY_PULSE_HOME: value } } } }));
  }
  function run(args, override, input = '') {
    const proc = spawnSync(process.execPath, args, {
      cwd, input, encoding: 'utf8', timeout: 5000,
      env: { ...process.env, USERPROFILE: home, HOME: home, NODE_OPTIONS: '', PATH: cwd,
        AGY_PULSE_HOME: override, AGY_PULSE_NO_STARTUP_POLL: '1' },
    });
    assert.ifError(proc.error);
    return proc;
  }
  const storeUrl = pathToFileURL(path.join(plugin, 'lib', 'store.mjs')).href;
  const lookup = ['--input-type=module', '-e',
    `import { getDataDir } from ${JSON.stringify(storeUrl)}; console.log(getDataDir())`];
  // Standalone (uninstalled) CLI use still resolves an explicit relative override.
  assert.equal(run(lookup, 'profile-data').stdout.trim(), path.join(cwd, 'profile-data'));

  setHome('profile-data');
  const request = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'pulse_open', arguments: {} } };
  const mcp = run([path.join(plugin, 'scripts/mcp-server.mjs')], 'profile-data', JSON.stringify(request) + '\n');
  assert.equal(mcp.status, 0, mcp.stderr);
  assert.equal(JSON.parse(mcp.stdout).result.isError, true);
  const hook = run([path.join(plugin, 'scripts/hook-session-start.mjs')], '', '{}');
  assert.equal(hook.status, 0, hook.stderr);
  assert.deepEqual(JSON.parse(hook.stdout), {});
  assert.deepEqual(fs.readdirSync(cwd), []);
  assert.deepEqual(fs.readdirSync(home), []);

  if (process.platform === 'win32') {
    // This check only resolves strings. It does not open the data directory.
    for (const ambiguous of ['\\profile-data', '/profile-data', 'C:profile-data']) {
      setHome(ambiguous);
      for (const inherited of ['', ambiguous]) assert.notEqual(run(lookup, inherited).status, 0);
    }
  }
  setHome(null);
  assert.notEqual(run(lookup, '').status, 0);
  setHome(path.join(dir, 'custom-profile'));
  assert.equal(run(lookup, '').stdout.trim(), path.join(dir, 'custom-profile'));
  assert.equal(run(lookup, home).stdout.trim(), home);
});
