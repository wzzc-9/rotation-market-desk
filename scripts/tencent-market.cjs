const defaultEndpoints = [
  'https://proxy.finance.qq.com/ifzqgtimg/appstock/app/',
  'https://web.ifzq.gtimg.cn/appstock/app/',
  // 部分云服务器的 HTTPS 日线请求会被腾讯 WAF 返回 501；同源公开 HTTP 接口仍可用。
  // 仅在两个 HTTPS 入口均失败时兜底，参数与前复权口径不变，不携带账号或密钥。
  'http://proxy.finance.qq.com/ifzqgtimg/appstock/app/',
];

function createTencentMarketClient({
  fetchImpl = (...args) => fetch(...args),
  now = Date.now,
  timeoutMs = 12_000,
  cooldownMs = 60_000,
  endpoints = defaultEndpoints,
} = {}) {
  const unavailableUntil = new Map();

  return async function fetchTencentMarketJson(path) {
    if (!/^(fqkline\/get|minute\/query)\?/.test(path)) throw new Error('无效的腾讯行情路径');
    const available = endpoints.filter(endpoint => (unavailableUntil.get(endpoint) ?? 0) <= now());
    // 失败入口暂缓访问；所有入口都处于冷却时仍尝试请求，以便恢复后立即可用。
    const candidates = [...available, ...endpoints.filter(endpoint => !available.includes(endpoint))];
    const failures = [];

    for (const endpoint of candidates) {
      try {
        const response = await fetchImpl(`${endpoint}${path}`, {
          headers: { 'User-Agent': 'Mozilla/5.0 rotation-market-desk/1.0' },
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error(`HTTP ${response.status}`);
        }
        const payload = await response.json();
        if (!payload || payload.code !== 0 || !payload.data || typeof payload.data !== 'object' || Array.isArray(payload.data)) {
          throw new Error('返回的行情数据格式无效');
        }
        unavailableUntil.delete(endpoint);
        return payload;
      } catch (error) {
        unavailableUntil.set(endpoint, now() + cooldownMs);
        failures.push(`${new URL(endpoint).origin}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    throw new Error(`腾讯行情入口均不可用（${failures.join('；')}）`);
  };
}

const fetchTencentMarketJson = createTencentMarketClient();
module.exports = { createTencentMarketClient, fetchTencentMarketJson };
