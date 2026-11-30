import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

const calls: string[] = [];
const run = (name: string) => async () => { calls.push(name); };
mock.module(new URL('./market-service.ts', import.meta.url).href, { namedExports: {
  getAssetRotationSnapshot: run('weekly-top2'), getAssetRotationTop1Snapshot: run('weekly-top1'),
  getDailyAssetRotationSnapshot: async (strategy: string, refresh: boolean) => { assert.equal(refresh, true); calls.push(strategy); },
  getBullPointSnapshot: run('bull'), getDualEtfSnapshot: run('dual'), getIndustryMa20Snapshot: run('industry'),
  getKdjTurningPointSnapshot: run('kdj'), getMacdConfluenceSnapshot: run('macd'), getMacdKdjSnapshot: run('macd-kdj'),
  getMacdPullbackSnapshot: run('pullback'), getMa5ResonanceSnapshot: run('ma5'), getRotationSnapshot: run('rotation'), getVolumeSnapshot: run('volume'),
  isChinaTradingDay: async (date: string) => date !== '20261001',
} });
mock.module(new URL('./mysql-store.ts', import.meta.url).href, { namedExports: {
  flushMysqlWrites: async () => undefined, queueMysqlObjectWrite: async () => undefined, readMysqlObject: () => null,
} });
const { runAfterCloseCalculations } = await import('./after-close-scheduler.js');
const logger = { info: () => undefined, error: () => undefined };

test('Monday runs both daily asset strategies without weekly strategies', async () => {
  calls.length = 0;
  const result = await runAfterCloseCalculations(logger, new Date('2026-11-30T15:16:00+08:00'));
  assert.equal(result.state, 'completed');
  assert.equal(result.tasks.length, 12);
  assert.ok(calls.includes('asset-rotation-daily-top1'));
  assert.ok(calls.includes('asset-rotation-daily'));
  assert.ok(!calls.includes('weekly-top1') && !calls.includes('weekly-top2'));
});

test('Friday runs daily and weekly asset strategies once each', async () => {
  calls.length = 0;
  const result = await runAfterCloseCalculations(logger, new Date('2026-11-27T15:16:00+08:00'));
  assert.equal(result.state, 'completed');
  assert.equal(result.tasks.length, 14);
  for (const id of ['weekly-top1', 'weekly-top2', 'asset-rotation-daily-top1', 'asset-rotation-daily']) {
    assert.equal(calls.filter(value => value === id).length, 1);
  }
});

test('weekends and exchange holidays skip the two new daily strategies too', async () => {
  for (const date of ['2026-11-28', '2026-10-01']) {
    calls.length = 0;
    const result = await runAfterCloseCalculations(logger, new Date(`${date}T15:16:00+08:00`));
    assert.equal(result.state, 'skipped');
    assert.deepEqual(calls, []);
  }
});
