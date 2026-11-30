// 仅匹配高置信度真实凭据（私钥块、已知平台 Token、Authorization/Bearer 头、URL user:pass@），
// 严禁匹配宽泛中文词（密码/口令/令牌/密钥）或普通 URL 查询参数，避免误杀日常笔记。
const PRIVATE_KEY = /-----BEGIN ([A-Z0-9 ]*(?:PRIVATE KEY|PRIVATE KEY BLOCK))-----[\s\S]*?(?:-----END \1-----|$)/gi;
const KNOWN_TOKEN = /\b(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|AIza[A-Za-z0-9_-]{25,}|sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{16,}|AKIA[A-Z0-9]{16})\b/g;
const AUTH_HEADER = /(\b(?:proxy-)?authorization["']?[ \t]*[:=][ \t]*["']?(?:bearer|basic)[ \t]+)[A-Za-z0-9._~+/=-]+/gi;
const BEARER = /(\bbearer[ \t]+)[A-Za-z0-9._~+/=-]{8,}/gi;
const USERINFO = /(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/?#@]+:[^\s/?#@]+@/gi;
const MASK = '••••';

export function redactHighConfidenceCredentials(value) {
  if (typeof value !== 'string' || !value) return value;
  return value
    .replace(PRIVATE_KEY, MASK)
    .replace(KNOWN_TOKEN, MASK)
    .replace(AUTH_HEADER, '$1' + MASK)
    .replace(BEARER, '$1' + MASK)
    .replace(USERINFO, '$1' + MASK + '@');
}
