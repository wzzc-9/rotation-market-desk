import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Pool } from 'mysql2/promise';
import { createScoringSchema, loadRobustResults, loadRobustScoring, saveRobustResults, saveRobustScoring } from './combination-scoring-store.js';
import type { RobustCombinationMetrics, RobustScoring } from '../shared/combination-scoring.js';

// 用内存 SQL 边界验证写入参数和读取映射，禁止连接 .env.local 指向的数据库。
function memoryDatabase() {
  const tables = new Map<string, Record<string, unknown>[]>();
  const columns = new Map<string, string[]>();
  const query = async (sql: string, values: unknown[] = []) => {
    const create = /CREATE TABLE IF NOT EXISTS (\w+) \(([\s\S]*)\) ENGINE/.exec(sql);
    if (create) {
      columns.set(create[1], create[2].split('\n').map(line => /^\s*(\w+)\s+(?:BIGINT|VARCHAR|SMALLINT|DECIMAL|INT|DATE|TINYINT)\b/.exec(line)?.[1]).filter((column): column is string => Boolean(column)));
      tables.set(create[1], []);
      return [[], []];
    }
    const insert = /INSERT INTO (\w+) VALUES/.exec(sql);
    if (insert) {
      const fields = columns.get(insert[1])!;
      assert.equal(values.length % fields.length, 0, sql);
      for (let i = 0; i < values.length; i += fields.length) tables.get(insert[1])!.push(Object.fromEntries(fields.map((field, offset) => [field, values[i + offset]])));
      return [{ affectedRows: values.length / fields.length }, []];
    }
    const select = /SELECT \* FROM (\w+) WHERE (run_id|result_id)/.exec(sql);
    assert.ok(select, sql);
    const wanted = Array.isArray(values[0]) ? values[0] : [values[0]];
    return [tables.get(select[1])!.filter(row => wanted.includes(row[select[2]])), []];
  };
  return { database: { query, execute: query } as unknown as Pool, tables };
}

const metrics: RobustCombinationMetrics = {
  historyGroup: 'full', historyStart: '2015-03-01', historyEnd: '2026-12-02', scoreStart: '2021-12-02', windowCount: 49,
  rollingReturnMedian: 12.25, rollingReturnP10: -5, rollingDrawdownP90: 21, recoveryDays: 220, ongoingRecoveryDays: 33,
  netReturn: 66, netAnnualizedReturn: 10.25, costStressReturn: 62,
  percentiles: { returnMedian: 80, returnP10: 70, drawdown: 60, recovery: 50 },
};

test('new relational tables round trip cost settings, grouped indicators, forward portfolios and selected combinations', async () => {
  const { database } = memoryDatabase();
  await createScoringSchema(database);
  const portfolio = { candidateCount: 20, selectedCount: 1, netReturn: 10, maxDrawdown: -8, costStressReturn: 9,
    selections: [{ id: '510300-513100-518880', codes: ['510300', '513100', '518880'], trainingScore: 70, netReturn: 10, maxDrawdown: -8, costStressReturn: 9 }] };
  const scoring: RobustScoring = { model: 'rolling-net-v1', formula: 'test', population: {},
    settings: { costBps: 5, stressMultiplier: 2, lookbackYears: 5, minimumHistoryYears: 3, trainingYears: 5, topCount: 10 },
    groups: { full: 1, limited: 0, observation: 1 }, validation: { folds: [{ year: 2026, trainingStart: '2020-12-31', trainingEnd: '2025-12-31',
      testStart: '2026-01-05', testEnd: '2026-12-02', partial: true, portfolio, matchedNew: null, legacy: null }] },
  };
  await saveRobustScoring(database, 3, scoring);
  await saveRobustResults(database, [{ id: 'full', robustness: metrics }, { id: 'new', robustness: { ...metrics, historyGroup: 'observation',
    rollingReturnMedian: null, rollingReturnP10: null, rollingDrawdownP90: null, percentiles: null } }], new Map([['full', 9], ['new', 10]]));
  const loaded = await loadRobustScoring(database, 3);
  assert.deepEqual(loaded, { model: scoring.model, settings: scoring.settings, groups: scoring.groups, validation: scoring.validation });
  const loadedRows = await loadRobustResults(database, [9, 10]);
  assert.deepEqual(loadedRows.get(9), metrics);
  assert.equal(loadedRows.get(10)?.rollingReturnMedian, null);
  assert.equal(loadedRows.get(10)?.percentiles, null);
});

test('legacy batches have no fake robust scores and missing result association aborts import', async () => {
  const { database } = memoryDatabase();
  await createScoringSchema(database);
  assert.equal(await loadRobustScoring(database, 99), null);
  assert.equal((await loadRobustResults(database, [])).size, 0);
  await saveRobustResults(database, [{ id: 'legacy' }], new Map());
  await assert.rejects(saveRobustResults(database, [{ id: 'missing', robustness: metrics }], new Map()), /关联失败/);
});
