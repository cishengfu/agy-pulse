import { PublicError } from './redact.mjs';

const DEFAULT_BASES = {
  gemini: 'https://generativelanguage.googleapis.com/v1beta',
  openai: 'https://api.openai.com/v1',
};

function parseBaseUrl(baseUrl) {
  let url;
  try {
    // URL itself accepts and silently removes embedded tabs and newlines.
    if (typeof baseUrl !== 'string' || !/^https?:\/\//i.test(baseUrl) ||
        /[\s\\?#\u0000-\u001f\u007f]/u.test(baseUrl)) throw new Error();
    url = new URL(baseUrl);
    const local = url.hostname === 'localhost' || url.hostname === 'localhost.' ||
      url.hostname === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(url.hostname);
    if (url.username || url.password ||
        !(url.protocol === 'https:' || (local && url.protocol === 'http:'))) throw new Error();
  } catch {
    throw new PublicError('API Base URL 需使用 HTTPS（本机回环地址也支持 HTTP），并且不能含账号、密码、查询参数或片段。');
  }
  return url;
}

export function validateChatSettings({ provider = 'none', baseUrl = '', model = '' }) {
  if (provider !== 'none' && !Object.hasOwn(DEFAULT_BASES, provider)) {
    throw new PublicError('请选择支持的直聊协议。');
  }
  if (baseUrl !== '') parseBaseUrl(baseUrl);
  // Namespaced IDs (including local model tags) remain valid. Gemini encodes
  // this value as a path segment; OpenAI-compatible APIs receive JSON only.
  if (typeof model !== 'string' || /[\u0000-\u001f\u007f]/u.test(model) ||
      model === '.' || model === '..') {
    throw new PublicError('直聊模型名称无效。');
  }
}

export function chatBaseUrl({ provider, baseUrl }) {
  return parseBaseUrl(baseUrl || DEFAULT_BASES[provider]).href.replace(/\/+$/, '');
}

// Empty scope means a stored credential cannot be used for a request.
export function chatCredentialOrigin(settings) {
  try {
    if (!Object.hasOwn(DEFAULT_BASES, settings.provider)) return '';
    return new URL(chatBaseUrl(settings)).origin;
  } catch {
    return '';
  }
}
