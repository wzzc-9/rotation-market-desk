import assert from 'node:assert/strict';
import { after, mock, test } from 'node:test';
import { readFileSync } from 'node:fs';
import { relative } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import Fastify from 'fastify';
import { dailyAssetStrategies } from './asset-rotation-settings.js';

// 只使用内存存储和合成行情，禁止测试连接本地 .env.local 指向的线上数据库。
const realStore = await import('./mysql-store.js');
const objects = new Map<string, string>();
const combinations = new Map<string, Record<string, any>>();
const codes = ['510300', '513100', '518880', '511260'];
const symbols = codes.map((code, index) => ({ code, marketCode: `sh${code}`, name: ['A', 'B', 'C', 'D'][index], category: 'A股宽基' }));
const dates: string[] = [];
for (let time = Date.parse('2015-01-01T00:00:00Z'); time <= Date.parse('2026-01-09T00:00:00Z'); time += 86_400_000) {
  if (![0, 6].includes(new Date(time).getUTCDay())) dates.push(new Date(time).toISOString().slice(0, 10));
}
const histories = new Map(symbols.map((symbol, index) => [symbol.code, dates.map((tradeDate, day) => {
  const close = 10 + index + day / 10000;
  return { etfCode: symbol.code, tradeDate, open: close, close, high: close, low: close, volume: 1000 };
})]));
const storageKey = (path: string) => relative(process.cwd(), path).replaceAll('\\', '/');
for (const strategy of ['asset-rotation', 'asset-rotation-top1', ...dailyAssetStrategies]) {
  for (const file of ['config.json', 'combination-config.json']) objects.set(`data/${strategy}/${file}`, JSON.stringify({ version: 1, updatedAt: '2026-01-09T08:00:00Z', symbols }));
}
const combinationQueries: unknown[][] = [];
mock.module(new URL('./mysql-store.ts', import.meta.url).href, { namedExports: {
  ...realStore,
  isMysqlEnabled: () => true,
  readMysqlObject: (path: string) => objects.get(storageKey(path)) ?? null,
  listMysqlObjects: (directory: string) => [...objects.keys()].filter(key => key.startsWith(storageKey(directory) + '/')),
  queueMysqlObjectWrite: async (path: string, content: string) => { objects.set(storageKey(path), content); },
  queueMysqlObjectDelete: async (path: string) => { objects.delete(storageKey(path)); },
  flushMysqlWrites: async () => undefined,
  replaceMysqlObjects: async (records: { path: string; content: string }[]) => { for (const record of records) objects.set(storageKey(record.path), record.content); },
  activateMysqlStrategyPoolCache: async () => false,
  getMysqlEtfs: async () => new Map(symbols.map(symbol => [symbol.code, symbol])),
  getMysqlEtfDailyPriceHistories: async () => histories,
  upsertMysqlEtfDailyPrices: async () => undefined,
  importCombinationFile: async (path: string, strategy: string, _progress: unknown, documents: { path: string; content: string }[]) => {
    const data = JSON.parse(readFileSync(path, 'utf8'));
    assert.equal(data.strategy, strategy);
    assert.equal(data.rule.frequency, 'daily');
    combinations.set(strategy, data);
    for (const document of documents) objects.set(storageKey(document.path), document.content);
  },
  getMysqlCombinationPage: async (...args: any[]) => {
    combinationQueries.push(args);
    const data = combinations.get(args[0]);
    return data ? { ...data, best: data.combinations[0], page: args[3], pageSize: args[4], sort: args[1], direction: args[2], filters: args[5] } : null;
  },
} });

mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
  const url = new URL(String(input));
  if (url.hostname === 'qt.gtimg.cn') {
    const lines = symbols.map(symbol => {
      const fields = new Array(40).fill('');
      Object.assign(fields, { 1: symbol.name, 2: symbol.code, 3: histories.get(symbol.code)!.at(-1)!.close, 4: histories.get(symbol.code)!.at(-2)!.close,
        5: histories.get(symbol.code)!.at(-1)!.open, 6: '1000', 30: '20260109150000', 33: histories.get(symbol.code)!.at(-1)!.high, 34: histories.get(symbol.code)!.at(-1)!.low });
      return `v_sh${symbol.code}="${fields.join('~')}";`;
    });
    return new Response(lines.join('\n'));
  }
  if (url.hostname === 'proxy.finance.qq.com' || url.hostname === 'web.ifzq.gtimg.cn') {
    const [symbol, , start, end] = url.searchParams.get('param')!.split(',');
    const history = histories.get(symbol === 'sh000001' ? '510300' : symbol.slice(2))!;
    const rows = history.filter(candle => (!start || candle.tradeDate >= start) && (!end || candle.tradeDate <= end));
    return Response.json({ code: 0, data: { [symbol]: { qfqday: rows.map(candle => [candle.tradeDate, candle.open, candle.close, candle.high, candle.low, candle.volume]) } } });
  }
  throw new Error(`测试禁止外部网络请求：${url.hostname}`);
});

const { registerDailyAssetRoutes } = await import('./daily-asset-routes.js');
const app = Fastify();
registerDailyAssetRoutes(app);
after(async () => { await app.close(); mock.restoreAll(); });

test('both daily endpoints build their own backtest and exhaustive combination batch', async () => {
  const parentsBefore = [...objects].filter(([key]) => !key.includes('daily'));
  for (const strategy of dailyAssetStrategies) {
    const snapshot = await app.inject({ url: `/api/strategy/${strategy}` });
    assert.equal(snapshot.statusCode, 200, snapshot.body);
    assert.equal(snapshot.json().backtest.strategy, strategy);
    assert.match(snapshot.json().backtest.version, /daily-v1$/);
    const ranking = await app.inject({ url: `/api/strategy/${strategy}/combinations?sort=five-year&direction=asc&page=2&pageSize=10&codes=518880&fiveYearDrawdown=-25&historyGroup=full` });
    assert.equal(ranking.statusCode, 200, ranking.body);
    assert.equal(ranking.json().rule.frequency, 'daily');
    assert.equal(ranking.json().rule.holdRankLimit, strategy.endsWith('top1') ? 1 : 2);
    assert.equal(ranking.json().totalCombinations, 5);
    assert.ok(combinationQueries.some(args => args[0] === strategy && args[1] === 'five-year' && args[2] === 'asc' && args[3] === 2 && (args[5] as any).codes[0] === '518880' && (args[5] as any).historyGroup === 'full'));
  }
  assert.deepEqual([...objects].filter(([key]) => !key.includes('daily')), parentsBefore);
});

test('daily pool changes remain pending until recalculated and do not change the other strategy', async () => {
  const first = 'asset-rotation-daily-top1';
  const second = 'asset-rotation-daily';
  const secondBefore = objects.get(`data/${second}/config.json`);
  const removed = await app.inject({ method: 'DELETE', url: `/api/strategy/${first}/symbols/511260` });
  assert.equal(removed.statusCode, 200, removed.body);
  assert.equal(removed.json().dirty, true);
  assert.equal(JSON.parse(objects.get(`data/${first}/config.json`)!).symbols.length, 4);
  const recalc = await app.inject({ method: 'POST', url: `/api/strategy/${first}/recalculate` });
  assert.equal(recalc.statusCode, 200, recalc.body);
  assert.equal(recalc.json().poolDraft.dirty, false);
  assert.equal(recalc.json().markets.length, 3);
  assert.equal(objects.get(`data/${second}/config.json`), secondBefore);
  const replaced = await app.inject({ method: 'PUT', url: `/api/strategy/${first}/symbols`, payload: { codes: ['510300', '513100'] } });
  assert.equal(replaced.statusCode, 200, replaced.body);
  assert.equal(replaced.json().symbols.length, 2);
  const invalid = await app.inject({ method: 'PUT', url: `/api/strategy/${first}/symbols`, payload: { codes: ['510300'] } });
  assert.equal(invalid.statusCode, 400);
});

test('daily combination draft is independent and a recalculation activates only that pool', async () => {
  const strategy = 'asset-rotation-daily';
  const otherBefore = objects.get('data/asset-rotation-daily-top1/combination-config.json');
  const removed = await app.inject({ method: 'DELETE', url: `/api/strategy/${strategy}/combinations/symbols/511260` });
  assert.equal(removed.statusCode, 200, removed.body);
  assert.equal(removed.json().dirty, true);
  const recalc = await app.inject({ method: 'POST', url: `/api/strategy/${strategy}/combinations/recalculate?sort=score&pageSize=25` });
  assert.equal(recalc.statusCode, 200, recalc.body);
  assert.equal(recalc.json().poolDraft.dirty, false);
  assert.equal(recalc.json().totalCombinations, 1);
  assert.equal(objects.get('data/asset-rotation-daily-top1/combination-config.json'), otherBefore);
  const invalid = await app.inject({ method: 'DELETE', url: `/api/strategy/${strategy}/combinations/symbols/518880` });
  assert.equal(invalid.statusCode, 400);
});

test('intraday quotes update displayed prices without creating a daily closing signal early', async context => {
  context.mock.timers.enable({ apis: ['Date'], now: new Date('2026-01-09T10:00:00+08:00') });
  const strategy = 'asset-rotation-daily';
  const snapshot = await app.inject({ url: `/api/strategy/${strategy}?refresh=1` });
  assert.equal(snapshot.statusCode, 200, snapshot.body);
  assert.equal(snapshot.json().lastTradingDate, '2026-01-09');
  assert.equal(snapshot.json().yearPerformance.lastTradingDate, '2026-01-08');
  const ranking = await app.inject({ method: 'POST', url: `/api/strategy/${strategy}/combinations/recalculate` });
  assert.equal(ranking.statusCode, 200, ranking.body);
  assert.equal(ranking.json().periods.currentYear.end, '2026-01-08');
  context.mock.timers.setTime(Date.parse('2026-01-09T15:10:00+08:00'));
  const closed = await app.inject({ url: `/api/strategy/${strategy}?refresh=1` });
  assert.equal(closed.statusCode, 200, closed.body);
  assert.equal(closed.json().yearPerformance.lastTradingDate, '2026-01-09');
});

test('after-close startup updates actual daily ranking batches without a manual recalculation request', async context => {
  context.mock.timers.enable({ apis: ['Date'], now: new Date('2026-01-09T10:00:00+08:00') });
  for (const strategy of dailyAssetStrategies) {
    const ranking = await app.inject({ method: 'POST', url: `/api/strategy/${strategy}/combinations/recalculate` });
    assert.equal(ranking.statusCode, 200, ranking.body);
    assert.equal(ranking.json().periods.currentYear.end, '2026-01-08');
  }

  // 模拟持仓和其他策略已完成，两条日度排名仍停在上一交易日；启动时应自动补跑。
  const completedTasks = ['macd-confluence', 'macd-pullback', 'macd-kdj', 'kdj-turning-point', 'volume-signals',
    'ma5-resonance', 'bull-points', 'rotation', 'industry-ma20', 'dual-etf', ...dailyAssetStrategies,
    'rotation-combinations', 'industry-ma20-combinations', 'asset-rotation', 'asset-rotation-top1',
    'asset-rotation-combinations', 'asset-rotation-top1-combinations'];
  const finishedAt = '2026-01-09T07:15:00Z';
  objects.set('data/automation/after-close-status.json', JSON.stringify({ state: 'completed', tradingDate: '20260109', updatedAt: finishedAt,
    tasks: completedTasks.map(id => ({ id, label: id, status: 'completed', finishedAt })),
  }));
  context.mock.timers.setTime(Date.parse('2026-01-09T15:16:00+08:00'));
  const { getAfterCloseSchedulerStatus, startAfterCloseScheduler } = await import('./after-close-scheduler.js');
  const scheduler = await startAfterCloseScheduler({ info: () => undefined, error: () => undefined });
  try {
    for (let attempt = 0; attempt < 500; attempt += 1) {
      const status = getAfterCloseSchedulerStatus();
      if (status.state !== 'running' && dailyAssetStrategies.every(strategy => status.tasks.some(task => task.id === `${strategy}-combinations`))) break;
      await pause(10);
    }
    const status = getAfterCloseSchedulerStatus();
    assert.equal(status.state, 'completed', JSON.stringify(status));
    for (const strategy of dailyAssetStrategies) {
      const ranking = await app.inject({ url: `/api/strategy/${strategy}/combinations?pageSize=1` });
      assert.equal(ranking.statusCode, 200, ranking.body);
      assert.equal(ranking.json().periods.currentYear.end, '2026-01-09');
      assert.equal(status.tasks.find(task => task.id === `${strategy}-combinations`)?.status, 'completed');
    }
  } finally { scheduler.stop(); }
});
