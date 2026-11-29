import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readJsonSafe, stripBom } from './store.mjs';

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

/**
 * 解析单篇随笔 Markdown 的 frontmatter（仅提取 title / status / shadowPinned / workspace / updatedAt）。
 * @param {string} raw
 */
function parseScratchpadFrontmatter(raw) {
  const cleaned = stripBom(String(raw ?? '')).replace(/\r\n/g, '\n');
  if (!cleaned.startsWith('---\n')) return null;
  const endIdx = cleaned.indexOf('\n---', 3);
  if (endIdx === -1) return null;
  const front = cleaned.slice(4, endIdx);
  const meta = {};
  for (const line of front.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx <= 0) continue;
    const key = trimmed.slice(0, colonIdx).trim();
    const rawVal = trimmed.slice(colonIdx + 1).trim();
    try {
      meta[key] = JSON.parse(rawVal);
    } catch {
      meta[key] = rawVal.replace(/^['"]|['"]$/g, '');
    }
  }
  return meta;
}

/**
 * 只读采集哈基随笔非影子置顶的待办标题（严守影子置顶隐私边界）。
 * 兼容真实 notes/*.md 格式与 notes.json 格式。
 * @param {string} scratchpadDir
 * @param {number} [maxItems]
 * @returns {Array<{ title: string, status: string, workspace: string }>}
 */
function readVisibleScratchpadItems(scratchpadDir, maxItems = 6) {
  if (!scratchpadDir || !fs.existsSync(scratchpadDir)) return [];

  const collected = [];
  const notesDir = path.join(scratchpadDir, 'notes');
  if (fs.existsSync(notesDir)) {
    try {
      const files = fs
        .readdirSync(notesDir, { withFileTypes: true })
        .filter((d) => d.isFile() && d.name.toLowerCase().endsWith('.md'));
      for (const file of files) {
        try {
          const raw = fs.readFileSync(path.join(notesDir, file.name), 'utf8');
          const meta = parseScratchpadFrontmatter(raw);
          if (!meta || meta.shadowPinned === true) continue;
          const status = typeof meta.status === 'string' ? meta.status : 'pending';
          if (status === 'archived') continue;
          const title = typeof meta.title === 'string' ? meta.title.trim() : '';
          if (!title) continue;
          collected.push({
            title,
            status,
            workspace: typeof meta.workspace === 'string' ? meta.workspace.trim() : '',
            updatedAt: typeof meta.updatedAt === 'string' ? meta.updatedAt : '',
          });
        } catch {
          // 跳过单篇损坏随笔
        }
      }
    } catch {
      // 忽略目录读取失败
    }
  }

  // 兼容 notes.json 回退读取
  const jsonFile = path.join(scratchpadDir, 'notes.json');
  if (collected.length === 0 && fs.existsSync(jsonFile)) {
    const rawObj = readJsonSafe(jsonFile, null);
    let arr = [];
    if (Array.isArray(rawObj)) {
      arr = rawObj;
    } else if (rawObj && Array.isArray(rawObj.notes)) {
      arr = rawObj.notes;
    } else {
      try {
        const parsed = JSON.parse(stripBom(fs.readFileSync(jsonFile, 'utf8')));
        if (Array.isArray(parsed)) arr = parsed;
      } catch {
        arr = [];
      }
    }
    for (const item of arr) {
      if (!item || typeof item !== 'object') continue;
      if (item.shadowPinned === true) continue;
      const status = typeof item.status === 'string' ? item.status : 'pending';
      if (status === 'archived') continue;
      const title = typeof item.title === 'string' ? item.title.trim() : '';
      if (!title) continue;
      collected.push({
        title,
        status,
        workspace: typeof item.workspace === 'string' ? item.workspace.trim() : '',
        updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : '',
      });
    }
  }

  collected.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  return collected.slice(0, maxItems).map(({ title, status, workspace }) => ({ title, status, workspace }));
}

/**
 * 生成严格只读的跨插件背景摘要（绝不修改外部目录，绝不读取 shadowPinned 隐私小抄）。
 * @param {{ memoryDir?: string, scratchpadDir?: string, maxChars?: number }} [opts]
 * @returns {string}
 */
export function buildReadOnlyContextSummary(opts = {}) {
  const memoryDir = opts.memoryDir || getMemoryDataDir();
  const scratchpadDir = opts.scratchpadDir || getScratchpadDataDir();
  const maxChars = Number.isFinite(opts.maxChars) ? Math.max(200, opts.maxChars) : 1800;

  const sections = [];

  if (memoryDir && fs.existsSync(memoryDir)) {
    const projectsPath = path.join(memoryDir, 'projects.md');
    if (fs.existsSync(projectsPath)) {
      try {
        const lines = extractCompactLines(fs.readFileSync(projectsPath, 'utf8'), 8);
        if (lines.length > 0) {
          sections.push(`【项目地图（只读参考）】\n${lines.join('\n')}`);
        }
      } catch {
        // 忽略读取异常
      }
    }

    const prefsPath = path.join(memoryDir, 'preferences.md');
    if (fs.existsSync(prefsPath)) {
      try {
        const lines = extractCompactLines(fs.readFileSync(prefsPath, 'utf8'), 5);
        if (lines.length > 0) {
          sections.push(`【长期偏好（只读参考）】\n${lines.join('\n')}`);
        }
      } catch {
        // 忽略读取异常
      }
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
