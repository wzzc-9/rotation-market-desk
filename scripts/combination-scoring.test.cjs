const assert = require('node:assert/strict');
const { test } = require('node:test');
const { quantile, shiftMonths, simulateNetPath, pathStats, rollingMetrics, scoreRows, forwardObservation, createScoringEvaluator, settingsFromEnvironment } = require('./combination-scoring.cjs');

test('cash entry and exit cost one side, rotation costs two, and returns belong to the previous holding', () => {
  const dates = ['2026-01-05', '2026-01-06', '2026-01-07', '2026-01-08'];
  const series = {
    A: { closes: new Map(dates.map((date, i) => [date, [10, 11, 11, 11][i]])) },
    B: { closes: new Map(dates.map((date, i) => [date, [10, 20, 22, 24][i]])) },
  };
  const targets = ['A', 'B', 'B', null];
  const result = simulateNetPath({ dates, series, codes: ['A', 'B'], costBps: 10,
    nextPositionFor: (_codes, date) => targets[dates.indexOf(date)] });
  assert.ok(Math.abs(result.gross[1] - 1.1) < 1e-12); // B 当日涨100%不会被新持仓提前获得。
  assert.ok(Math.abs(result.net[1] - 1.1 * .999 ** 3) < 1e-12);
  assert.ok(Math.abs(result.net[2] / result.net[1] - 1.1) < 1e-12); // 继续持有不重复扣费。
  assert.ok(Math.abs(result.net[3] - 1.1 * 1.2 * .999 ** 4) < 1e-12);
  assert.ok(result.stress[3] < result.net[3]);
  const zero = simulateNetPath({ dates, series, codes: ['A', 'B'], costBps: 0,
    nextPositionFor: (_codes, date) => targets[dates.indexOf(date)] });
  assert.deepEqual(zero.net, zero.gross);
});

test('weekly review days preserve the existing daily versus weekly execution rule', () => {
  const dates = ['2026-01-05', '2026-01-06', '2026-01-09'];
  const series = { A: { closes: new Map(dates.map(d => [d, 10])) } };
  const path = simulateNetPath({ dates, series, codes: ['A'], costBps: 5, nextPositionFor: () => 'A', reviewDates: new Set([dates[2]]) });
  assert.deepEqual([...path.net], [1, 1, .9995]);
});

test('an independent forward year closes its position without buying the next year signal', () => {
  const dates = ['2025-12-31', '2026-01-05', '2026-12-31'];
  const series = { A: { closes: new Map(dates.map((d, i) => [d, [10, 11, 12][i]])) }, B: { closes: new Map(dates.map(d => [d, 10])) } };
  const path = simulateNetPath({ dates, series, codes: ['A', 'B'], costBps: 10,
    nextPositionFor: (_pool, date) => date === dates[2] ? 'B' : 'A' });
  const observation = forwardObservation(path, 1, 2, 10);
  assert.ok(Math.abs(observation.netReturn - (1.2 * .999 ** 2 - 1) * 100) < 1e-10);
  assert.ok(observation.costStressReturn < observation.netReturn);
});

test('recovery counts include the recovery day and a still-unrecovered period is retained', () => {
  assert.deepEqual(pathStats([1, .9, .8, 1], 0, 3), { returnRate: 0, maxDrawdown: -19.999999999999996, recoveryDays: 3, ongoingRecoveryDays: 0 });
  const ongoing = pathStats([1, .9, .8, .85], 0, 3);
  assert.equal(ongoing.recoveryDays, 3);
  assert.equal(ongoing.ongoingRecoveryDays, 3);
});

test('quantiles and calendar shifts handle exact interpolation and leap-year dates', () => {
  assert.equal(quantile([10, 20, 30, 40], .1), 13);
  assert.equal(quantile([10, 20, 30, 40], .5), 25);
  assert.equal(quantile([], .9), null);
  assert.equal(shiftMonths('2024-02-29', -12), '2023-02-28');
  assert.equal(shiftMonths('2026-01-31', 1), '2026-02-28');
});

function tradingDates(start, end) {
  const dates = [];
  for (let time = Date.parse(start); time <= Date.parse(end); time += 86400000) {
    if (![0, 6].includes(new Date(time).getUTCDay())) dates.push(new Date(time).toISOString().slice(0, 10));
  }
  return dates;
}

test('rolling windows require a complete calendar year and short/new histories are not ranked with mature pools', () => {
  const dates = tradingDates('2018-01-01', '2026-12-02');
  const net = Float64Array.from(dates, (_, index) => Math.exp(index * .0002));
  const path = { net, stress: net };
  const settings = settingsFromEnvironment({});
  const full = rollingMetrics(dates, path, '2018-02-01', dates.at(-1), settings);
  const limited = rollingMetrics(dates, path, '2022-02-01', dates.at(-1), settings);
  const short = rollingMetrics(dates, path, '2025-04-08', dates.at(-1), settings);
  const newborn = rollingMetrics(dates, path, '2026-04-08', dates.at(-1), settings);
  assert.equal(full.historyGroup, 'full');
  assert.equal(limited.historyGroup, 'limited');
  assert.equal(short.historyGroup, 'observation');
  assert.equal(newborn.windowCount, 0);
  assert.equal(newborn.rollingReturnMedian, null);
  assert.ok(full.windowCount >= 47 && full.windowCount <= 50);
  assert.equal(full.rollingDrawdownP90, 0);
  const stale = rollingMetrics(dates, path, '2018-02-01', dates.at(-1), settings, '2026-11-30');
  assert.equal(stale.historyGroup, 'observation');
  assert.equal(stale.historyEnd, '2026-11-30');
});

test('scores use tied percentiles within history groups, not extreme raw values, and observation pools get no score', () => {
  const make = (id, group, r) => ({ id, robustness: { historyGroup: group, windowCount: 48,
    rollingReturnMedian: r, rollingReturnP10: r, rollingDrawdownP90: 10, recoveryDays: 30, percentiles: null } });
  const rows = [make('A', 'full', 10), make('B', 'full', 20), make('C', 'full', 20), make('L', 'limited', 10000), make('O', 'observation', 100000)];
  scoreRows(rows);
  const scores = Object.fromEntries(rows.map(row => [row.id, row.compositeScore]));
  assert.equal(scores.B, scores.C);
  assert.equal(scores.L, 50);
  assert.equal(scores.O, 0);
  assert.equal(rows.at(-1).id, 'O');
  assert.equal(rows.find(row => row.id === 'O').robustness.percentiles, null);
  assert.ok(rows.every(row => row.compositeScore >= 0 && row.compositeScore <= 100));
});

function evaluatorRun(changeFuture = false) {
  const dates = tradingDates('2009-01-01', '2026-12-02');
  const codes = ['A', 'B', 'C', 'D'];
  const series = Object.fromEntries(codes.map((code, j) => {
    const closes = new Map(dates.map((date, i) => [date, 10 * Math.exp(i * .0001) * (1 + .1 * Math.sin(i / (17 + j * 3)))
      * (changeFuture && date >= '2026-01-01' && code === 'A' ? Math.exp((i - 4400) / 100) : 1)]));
    return [code, { closes, indicators: new Map(dates.slice(27).map(date => [date, {}])) }];
  }));
  const universe = codes.map(code => ({ code, firstDate: dates[0], lastDate: dates.at(-1) }));
  const nextPositionFor = (pool, date) => pool.reduce((leader, code) => !leader || series[code].closes.get(date) > series[leader].closes.get(date) ? code : leader, null);
  const evaluator = createScoringEvaluator({ dates, series, universe, nextPositionFor });
  const rows = codes.map(excluded => codes.filter(code => code !== excluded)).map(pool => ({ id: pool.join('-'), codes: pool, robustness: evaluator.evaluate(pool) }));
  return evaluator.finalize(rows);
}

test('forward selection and training scores remain identical when only the subsequent year changes', () => {
  const original = evaluatorRun(false), changed = evaluatorRun(true);
  const a = original.validation.folds.find(fold => fold.year === 2026);
  const b = changed.validation.folds.find(fold => fold.year === 2026);
  assert.deepEqual(a.portfolio.selections.map(row => [row.id, row.trainingScore]), b.portfolio.selections.map(row => [row.id, row.trainingScore]));
  assert.notEqual(a.portfolio.netReturn, b.portfolio.netReturn);
  assert.ok(a.legacy && a.matchedNew);
  assert.equal(a.legacy.candidateCount, a.matchedNew.candidateCount);
  assert.equal(a.portfolio.selectedCount, 4);
  assert.equal(a.partial, true);
});

test('invalid trading cost values fail explicitly rather than silently changing all scores', () => {
  for (const value of ['NaN', '-1', '101']) assert.throws(() => settingsFromEnvironment({ COMBINATION_COST_BPS: value }));
  assert.equal(settingsFromEnvironment({ COMBINATION_COST_BPS: '0' }).costBps, 0);
});
