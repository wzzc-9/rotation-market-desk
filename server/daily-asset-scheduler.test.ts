import assert from 'node:assert/strict';
import { after, mock, test } from 'node:test';

const calls: string[] = [];
const failures = new Set<string>();
const staleRankings = new Set<string>();
let tradingDate = '';
let savedStatus: string | null = null;
const run = (name: string) => async () => {
  calls.push(name);
  if (failures.has(name)) throw new Error(`${name} 暂时失败`);
};
mock.module(new URL('./market-service.ts', import.meta.url).href, { namedExports: {
  getAssetRotationSnapshot: run('weekly-top2'), getAssetRotationTop1Snapshot: run('weekly-top1'),
  getDailyAssetRotationSnapshot: async (strategy: string, refresh: boolean) => { assert.equal(refresh, true); calls.push(strategy); },
  getBullPointSnapshot: run('bull'), getDualEtfSnapshot: run('dual'), getIndustryMa20Snapshot: run('industry'),
  getKdjTurningPointSnapshot: run('kdj'), getMacdConfluenceSnapshot: run('macd'), getMacdKdjSnapshot: run('macd-kdj'),
  getMacdPullbackSnapshot: run('pullback'), getMa5ResonanceSnapshot: run('ma5'), getRotationSnapshot: run('rotation'), getVolumeSnapshot: run('volume'),
  recalculateRotationCombinationPool: run('rotation-combinations'),
  recalculateIndustryMa20CombinationPool: run('industry-ma20-combinations'),
  recalculateAssetCombinationPool: run('asset-rotation-combinations'),
  recalculateAssetRotationTop1CombinationPool: run('asset-rotation-top1-combinations'),
  recalculateDailyAssetCombinations: (strategy: string) => run(`${strategy}-combinations`)(),
  isChinaTradingDay: async (date: string) => !['20261001', '20261002'].includes(date),
} });
mock.module(new URL('./mysql-store.ts', import.meta.url).href, { namedExports: {
  flushMysqlWrites: async () => undefined,
  queueMysqlObjectWrite: async (_path: string, value: string) => { savedStatus = value; },
  readMysqlObject: () => savedStatus,
  getMysqlCombinationPage: async (strategy: string) => ({ periods: { currentYear: { end: staleRankings.has(strategy) ? '2026-01-01' : tradingDate } } }),
} });
const { runAfterCloseCalculations, startAfterCloseScheduler, getAfterCloseSchedulerStatus } = await import('./after-close-scheduler.js');
const logger = { info: () => undefined, error: () => undefined };
const dailyRankings = ['rotation', 'industry-ma20', 'asset-rotation-daily-top1', 'asset-rotation-daily'];

function prepare(date: string) {
  calls.length = 0;
  failures.clear();
  staleRankings.clear();
  tradingDate = date;
}

after(() => mock.restoreAll());

test('Monday refreshes daily snapshots and all four daily combination rankings in sequence', async () => {
  prepare('2026-11-30');
  const result = await runAfterCloseCalculations(logger, new Date('2026-11-30T15:16:00+08:00'));
  assert.equal(result.state, 'completed');
  assert.equal(result.tasks.length, 16);
  assert.ok(calls.includes('asset-rotation-daily-top1'));
  assert.ok(calls.includes('asset-rotation-daily'));
  assert.ok(!calls.includes('weekly-top1') && !calls.includes('weekly-top2'));
  for (const strategy of dailyRankings) {
    const snapshot = strategy === 'industry-ma20' ? 'industry' : strategy;
    assert.ok(calls.indexOf(`${strategy}-combinations`) > calls.indexOf(snapshot));
    assert.equal(calls.filter(value => value === `${strategy}-combinations`).length, 1);
    assert.equal(result.tasks.find(task => task.id === `${strategy}-combinations`)?.status, 'completed');
  }
  assert.ok(!calls.includes('asset-rotation-combinations') && !calls.includes('asset-rotation-top1-combinations'));
  calls.length = 0;
  await runAfterCloseCalculations(logger, new Date('2026-11-30T16:00:00+08:00'));
  assert.deepEqual(calls, []);
});

test('Friday refreshes daily and weekly snapshots and all six rankings once each', async () => {
  prepare('2026-11-27');
  const result = await runAfterCloseCalculations(logger, new Date('2026-11-27T15:16:00+08:00'));
  assert.equal(result.state, 'completed');
  assert.equal(result.tasks.length, 20);
  for (const id of ['weekly-top1', 'weekly-top2', 'asset-rotation-daily-top1', 'asset-rotation-daily']) {
    assert.equal(calls.filter(value => value === id).length, 1);
  }
  for (const strategy of [...dailyRankings, 'asset-rotation', 'asset-rotation-top1']) {
    assert.equal(calls.filter(value => value === `${strategy}-combinations`).length, 1);
  }
});

test('weekends and exchange holidays skip the two new daily strategies too', async () => {
  for (const date of ['2026-11-28', '2026-10-01', '2026-10-02']) {
    calls.length = 0;
    const result = await runAfterCloseCalculations(logger, new Date(`${date}T15:16:00+08:00`));
    assert.equal(result.state, 'skipped');
    assert.deepEqual(calls, []);
  }
});

test('a failed ranking does not stop later strategies and only failed tasks are retried', async () => {
  prepare('2026-12-01');
  failures.add('asset-rotation-daily-top1-combinations');
  failures.add('macd');
  const date = new Date('2026-12-01T15:16:00+08:00');
  const failed = await runAfterCloseCalculations(logger, date);
  assert.equal(failed.state, 'completed_with_errors');
  assert.equal(failed.tasks.find(task => task.id === 'asset-rotation-daily-top1')?.status, 'completed');
  assert.equal(failed.tasks.find(task => task.id === 'asset-rotation-daily-top1-combinations')?.status, 'failed');
  assert.equal(failed.tasks.find(task => task.id === 'asset-rotation-daily-combinations')?.status, 'completed');
  calls.length = 0;
  failures.clear();
  const retried = await runAfterCloseCalculations(logger, date);
  assert.equal(retried.state, 'completed');
  assert.deepEqual(calls, ['macd', 'asset-rotation-daily-top1-combinations']);
});

test('a stale saved ranking is reported as failed even if recalculation returns successfully', async () => {
  prepare('2026-12-02');
  staleRankings.add('asset-rotation-daily');
  const date = new Date('2026-12-02T15:16:00+08:00');
  const failed = await runAfterCloseCalculations(logger, date);
  const ranking = failed.tasks.find(task => task.id === 'asset-rotation-daily-combinations');
  assert.equal(failed.state, 'completed_with_errors');
  assert.equal(ranking?.status, 'failed');
  assert.match(ranking?.error ?? '', /排名.*2026-01-01.*2026-12-02/);
  staleRankings.clear();
  calls.length = 0;
  const retried = await runAfterCloseCalculations(logger, date);
  assert.equal(retried.state, 'completed');
  assert.deepEqual(calls, ['asset-rotation-daily-combinations']);
});

test('the 15:15 timer refreshes rankings without any manual calculation call', async context => {
  prepare('2026-12-03');
  savedStatus = null;
  context.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date('2026-12-03T15:14:59+08:00') });
  const scheduler = await startAfterCloseScheduler(logger);
  try {
    assert.deepEqual(calls, []);
    context.mock.timers.tick(1_000);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(getAfterCloseSchedulerStatus().state, 'completed');
    for (const strategy of dailyRankings) assert.ok(calls.includes(`${strategy}-combinations`));
  } finally { scheduler.stop(); }
});

test('restart after close supplements missing rankings in a status completed by the old version', async context => {
  prepare('2026-12-03');
  const previous = JSON.parse(savedStatus!);
  previous.tasks = previous.tasks.filter((task: { id: string }) => !task.id.endsWith('-combinations'));
  previous.state = 'completed';
  savedStatus = JSON.stringify(previous);
  context.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-03T16:00:00+08:00') });
  const scheduler = await startAfterCloseScheduler(logger);
  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(getAfterCloseSchedulerStatus().state, 'completed');
    assert.deepEqual(calls, dailyRankings.map(strategy => `${strategy}-combinations`));
  } finally { scheduler.stop(); }
});
