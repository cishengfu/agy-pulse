import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { finishHook, readHookStdin } from '../lib/hook-io.mjs';
import { evaluatePreInvocationNotice } from '../lib/notifier.mjs';
import { getDataDir } from '../lib/store.mjs';

async function main() {
  try {
    const payload = await readHookStdin(1200);
    if (!payload.conversationId) {
      finishHook({});
      return;
    }

    const res = evaluatePreInvocationNotice(getDataDir(), payload);
    if (res.emit && res.systemMessage) {
      finishHook({
        injectSteps: [
          {
            systemMessage: {
              systemMessage: res.systemMessage,
            },
          },
        ],
      });
    } else {
      finishHook({});
    }
  } catch {
    process.stderr.write('[agy-pulse:PreInvocation] 未能读取未读提醒状态。\n');
    finishHook({});
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
