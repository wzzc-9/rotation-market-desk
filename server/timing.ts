import { fetchTencentMarketJson } from '../scripts/tencent-market.cjs';

async function prices(code: string) {
  const data = new Map<string, number>();
  const now = new Date(Date.now() + 8 * 3600000);
  for (let year = 2010; year <= now.getUTCFullYear(); year += 4) {
    const end = year + 3 < now.getUTCFullYear() ? (year + 3) + '-12-31' : '';
    const path = 'fqkline/get?param=' + code + ',day,' + year + '-01-01,' + end + ',1250,qfq';
    const payload = await fetchTencentMarketJson(path) as { data: Record<string, { day?: string[][] }> };
    const rows = payload.data[code]?.day ?? [];
    if (end && rows.length < 800) throw new Error('指数历史不完整，请重试');
    for (const [date,, value] of rows) {
      if (Number(value) > 0 && date >= '2010-06-01') data.set(date, Number(value));
    }
  }
  return data;
}

async function load() {
  const [growth, dividend] = await Promise.all(['sz399006','sh000922'].map(prices));
  const rows = [...growth.keys()].filter(date => dividend.has(date)).sort()
    .map(date => ({ date, growth: growth.get(date)!, dividend: dividend.get(date)! }));
  if (rows.length < 1250 || rows[0].date > '2010-06-02') throw new Error('两指数共同历史不足');
  return rows;
}

let pending: ReturnType<typeof load> | undefined;
let expires = 0;
export function timingHistory(refresh = false) {
  if (!pending || (expires && (refresh || Date.now() >= expires))) {
    expires = 0;
    pending = load().then(rows => {
      expires = Date.now() + 300000;
      return rows;
    }).catch(error => {
      pending = undefined;
      throw error;
    });
  }
  return pending;
}
