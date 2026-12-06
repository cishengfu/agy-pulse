export const LEARN_CATEGORY_LIST = [
  'game-craft',
  'video-craft',
  'music-craft',
  '3d-pipeline',
  'visual-style',
  'memory',
  'workflow',
  'ui-craft',
  'tools',
  'non-plugin',
];

const BVID_RE = /\b(BV1[0-9A-Za-z]{9}|BV[0-9A-Za-z]{10})\b/i;
const BILI_VIDEO_PATH_RE = /bilibili\.com\/video\/(BV[0-9A-Za-z]{4,16})(?:[/?#]|$)/i;

const TRACKING_QUERY_PARAMS = new Set([
  'spm_id_from',
  'vd_source',
  'from_spmid',
  'share_source',
  'share_medium',
  'share_plat',
  'share_session_id',
  'share_tag',
  'share_times',
  'bbid',
  'ts',
  'buvid',
  'is_story_h5',
  'fbclid',
  'gclid',
]);

const SECRET_QUERY_PARAM =
  /^(?:access[_-]?token|refresh[_-]?token|id[_-]?token|token|api[_-]?key|client[_-]?secret|password|passwd|authorization|private[_-]?token|signature|sig|x-amz-(?:signature|credential|security-token)|x-goog-(?:signature|credential))$/i;

const PLAYLIST_NON_PLUGIN_KEYWORDS = new Set([
  '歌单',
  'playlist',
  '纯音乐合集',
  '循环歌单',
  '助眠音乐',
  'bgm合集',
  '背景音乐合集',
  '听歌',
]);

const MUSIC_PASSIVE_ONLY = new Set(['bgm', 'ost']);

const CATEGORY_RULES = [
  {
    category: 'game-craft',
    label: '游戏工艺',
    keywords: [
      '游戏',
      'game',
      'unity',
      'godot',
      'phaser',
      'canvas',
      '打击感',
      '手感',
      '关卡',
      'rogue',
      '敌人ai',
      '寻路',
      'fsm',
      'hud',
      'rpg',
      '城建',
      '桌宠',
      '试玩',
      '冒险',
    ],
  },
  {
    category: 'video-craft',
    label: '视频制作',
    keywords: [
      '视频制作',
      '剪辑',
      '分镜',
      '运镜',
      '镜头',
      '调色',
      'lut',
      '特效',
      'vfx',
      '配音',
      '旁白',
      'tts',
      '口播',
      'remotion',
      'aigc视频',
      '电影感',
      '卡拍',
    ],
  },
  {
    category: 'music-craft',
    label: '音乐音效',
    keywords: [
      '编曲',
      '配乐',
      'bgm',
      '音效',
      'sfx',
      '混音',
      '母带',
      'lufs',
      'daw',
      'midi',
      'synth',
      '合成器',
      '声学',
      'ducking',
      'ost',
    ],
  },
  {
    category: '3d-pipeline',
    label: '3D 管线',
    keywords: [
      'blender',
      '3d',
      '建模',
      '白膜',
      '渲染',
      '材质',
      '拓扑',
      '骨骼',
      '绑定',
      'vrm',
      'tripo',
      'three.js',
      '植被资产',
    ],
  },
  {
    category: 'visual-style',
    label: '视觉风格',
    keywords: [
      '美学',
      '画风',
      '艺术风格',
      '赛璐璐',
      '太阳朋克',
      'solarpunk',
      '海洋朋克',
      'seapunk',
      '唯美主义',
      '苏维埃波',
      'sovietwave',
      '蒸汽波',
      'vaporwave',
      '水墨',
      '油画',
      '剪纸',
      '风格词典',
    ],
  },
  {
    category: 'memory',
    label: '记忆架构',
    keywords: [
      '记忆税',
      '智能体记忆',
      '长期记忆',
      '记忆架构',
      'memory',
      'rag',
      '向量检索',
      '知识图谱',
      '双链',
      '遗忘',
      '自修',
    ],
  },
  {
    category: 'workflow',
    label: '工程工作流',
    keywords: [
      'agents.md',
      'claude.md',
      'skill',
      '工作流',
      'workflow',
      'harness',
      '编排',
      'multi-agent',
      '多智能体',
      'subagent',
      'sdd',
      '规范驱动',
      '开发范式',
      '许愿式开发',
      '提示词工程',
      'mcp',
      'codex',
      'claude code',
      'antigravity',
    ],
  },
  {
    category: 'ui-craft',
    label: '界面/前端',
    keywords: [
      'ui',
      'ux',
      'css',
      'html',
      '前端',
      '界面',
      '组件',
      '设计系统',
      'tailwind',
      'shadcn',
      'design',
      'lvgl',
      'hmi',
      '嵌入式屏',
      'anti-slop',
      'a11y',
      '排版',
      '字体',
      '网页设计',
    ],
  },
  {
    category: 'tools',
    label: '效率工具',
    keywords: [
      '工具箱',
      '百宝箱',
      '本地工具',
      'cli',
      '桌面自动化',
      'ocr',
      '超分',
      '抠图',
      'firecrawl',
      '抓取',
      '开源项目',
      '开源库',
    ],
  },
  {
    category: 'non-plugin',
    label: '非插件主线',
    keywords: [
      '歌单',
      'playlist',
      '纯音乐合集',
      '循环歌单',
      '助眠音乐',
      'bgm合集',
      '背景音乐合集',
      '听歌',
      'pcb',
      '画板',
      '焊接',
      '电路板',
      '模电',
      '数电',
      '模拟电子',
      '数字电子',
      '电路原理',
      '硬件diy',
      '装机',
      '开箱',
      '单片机焊接',
      '个人网站从设计到发布',
      '0代码用ai做个人作品集',
      '什么是前端',
      '科普',
      '纪录片',
      '公开课',
    ],
  },
];

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildKeywordMatcher(kw) {
  const normalized = kw.normalize('NFKC').toLowerCase();
  const hasAsciiEdgeStart = /^[a-z0-9]/.test(normalized);
  const hasAsciiEdgeEnd = /[a-z0-9]$/.test(normalized);
  if (!hasAsciiEdgeStart && !hasAsciiEdgeEnd) {
    return (text) => text.includes(normalized);
  }
  const pattern =
    (hasAsciiEdgeStart ? '(?<![a-z0-9])' : '') +
    escapeRegExp(normalized) +
    (hasAsciiEdgeEnd ? '(?![a-z0-9])' : '');
  const re = new RegExp(pattern, 'i');
  return (text) => re.test(text);
}

const COMPILED_RULES = CATEGORY_RULES.map((rule) => ({
  ...rule,
  matchers: rule.keywords.map((kw) => ({ kw, test: buildKeywordMatcher(kw) })),
}));

function stripUrlCredentialsBasic(raw) {
  if (typeof raw !== 'string' || !/^https?:\/\//i.test(raw.trim())) return '';
  try {
    const u = new URL(raw.trim());
    u.username = '';
    u.password = '';
    for (const key of [...u.searchParams.keys()]) {
      if (SECRET_QUERY_PARAM.test(key)) u.searchParams.delete(key);
    }
    const fragment = u.hash.slice(1);
    const queryStart = /^[^?&#=]+=/.test(fragment) ? 0 : fragment.indexOf('?') + 1;
    const fragmentQuery = fragment.slice(queryStart);
    if (fragmentQuery.includes('=')) {
      const fields = new URLSearchParams(fragmentQuery);
      let changed = false;
      for (const key of [...fields.keys()]) {
        if (SECRET_QUERY_PARAM.test(key)) {
          fields.delete(key);
          changed = true;
        }
      }
      if (changed) {
        const rest = fields.toString();
        const route = queryStart ? fragment.slice(0, queryStart - 1) : '';
        u.hash = route + (queryStart && rest ? '?' : '') + rest;
      }
    }
    return u.href;
  } catch {
    return '';
  }
}

/**
 * 从 URL / 标题 / 备注中提取小写 B 站 BV 号键（大小写不敏感匹配）。
 * @param {string} rawText
 * @returns {string}
 */
export function extractBvid(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) return '';
  const pathHit = BILI_VIDEO_PATH_RE.exec(rawText);
  if (pathHit?.[1]) return pathHit[1].toLowerCase();
  const hit = BVID_RE.exec(rawText);
  return hit?.[1] ? hit[1].toLowerCase() : '';
}

function extractBiliVideoPart(rawUrl) {
  if (typeof rawUrl !== 'string' || !/^https?:\/\//i.test(rawUrl.trim())) {
    return { isBiliVideo: false, part: '' };
  }
  try {
    const u = new URL(rawUrl.trim());
    const host = u.hostname.toLowerCase().replace(/^(?:www|m)\./, '');
    const isBili = host === 'bilibili.com' || host.endsWith('.bilibili.com');
    if (!isBili || !/^\/video\/BV[0-9A-Za-z]{4,16}(?:\/|$)/i.test(u.pathname)) {
      return { isBiliVideo: false, part: '' };
    }
    const p = u.searchParams.get('p') || '';
    const part = /^[2-9]\d*$/.test(p) ? p : '';
    return { isBiliVideo: true, part };
  } catch {
    return { isBiliVideo: false, part: '' };
  }
}

/**
 * 规范化学习来源 HTTP(S) URL 以用于跨条目去重比对；非法或非 HTTP(S) 链接返回空串。
 * @param {string} rawUrl
 * @param {(url: string) => string} [sanitizeUrl]
 * @returns {string}
 */
export function normalizeSourceUrlKey(rawUrl, sanitizeUrl = stripUrlCredentialsBasic) {
  if (typeof rawUrl !== 'string') return '';
  const cleaned = typeof sanitizeUrl === 'function' ? sanitizeUrl(rawUrl.trim()) : stripUrlCredentialsBasic(rawUrl);
  if (typeof cleaned !== 'string' || !/^https?:\/\//i.test(cleaned.trim())) return '';

  let u;
  try {
    u = new URL(cleaned.trim());
  } catch {
    return '';
  }

  u.username = '';
  u.password = '';
  const host = u.hostname.toLowerCase().replace(/^(?:www|m)\./, '');
  const isBili = host === 'bilibili.com' || host.endsWith('.bilibili.com');

  let pathname = u.pathname || '/';
  if (isBili) {
    pathname = pathname.replace(
      /^(\/video\/)(BV[0-9A-Za-z]{4,16})(?:\/.*)?$/i,
      (_, prefix, bvid) => prefix + bvid.toLowerCase()
    );
  }
  if (pathname.length > 1) {
    pathname = pathname.replace(/\/+$/, '') || '/';
  }

  const keptParams = [];
  for (const [key, value] of u.searchParams.entries()) {
    const lowerKey = key.toLowerCase();
    if (lowerKey.startsWith('utm_') || TRACKING_QUERY_PARAMS.has(lowerKey) || SECRET_QUERY_PARAM.test(lowerKey)) {
      continue;
    }
    if (isBili && lowerKey === 'p' && value === '1') continue;
    keptParams.push([key, value]);
  }
  keptParams.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));

  const search = keptParams.length > 0 ? `?${new URLSearchParams(keptParams).toString()}` : '';
  const port = u.port ? `:${u.port}` : '';
  const hash = u.hash && u.hash !== '#' ? u.hash : '';
  return `${u.protocol.toLowerCase()}//${host}${port}${pathname}${search}${hash}`;
}

function stripTitleAutoTag(rawTitle) {
  return String(rawTitle || '')
    .normalize('NFKC')
    .trim()
    .replace(/^(?:\[自动直通\]\s*)+/, '');
}

/**
 * 规范化标题文本用于去重比较（NFKC、去前缀/空白/标点并转小写）。
 * @param {string} rawTitle
 * @param {string} [sourcePrefix]
 * @returns {string}
 */
export function normalizeTitleKey(rawTitle, sourcePrefix = '') {
  let text = stripTitleAutoTag(rawTitle);
  const prefix = String(sourcePrefix || '').normalize('NFKC').trim();
  if (prefix) {
    for (const sep of [' · ', '·']) {
      if (text.toLowerCase().startsWith((prefix + sep).toLowerCase())) {
        text = text.slice(prefix.length + sep.length);
        break;
      }
    }
  }
  return text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

/**
 * 提取满足最小长度门槛（>= 6 个有效字符）的标题去重键列表。
 * @param {string} rawTitle
 * @param {string} [sourcePrefix]
 * @returns {string[]}
 */
export function extractTitleMatchKeys(rawTitle, sourcePrefix = '') {
  const cleaned = stripTitleAutoTag(rawTitle);
  if (!cleaned) return [];
  const candidates = [cleaned];
  const sepIdx = cleaned.indexOf(' · ');
  if (sepIdx > 0 && sepIdx <= 28) {
    candidates.push(cleaned.slice(sepIdx + 3));
  }
  const keys = new Set();
  for (const cand of candidates) {
    const key = normalizeTitleKey(cand);
    if (key.length >= 6) keys.add(key);
  }
  if (sourcePrefix) {
    const stripped = normalizeTitleKey(cleaned, sourcePrefix);
    if (stripped.length >= 6) keys.add(stripped);
  }
  return Array.from(keys);
}

function extractSourcePrefixFromNotes(notes) {
  const m = /来源：([^｜\n]+)/.exec(String(notes || ''));
  const name = m?.[1]?.trim() || '';
  return name && !name.startsWith('B站') ? name : '';
}

function cleanClassificationTitle(rawTitle, sourceName, notes) {
  let text = stripTitleAutoTag(rawTitle);
  const candidatePrefix = String(sourceName || '').trim() || extractSourcePrefixFromNotes(notes);
  if (candidatePrefix) {
    const prefix = `${candidatePrefix.normalize('NFKC')} · `;
    if (text.toLowerCase().startsWith(prefix.toLowerCase())) {
      text = text.slice(prefix.length);
    }
  }
  return text.normalize('NFKC').toLowerCase();
}

function cleanClassificationExtra(notes, intro, author) {
  const sanitizedNotes = String(notes || '')
    .replace(/\[自动直通\]\s*来自哈基信使\s*\([^)]*\)[｜|]?/g, ' ')
    .replace(/来源：B站(?:公开收藏夹|合集)「[^」]*」/g, ' ')
    .replace(/来源：[^｜\n]+/g, ' ');
  return [sanitizedNotes, intro || '', author || '']
    .join(' ')
    .normalize('NFKC')
    .toLowerCase();
}

/**
 * 纯确定性自动分类打标：显式非 general 分类优先，否则按标题双倍权重 + 备注/简介单倍权重评分。
 * @param {object} input
 * @returns {{ category: string, confidence: string, matchedTags: string[], isNonPlugin: boolean, reason: string }}
 */
export function classifyLearningCandidate(input = {}) {
  const rawCategory = typeof input.targetCategory === 'string' ? input.targetCategory.trim() : '';
  if (rawCategory && rawCategory.toLowerCase() !== 'general') {
    const isNonPlugin = rawCategory.toLowerCase() === 'non-plugin';
    return {
      category: rawCategory,
      confidence: 'explicit',
      matchedTags: [],
      isNonPlugin,
      reason: isNonPlugin
        ? '已显式标记为非插件主线：non-plugin'
        : `沿用预设分类：${rawCategory}`,
    };
  }

  const titleText = cleanClassificationTitle(input.title, input.sourceName, input.notes);
  const extraText = cleanClassificationExtra(
    input.notes,
    input.intro,
    input.sourceAuthor || input.author
  );

  const scored = new Map();
  for (const rule of COMPILED_RULES) {
    let score = 0;
    const matched = [];
    for (const { kw, test } of rule.matchers) {
      const inTitle = titleText ? test(titleText) : false;
      const inExtra = !inTitle && extraText ? test(extraText) : false;
      if (inTitle || inExtra) {
        score += inTitle ? 2 : 1;
        matched.push(kw);
      }
    }
    scored.set(rule.category, { rule, score, matched });
  }

  const nonPluginEntry = scored.get('non-plugin');
  const musicEntry = scored.get('music-craft');
  if (
    nonPluginEntry.score > 0 &&
    nonPluginEntry.matched.some((kw) => PLAYLIST_NON_PLUGIN_KEYWORDS.has(kw)) &&
    musicEntry.score > 0 &&
    musicEntry.matched.every((kw) => MUSIC_PASSIVE_ONLY.has(kw))
  ) {
    musicEntry.score = 0;
    musicEntry.matched = [];
  }

  let best = null;
  for (const entry of scored.values()) {
    if (entry.score <= 0) continue;
    if (!best || entry.score > best.score) {
      best = entry;
    } else if (entry.score === best.score && best.rule.category === 'non-plugin' && entry.rule.category !== 'non-plugin') {
      best = entry;
    }
  }

  if (!best) {
    return {
      category: 'general',
      confidence: 'low',
      matchedTags: [],
      isNonPlugin: false,
      reason: '未命中专项特征词，归为 general',
    };
  }

  return {
    category: best.rule.category,
    confidence: best.score >= 3 ? 'high' : 'medium',
    matchedTags: best.matched,
    isNonPlugin: best.rule.category === 'non-plugin',
    reason: `命中${best.rule.label}特征词：${best.matched.slice(0, 4).join(', ')}`,
  };
}

function buildItemCandidateDescriptor(item, sanitizeUrl) {
  const sourceUrl = typeof item?.sourceUrl === 'string' ? item.sourceUrl : '';
  const title = typeof item?.title === 'string' ? item.title : '';
  const notes = typeof item?.notes === 'string' ? item.notes : '';
  const bvid = extractBvid(sourceUrl) || extractBvid(title) || extractBvid(notes);
  const partInfo = extractBiliVideoPart(sourceUrl);
  const urlKey = normalizeSourceUrlKey(sourceUrl, sanitizeUrl);
  const titleKeys = extractTitleMatchKeys(title);
  return { bvid, partInfo, urlKey, titleKeys };
}

/**
 * 跨全状态扫描已有学习条目（BV 号 -> 规范 URL -> >=6 字规范标题）。
 * @param {Array<object>} items
 * @param {object} candidate
 * @param {{ sanitizeUrl?: (url: string) => string }} [opts]
 */
export function findDuplicateLearningItem(items, candidate, opts = {}) {
  if (!Array.isArray(items) || items.length === 0) return null;
  const sanitizeUrl = typeof opts.sanitizeUrl === 'function' ? opts.sanitizeUrl : stripUrlCredentialsBasic;
  const cand = buildItemCandidateDescriptor(candidate, sanitizeUrl);
  const descriptors = items
    .filter((item) => item && typeof item === 'object')
    .map((item) => ({ item, desc: buildItemCandidateDescriptor(item, sanitizeUrl) }));

  if (cand.bvid) {
    for (const { item, desc } of descriptors) {
      if (desc.bvid !== cand.bvid) continue;
      if (cand.partInfo.isBiliVideo && desc.partInfo.isBiliVideo && cand.partInfo.part !== desc.partInfo.part) {
        continue;
      }
      return { item, matchType: 'bvid', reason: `BV 号重复 (${cand.bvid.toUpperCase()})` };
    }
  }

  if (cand.urlKey) {
    for (const { item, desc } of descriptors) {
      if (desc.urlKey && desc.urlKey === cand.urlKey) {
        return { item, matchType: 'url', reason: '规范化链接重复' };
      }
    }
  }

  if (cand.titleKeys.length > 0) {
    const candSet = new Set(cand.titleKeys);
    for (const { item, desc } of descriptors) {
      if (desc.titleKeys.some((k) => candSet.has(k))) {
        return { item, matchType: 'title', reason: '规范化标题重复' };
      }
    }
  }

  return null;
}
