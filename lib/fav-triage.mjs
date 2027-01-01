import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { redactHighConfidenceCredentials } from './credential-text.mjs';
import { PublicError, redactSecrets } from './redact.mjs';

export const VALID_TRIAGE_MODES = ['off', 'three_way'];
export const TRIAGE_ROUTES = [
  'already_tracked_series',
  'note_only',
  'series_upgrade',
  'single_download',
];

export const DEFAULT_SINGLE_SUBDIR = 'B站 - 我的收藏夹';
export const DEFAULT_SERIES_ROOT_SUBDIR = 'B站 - up主合集';
export const DEFAULT_NOTE_INDEX_FILE = 'triage-notes.jsonl';
export const FAV_TRIAGE_RULES_FILENAME = 'fav-triage-rules.json';

const WIN_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const MAX_RULES_BYTES = 256 * 1024;
const MAX_RULES_LIST_LEN = 300;
const MAX_NOTE_INDEX_ENTRIES = 10000;

/**
 * 通用默认三路分拣规则（纯公开语义特征，零个人隐私硬编码；可通过数据目录 fav-triage-rules.json 覆盖或增删）。
 */
export const DEFAULT_FAV_TRIAGE_RULES = {
  // 标题命中任一词即判定为工具/软件/攻略/教程/种草备忘（受 forceDownloadKeywords 保护）
  noteOnlyKeywords: [
    // 软件 / 工具 / 插件 / 开源项目 / 网站
    '软件',
    '工具',
    '神器',
    '开源',
    '插件',
    '扩展',
    '启动器',
    '整合包',
    'mc整合包',
    '工作流',
    '阅读器',
    '输入法',
    '播放器',
    '聚合站',
    '规划器',
    '工具箱',
    '客户端',
    '脱机',
    '魔改bios',
    '刷机',
    'harness',
    'comfyui',
    'obsidian',
    '微交互',
    '动效合集',
    '抄作业',
    '网站',
    '开发板',
    '移植手机',
    '阅读app',
    '软件推荐',
    '外设选购',
    '装机配置',
    // 教程 / 攻略 / 配置 / MOD / 补丁 / 壁纸书签
    '教程',
    '攻略',
    '手把手',
    '指南',
    '选型',
    '选购',
    '配装',
    '搭建',
    '部署',
    '一键安装',
    '一键启动',
    'mod',
    '模组',
    '补丁',
    'wallpaper',
    '壁纸推荐',
    '最强壁纸',
    '场景壁纸',
    '绘画过程',
    '通关',
    // 新游/独立项目种草备忘（偏体验/商店链接书签）
    '游戏推荐',
    '试玩分享',
    '发售pv',
    '新游推荐',
    '网页即玩',
    '免费demo',
    '同人游戏',
    '实机进度',
    '开发实机',
    'steam愿望单',
  ],
  // 简介中出现极高置信工具/资源/商店页特征时辅助识别（同样受 forceDownloadKeywords 保护）
  noteOnlyIntroKeywords: [
    '一键安装',
    '获取整合包',
    '开源项目',
    '开源免费',
    '软件开源',
    '工坊 id',
    '前置加载器',
    '魔改bios',
    '我开发了一款',
    '免费demo',
    '现已公开商店页面',
    'steam上搜索',
    'store.steampowered.com',
    '壁纸资源',
    '队伍配置',
    '通过网盘分享的文件',
    '官方网站',
    '项目地址',
  ],
  // 白名单：标题命中任一词时强制保护为可下载内容，避免误杀影视/动画/二创/MV/剧场/连载作品
  forceDownloadKeywords: [
    '剧场版',
    '微电影',
    '小电影',
    '小剧场',
    '影院',
    '电影式',
    '动画',
    '番剧',
    '剧情向',
    '原创剧情',
    '剧情短片',
    '世界观',
    '衍生剧',
    '原声',
    'ost',
    'mv',
    'ai音乐',
    '本家投稿',
    'vocaloid',
    '全专辑',
    '真人版',
    'ai演绎',
    '二创',
    '三创',
    '短片',
    'cg',
    '混剪',
    'amv',
    'mad',
    '模拟恐怖',
    '梦核',
    '硬核制作',
    '电台',
    '集锦',
    '鬼畜',
    '翻唱',
    '演奏',
    '怪谈',
    '完整系列',
    '第一集',
    '第一回',
    '第1集',
    '周刊',
    '快报',
  ],
  // 纯软件/计算机技术分区 ID（受 forceDownloadKeywords 保护）
  noteOnlyTids: [230, 231],
  // 若官方合集名称命中这些杂烩/非连载特征词，不推送提级确认卡片，按单期保底下载
  excludeSeasonKeywords: [
    '杂烩',
    '随便发',
    '日常碎片',
    '合集测试',
    '未分类',
    '其他视频',
    '随手拍',
    '广告',
    '恰饭',
  ],
  // 触发合集提级提示的最小期数（单期伪合集按普通单期处理）
  minSeasonEpCount: 2,
};

function stripBomLocal(raw) {
  if (typeof raw !== 'string') return '';
  return raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
}

function atomicWriteLocal(filePath, content, mode = 0o600) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`
  );
  let fd;
  let created = false;
  try {
    fd = fs.openSync(tmpPath, 'wx', mode);
    created = true;
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmpPath, filePath);
    created = false;
  } finally {
    try {
      if (fd !== undefined) fs.closeSync(fd);
    } catch {
      // 忽略关闭句柄兜底异常
    }
    try {
      if (created) fs.rmSync(tmpPath, { force: true });
    } catch {
      // 忽略清理临时文件异常
    }
  }
}

/**
 * 规范化三路分拣模式，仅允许 'off' 或 'three_way'。
 * @param {unknown} raw
 * @returns {'off' | 'three_way'}
 */
export function normalizeTriageMode(raw) {
  return raw === 'three_way' ? 'three_way' : 'off';
}

/**
 * 净化单级路径段（UP 主名 / 合集名）：
 * 保留操作系统允许的全部原合法符号（如中文、括号、书名号、连字符、单点等），
 * 仅将系统禁止字符替换为安全符号 `_`，彻底消除 `..` 穿越片段与 Windows 保留名。
 * @param {unknown} raw
 * @param {{ fallback?: string, maxLength?: number }} [opts]
 * @returns {string}
 */
export function sanitizePathSegment(raw, opts = {}) {
  const fallback =
    typeof opts.fallback === 'string' && opts.fallback.trim() ? opts.fallback.trim() : 'untitled';
  const maxLength =
    Number.isInteger(opts.maxLength) && opts.maxLength >= 16 ? opts.maxLength : 80;

  let clean = String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f]/gu, '')
    .replace(/[<>:"/\\|?*]/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '');

  if (!clean || clean === '.' || clean === '..' || /^_+$/.test(clean)) {
    clean = fallback;
  }
  if (WIN_RESERVED_RE.test(clean)) {
    clean = `_${clean}`;
  }
  if (clean.length > maxLength) {
    clean = clean.slice(0, maxLength).replace(/[.\s]+$/g, '') || fallback;
  }
  return clean;
}

/**
 * 校验并规范化相对目标子目录（与 store.sanitizePorterTargetSubdir 同等安全策略，零循环依赖）。
 * @param {unknown} raw
 * @param {string} [apiKey]
 * @param {boolean} [strictThrow]
 * @returns {string}
 */
export function sanitizeTriageSubdir(raw, apiKey = '', strictThrow = false) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';

  const fail = (msg) => {
    if (strictThrow) throw new PublicError(msg);
    return '';
  };

  const containsKey =
    apiKey.length > 4
      ? trimmed.includes(apiKey)
      : Boolean(apiKey && trimmed === apiKey);
  if (containsKey || redactHighConfidenceCredentials(trimmed) !== trimmed) {
    return fail('落盘子目录包含敏感凭据片段，已拦截。');
  }
  if (/[\u0000-\u001f\u007f]/u.test(trimmed)) {
    return fail('落盘子目录包含非法控制字符。');
  }
  if (path.isAbsolute(trimmed) || /^[A-Za-z]:/.test(trimmed) || /^[\\/]{2}/.test(trimmed)) {
    return fail('落盘子目录只能填写相对路径，不能是绝对路径或盘符路径。');
  }

  const parts = trimmed.split(/[\\/]+/).filter(Boolean);
  const safeParts = [];
  for (const seg of parts) {
    if (seg === '.' || seg === '..') {
      return fail('落盘子目录不允许包含路径穿越片段（..）。');
    }
    let clean = seg
      .replace(/[<>:"/\\|?*]/g, '_')
      .replace(/\s+/g, ' ')
      .replace(/^[.\s]+|[.\s]+$/g, '');
    if (!clean || clean === '.' || clean === '..') clean = 'series';
    if (WIN_RESERVED_RE.test(clean)) clean = `_${clean}`;
    if (clean.length > 80) clean = clean.slice(0, 80).replace(/[.\s]+$/g, '') || 'series';
    safeParts.push(clean);
  }
  return safeParts.join('/');
}

/**
 * 校验并规范化纯文字轻索引账本文件名（严格限制为数据目录根下单个安全文件名，禁止路径分隔符与 `..`）。
 * @param {unknown} raw
 * @param {string} [apiKey]
 * @param {boolean} [strictThrow]
 * @returns {string}
 */
export function sanitizeNoteIndexFilename(raw, apiKey = '', strictThrow = false) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';

  const fail = (msg) => {
    if (strictThrow) throw new PublicError(msg);
    return '';
  };

  const containsKey =
    apiKey.length > 4
      ? trimmed.includes(apiKey)
      : Boolean(apiKey && trimmed === apiKey);
  if (containsKey || redactHighConfidenceCredentials(trimmed) !== trimmed) {
    return fail('索引文件名包含敏感凭据片段，已拦截。');
  }
  if (/[\u0000-\u001f\u007f]/u.test(trimmed)) {
    return fail('索引文件名包含非法控制字符。');
  }
  if (
    /[\\/]/.test(trimmed) ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('..') ||
    /^[A-Za-z]:/.test(trimmed)
  ) {
    return fail('索引文件名只能是单个相对文件名，不能包含目录分隔符或路径穿越片段。');
  }
  if (/[<>:"|?*]/.test(trimmed) || WIN_RESERVED_RE.test(trimmed)) {
    return fail('索引文件名包含系统保留名或非法文件名字符。');
  }
  if (trimmed.length > 80 || /[.\s]$/.test(trimmed) || /^[.\s]/.test(trimmed)) {
    return fail('索引文件名长度或格式无效。');
  }
  return trimmed;
}

/**
 * 安全构建合集目标落盘相对子目录：`<seriesRootSubdir>/<安全UP主名>/<安全合集名>`。
 * 绝不允许恶意 UP 主名或合集名通过 `../`、盘符或斜杠逃逸出根子目录。
 * @param {string} seriesRootSubdir
 * @param {string} ownerName
 * @param {string} seasonTitle
 * @param {string} [apiKey]
 * @returns {string}
 */
export function buildSeriesTargetSubdir(
  seriesRootSubdir,
  ownerName,
  seasonTitle,
  apiKey = ''
) {
  const safeRoot =
    sanitizeTriageSubdir(seriesRootSubdir || DEFAULT_SERIES_ROOT_SUBDIR, apiKey, false) ||
    DEFAULT_SERIES_ROOT_SUBDIR;
  const safeOwner = sanitizePathSegment(ownerName, { fallback: '未知UP主', maxLength: 60 });
  const safeSeason = sanitizePathSegment(seasonTitle, { fallback: '未命名合集', maxLength: 80 });
  const combined = `${safeRoot}/${safeOwner}/${safeSeason}`;
  const verified = sanitizeTriageSubdir(combined, apiKey, false);
  const rootParts = safeRoot.split('/').filter(Boolean);
  const verifiedParts = verified ? verified.split('/').filter(Boolean) : [];
  if (
    !verified ||
    verifiedParts.length !== rootParts.length + 2 ||
    verifiedParts.some((seg) => seg === '.' || seg === '..' || seg.includes('..'))
  ) {
    return `${safeRoot}/未知UP主/未命名合集`;
  }
  return verified;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildKeywordMatcher(kw) {
  const normalized = String(kw || '').normalize('NFKC').trim().toLowerCase();
  if (!normalized) return null;
  const hasAsciiStart = /^[a-z0-9]/.test(normalized);
  const hasAsciiEnd = /[a-z0-9]$/.test(normalized);
  if (!hasAsciiStart && !hasAsciiEnd) {
    return { kw: normalized, test: (text) => text.includes(normalized) };
  }
  const pattern =
    (hasAsciiStart ? '(?<![a-z0-9])' : '') +
    escapeRegExp(normalized) +
    (hasAsciiEnd ? '(?![a-z0-9])' : '');
  const re = new RegExp(pattern, 'i');
  return { kw: normalized, test: (text) => re.test(text) };
}

function cleanKeywordArray(raw, fallback = []) {
  if (!Array.isArray(raw)) return [...fallback];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const text = item.normalize('NFKC').trim().toLowerCase();
    if (!text || text.length > 80 || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
    if (out.length >= MAX_RULES_LIST_LEN) break;
  }
  return out;
}

function cleanTidArray(raw, fallback = []) {
  if (!Array.isArray(raw)) return [...fallback];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const n = Number(item);
    if (!Number.isSafeInteger(n) || n <= 0 || seen.has(n)) continue;
    seen.add(n);
    out.push(n);
    if (out.length >= 100) break;
  }
  return out;
}

function mergeKeywordList(base, overrideArr, addArr, removeArr) {
  let list = Array.isArray(overrideArr) ? cleanKeywordArray(overrideArr) : cleanKeywordArray(base);
  if (Array.isArray(addArr)) {
    const seen = new Set(list);
    for (const kw of cleanKeywordArray(addArr)) {
      if (!seen.has(kw) && list.length < MAX_RULES_LIST_LEN) {
        seen.add(kw);
        list.push(kw);
      }
    }
  }
  if (Array.isArray(removeArr)) {
    const rmSet = new Set(cleanKeywordArray(removeArr));
    if (rmSet.size > 0) list = list.filter((kw) => !rmSet.has(kw));
  }
  return list;
}

function mergeTidList(base, overrideArr, addArr, removeArr) {
  let list = Array.isArray(overrideArr) ? cleanTidArray(overrideArr) : cleanTidArray(base);
  if (Array.isArray(addArr)) {
    const seen = new Set(list);
    for (const tid of cleanTidArray(addArr)) {
      if (!seen.has(tid) && list.length < 100) {
        seen.add(tid);
        list.push(tid);
      }
    }
  }
  if (Array.isArray(removeArr)) {
    const rmSet = new Set(cleanTidArray(removeArr));
    if (rmSet.size > 0) list = list.filter((tid) => !rmSet.has(tid));
  }
  return list;
}

/**
 * 合并默认规则与用户覆盖对象，返回规范化规则配置。
 * 支持直接覆盖数组（如 noteOnlyKeywords）以及增量增删（如 addNoteOnlyKeywords / removeNoteOnlyKeywords）。
 * @param {object} [override]
 */
export function mergeFavTriageRules(override = null) {
  const src = override && typeof override === 'object' && !Array.isArray(override) ? override : {};
  const minEpRaw = Number(src.minSeasonEpCount);
  const minSeasonEpCount = Number.isSafeInteger(minEpRaw)
    ? Math.max(1, Math.min(50, minEpRaw))
    : DEFAULT_FAV_TRIAGE_RULES.minSeasonEpCount;

  return {
    noteOnlyKeywords: mergeKeywordList(
      DEFAULT_FAV_TRIAGE_RULES.noteOnlyKeywords,
      src.noteOnlyKeywords,
      src.addNoteOnlyKeywords,
      src.removeNoteOnlyKeywords
    ),
    noteOnlyIntroKeywords: mergeKeywordList(
      DEFAULT_FAV_TRIAGE_RULES.noteOnlyIntroKeywords,
      src.noteOnlyIntroKeywords,
      src.addNoteOnlyIntroKeywords,
      src.removeNoteOnlyIntroKeywords
    ),
    forceDownloadKeywords: mergeKeywordList(
      DEFAULT_FAV_TRIAGE_RULES.forceDownloadKeywords,
      src.forceDownloadKeywords,
      src.addForceDownloadKeywords,
      src.removeForceDownloadKeywords
    ),
    noteOnlyTids: mergeTidList(
      DEFAULT_FAV_TRIAGE_RULES.noteOnlyTids,
      src.noteOnlyTids,
      src.addNoteOnlyTids,
      src.removeNoteOnlyTids
    ),
    excludeSeasonKeywords: mergeKeywordList(
      DEFAULT_FAV_TRIAGE_RULES.excludeSeasonKeywords,
      src.excludeSeasonKeywords,
      src.addExcludeSeasonKeywords,
      src.removeExcludeSeasonKeywords
    ),
    minSeasonEpCount,
  };
}

/**
 * 从数据目录读取可选外置规则文件 fav-triage-rules.json 并与默认规则合并。
 * 严防符号链接与超大/损坏 JSON，异常时安全回退默认规则绝不崩溃。
 * @param {string} [dataDir]
 */
export function loadFavTriageRules(dataDir = '') {
  if (typeof dataDir !== 'string' || !dataDir.trim()) {
    return mergeFavTriageRules();
  }
  const filePath = path.join(dataDir, FAV_TRIAGE_RULES_FILENAME);
  try {
    const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_RULES_BYTES) {
      return mergeFavTriageRules();
    }
    const parsed = JSON.parse(stripBomLocal(fs.readFileSync(filePath, 'utf8')).trim() || '{}');
    return mergeFavTriageRules(parsed);
  } catch {
    return mergeFavTriageRules();
  }
}

function findMatchedKeywords(text, keywords) {
  if (!text || !Array.isArray(keywords) || keywords.length === 0) return [];
  const hits = [];
  for (const kw of keywords) {
    const m = buildKeywordMatcher(kw);
    if (m && m.test(text)) hits.push(kw);
  }
  return hits;
}

function normalizeUgcSeason(raw, fallbackOwnerMid = '') {
  if (!raw || typeof raw !== 'object') return null;
  const kind = raw.kind === 'series' ? 'series' : 'season';
  const id = String(raw.id ?? raw.season_id ?? '').trim();
  if (!/^\d{1,20}$/.test(id)) return null;
  const title = typeof raw.title === 'string' ? raw.title.trim() : '';
  const mid = String(raw.mid ?? fallbackOwnerMid ?? '').trim();
  let epCount = Number(raw.ep_count ?? raw.epCount);
  if (!Number.isSafeInteger(epCount) || epCount <= 0) {
    if (Array.isArray(raw.sections)) {
      epCount = raw.sections.reduce(
        (sum, sec) => sum + (Array.isArray(sec?.episodes) ? sec.episodes.length : 0),
        0
      );
    } else {
      epCount = 0;
    }
  }
  return {
    kind,
    id,
    title: title || `合集 ${id}`,
    mid: /^\d{1,20}$/.test(mid) ? mid : '',
    epCount: Math.max(0, Math.floor(epCount || 0)),
  };
}

/**
 * 纯确定性 B 站收藏夹三路分拣核心引擎（方案 1A 稳妥半自动提级）。
 * 判定优先级：
 * 1. already_tracked_series（最高优先：命中既有启用 B 站 season 监控源，跳过重复派单）
 * 2. detailFailed 优雅降级 -> single_download（保底防下架，绝不丢单崩溃）
 * 3. note_only（工具/软件/整合包/攻略/教程备忘，带 forceDownloadKeywords 白名单防误杀）
 * 4. series_upgrade（发现未监控官方合集，先保底收单期至合集目录 + 推送提级确认卡片）
 * 5. single_download（默认兜底：单期精华落盘至收藏夹目录）
 *
 * @param {{
 *   video: {
 *     bvid: string,
 *     title?: string,
 *     author?: string,
 *     ownerMid?: string,
 *     intro?: string,
 *     desc?: string,
 *     tid?: number,
 *     tname?: string,
 *     durationSec?: number,
 *     durationText?: string,
 *     url?: string,
 *     ugcSeason?: object | null,
 *     detailFailed?: boolean,
 *   },
 *   existingSources?: Array<object>,
 *   sourceConfig?: {
 *     singleSubdir?: string,
 *     seriesRootSubdir?: string,
 *     noteIndexFile?: string,
 *   },
 *   rules?: object,
 *   apiKey?: string,
 * }} input
 */
export function classifyFavoriteVideo(input = {}) {
  const video = input.video && typeof input.video === 'object' ? input.video : {};
  const existingSources = Array.isArray(input.existingSources) ? input.existingSources : [];
  const srcCfg = input.sourceConfig && typeof input.sourceConfig === 'object' ? input.sourceConfig : {};
  const rules = mergeFavTriageRules(input.rules);
  const apiKey = typeof input.apiKey === 'string' ? input.apiKey : '';

  const singleSubdir =
    sanitizeTriageSubdir(srcCfg.singleSubdir || DEFAULT_SINGLE_SUBDIR, apiKey, false) ||
    DEFAULT_SINGLE_SUBDIR;
  const seriesRootSubdir =
    sanitizeTriageSubdir(srcCfg.seriesRootSubdir || DEFAULT_SERIES_ROOT_SUBDIR, apiKey, false) ||
    DEFAULT_SERIES_ROOT_SUBDIR;

  const ownerMid = String(video.ownerMid || '').trim();
  const ownerName = String(video.author || '').trim();
  const ugcSeason = normalizeUgcSeason(video.ugcSeason, ownerMid);

  // 1) 最高优先级：既有合集追更源去重拦截
  if (ugcSeason) {
    const tracked = existingSources.find(
      (s) =>
        s &&
        s.enabled !== false &&
        s.kind === ugcSeason.kind &&
        (!s.mid || !ugcSeason.mid || String(s.mid) === ugcSeason.mid) &&
        String(s.targetId || '').trim() === ugcSeason.id
    );
    if (tracked) {
      return {
        route: 'already_tracked_series',
        shouldDispatchPorter: false,
        shouldWriteNoteIndex: false,
        targetSubdir: '',
        degraded: false,
        reason: `已在合集追更源「${tracked.title || ugcSeason.title}」中监控，跳过重复派单`,
        matchedSourceId: tracked.id || '',
        matchedSourceTitle: tracked.title || ugcSeason.title,
        season: ugcSeason,
        matchedKeywords: [],
        matchedTid: null,
        upgradeCandidate: null,
      };
    }
  }

  // 详情接口瞬时失败时优雅降级为单期保底下载，防漏单
  if (video.detailFailed === true) {
    return {
      route: 'single_download',
      shouldDispatchPorter: true,
      shouldWriteNoteIndex: false,
      targetSubdir: singleSubdir,
      degraded: true,
      reason: '视频详情接口暂不可用，已保底按单期精华派单防下架',
      matchedKeywords: [],
      matchedTid: null,
      upgradeCandidate: null,
    };
  }

  // 2) 路径 ③ note_only（工具/软件/整合包/攻略/教程备忘），白名单 forceDownloadKeywords 优先保护防误杀
  const normTitle = String(video.title || '').normalize('NFKC').toLowerCase();
  const normIntro = [video.desc || '', video.intro || '']
    .filter(Boolean)
    .join('\n')
    .normalize('NFKC')
    .toLowerCase();
  const tid = Number.isSafeInteger(Number(video.tid)) ? Number(video.tid) : 0;

  const forceHits = findMatchedKeywords(normTitle, rules.forceDownloadKeywords);
  if (forceHits.length === 0) {
    const titleHits = findMatchedKeywords(normTitle, rules.noteOnlyKeywords);
    const introHits = findMatchedKeywords(normIntro, rules.noteOnlyIntroKeywords);
    const tidMatched = tid > 0 && rules.noteOnlyTids.includes(tid);

    if (titleHits.length > 0 || tidMatched || introHits.length > 0) {
      const reasons = [];
      if (titleHits.length > 0) reasons.push(`标题词：${titleHits.slice(0, 4).join('、')}`);
      if (tidMatched) {
        reasons.push(`分区：${video.tname ? `${video.tname}(${tid})` : `tid=${tid}`}`);
      }
      if (introHits.length > 0) reasons.push(`简介词：${introHits.slice(0, 3).join('、')}`);

      return {
        route: 'note_only',
        shouldDispatchPorter: false,
        shouldWriteNoteIndex: true,
        targetSubdir: '',
        degraded: false,
        reason: `仅留文字索引（${reasons.join('；')}）`,
        matchedKeywords: [...new Set([...titleHits, ...introHits])],
        matchedTid: tidMatched ? tid : null,
        upgradeCandidate: null,
      };
    }
  }

  // 3) 路径 ② series_upgrade（方案 1A：保底收单期 + 推送提级确认卡片）
  if (ugcSeason && ugcSeason.epCount >= rules.minSeasonEpCount) {
    const normSeasonTitle = ugcSeason.title.normalize('NFKC').toLowerCase();
    const excludedSeasonHits = findMatchedKeywords(normSeasonTitle, rules.excludeSeasonKeywords);
    if (excludedSeasonHits.length === 0) {
      const suggestedTargetSubdir = buildSeriesTargetSubdir(
        seriesRootSubdir,
        ownerName || `UP_${ugcSeason.mid || 'unknown'}`,
        ugcSeason.title,
        apiKey
      );
      const canonicalUrl = ugcSeason.mid
        ? `https://space.bilibili.com/${ugcSeason.mid}/lists/${ugcSeason.id}?type=${ugcSeason.kind}`
        : '';
      return {
        route: 'series_upgrade',
        shouldDispatchPorter: true,
        shouldWriteNoteIndex: false,
        targetSubdir: suggestedTargetSubdir,
        degraded: false,
        reason: `发现连载合集《${ugcSeason.title}》（共 ${ugcSeason.epCount} 期），已先保底收下本期并建议提级追更`,
        matchedKeywords: [],
        matchedTid: null,
        upgradeCandidate: {
          mid: ugcSeason.mid,
          ownerName,
          seasonId: ugcSeason.id,
          ...(ugcSeason.kind === 'series'
            ? { kind: 'series', candidateKey: `series:${ugcSeason.mid}:${ugcSeason.id}` } : {}),
          seasonTitle: ugcSeason.title,
          epCount: ugcSeason.epCount,
          suggestedTargetSubdir,
          sampleBvid: String(video.bvid || '').trim(),
          sampleTitle: String(video.title || '').trim(),
          canonicalUrl,
        },
      };
    }
  }

  // 4) 路径 ① single_download（默认兜底：单期精华）
  return {
    route: 'single_download',
    shouldDispatchPorter: true,
    shouldWriteNoteIndex: false,
    targetSubdir: singleSubdir,
    degraded: false,
    reason:
      forceHits.length > 0
        ? `命中必收白名单（${forceHits.slice(0, 3).join('、')}），按单期精华派单防下架`
        : '独立单期视频，自动派单防下架',
    matchedKeywords: [],
    matchedTid: null,
    upgradeCandidate: null,
  };
}

function resolveNoteIndexPath(dataDir, fileName = '', apiKey = '') {
  const safeName =
    sanitizeNoteIndexFilename(fileName || DEFAULT_NOTE_INDEX_FILE, apiKey, true) ||
    DEFAULT_NOTE_INDEX_FILE;
  const root = path.resolve(dataDir);
  const fullPath = path.resolve(root, safeName);
  const rel = path.relative(root, fullPath);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel) || rel.includes(path.sep)) {
    throw new PublicError('文字索引路径越界，已拦截写入。');
  }
  const stat = fs.lstatSync(fullPath, { throwIfNoEntry: false });
  if (stat && (stat.isSymbolicLink() || !stat.isFile())) {
    throw new PublicError('文字索引文件类型异常，已保护原数据。');
  }
  return fullPath;
}

function readJsonlLocal(filePath) {
  let bytes;
  try {
    bytes = fs.readFileSync(filePath);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw new PublicError('无法读取文字索引，已保留原文件。');
  }
  try {
    const raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const rows = [];
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const row = JSON.parse(line);
      if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error();
      rows.push(row);
    }
    return rows;
  } catch {
    throw new PublicError('文字索引格式损坏，已保留原文件。');
  }
}

/**
 * 读取数据目录下的纯文字轻索引账本（triage-notes.jsonl）。
 * @param {string} dataDir
 * @param {{ fileName?: string }} [opts]
 * @returns {Array<object>}
 */
export function readTriageNotes(dataDir, opts = {}) {
  try {
    const filePath = resolveNoteIndexPath(dataDir, opts.fileName || DEFAULT_NOTE_INDEX_FILE);
    return readJsonlLocal(filePath);
  } catch {
    return [];
  }
}

/**
 * 将一条被判定为 note_only 的收藏视频按 BV 号去重追加写入数据目录下的纯文字轻索引账本。
 * 写入前自动脱敏高置信凭据与本机密钥，支持外部注入 store 写锁（如 withStoreLock）与原子落盘。
 * @param {string} dataDir
 * @param {object} rawNote
 * @param {{ fileName?: string, apiKey?: string, withLock?: (dir: string, fn: () => any) => any }} [opts]
 * @returns {{ inserted: boolean, filePath: string, record: object }}
 */
export function appendTriageNote(dataDir, rawNote = {}, opts = {}) {
  const apiKey = typeof opts.apiKey === 'string' ? opts.apiKey : '';
  const effectiveKey = apiKey.length > 4 ? apiKey : '';
  const clean = (val, maxLen = 260) => {
    const text = String(val ?? '').replace(/\s+/g, ' ').trim();
    const key = apiKey.length > 4 || text === apiKey ? apiKey : effectiveKey;
    return redactSecrets(redactHighConfidenceCredentials(text), key).slice(0, maxLen);
  };

  const bvid = String(rawNote.bvid || '').trim();
  if (!bvid) {
    throw new PublicError('写入文字索引缺少有效的 BV 号。');
  }
  // 兼容旧记录的 bv 前缀。BV 后的正文大小写区分不同稿件。
  const noteKey = value => value.trim().replace(/^bv/i, 'BV');
  const bvidKey = noteKey(bvid);

  const run = () => {
    fs.mkdirSync(dataDir, { recursive: true });
    const filePath = resolveNoteIndexPath(dataDir, opts.fileName || DEFAULT_NOTE_INDEX_FILE, apiKey);
    const existing = readJsonlLocal(filePath);
    const found = existing.find(
      (row) => typeof row?.bvid === 'string' && noteKey(row.bvid) === bvidKey
    );
    if (found) {
      return { inserted: false, filePath, record: found };
    }

    const record = {
      schemaVersion: 1,
      bvid,
      title: clean(rawNote.title || bvid, 160),
      author: clean(rawNote.author || '', 80),
      ownerMid: /^\d{1,20}$/.test(String(rawNote.ownerMid || '').trim())
        ? String(rawNote.ownerMid).trim()
        : '',
      url: `https://www.bilibili.com/video/${bvid}`,
      favTime: typeof rawNote.favTime === 'string' ? rawNote.favTime.trim() : '',
      recordedAt:
        typeof rawNote.recordedAt === 'string' && rawNote.recordedAt.trim()
          ? rawNote.recordedAt.trim()
          : new Date().toISOString(),
      sourceId: clean(rawNote.sourceId || '', 60),
      sourceName: clean(rawNote.sourceName || '', 80),
      tid: Number.isSafeInteger(Number(rawNote.tid)) ? Number(rawNote.tid) : 0,
      tname: clean(rawNote.tname || '', 40),
      durationText: clean(rawNote.durationText || '', 24),
      reason: clean(rawNote.reason || '仅留文字索引', 200),
      matchedKeywords: Array.isArray(rawNote.matchedKeywords)
        ? rawNote.matchedKeywords
            .map((k) => clean(k, 40))
            .filter(Boolean)
            .slice(0, 12)
        : [],
      introSnippet: clean(rawNote.introSnippet || rawNote.intro || '', 260),
    };

    const nextRows =
      existing.length >= MAX_NOTE_INDEX_ENTRIES
        ? [...existing.slice(-(MAX_NOTE_INDEX_ENTRIES - 1)), record]
        : [...existing, record];
    const content = nextRows.map((row) => JSON.stringify(row)).join('\n') + '\n';
    atomicWriteLocal(filePath, content);
    return { inserted: true, filePath, record };
  };

  return typeof opts.withLock === 'function' ? opts.withLock(dataDir, run) : run();
}
