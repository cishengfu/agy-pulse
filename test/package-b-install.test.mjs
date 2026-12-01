import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const batch = fileURLToPath(new URL('../install.bat', import.meta.url));

for (const mode of ['node.exe', 'agy-node.cmd', '未找到运行时']) {
  test('Windows 安装入口保留目录参数与退出码 · ' + mode, { skip: process.platform !== 'win32' }, (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-install-argv-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const sourceDir = path.join(dir, '测试包 ! %PULSE_ARG_FIXTURE% & (源码)');
    const scriptDir = path.join(sourceDir, 'scripts');
    fs.mkdirSync(scriptDir, { recursive: true });
    const entry = path.join(sourceDir, 'install.bat');
    const script = path.join(scriptDir, 'install.mjs');
    const capture = path.join(dir, 'capture.json');
    fs.copyFileSync(batch, entry);
    fs.writeFileSync(script, [
      "import fs from 'node:fs';",
      "fs.writeFileSync(process.env.ARGV_CAPTURE, JSON.stringify({ argv: process.argv.slice(1), wrapper: process.env.ARGV_WRAPPER }));",
      "process.exitCode = Number(process.env.ARGV_EXIT);",
    ].join('\n'));

    const appData = path.join(dir, '模拟运行时 ! %PULSE_ARG_FIXTURE%');
    const isWrapper = mode === 'agy-node.cmd';
    const missing = mode === '未找到运行时';
    const code = isWrapper ? 37 : 0;
    if (isWrapper) {
      const shimDir = path.join(appData, 'Antigravity', 'bin');
      fs.mkdirSync(shimDir, { recursive: true });
      fs.writeFileSync(path.join(shimDir, mode),
        '@echo off\r\nsetlocal DisableDelayedExpansion\r\nset "ARGV_WRAPPER=yes"\r\n"%ARGV_NODE%" %*\r\nexit /b %ERRORLEVEL%\r\n');
    }

    const target = path.join(dir, '插件 ! %PULSE_ARG_FIXTURE% & (一)');
    const data = path.join(dir, '中文 数据 ! %PULSE_ARG_FIXTURE%') + path.sep;
    const sysDir = path.join(process.env.SystemRoot, 'System32');
    // 由调用端的环境变量提供字面路径，避免外层 cmd 预先展开路径内的百分号。
    const command = '""%ARGV_ENTRY%" --target "%ARGV_TARGET%" --no-pause --data-dir "%ARGV_DATA%""';
    const result = spawnSync(path.join(sysDir, 'cmd.exe'), ['/d', '/v:off', '/s', '/c', command], {
      cwd: dir, encoding: 'utf8', windowsVerbatimArguments: true, timeout: 10000,
      env: {
        SystemRoot: process.env.SystemRoot, ComSpec: path.join(sysDir, 'cmd.exe'),
        Path: missing ? sysDir : [sysDir, path.dirname(process.execPath)].join(path.delimiter),
        PATHEXT: '.COM;.EXE;.BAT;.CMD',
        TEMP: dir, TMP: dir, APPDATA: appData,
        ARGV_ENTRY: entry, ARGV_TARGET: target, ARGV_DATA: data, ARGV_CAPTURE: capture, ARGV_NODE: process.execPath,
        ARGV_EXIT: String(code), ARGV_WRAPPER: 'no', PULSE_ARG_FIXTURE: '一旦二次展开就会错',
      },
    });
    assert.ifError(result.error);
    if (missing) {
      assert.equal(result.status, 1, result.stdout + result.stderr);
      assert.match(result.stdout, /未检测到 Antigravity 内置 agy-node 或系统 Node\.js/);
      assert.equal(fs.existsSync(capture), false);
      return;
    }
    assert.equal(result.status, code, result.stdout + result.stderr);
    assert.deepEqual(JSON.parse(fs.readFileSync(capture, 'utf8')), {
      argv: [script, '--target', target, '--data-dir', data],
      wrapper: isWrapper ? 'yes' : 'no',
    });
    assert.match(result.stdout, isWrapper ? /安装未完成/ : /安装成功/);
  });
}
