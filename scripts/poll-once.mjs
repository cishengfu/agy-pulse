#!/usr/bin/env node
import { runPulsePoll } from '../lib/collectors/index.mjs';
import { getDataDir, readSecrets } from '../lib/store.mjs';
import { redactSecrets } from '../lib/redact.mjs';

async function main() {
  const dataDir = getDataDir();
  console.log('[哈基信使] 开始执行零 Token 巡检。');
  const key = readSecrets(dataDir).apiKey;
  const deadlineMs = Number(process.env.AGY_PULSE_DEADLINE_MS) || undefined;
  const res = redactSecrets(await runPulsePoll(dataDir, { deadlineMs }), key, readSecrets(dataDir).apiKey);
  if (!res.ok) {
    console.error(`[哈基信使] 巡检失败：${res.error}`);
    process.exitCode = 1;
    return;
  }

  console.log(`[哈基信使] ${res.summary}`);
  if (res.warnings?.length) {
    for (const w of res.warnings) {
      console.warn(`  [警告] ${w}`);
    }
  }
  if (res.addedMessages?.length) {
    console.log('新增动态列表：');
    for (const m of res.addedMessages) {
      console.log(`  - [${m.source}] ${m.title}`);
      if (m.url) console.log(`    ${m.url}`);
    }
  }
}

main().catch(() => {
  console.error('[agy-pulse:poll] 巡检失败，请检查本地数据目录和 gh 设置。');
  process.exit(1);
});
