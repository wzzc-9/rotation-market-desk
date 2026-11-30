import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { calculateAssetRotationYearPerformance } from './market-service.js';
import { dailyAssetEnvironment } from './asset-rotation-settings.js';
import { ensureDailyAssetDefaults } from './mysql-store.js';
import { persistRelationalObject } from './relational-store.js';

const dates: string[] = [];
for (let time = Date.parse('2015-01-01T00:00:00Z'); time <= Date.parse('2025-01-10T00:00:00Z'); time += 86_400_000) {
  const date = new Date(time);
  if ([0, 6].includes(date.getUTCDay()) || date.toISOString().slice(0, 10) === '2025-01-01') continue;
  dates.push(date.toISOString().slice(0, 10));
}
const symbols = ['510300', '513100', '518880'].map((code, index) => ({ code, marketCode: `sh${code}`, name: ['A', 'B', 'C'][index], category: 'A股宽基' as const }));
const prices: Record<string, number[]> = {
  '2025-01-03': [11, 10, 10],
  '2025-01-06': [11, 12, 10],
  '2025-01-07': [9, 12, 10],
  '2025-01-08': [8, 8, 8],
  '2025-01-09': [7, 7, 7],
  '2025-01-10': [7, 7, 7],
};
const markets = symbols.map((symbol, index) => {
  const history = dates.map(date => {
    const close = prices[date]?.[index] ?? 10;
    return { date, open: close, close, high: close, low: close, volume: 1000 };
  });
  return { ...symbol, history, candles: history.slice(-90), rawLastDate: dates.at(-1)! };
});
const workspace = mkdtempSync(resolve(tmpdir(), 'rotation-daily-test-'));
after(() => rmSync(workspace, { recursive: true, force: true }));

test('daily top1 switches on Monday; daily top2 retains second place and exits below MA28', () => {
  const first = calculateAssetRotationYearPerformance(markets, 1, 'daily');
  const second = calculateAssetRotationYearPerformance(markets, 2, 'daily');
  assert.deepEqual(first.nodes.map(node => [node.date, node.action, node.toCode]), [
    ['2025-01-06', '轮换', '513100'], ['2025-01-08', '清仓', null],
  ]);
  assert.deepEqual(second.nodes.map(node => [node.date, node.action, node.toCode]), [
    ['2025-01-07', '轮换', '513100'], ['2025-01-08', '清仓', null],
  ]);
  // Monday's new leader does not receive Monday's already-finished return.
  assert.equal(first.equityCurve.find(point => point.date === '2025-01-06')!.returnRate, 10);
  assert.equal(first.equityCurve.find(point => point.date === '2025-01-07')!.returnRate, 10);
  assert.equal(second.equityCurve.find(point => point.date === '2025-01-07')!.returnRate, -10);
  assert.equal(first.cumulativeReturn, -26.67);
  assert.equal(second.cumulativeReturn, -40);
  assert.equal(first.currentHolding, null);
  assert.equal(second.currentHolding, null);
});

test('both weekly versions continue to review only on the last trading day of a week', () => {
  for (const rank of [1, 2]) {
    const result = calculateAssetRotationYearPerformance(markets, rank);
    assert.deepEqual(result.nodes.map(node => [node.date, node.action]), [['2025-01-10', '清仓']]);
    assert.equal(result.cumulativeReturn, -30);
  }
});

test('daily top2 switches when its position falls to third even while above MA28', () => {
  const changed = markets.map((market, index) => ({ ...market, history: market.history.map(candle =>
    candle.date === '2025-01-07' ? { ...candle, close: [11, 13, 12][index] } : candle) }));
  const result = calculateAssetRotationYearPerformance(changed, 2, 'daily');
  assert.equal(result.nodes[0].date, '2025-01-07');
  assert.equal(result.nodes[0].toCode, '513100');
});

test('daily review skips missing sessions and uses the next available close', () => {
  const changed = markets.map(market => ({ ...market, history: market.history.filter(candle => candle.date !== '2025-01-06') }));
  const result = calculateAssetRotationYearPerformance(changed, 1, 'daily');
  assert.equal(result.nodes[0].date, '2025-01-07');
  assert.ok(!result.equityCurve.some(point => point.date === '2025-01-06'));
});

test('backtest, exhaustive combinations and live year nodes use the same daily and weekly rules', () => {
  for (const [strategy, rank, frequency] of [
    ['asset-rotation', 2, 'weekly'], ['asset-rotation-top1', 1, 'weekly'],
    ['asset-rotation-daily', 2, 'daily'], ['asset-rotation-daily-top1', 1, 'daily'],
  ] as const) {
    const directory = resolve(workspace, 'data', strategy);
    mkdirSync(resolve(directory, 'history'), { recursive: true });
    const config = { version: 1, updatedAt: '2025-01-10T08:00:00Z', symbols };
    for (const file of ['config.json', 'combination-config.json']) writeFileSync(resolve(directory, file), JSON.stringify(config));
    for (const market of markets) writeFileSync(resolve(directory, 'history', `${market.code}.json`), JSON.stringify({ code: market.code, name: market.name,
      rows: market.history.map(candle => [candle.date, candle.open, candle.close, candle.high, candle.low, candle.volume]),
    }));
    const env = { ...process.env, ROTATION_CALCULATION_ROOT: workspace,
      ASSET_ROTATION_DIRECTORY: strategy, ASSET_ROTATION_STRATEGY: strategy,
      ASSET_ROTATION_HOLD_RANK_LIMIT: String(rank), ASSET_ROTATION_FREQUENCY: frequency,
      ASSET_ROTATION_BACKTEST_VERSION: `${strategy}-test`, ASSET_ROTATION_COMBINATIONS_VERSION: `${strategy}-test`,
    };
    for (const script of ['backtest-asset-rotation.cjs', 'optimize-asset-rotation.cjs']) execFileSync(process.execPath, [resolve('scripts', script)], { env, timeout: 30000, stdio: 'pipe' });
    const backtest = JSON.parse(readFileSync(resolve(directory, 'backtest.json'), 'utf8'));
    const combinations = JSON.parse(readFileSync(resolve(directory, 'combinations.json'), 'utf8'));
    const live = calculateAssetRotationYearPerformance(markets, rank, frequency);
    assert.equal(backtest.strategy, strategy);
    assert.equal(combinations.strategy, strategy);
    assert.equal(combinations.rule.frequency, frequency);
    assert.equal(combinations.rule.holdRankLimit, rank);
    assert.equal(combinations.combinations.length, 1);
    assert.ok(Math.abs(backtest.annualReturns.at(-1).returnRate - live.cumulativeReturn) < 0.01);
    assert.ok(Math.abs(combinations.combinations[0].currentYearReturn - live.cumulativeReturn) < 0.01);
    assert.equal(combinations.combinations[0].currentYearTrades, live.nodeCount);
  }
});

test('daily calculation environments have independent directories, versions, and thresholds', () => {
  const first = dailyAssetEnvironment('asset-rotation-daily-top1');
  const second = dailyAssetEnvironment('asset-rotation-daily');
  assert.equal(first.ASSET_ROTATION_HOLD_RANK_LIMIT, '1');
  assert.equal(second.ASSET_ROTATION_HOLD_RANK_LIMIT, '2');
  assert.equal(first.ASSET_ROTATION_FREQUENCY, 'daily');
  assert.notEqual(first.ASSET_ROTATION_DIRECTORY, second.ASSET_ROTATION_DIRECTORY);
  assert.notEqual(first.ASSET_ROTATION_BACKTEST_VERSION, second.ASSET_ROTATION_BACKTEST_VERSION);
});

function captureDatabase() {
  const calls: { sql: string; values: unknown[] }[] = [];
  const db = {
    execute: async (sql: string, values: unknown[] = []) => { calls.push({ sql, values }); return [{ affectedRows: 1 }, []]; },
    query: async (sql: string, values: unknown[] = []) => { calls.push({ sql, values }); return [[{ id: 1 }], []]; },
  };
  return { db: db as never, calls };
}

test('daily pools clone their own weekly parents only when absent', async () => {
  const objects = new Map<string, string>();
  for (const source of ['asset-rotation', 'asset-rotation-top1']) {
    for (const file of ['config.json', 'combination-config.json']) objects.set(`data/${source}/${file}`, JSON.stringify({ version: 5, updatedAt: '2025-01-01', symbols: source.endsWith('top1') ? [...symbols].reverse() : symbols }));
  }
  const { db, calls } = captureDatabase();
  assert.equal(await ensureDailyAssetDefaults(db, objects), true);
  const poolWrites = calls.filter(call => call.sql.includes('INSERT INTO strategy_configs'));
  assert.equal(poolWrites.length, 4);
  assert.deepEqual(new Set(poolWrites.map(call => call.values[0])), new Set(['asset-rotation-daily', 'asset-rotation-daily-top1']));
  for (const strategy of ['asset-rotation-daily', 'asset-rotation-daily-top1']) {
    for (const file of ['config.json', 'combination-config.json']) objects.set(`data/${strategy}/${file}`, '{}');
  }
  calls.length = 0;
  assert.equal(await ensureDailyAssetDefaults(db, objects), false);
  assert.equal(calls.length, 0);
});

test('daily histories, backtests and year nodes persist under separate strategy codes', async () => {
  for (const strategy of ['asset-rotation-daily', 'asset-rotation-daily-top1']) {
    const { db, calls } = captureDatabase();
    const common = { version: 'test', generatedAt: '2025-01-10T08:00:00Z', calculatedAt: '2025-01-10T08:00:00Z', symbols, configVersion: 1 };
    await persistRelationalObject(db, `data/${strategy}/history/510300.json`, JSON.stringify({ code: '510300', name: 'A', rows: [] }));
    await persistRelationalObject(db, `data/${strategy}/backtest.json`, JSON.stringify({ ...common, period: { start: '2016-01-04', end: '2025-01-10' }, summary: { cumulativeReturn: 0, annualizedReturn: 0, positiveYears: 0, worstDrawdown: 0 }, annualReturns: [] }));
    await persistRelationalObject(db, `data/${strategy}/year-performance/2025.json`, JSON.stringify({ ...common, ...calculateAssetRotationYearPerformance(markets, strategy.endsWith('top1') ? 1 : 2, 'daily') }));
    for (const table of ['strategy_history_etfs', 'strategy_backtests', 'strategy_year_performance']) {
      const write = calls.find(call => call.sql.includes(`INSERT INTO ${table}`));
      assert.equal(write?.values[0], strategy);
    }
  }
});
