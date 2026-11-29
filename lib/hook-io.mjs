/**
 * Hook 进程公共 IO：解析完整 JSON 即返回（不依赖宿主关闭 stdin），输出后主动释放 stdin 避免进程挂起。
 */

/**
 * 安全解析为普通对象，失败返回 {}。
 * @param {string} raw
 * @returns {object}
 */
function parsePayload(raw) {
  if (!raw || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * 读取 hook stdin 载荷：每个 chunk 后尝试解析，一旦得到完整 JSON 对象立即返回。
 * @param {number} [timeoutMs]
 * @returns {Promise<object>}
 */
export function readHookStdin(timeoutMs = 1200) {
  return new Promise((resolve) => {
    let data = '';
    let settled = false;
    let bytes = 0;

    const finish = (payload = {}) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.off('data', onData);
      process.stdin.off('end', onEnd);
      process.stdin.off('error', onError);
      process.stdin.pause();
      resolve(payload);
    };

    const onEnd = () => finish(parsePayload(data));
    const onError = () => finish();
    const onData = (chunk) => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > 64 * 1024) return finish();
      data += chunk;
      if (!data.trimEnd().endsWith('}')) return;
      try {
        const parsed = JSON.parse(data);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) finish(parsed);
      } catch {
        // The next chunk may complete the object.
      }
    };
    const timer = setTimeout(onEnd, timeoutMs);

    try {
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', onData);
      process.stdin.once('end', onEnd);
      process.stdin.once('error', onError);
    } catch {
      finish();
    }
  });
}

/**
 * 输出 hook 结果并释放 stdin，保证宿主不关闭 stdin 时进程也能自然退出。
 * @param {object} outputObj
 */
export function finishHook(outputObj) {
  process.stdout.write(JSON.stringify(outputObj ?? {}));
  try {
    process.stdin.pause();
    process.stdin.destroy();
  } catch {
    // 忽略释放失败
  }
}
