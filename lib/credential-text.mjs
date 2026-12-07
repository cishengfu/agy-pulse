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

const SECRET_QUERY_PARAM =
  /^(?:(?:access|refresh|id|auth)[_-]?token|token|api[_-]?key|(?:client|api)[_-]?secret|password|passwd|authorization|private[_-]?token|signature|sig|x-amz-(?:signature|credential|security-token)|x-goog-(?:signature|credential))$/i;

// 仅限工程师入队清洗使用：处理明确的凭据字段，中文自然语言冒号后的说明仍按普通笔记保留。
const CREDENTIAL_ASSIGNMENT = /(?<![\w-])((["']?)(?:api[_-]?key|(?:access|refresh|id|auth|private)[_-]?token|token|(?:client|api)[_-]?secret|password|passwd|密码|口令|密钥|令牌)\2[ \t]*([=:])[ \t]*)("(?:\\.|[^"\\])*(?:"|$)|'(?:\\.|[^'\\])*(?:'|$)|[^\s"'&,;，；|｜<>{}\]]+)/gi;

export function sanitizeSourceUrl(raw, secretKeys = [], keepSpelling = false) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || !/^https?:\/\//i.test(trimmed)) return '';
  try {
    const u = new URL(trimmed);
    const original = u.href;
    u.username = '';
    u.password = '';
    for (const key of [...u.searchParams.keys()]) {
      if (SECRET_QUERY_PARAM.test(key)) u.searchParams.delete(key);
    }
    const fragment = u.hash.slice(1);
    const queryStart = /^[^?&#=]+=/.test(fragment) ? 0 : fragment.indexOf('?') + 1;
    const fragmentFields = new URLSearchParams(fragment.slice(queryStart));
    const secretFields = [...fragmentFields.keys()].filter((key) => SECRET_QUERY_PARAM.test(key));
    if (secretFields.length) {
      for (const key of secretFields) fragmentFields.delete(key);
      const rest = fragmentFields.toString();
      const route = queryStart ? fragment.slice(0, queryStart - 1) : '';
      u.hash = route + (queryStart && rest ? '?' : '') + rest;
    }
    // 非标准字段或路径里的已知凭据无法可靠地替换为仍然可访问的链接。
    const decoded = u.href.replace(/(?:%[\da-f]{2})+/gi, (part) => {
      try { return decodeURIComponent(part); } catch { return part; }
    });
    if (secretKeys.some((key) => key && (u.href.includes(key) || decoded.includes(key))) ||
        redactHighConfidenceCredentials(decoded) !== decoded) return '';
    return keepSpelling && original === u.href ? raw : u.href;
  } catch {
    return '';
  }
}

export function redactCredentialText(value, secretKeys = []) {
  const withSafeLinks = String(value || '').replace(/https?:\/\/[^\s<>"'「」。，｜]+/gi,
    (link) => sanitizeSourceUrl(link, secretKeys, true) || '••••');
  const safe = withSafeLinks.replace(CREDENTIAL_ASSIGNMENT, (match, prefix, fieldQuote, separator, value) => {
    if (separator === ':' && !fieldQuote && /密码|口令|密钥|令牌/u.test(prefix)) return match;
    const quote = /^["']/.test(value) ? value[0] : '';
    return prefix + quote + '••••' + quote;
  });
  return redactHighConfidenceCredentials(safe);
}
