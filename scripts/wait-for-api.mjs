import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const apiUrl = 'http://127.0.0.1:3001/';

export async function waitForApiReady({
  url = apiUrl,
  timeoutMs = 180_000,
  retryIntervalMs = 500,
  onWaiting = () => undefined,
} = {}) {
  const startedAt = performance.now();
  const deadline = startedAt + timeoutMs;
  let nextNoticeAt = startedAt;

  while (performance.now() < deadline) {
    try {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(Math.max(1, Math.ceil(Math.min(2_000, deadline - performance.now())))),
      });
      const body = await response.json();
      if (response.ok && body?.status === 'ok' && body?.service === 'rotation-market-desk-api') return;
    } catch {
      // 后端初始化完成前连接可能被拒绝，继续等待就绪检查通过。
    }

    const now = performance.now();
    if (now >= nextNoticeAt) {
      onWaiting(Math.floor((now - startedAt) / 1_000));
      nextNoticeAt = now + 10_000;
    }
    const remainingMs = deadline - performance.now();
    if (remainingMs > 0) await delay(Math.min(retryIntervalMs, remainingMs));
  }

  throw new Error(`等待后端 ${url} 就绪超时（${Math.round(timeoutMs / 1_000)} 秒），请检查 [API] 启动日志及 .env.local 中的 MySQL 配置。`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await waitForApiReady({
      onWaiting: (seconds) => console.log(`后端正在初始化，已等待 ${seconds} 秒；就绪后自动启动前端。`),
    });
    console.log('后端已就绪，正在启动前端。');
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
