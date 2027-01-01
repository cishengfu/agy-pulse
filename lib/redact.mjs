import { createHash } from 'node:crypto';
import { redactHighConfidenceCredentials } from './credential-text.mjs';

/** Only fixed, application-authored messages belong at a public error boundary. */
export class PublicError extends Error {}

// These literals are fixed by the application's schemas. Their value does not
// come from a credential, even when a local provider accepts a one-letter key.
const enumValues = new Map(Object.entries({
  view: ['feed', 'watchlist', 'settings'],
  filter: ['all', 'unread', 'signal', 'signals', 'deal', 'deals', 'pinned', 'archived'],
  provider: ['none', 'gemini', 'openai'],
  role: ['pulse', 'user', 'assistant'],
  kind: ['signal', 'chat', 'system', 'fav', 'season', 'series'],
  source: ['github-release', 'github-issue', 'rss', 'local-git', 'local-reminder', 'gmail', 'bilibili', 'porter', 'xianyu-radar', 'deal-radar', 'deals', 'system', 'user', 'ai'],
  mode: ['note-only', 'api'],
  type: ['github-repo', 'rss-feed', 'local-repo', 'local-reminder', 'bilibili-source'],
  collector: ['github', 'rss', 'local', 'gmail', 'bilibili'],
  nonPluginPolicy: ['skip_auto', 'tag_only', 'allow'],
  triageMode: ['off', 'three_way'],
  triageRoute: ['already_tracked_series', 'note_only', 'series_upgrade', 'single_download'],
  status: ['pending', 'promoted', 'dismissed'],
  gmailCategory: ['security', 'billing', 'github', 'important', 'other'],
  target: ['scratchpad', 'memory', 'both'],
  recommendedTarget: ['scratchpad', 'memory', 'both'],
  category: ['decision', 'lesson', 'architecture', 'workflow', 'note'],
  draftMode: ['template', 'ai', 'fallback'],
}));

export const isMessageRef = (id) => /^~pulse-[a-f0-9]{64}$/.test(id);
export const messageRef = (id) => '~pulse-' + createHash('sha256').update(id).digest('hex');

/** Redact stored credentials even in legacy text, metadata and dynamic map keys. */
export function redactSecrets(value, ...keys) {
  return redact(value, keys, false);
}

// Only use this projection for known, normalized Pulse response schemas.
export function redactPulseData(value, ...keys) {
  return redact(value, keys, true);
}

function redact(value, keys, pulseSchema) {
  const secrets = [...new Set(keys.filter((key) => typeof key === 'string' && key.length))]
    .sort((a, b) => b.length - a.length);
  if (!secrets.length && !pulseSchema) return value;
  const replacement = secrets.some((key) => '••••'.includes(key)) ? '' : '••••';
  const clean = (text) => {
    if (pulseSchema) text = redactHighConfidenceCredentials(text);
    for (const key of secrets) text = text.replaceAll(key, replacement);
    return text;
  };
  function visit(item, dynamicNames = false) {
    if (typeof item === 'string') return clean(item);
    if (Array.isArray(item)) return item.map((child) => visit(child, dynamicNames));
    if (item === null || typeof item !== 'object') return item;
    return Object.fromEntries(Object.entries(item).map(([name, child]) => {
      if (pulseSchema && !dynamicNames && enumValues.get(name)?.includes(child)) return [name, child];
      if (pulseSchema && !dynamicNames && name === 'noteId' && typeof child === 'string' && /^note-\d{8}-[a-f0-9]{6,}$/.test(child)) {
        return [name, child];
      }
      if (pulseSchema && !dynamicNames && name === 'memoryId' && typeof child === 'string' && /^mem-\d{8}-[a-f0-9]{6,}$/.test(child)) {
        return [name, child];
      }
      if (pulseSchema && !dynamicNames && name === 'revision' && typeof child === 'string' && /^[a-f0-9]{16}$/.test(child)) {
        return [name, child];
      }
      if (pulseSchema && !dynamicNames && name === 'sourceMessageIds' && Array.isArray(child)) {
        return [name, child.map((el) => (typeof el === 'string' && isMessageRef(el) ? el : visit(el, dynamicNames)))];
      }
      if (pulseSchema && !dynamicNames && (name === 'id' || name === 'replyToId') && typeof child === 'string' &&
          item.role && item.kind && (isMessageRef(child) || clean(child) !== child)) {
        return [name, messageRef(child)];
      }
      return [dynamicNames ? clean(name) : name,
        visit(child, dynamicNames || ['meta', 'repoLatestRelease', 'seenKeys', 'rssFeedInit', 'localDirtySince',
          'bilibiliUpgradeCandidates', 'pendingTriageReconcile'].includes(name))];
    }));
  }
  return visit(value);
}
