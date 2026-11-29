import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { finishHook, readHookStdin } from '../lib/hook-io.mjs';
import { ensureStore, getDataDir, listMessages } from '../lib/store.mjs';

/**
 * 构建极薄的未读情报开场路标（无未读时返回空字符串，零打扰）。
 * @param {string} [dataDir]
 * @returns {string}
 */
export function buildSessionStartNotice(dataDir = getDataDir()) {
  ensureStore(dataDir);
  const { counts } = listMessages(dataDir, { filter: 'unread', limit: 1 });
  if (!counts.unread) return '';
  // Remote titles belong in the inbox, never in a host system message.
  return `[AGY-Pulse 哈基信使 | 未读情报 ${counts.unread} 条]\n提示：仅在合适时机轻提或待用户询问时调用 pulse_inbox / pulse_open 展开，勿打断当前主线任务。`;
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
  } catch {
    process.stderr.write('[agy-pulse:SessionStart] 未能读取未读状态。\n');
    finishHook({});
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
