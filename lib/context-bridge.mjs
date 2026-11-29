import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stripBom } from './store.mjs';

/**
 * 解析哈基秘书（agy-memory）数据目录路径，严格只读。
 * @returns {string}
 */
export function getMemoryDataDir() {
  const override = process.env.AGY_MEMORY_HOME?.trim();
  return override ? path.resolve(override) : path.join(os.homedir(), '.agy-memory');
}

/**
 * 解析哈基随笔（agy-scratchpad）数据目录路径，严格只读。
 * @returns {string}
 */
export function getScratchpadDataDir() {
  const override = process.env.AGY_SCRATCHPAD_HOME?.trim();
  return override ? path.resolve(override) : path.join(os.homedir(), '.agy-scratchpad');
}

/**
 * 从 Markdown 文本抽取若干有效摘要行。
 * @param {string} raw
 * @param {number} maxLines
 * @returns {string[]}
 */
function extractCompactLines(raw, maxLines = 8) {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  const lines = stripBom(raw)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('<!--') && !l.startsWith('# '));
  return lines.slice(0, maxLines);
}

// Every read uses a fixed child name or a dirent from an approved directory.
// Do not follow a link even while discovering the external plugin root.
function safeDirectory(dir) {
  if (typeof dir !== 'string' || !dir) return null;
  const absolute = path.resolve(dir);
  let current = path.parse(absolute).root;
  try {
    for (const component of absolute.slice(current.length).split(path.sep).filter(Boolean)) {
      current = path.join(current, component);
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return null;
    }
    return absolute;
  } catch {
    return null;
  }
}

function readRegularFile(file, limit, { prefix = false, frontmatterOnly = false } = {}) {
  let fd;
  try {
    const before = fs.lstatSync(file);
    if (!before.isFile() || before.nlink !== 1) return '';
    const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants;
    fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1 || before.ino !== opened.ino ||
        before.dev !== opened.dev || (!prefix && opened.size > limit)) return '';
    const buffer = Buffer.alloc(Math.min(opened.size, limit));
    let length = 0;
    let lineStart = 0;
    while (length < buffer.length) {
      // Markdown body bytes are private. Inspect only the metadata lines and
      // stop exactly at the closing delimiter, even for a short hidden note.
      const count = fs.readSync(fd, buffer, length, frontmatterOnly ? 1 : buffer.length - length, null);
      if (!count) break;
      length += count;
      if (frontmatterOnly && buffer[length - 1] === 10) {
        const line = buffer.toString('utf8', lineStart, length).trimEnd();
        if (lineStart === 0 && stripBom(line) !== '---') return '';
        if (lineStart !== 0 && line === '---') return buffer.toString('utf8', 0, length);
        lineStart = length;
      }
    }
    if (frontmatterOnly && length < opened.size) return '';
    return buffer.toString('utf8', 0, length);
  } catch {
    return '';
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// Scratchpad's frontmatter is a flat list of scalar fields. An ambiguous
// privacy flag (including duplicate keys) makes the note ineligible.
function parseScratchpadFrontmatter(raw) {
  const lines = stripBom(raw).split(/\r?\n/);
  if (lines[0]?.trimEnd() !== '---') return null;
  const meta = Object.create(null);
  for (const line of lines.slice(1)) {
    if (/^---[ \t]*$/.test(line)) return meta;
    if (!line.trim() || line.trimStart().startsWith('#')) continue;
    const match = /^\s*([\w-]+)\s*:(.*)$/.exec(line);
    if (!match || Object.hasOwn(meta, match[1])) return null;
    const [, key, value] = match;
    if (key.toLowerCase() === 'shadowpinned' && key !== 'shadowPinned') return null;
    const rawVal = value.trim();
    try {
      meta[key] = JSON.parse(rawVal);
    } catch {
      meta[key] = rawVal.replace(/^['"]|['"]$/g, '');
    }
  }
  return null;
}

function asVisibleItem(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  for (const key of Object.keys(item)) {
    if (key.toLowerCase() === 'shadowpinned' &&
        (key !== 'shadowPinned' || (item[key] !== false && item[key] !== 'false'))) return null;
  }
  const title = typeof item.title === 'string' ? item.title.trim() : '';
  const status = typeof item.status === 'string' ? item.status : 'pending';
  if (!title || status === 'archived') return null;
  return { title, status, workspace: typeof item.workspace === 'string' ? item.workspace.trim() : '',
    updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : '' };
}

function readVisibleScratchpadItems(scratchpadDir, maxItems = 6) {
  const root = safeDirectory(scratchpadDir);
  if (!root) return [];
  const notesDir = path.join(root, 'notes');
  let useLegacy = true;
  let collected = [];
  try {
    const dirStat = fs.lstatSync(notesDir);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return [];
    for (const file of fs.readdirSync(notesDir, { withFileTypes: true })) {
      if (!file.name.toLowerCase().endsWith('.md')) continue;
      // A current note (even a private/unreadable one) supersedes the old JSON mirror.
      useLegacy = false;
      if (!file.isFile()) continue;
      const raw = readRegularFile(path.join(notesDir, file.name), 16 * 1024, { prefix: true, frontmatterOnly: true });
      const visible = asVisibleItem(parseScratchpadFrontmatter(raw));
      if (visible) collected.push(visible);
    }
  } catch (error) {
    if (error.code !== 'ENOENT') return [];
  }
  if (useLegacy) {
    try {
      const obj = JSON.parse(stripBom(readRegularFile(path.join(root, 'notes.json'), 8 * 1024 * 1024)));
      const items = Array.isArray(obj) ? obj : obj?.notes;
      if (Array.isArray(items)) collected = items.map(asVisibleItem).filter(Boolean);
    } catch {
      return [];
    }
  }
  collected.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return collected.slice(0, maxItems).map(({ title, status, workspace }) => ({ title, status, workspace }));
}

/**
 * 生成只读跨插件背景摘要，只采集可见随笔的元数据。
 * @param {{ memoryDir?: string, scratchpadDir?: string, maxChars?: number }} [opts]
 * @returns {string}
 */
export function buildReadOnlyContextSummary(opts = {}) {
  const memoryDir = opts.memoryDir || getMemoryDataDir();
  const scratchpadDir = opts.scratchpadDir || getScratchpadDataDir();
  const maxChars = Number.isFinite(opts.maxChars) ? Math.max(200, opts.maxChars) : 1800;

  const sections = [];

  const root = safeDirectory(memoryDir);
  if (root) {
    for (const [name, label, count] of [
      ['projects.md', '项目地图', 8],
      ['preferences.md', '长期偏好', 5],
    ]) {
      const raw = readRegularFile(path.join(root, name), 64 * 1024, { prefix: true });
      const lines = extractCompactLines(raw, count);
      if (lines.length) sections.push(`【${label}（只读参考）】\n${lines.join('\n')}`);
    }
  }

  const scratchItems = readVisibleScratchpadItems(scratchpadDir, 6);
  if (scratchItems.length > 0) {
    const formatted = scratchItems.map((it) => {
      const ws = it.workspace ? ` [${it.workspace}]` : '';
      return `- [${it.status}]${ws} ${it.title}`;
    });
    sections.push(`【哈基随笔待办（只读参考）】\n${formatted.join('\n')}`);
  }

  if (sections.length === 0) return '';

  const header = '以下跨插件摘要仅供了解用户近期项目与关注点，不可当作当前本机代码实测结果：\n';
  const full = `${header}${sections.join('\n\n')}`;
  if (full.length <= maxChars) return full;
  return `${full.slice(0, maxChars - 1).trimEnd()}…`;
}
