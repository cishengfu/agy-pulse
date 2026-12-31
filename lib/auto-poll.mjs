import { readConfig, readState } from './store.mjs';

/** 单个 MCP 进程的两个自动巡检定时器，共用服务端的巡检互斥。 */
export function createAutoPoll(runPoll) {
  let autoPollTimer = null;
  let startupTimer = null;

  function stop() {
    if (autoPollTimer) clearInterval(autoPollTimer);
    if (startupTimer) clearTimeout(startupTimer);
    autoPollTimer = startupTimer = null;
  }

  function enabledConfig(dataDir) {
    try {
      const config = readConfig(dataDir);
      if (config.autoPollEnabled) return config;
    } catch {
      process.stderr.write('[agy-pulse:auto-poll] config.json 读取失败，自动巡检已停止。请修复配置后重新启用。\n');
    }
    stop();
    return null;
  }

  function schedule(dataDir, { startup = false } = {}) {
    stop();
    const config = enabledConfig(dataDir);
    if (!config) return;

    const intervalMs = Math.max(5, Number(config.pollIntervalMinutes) || 60) * 60 * 1000;
    function poll() {
      // 等待期间配置可能在另一窗口被关闭或损坏。
      if (!enabledConfig(dataDir)) return;
      runPoll(dataDir).catch(() => {
        process.stderr.write('[agy-pulse:auto-poll] 巡检失败。\n');
      });
    }

    autoPollTimer = setInterval(poll, intervalMs);
    autoPollTimer.unref();
    if (!startup) return;
    const lastMs = Date.parse(readState(dataDir).lastPollAt || '');
    if (!Number.isFinite(lastMs) || Date.now() - lastMs >= intervalMs) {
      startupTimer = setTimeout(() => {
        startupTimer = null;
        poll();
      }, 8000);
      startupTimer.unref();
    }
  }

  return { schedule, stop };
}
