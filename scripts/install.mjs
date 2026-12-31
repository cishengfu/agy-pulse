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
export function parseArgs(argv) {
  let targetDir = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'agy-pulse');
  let dataDir;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!['--target', '--data-dir'].includes(arg) || !argv[i + 1]?.trim() || argv[i + 1].startsWith('--')) {
      throw new Error('安装参数无效，请使用 --target 路径 或 --data-dir 路径。');
    }
    const value = path.resolve(argv[++i]);
    if (arg === '--target') targetDir = value;
    else dataDir = value;
  }
  return { targetDir, dataDir };
}

function resolveDataDir(explicitDir, previousHome) {
  if (explicitDir) return path.resolve(explicitDir);
  if (previousHome === undefined) return path.join(os.homedir(), '.agy-pulse');
  const message = '已有 AGY_PULSE_HOME 无效，请检查 mcp_config.json 或显式指定 --data-dir。';
  if (
    typeof previousHome !== 'string' || previousHome !== previousHome.trim() ||
    /[\u0000-\u001f\u007f]/u.test(previousHome) || /^[\\/]{2}[?.][\\/]|^[\\/]\?\?[\\/]/.test(previousHome) ||
    previousHome.split(/[\\/]/).includes('..') || !path.isAbsolute(previousHome) ||
    (process.platform === 'win32' && path.parse(previousHome).root.length <= 1)
  ) {
    throw new Error(message);
  }
  return path.resolve(previousHome);
}

function checkRootDir(dir, label) {
  const stat = fs.statSync(dir, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) {
    throw new Error(`${label}路径已存在且不是目录。`);
  }
  return stat;
}

function checkChildPath(rootDir, relativePath, kind) {
  let current = rootDir;
  const parts = relativePath.split(/[\\/]/).filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    current = path.join(current, parts[i]);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) return null;
    const expectedDir = i < parts.length - 1 || kind === 'directory';
    if (stat.isSymbolicLink() || !(expectedDir ? stat.isDirectory() : stat.isFile())) {
      throw new Error(`目标目录内包含链接或类型冲突（${relativePath}）。`);
    }
    if (i === parts.length - 1) return stat;
  }
  return null;
}

function sourceFiles(relative) {
  const entry = path.join(REPO_ROOT, relative);
  const stat = fs.lstatSync(entry);
  if (stat.isFile()) return [relative];
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('插件源文件类型无效。');
  return fs.readdirSync(entry).flatMap((name) => sourceFiles(path.join(relative, name)));
}

function readObject(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return {};
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('安装配置文件类型冲突。');
  const raw = fs.readFileSync(file, 'utf8');
  let value;
  try {
    value = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch {
    throw new Error(`安装配置 ${path.basename(file)} 不是有效 JSON，已保留原文件。`);
  }
  if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error('安装配置格式无效。');
  return value;
}

function section(value) {
  if (value === undefined) return {};
  if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error('现有安装配置格式无效。');
  return value;
}

function within(root, candidate) {
  const rel = path.relative(root, candidate);
  return !rel || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

// Resolve the nearest existing ancestor before comparing directories. A new
// installation can sit below an existing cloud-directory alias.
function physicalDirectory(dir) {
  let parent = dir;
  while (!fs.lstatSync(parent, { throwIfNoEntry: false })) {
    const ancestor = path.dirname(parent);
    if (ancestor === parent) throw new Error('无法确认安装或数据目录的实际位置。');
    parent = ancestor;
  }
  return path.join(fs.realpathSync.native(parent), path.relative(parent, dir));
}

/**
 * 生成 Windows/Unix 下均能稳定执行的 hook 命令。
 * 当 node 路径含空格时加上双引号，配合相对脚本路径避免 Windows cmd /c 剥离首尾双引号。
 * @param {string} execPath
 * @param {string} relativeScript
 * @returns {string}
 */
export function formatHookCommand(execPath, relativeScript) {
  function quote(arg) {
    if (/^[\w./:\\-]+$/.test(arg)) return arg;
    if (process.platform === 'win32') {
      if (/["%!\x00-\x1f]/.test(arg)) throw new Error('Hook 命令路径包含不支持的字符。');
      return `"${arg}"`;
    }
    return "'" + arg.replaceAll("'", "'\\''") + "'";
  }
  return `${quote(execPath)} ${quote(relativeScript)}`;
}

/**
 * 解析当前 Node 运行时（兼容普通 node 与 Antigravity 内置 agy-node）。
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string} [execPath]
 */
export function resolveNodeRuntime(env = process.env, execPath = process.execPath) {
  if (env?.ELECTRON_RUN_AS_NODE !== '1') {
    return { mcpCommand: execPath, mcpEnvExtra: {}, hookExecPath: execPath };
  }
  let hookExecPath = 'agy-node';
  if (process.platform === 'win32') {
    const appData = env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    const candidate = path.join(appData, 'Antigravity', 'bin', 'agy-node.cmd');
    const stat = fs.lstatSync(candidate, { throwIfNoEntry: false });
    if (stat && !stat.isSymbolicLink() && stat.isFile()) {
      hookExecPath = candidate;
    }
  }
  return {
    mcpCommand: execPath,
    mcpEnvExtra: { ELECTRON_RUN_AS_NODE: '1' },
    hookExecPath,
  };
}

/**
 * 将哈基信使安装到指定 Antigravity 插件目录，并幂等初始化独立数据目录。
 * @param {{ targetDir?: string, dataDir?: string }} [opts]
 */
export function installPlugin(opts = {}) {
  const targetDir = path.resolve(opts.targetDir || path.join(os.homedir(), '.gemini', 'config', 'plugins', 'agy-pulse'));
  checkRootDir(targetDir, '安装目标');
  const targetLocation = physicalDirectory(targetDir);
  const sourceLocation = physicalDirectory(REPO_ROOT);
  if (targetLocation === path.parse(targetLocation).root || within(targetLocation, sourceLocation)) {
    throw new Error('安装目录与源码、数据目录或磁盘根目录冲突。');
  }

  const manifestPath = path.join(targetDir, 'plugin.json');
  const existingPlugin = checkChildPath(targetDir, 'plugin.json', 'file');
  if (existingPlugin && readObject(manifestPath).name !== 'agy-pulse') {
    throw new Error('目标目录属于其他插件。');
  }
  if (!existingPlugin && fs.existsSync(targetDir) && fs.readdirSync(targetDir).length) {
    throw new Error('请选择空目录或已有的 agy-pulse 插件目录。');
  }
  checkChildPath(targetDir, 'mcp_config.json', 'file');
  const mcpPath = path.join(targetDir, 'mcp_config.json');
  const previous = readObject(mcpPath);
  const previousServers = section(previous.mcpServers);
  const ownServer = section(previousServers['agy-pulse']);
  const ownEnv = section(ownServer.env);
  const dataDir = resolveDataDir(opts.dataDir, ownEnv.AGY_PULSE_HOME);
  checkRootDir(dataDir, '数据');
  const dataLocation = physicalDirectory(dataDir);
  if (dataLocation === path.parse(dataLocation).root || within(dataLocation, targetLocation) || sourceLocation === dataLocation) {
    throw new Error('安装目录与源码、数据目录或磁盘根目录冲突。');
  }
  for (const name of ['config.json', 'state.json', 'messages.jsonl', 'secrets.json', 'notify-state.json', 'unread-summary.json']) {
    checkChildPath(dataDir, name, 'file');
  }

  const uiHtmlPath = path.join(REPO_ROOT, 'ui', 'pulse.html');
  if (!fs.statSync(uiHtmlPath, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`未找到构建后的面板 HTML：${uiHtmlPath}（请先执行 npm run build:ui）`);
  }

  const entries = [
    'plugin.json',
    'README.md',
    'rules/AGENTS.md',
    'lib',
    'ui/pulse.html',
    'scripts/mcp-server.mjs',
    'scripts/hook-session-start.mjs',
    'scripts/hook-pre-invocation.mjs',
    'scripts/poll-once.mjs',
  ];
  if (fs.statSync(path.join(REPO_ROOT, 'assets'), { throwIfNoEntry: false })?.isDirectory()) entries.push('assets');
  if (entries.some((entry) => within(path.join(sourceLocation, entry), targetLocation))) {
    throw new Error('目标目录位于要复制的源文件树内。');
  }
  if (entries.some((entry) => within(path.join(sourceLocation, entry), dataLocation))) {
    throw new Error('数据目录位于要复制的源码内，安装可能带出私人数据。');
  }
  const files = entries.flatMap(sourceFiles);
  for (const relative of files) {
    if (within(dataLocation, path.join(targetLocation, relative)) ||
        (checkChildPath(targetDir, relative, 'file') && !existingPlugin)) {
      throw new Error('安装会覆盖其他目录的文件，请选择专用插件目录。');
    }
  }
  checkChildPath(targetDir, 'hooks.json', 'file');

  const runtime = resolveNodeRuntime();
  const mcpServerPath = path.join(targetDir, 'scripts', 'mcp-server.mjs');
  const hooksPath = path.join(targetDir, 'hooks.json');
  const ownTools = { ...section(ownServer.tools) };
  for (const [name, eager] of [
    ['pulse_open', false],
    ['pulse_inbox', true],
    ['pulse_poll', false],
    ['pulse_watchlist', false],
    ['pulse_sources', false],
    ['pulse_ingest', false],
  ]) {
    ownTools[name] = { ...section(ownTools[name]), eager };
  }
  const nextEnv = {
    ...ownEnv,
    AGY_PULSE_HOME: dataDir,
    ...runtime.mcpEnvExtra,
  };
  if (!runtime.mcpEnvExtra.ELECTRON_RUN_AS_NODE) {
    delete nextEnv.ELECTRON_RUN_AS_NODE;
  }
  const mcpConfig = {
    ...previous,
    mcpServers: {
      ...previousServers,
      'agy-pulse': {
        ...ownServer,
        command: runtime.mcpCommand,
        args: [mcpServerPath],
        env: nextEnv,
        tools: ownTools,
      },
    },
  };
  const previousHooks = readObject(hooksPath);
  const ownHooks = section(previousHooks['agy-pulse']);
  const previousStart = ownHooks.SessionStart ?? [];
  if (!Array.isArray(previousStart)) throw new Error('现有 SessionStart 格式无效。');
  const previousPre = ownHooks.PreInvocation ?? [];
  if (!Array.isArray(previousPre)) throw new Error('现有 PreInvocation 格式无效。');
  const startCommand = formatHookCommand(runtime.hookExecPath, 'scripts/hook-session-start.mjs');
  const isStartCommand = (entry) =>
    entry?.type === 'command' && typeof entry.command === 'string' && /(?:^|\s)scripts\/hook-session-start\.mjs$/.test(entry.command);
  const startEntry = { type: 'command', command: startCommand, timeout: 10 };
  const startHooks = previousStart.map((entry) => (isStartCommand(entry) ? { ...entry, ...startEntry } : entry));
  if (!previousStart.some(isStartCommand)) startHooks.push(startEntry);

  const preCommand = formatHookCommand(runtime.hookExecPath, 'scripts/hook-pre-invocation.mjs');
  const isPreCommand = (entry) =>
    entry?.type === 'command' && typeof entry.command === 'string' && /(?:^|\s)scripts\/hook-pre-invocation\.mjs$/.test(entry.command);
  const preEntry = { type: 'command', command: preCommand, timeout: 5 };
  const preHooks = previousPre.map((entry) => (isPreCommand(entry) ? { ...entry, ...preEntry } : entry));
  if (!previousPre.some(isPreCommand)) preHooks.push(preEntry);

  const hooksConfig = {
    ...previousHooks,
    'agy-pulse': {
      ...ownHooks,
      SessionStart: startHooks,
      PreInvocation: preHooks,
    },
  };
  ensureStore(dataDir);
  for (const relative of files) {
    atomicWriteFile(path.join(targetDir, relative), fs.readFileSync(path.join(REPO_ROOT, relative)));
  }
  atomicWriteFile(mcpPath, JSON.stringify(mcpConfig, null, 2) + '\n');
  atomicWriteFile(hooksPath, JSON.stringify(hooksConfig, null, 2) + '\n');

  return { targetDir, dataDir, mcpServerPath };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const { targetDir, dataDir } = parseArgs(process.argv.slice(2));
    const res = installPlugin({ targetDir, dataDir });
    console.log(`已安装 agy-pulse（哈基信使）到: ${res.targetDir}`);
    console.log(`哈基信使数据目录已就绪（未覆盖已有数据）: ${res.dataDir}`);
  } catch (err) {
    console.error(`[agy-pulse:install] ${err?.message || '安装失败'}`);
    process.exitCode = 1;
  }
}
