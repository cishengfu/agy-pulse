import { finishHook, readHookStdin } from '../lib/hook-io.mjs';
import { ensureStore, getDataDir, listMessages } from '../lib/store.mjs';

const MAX_INJECT_CHARS = 350;

/**
 * 构建极薄的未读情报开场路标（无未读时返回空字符串，零打扰）。
 * @param {string} [dataDir]
 * @returns {string}
 */
export function buildSessionStartNotice(dataDir = getDataDir()) {
  ensureStore(dataDir);
  const { messages, counts } = listMessages(dataDir, { filter: 'unread', limit: 3 });
  if (!counts.unread || messages.length === 0) {
    return '';
  }

  const lines = [`[AGY-Pulse 哈基信使 | 未读情报 ${counts.unread} 条]`];
  for (const m of messages.slice(-2).reverse()) {
    const src = m.meta?.repo || m.source || 'pulse';
    const shortTitle = m.title.length > 56 ? `${m.title.slice(0, 55)}…` : m.title;
    lines.push(`- ${shortTitle}（${src}）`);
  }
  lines.push('提示：仅在合适时机轻提或待用户询问时调用 pulse_inbox / pulse_open 展开，勿打断当前主线任务。');

  const text = lines.join('\n');
  if (text.length <= MAX_INJECT_CHARS) return text;
  return `${text.slice(0, MAX_INJECT_CHARS - 1)}…`;
}

async function main() {
  try {
    await readHookStdin(1500);
    const notice = buildSessionStartNotice(getDataDir());
    if (notice) {
      finishHook({
        injectSteps: [
          {
            systemMessage: {
              systemMessage: notice,
            },
          },
        ],
      });
    } else {
      finishHook({});
    }
  } catch (err) {
    process.stderr.write(`[agy-pulse:SessionStart] ${err?.message || err}\n`);
    finishHook({});
  }
}

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop());
if (isMain || process.argv[1]?.endsWith('hook-session-start.mjs')) {
  main();
}
