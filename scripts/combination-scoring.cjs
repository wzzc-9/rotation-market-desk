// 六种有组合排名的指数策略共用评分；买卖信号由各自原有规则提供。
const MODEL = 'rolling-net-v1';
const GROUP_ORDER = { full: 0, limited: 1, observation: 2 };
const WEIGHTS = [0.35, 0.25, 0.25, 0.15];
const round = (value, digits = 6) => Number(value.toFixed(digits));

function quantile(values, probability) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const position = (sorted.length - 1) * probability;
  const low = Math.floor(position);
  return sorted[low] + (sorted[Math.ceil(position)] - sorted[low]) * (position - low);
}

function shiftMonths(date, months) {
  const [year, month, day] = date.split('-').map(Number);
  const first = new Date(Date.UTC(year, month - 1 + months, 1));
  const lastDay = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  return new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), Math.min(day, lastDay))).toISOString().slice(0, 10);
}

function upperBound(dates, target) {
  let low = 0, high = dates.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (dates[middle] <= target) low = middle + 1;
    else high = middle;
  }
  return low;
}

function settingsFromEnvironment(environment = process.env) {
  const costBps = Number(environment.COMBINATION_COST_BPS ?? 5);
  if (!Number.isFinite(costBps) || costBps < 0 || costBps > 100) throw new Error('COMBINATION_COST_BPS 必须介于 0 和 100（单边基点）');
  return { costBps, stressMultiplier: 2, lookbackYears: 5, minimumHistoryYears: 3, trainingYears: 5, topCount: 10 };
}

function simulateNetPath({ dates, series, codes, nextPositionFor, reviewDates, costBps }) {
  const net = new Float64Array(dates.length), stress = new Float64Array(dates.length), gross = new Float64Array(dates.length);
  const holdings = new Array(dates.length);
  const beforeHoldings = new Array(dates.length);
  let position = null, value = 1, stressValue = 1, grossValue = 1;
  const cost = costBps / 10_000;
  for (let index = 0; index < dates.length; index += 1) {
    const date = dates[index];
    beforeHoldings[index] = position;
    if (position && index > 0) {
      const previous = series[position].closes.get(dates[index - 1]);
      const current = series[position].closes.get(date);
      if (previous && current) {
        const factor = current / previous;
        value *= factor;
        stressValue *= factor;
        grossValue *= factor;
      }
    }
    // 当日涨跌先归旧持仓，收盘信号只影响后续收益。换仓买卖两边各计成本。
    const next = !reviewDates || reviewDates.has(date) ? nextPositionFor(codes, date, position) : position;
    if (next !== position) {
      const legs = Number(Boolean(position)) + Number(Boolean(next));
      value *= (1 - cost) ** legs;
      stressValue *= (1 - cost * 2) ** legs;
    }
    position = next;
    holdings[index] = position;
    net[index] = value;
    stress[index] = stressValue;
    gross[index] = grossValue;
  }
  return { net, stress, gross, holdings, beforeHoldings };
}

function pathStats(values, start, end) {
  if (end < start || start < 0) return { returnRate: 0, maxDrawdown: 0, recoveryDays: 0, ongoingRecoveryDays: 0 };
  const base = start > 0 ? values[start - 1] : 1;
  let peak = base, maxDrawdown = 0, elapsed = 0, recoveryDays = 0;
  for (let index = start; index <= end; index += 1) {
    if (values[index] >= peak * (1 - 1e-12)) {
      if (elapsed > 0) recoveryDays = Math.max(recoveryDays, elapsed + 1);
      peak = Math.max(peak, values[index]);
      elapsed = 0;
    } else {
      elapsed += 1;
      recoveryDays = Math.max(recoveryDays, elapsed);
      maxDrawdown = Math.min(maxDrawdown, values[index] / peak - 1);
    }
  }
  return { returnRate: (values[end] / base - 1) * 100, maxDrawdown: maxDrawdown * 100,
    recoveryDays, ongoingRecoveryDays: elapsed };
}

function rollingMetrics(dates, path, historyStart, endDate, settings, historyEnd = dates.at(-1)) {
  const stale = historyEnd < endDate;
  const cutoff = upperBound(dates, stale ? historyEnd : endDate) - 1;
  if (cutoff < 0) return null;
  const end = dates[cutoff];
  const requestedStart = shiftMonths(end, -12 * settings.lookbackYears);
  const scoreStart = historyStart > requestedStart ? historyStart : requestedStart;
  let start = upperBound(dates, scoreStart);
  if (dates[start - 1] === scoreStart) start -= 1;
  if (start > cutoff) return null;
  // 每个月最后一个已发生的交易日采样，另包含当前截止日；窗口必须完整覆盖12个月。
  const anchors = [];
  for (let index = start; index <= cutoff; index += 1) {
    if (index === cutoff || dates[index].slice(0, 7) !== dates[index + 1].slice(0, 7)) anchors.push(index);
  }
  const returns = [], drawdowns = [];
  for (const anchor of anchors) {
    const target = shiftMonths(dates[anchor], -12);
    const baseIndex = upperBound(dates, target) - 1;
    if (baseIndex < 0 || dates[baseIndex] < scoreStart) continue;
    returns.push((path.net[anchor] / path.net[baseIndex] - 1) * 100);
    drawdowns.push(Math.abs(pathStats(path.net, baseIndex + 1, anchor).maxDrawdown));
  }
  const observed = pathStats(path.net, start, cutoff);
  const stress = pathStats(path.stress, start, cutoff);
  const elapsedYears = Math.max((Date.parse(end) - Date.parse(dates[start])) / 31_557_600_000, 1 / 365.25);
  const fullHistory = historyStart <= shiftMonths(end, -12 * settings.lookbackYears);
  const minimumHistory = historyStart <= shiftMonths(end, -12 * settings.minimumHistoryYears);
  const historyGroup = stale ? 'observation' : fullHistory ? 'full' : minimumHistory ? 'limited' : 'observation';
  return {
    historyGroup, historyStart, historyEnd: end, scoreStart: dates[start], windowCount: returns.length,
    rollingReturnMedian: quantile(returns, .5), rollingReturnP10: quantile(returns, .1),
    rollingDrawdownP90: quantile(drawdowns, .9), recoveryDays: observed.recoveryDays,
    ongoingRecoveryDays: observed.ongoingRecoveryDays, netReturn: observed.returnRate,
    netAnnualizedReturn: ((1 + observed.returnRate / 100) ** (1 / elapsedYears) - 1) * 100,
    costStressReturn: stress.returnRate, percentiles: null,
  };
}

function percentileValues(values, higherIsBetter) {
  const order = values.map((value, index) => ({ value, index })).sort((a, b) => a.value - b.value);
  const output = new Array(values.length);
  for (let start = 0; start < order.length;) {
    let end = start + 1;
    while (end < order.length && Math.abs(order[end].value - order[start].value) < 1e-10) end += 1;
    const p = order.length === 1 ? 50 : 100 * (start + end - 1) / 2 / (order.length - 1);
    for (let i = start; i < end; i += 1) output[order[i].index] = higherIsBetter ? p : 100 - p;
    start = end;
  }
  return output;
}

function scoreRows(rows) {
  for (const row of rows) row.compositeScore = 0;
  for (const group of ['full', 'limited']) {
    const cohort = rows.filter(row => row.robustness?.historyGroup === group && row.robustness.windowCount > 0);
    const fields = ['rollingReturnMedian', 'rollingReturnP10', 'rollingDrawdownP90', 'recoveryDays'];
    const percentiles = fields.map((field, i) => percentileValues(cohort.map(row => row.robustness[field]), i < 2));
    cohort.forEach((row, index) => {
      row.robustness.percentiles = Object.fromEntries(['returnMedian', 'returnP10', 'drawdown', 'recovery'].map((name, i) => [name, percentiles[i][index]]));
      row.compositeScore = round(WEIGHTS.reduce((sum, weight, i) => sum + weight * percentiles[i][index], 0));
    });
  }
  rows.sort((a, b) => GROUP_ORDER[a.robustness.historyGroup] - GROUP_ORDER[b.robustness.historyGroup]
    || b.compositeScore - a.compositeScore || a.id.localeCompare(b.id));
  rows.forEach((row, index) => { row.compositeRank = index + 1; });
  return rows;
}

function legacyMetrics(dates, path, historyStart, end) {
  const startDate = shiftMonths(end, -120);
  if (historyStart > startDate) return null;
  const split = shiftMonths(end, -60);
  const start = upperBound(dates, startDate), middle = upperBound(dates, split), last = upperBound(dates, end) - 1;
  const early = pathStats(path.gross, start, middle - 1), recent = pathStats(path.gross, middle, last);
  const year = pathStats(path.gross, upperBound(dates, end.slice(0, 4) + '-01-01'), last);
  const annualize = (value, years) => ((1 + value / 100) ** (1 / years) - 1) * 100;
  const rolling = [];
  for (let index = start + 252; index <= last; index += 1) rolling.push((path.gross[index] / path.gross[index - 252] - 1) * 100);
  return [annualize(early.returnRate, 5), annualize(recent.returnRate, 5), year.returnRate,
    Math.abs(early.maxDrawdown), Math.abs(recent.maxDrawdown), Math.abs(year.maxDrawdown), quantile(rolling, .1) ?? 0];
}

function legacyOrder(samples) {
  const weights = [.15, .20, .10, -.15, -.20, -.10, .10];
  const means = weights.map((_, i) => samples.reduce((sum, sample) => sum + sample.legacy[i], 0) / samples.length);
  const deviations = weights.map((_, i) => Math.sqrt(samples.reduce((sum, sample) => sum + (sample.legacy[i] - means[i]) ** 2, 0) / samples.length) || 1);
  return samples.map(sample => ({ ...sample, compositeScore: weights.reduce((sum, weight, i) => sum + weight * (sample.legacy[i] - means[i]) / deviations[i], 0) }))
    .sort((a, b) => b.compositeScore - a.compositeScore || a.id.localeCompare(b.id));
}

function portfolioSummary(samples, topCount, candidateCount) {
  if (!samples.length) return null;
  const selected = samples.slice(0, topCount);
  const average = field => selected.reduce((sum, sample) => sum + sample.test[field], 0) / selected.length;
  // forward curves are sampled daily and start each year with equal capital; no daily rebalancing.
  const length = selected[0].test.curve.length;
  let peak = 1, dd = 0;
  for (let index = 0; index < length; index += 1) {
    const value = selected.reduce((sum, sample) => sum + sample.test.curve[index], 0) / selected.length;
    peak = Math.max(peak, value);
    dd = Math.min(dd, value / peak - 1);
  }
  return { candidateCount, selectedCount: selected.length, netReturn: round(average('netReturn')),
    maxDrawdown: round(dd * 100), costStressReturn: round(average('costStressReturn')),
    selections: selected.map(sample => ({ id: sample.id, codes: sample.codes, trainingScore: round(sample.compositeScore),
      netReturn: round(sample.test.netReturn), maxDrawdown: round(sample.test.maxDrawdown), costStressReturn: round(sample.test.costStressReturn) })),
  };
}

function forwardObservation(path, start, end, costBps) {
  const cost = costBps / 10_000;
  const base = path.net[start - 1], stressBase = path.stress[start - 1];
  const entryLegs = Number(Boolean(path.beforeHoldings[start]));
  const old = path.beforeHoldings[end], target = path.holdings[end];
  const plannedLegs = old === target ? 0 : Number(Boolean(old)) + Number(Boolean(target));
  // 验证区间结束只卖出旧仓，不为下一年信号开新仓；退回路径中已扣的计划交易成本。
  const closingAdjustment = Number(Boolean(old)) - plannedLegs;
  const curve = new Float64Array(end - start + 1);
  for (let index = start; index <= end; index += 1) {
    curve[index - start] = path.net[index] / base * (1 - cost) ** (entryLegs + (index === end ? closingAdjustment : 0));
  }
  return { curve, netReturn: (curve.at(-1) - 1) * 100,
    maxDrawdown: pathStats(curve, 0, curve.length - 1).maxDrawdown,
    costStressReturn: (path.stress[end] / stressBase * (1 - cost * 2) ** (entryLegs + closingAdjustment) - 1) * 100 };
}

function createScoringEvaluator({ dates, series, universe, nextPositionFor, reviewDates, settings = settingsFromEnvironment() }) {
  const asOf = dates.at(-1);
  const folds = [];
  for (let year = Number(dates[0].slice(0, 4)) + settings.trainingYears + 1; year <= Number(asOf.slice(0, 4)); year += 1) {
    const endIndex = upperBound(dates, `${year - 1}-12-31`) - 1;
    const testStart = upperBound(dates, `${year - 1}-12-31`);
    const testEnd = upperBound(dates, `${year}-12-31`) - 1;
    if (endIndex < 0 || testStart > testEnd) continue;
    folds.push({ year, trainingStart: shiftMonths(dates[endIndex], -60), trainingEnd: dates[endIndex],
      testStart: dates[testStart], testEnd: dates[testEnd], partial: year === Number(asOf.slice(0, 4)), samples: [] });
  }
  return {
    evaluate(codes) {
      const historyStart = codes.map(code => [...series[code].indicators.keys()][0] ?? asOf).sort().at(-1);
      const historyEnd = codes.map(code => universe.find(symbol => symbol.code === code).lastDate).sort()[0];
      const path = simulateNetPath({ dates, series, codes, nextPositionFor, reviewDates, costBps: settings.costBps });
      const metrics = rollingMetrics(dates, path, historyStart, asOf, settings, historyEnd);
      for (const fold of folds) {
        const train = rollingMetrics(dates, path, historyStart, fold.trainingEnd, settings, historyEnd);
        if (!train || train.historyGroup !== 'full' || !train.windowCount) continue;
        const start = upperBound(dates, fold.trainingEnd), end = upperBound(dates, fold.testEnd) - 1;
        fold.samples.push({ id: codes.join('-'), codes, robustness: train,
          legacy: legacyMetrics(dates, path, historyStart, fold.trainingEnd), test: forwardObservation(path, start, end, settings.costBps) });
      }
      return metrics;
    },
    finalize(combinations) {
      scoreRows(combinations);
      const validation = { folds: folds.map(({ samples, ...fold }) => {
        const ordered = scoreRows(samples);
        const matched = ordered.filter(sample => sample.legacy);
        // 新旧参照仅比较都有完整十年训练历史的同一候选集合。
        const matchedNew = scoreRows(matched.map(sample => ({ ...sample, robustness: { ...sample.robustness } })));
        return { ...fold, portfolio: portfolioSummary(ordered, settings.topCount, ordered.length),
          matchedNew: portfolioSummary(matchedNew, settings.topCount, matched.length),
          legacy: portfolioSummary(legacyOrder(matched), settings.topCount, matched.length) };
      }) };
      const groups = { full: 0, limited: 0, observation: 0 };
      for (const row of combinations) groups[row.robustness.historyGroup] += 1;
      // 不写入每日路径；只保留指标、逐年验证结果和当时选中的组合，避免全组合存储膨胀。
      for (const row of combinations) {
        for (const [field, value] of Object.entries(row.robustness)) if (typeof value === 'number') row.robustness[field] = round(value);
      }
      return { model: MODEL, formula: '0.35*pct(returnMedian)+0.25*pct(returnP10)+0.25*pct(-drawdownP90)+0.15*pct(-recoveryDays)',
        population: {}, settings, groups, validation };
    },
  };
}

module.exports = { MODEL, quantile, shiftMonths, settingsFromEnvironment, simulateNetPath, pathStats, rollingMetrics,
  percentileValues, scoreRows, forwardObservation, createScoringEvaluator };
