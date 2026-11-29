import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteFile, ensureStore } from '../lib/store.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * 解析命令行 --target 与 --data-dir 参数。
 * @param {string[]} argv
 */
function parseArgs(argv) {
  let targetDir = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'agy-pulse');
  let dataDir = path.join(os.homedir(), '.agy-pulse');

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--target' && argv[i + 1]) {
      targetDir = path.resolve(argv[++i]);
    } else if (arg === '--data-dir' && argv[i + 1]) {
      dataDir = path.resolve(argv[++i]);
    }
  }
  return { targetDir, dataDir };
}

function copyFileEnsure(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
}

function copyDirRecursive(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, dstPath);
    } else {
      copyFileEnsure(srcPath, dstPath);
    }
  }
}

/**
 * 生成 Windows/Unix 下均能稳定执行的 hook 命令。
 * 当 node 路径含空格时加上双引号，配合相对脚本路径避免 Windows cmd /c 剥离首尾双引号。
 * @param {string} execPath
 * @param {string} relativeScript
 * @returns {string}
 */
export function formatHookCommand(execPath, relativeScript) {
  const quotedNode = /\s/.test(execPath) ? `"${execPath}"` : execPath;
  return `${quotedNode} ${relativeScript}`;
}

/**
 * 将哈基信使安装到指定 Antigravity 插件目录，并幂等初始化独立数据目录。
 * @param {{ targetDir?: string, dataDir?: string }} [opts]
 */
export function installPlugin(opts = {}) {
  const targetDir = opts.targetDir || path.join(os.homedir(), '.gemini', 'config', 'plugins', 'agy-pulse');
  const dataDir = opts.dataDir || path.join(os.homedir(), '.agy-pulse');

  const uiHtmlPath = path.join(REPO_ROOT, 'ui', 'pulse.html');
  if (!fs.existsSync(uiHtmlPath)) {
    throw new Error(`未找到构建后的面板 HTML：${uiHtmlPath}（请先执行 npm run build:ui）`);
  }

  fs.mkdirSync(targetDir, { recursive: true });

  copyFileEnsure(path.join(REPO_ROOT, 'plugin.json'), path.join(targetDir, 'plugin.json'));
  copyFileEnsure(path.join(REPO_ROOT, 'README.md'), path.join(targetDir, 'README.md'));
  copyFileEnsure(path.join(REPO_ROOT, 'rules', 'AGENTS.md'), path.join(targetDir, 'rules', 'AGENTS.md'));
  copyDirRecursive(path.join(REPO_ROOT, 'lib'), path.join(targetDir, 'lib'));
  if (fs.existsSync(path.join(REPO_ROOT, 'assets'))) {
    copyDirRecursive(path.join(REPO_ROOT, 'assets'), path.join(targetDir, 'assets'));
  }
  copyFileEnsure(uiHtmlPath, path.join(targetDir, 'ui', 'pulse.html'));

  for (const scriptName of ['mcp-server.mjs', 'hook-session-start.mjs', 'poll-once.mjs']) {
    copyFileEnsure(
      path.join(REPO_ROOT, 'scripts', scriptName),
      path.join(targetDir, 'scripts', scriptName)
    );
  }

  const mcpServerPath = path.join(targetDir, 'scripts', 'mcp-server.mjs');
  const mcpConfig = {
    mcpServers: {
      'agy-pulse': {
        command: process.execPath,
        args: [mcpServerPath],
        env: {
          AGY_PULSE_HOME: dataDir,
        },
        tools: {
          pulse_open: { eager: true },
          pulse_inbox: { eager: true },
          pulse_poll: { eager: true },
          pulse_watchlist: { eager: true },
        },
      },
    },
  };
  atomicWriteFile(path.join(targetDir, 'mcp_config.json'), JSON.stringify(mcpConfig, null, 2) + '\n');

  const hooksConfig = {
    'agy-pulse': {
      SessionStart: [
        {
          type: 'command',
          command: formatHookCommand(process.execPath, 'scripts/hook-session-start.mjs'),
          timeout: 10,
        },
      ],
    },
  };
  atomicWriteFile(path.join(targetDir, 'hooks.json'), JSON.stringify(hooksConfig, null, 2) + '\n');

  ensureStore(dataDir);

  return { targetDir, dataDir, mcpServerPath };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { targetDir, dataDir } = parseArgs(process.argv.slice(2));
  const res = installPlugin({ targetDir, dataDir });
  console.log(`已安装 agy-pulse（哈基信使）到: ${res.targetDir}`);
  console.log(`哈基信使数据目录已就绪（未覆盖已有配置/密钥）: ${res.dataDir}`);
  console.log('可在 Antigravity 左侧栏「插件 -> 哈基信使」或右侧「+」菜单打开永久消息流面板。');
}
