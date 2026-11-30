const fs = require('fs');
const path = require('path');

if (!process.env.ROTATION_CALCULATION_ROOT) throw new Error('缺少 ROTATION_CALCULATION_ROOT，请通过后端计算任务运行');
const projectRoot = path.resolve(process.env.ROTATION_CALCULATION_ROOT);
const strategyDirectoryName = process.env.ASSET_ROTATION_DIRECTORY || 'asset-rotation';
const strategy = process.env.ASSET_ROTATION_STRATEGY || 'asset-rotation';
const holdRankLimit = Math.max(1, Number(process.env.ASSET_ROTATION_HOLD_RANK_LIMIT || 2));
const frequency = process.env.ASSET_ROTATION_FREQUENCY === 'daily' ? 'daily' : 'weekly';
const combinationsVersion = process.env.ASSET_ROTATION_COMBINATIONS_VERSION || 'asset-rotation-combinations-weekly-v7';
const strategyDirectory = path.join(projectRoot, 'data', strategyDirectoryName);
const historyDirectory = path.join(strategyDirectory, 'history');
const configPath = path.join(strategyDirectory, 'combination-config.json');
const outputPath = path.join(strategyDirectory, 'combinations.json');
const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
const symbols = Array.isArray(config.symbols) ? config.symbols : [];
const historyFiles = symbols.map((symbol) => `${symbol.code}.json`);

if (historyFiles.length < 3) throw new Error('组合池至少需要 3 只 ETF');
if (new Set(symbols.map((symbol) => symbol.code)).size !== symbols.length) throw new Error('组合池包含重复 ETF');

function inferAssetClass(name) {
  if (/黄金/.test(name)) return '黄金';
  if (/国债|债券|短融|信用债|政金债/.test(name)) return '国债';
  if (/恒生|港股|中概/.test(name)) return '港股';
  if (/纳指|标普|道琼|美国/.test(name)) return '美股';
  return 'A股';
}

function round(value, digits = 4) {
  return Number(value.toFixed(digits));
}

function popcount(value) {
  let count = 0;
  while (value > 0) {
    count += value & 1;
    value >>>= 1;
  }
  return count;
}

function createP2Quantile(probability) {
  const initial = [];
  let heights = null;
  let positions = null;
  let desired = null;
  const increments = [0, probability / 2, probability, (1 + probability) / 2, 1];
  return {
    add(value) {
      if (!Number.isFinite(value)) return;
      if (!heights) {
        initial.push(value);
        if (initial.length < 5) return;
        initial.sort((left, right) => left - right);
        heights = [...initial];
        positions = [1, 2, 3, 4, 5];
        desired = [1, 1 + 2 * probability, 1 + 4 * probability, 3 + 2 * probability, 5];
        return;
      }
      let bucket;
      if (value < heights[0]) {
        heights[0] = value;
        bucket = 0;
      } else if (value < heights[1]) bucket = 0;
      else if (value < heights[2]) bucket = 1;
      else if (value < heights[3]) bucket = 2;
      else if (value <= heights[4]) bucket = 3;
      else {
        heights[4] = value;
        bucket = 3;
      }
      for (let index = bucket + 1; index < 5; index += 1) positions[index] += 1;
      for (let index = 0; index < 5; index += 1) desired[index] += increments[index];
      for (let index = 1; index <= 3; index += 1) {
        const distance = desired[index] - positions[index];
        const direction = distance >= 1 ? 1 : distance <= -1 ? -1 : 0;
        if (!direction || positions[index + direction] - positions[index] === direction) continue;
        const leftSpan = positions[index] - positions[index - 1];
        const rightSpan = positions[index + 1] - positions[index];
        const estimate = heights[index] + direction / (positions[index + 1] - positions[index - 1]) * (
          (leftSpan + direction) * (heights[index + 1] - heights[index]) / rightSpan
          + (rightSpan - direction) * (heights[index] - heights[index - 1]) / leftSpan
        );
        heights[index] = estimate > heights[index - 1] && estimate < heights[index + 1]
          ? estimate
          : heights[index] + direction * (heights[index + direction] - heights[index]) / (positions[index + direction] - positions[index]);
        positions[index] += direction;
      }
    },
    value() {
      if (heights) return heights[2];
      if (!initial.length) return 0;
      const sorted = [...initial].sort((left, right) => left - right);
      const position = (sorted.length - 1) * probability;
      const lower = Math.floor(position);
      const upper = Math.ceil(position);
      return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
    },
  };
}

const universe = [];
const series = {};
const allDates = new Set();
for (const file of historyFiles) {
  const inputPath = path.join(historyDirectory, file);
  if (!fs.existsSync(inputPath)) throw new Error(`${file} 缺少历史行情，请先下载`);
  const record = JSON.parse(fs.readFileSync(inputPath, 'utf8'));
  if (!record.code || !record.name || !Array.isArray(record.rows) || record.rows.length < 28) {
    throw new Error(`${file} 历史行情格式无效`);
  }
  const closes = new Map();
  const indicators = new Map();
  record.rows.forEach((row, index) => {
    const date = row[0];
    const close = Number(row[2]);
    closes.set(date, close);
    allDates.add(date);
    if (index < 27) return;
    const ma28 = record.rows.slice(index - 27, index + 1)
      .reduce((sum, item) => sum + Number(item[2]), 0) / 28;
    indicators.set(date, {
      close,
      ma28,
      return20: close / Number(record.rows[index - 20][2]) - 1,
    });
  });
  const assetClass = inferAssetClass(record.name);
  universe.push({
    code: record.code,
    name: record.name,
    assetClass,
    firstDate: record.rows[0][0],
    lastDate: record.rows.at(-1)[0],
  });
  series[record.code] = { closes, indicators };
}

const dates = [...allDates].sort();
const reviewDates = new Set(dates.filter((date, index) => {
  if (frequency === 'daily') return true;
  const day = new Date(`${date}T00:00:00Z`).getUTCDay();
  if (day === 5) return true;
  const nextDate = dates[index + 1];
  if (!nextDate) return false;
  const currentWeek = new Date(`${date}T00:00:00Z`);
  const nextWeek = new Date(`${nextDate}T00:00:00Z`);
  currentWeek.setUTCDate(currentWeek.getUTCDate() - ((currentWeek.getUTCDay() + 6) % 7));
  nextWeek.setUTCDate(nextWeek.getUTCDate() - ((nextWeek.getUTCDay() + 6) % 7));
  return currentWeek.getTime() !== nextWeek.getTime();
}));

function throughLastCommonDate(codes, periodDates) {
  const lastCommonDate = [...periodDates].reverse().find((date) => codes.every((code) => series[code].closes.has(date)));
  return lastCommonDate ? periodDates.filter((date) => date <= lastCommonDate) : [];
}

function nextPositionFor(codes, date, current) {
  const ranked = codes
    .map((code) => ({ code, ...series[code].indicators.get(date) }))
    .filter((item) => Number.isFinite(item.return20))
    .sort((left, right) => right.return20 - left.return20);
  if (current) {
    const holdingRank = ranked.findIndex((item) => item.code === current);
    if (holdingRank >= 0 && holdingRank < holdRankLimit && ranked[holdingRank].close >= ranked[holdingRank].ma28) return current;
  }
  const leader = ranked[0];
  return leader && leader.close >= leader.ma28 ? leader.code : null;
}

function positionBefore(codes, periodStart) {
  let position = null;
  for (const date of reviewDates) {
    if (date >= periodStart) break;
    position = nextPositionFor(codes, date, position);
  }
  return position;
}

function simulate(codes, periodDates, initialPosition, previousDate, captureBeforeDate = null, rollingWindow = 0) {
  let position = initialPosition;
  let value = 1;
  let capturedValue = 1;
  let capturedPeak = 1;
  let capturedMaxDrawdown = 0;
  let captureStarted = false;
  let peak = 1;
  let maxDrawdown = 0;
  let priorMaxDrawdown = 0;
  let trades = 0;
  const rollingQuantile = rollingWindow ? createP2Quantile(0.1) : null;
  const rollingValues = rollingWindow ? new Array(rollingWindow) : null;
  for (let dateIndex = 0; dateIndex < periodDates.length; dateIndex += 1) {
    const date = periodDates[dateIndex];
    if (captureBeforeDate && !captureStarted && date >= captureBeforeDate) {
      captureStarted = true;
      capturedValue = value;
      capturedPeak = value;
    }
    if (position && previousDate) {
      const previousClose = series[position].closes.get(previousDate);
      const currentClose = series[position].closes.get(date);
      if (previousClose && currentClose) value *= currentClose / previousClose;
    }
    peak = Math.max(peak, value);
    maxDrawdown = Math.min(maxDrawdown, value / peak - 1);
    if (!captureStarted) priorMaxDrawdown = Math.min(priorMaxDrawdown, value / peak - 1);
    if (captureBeforeDate && date < captureBeforeDate) capturedValue = value;
    if (captureStarted) {
      capturedPeak = Math.max(capturedPeak, value);
      capturedMaxDrawdown = Math.min(capturedMaxDrawdown, value / capturedPeak - 1);
    }
    if (rollingQuantile && rollingValues) {
      const slot = dateIndex % rollingWindow;
      if (dateIndex >= rollingWindow && rollingValues[slot] > 0) {
        rollingQuantile.add((value / rollingValues[slot] - 1) * 100);
      }
      rollingValues[slot] = value;
    }
    if (reviewDates.has(date)) {
      const nextPosition = nextPositionFor(codes, date, position);
      if (nextPosition !== position) trades += 1;
      position = nextPosition;
    }
    previousDate = date;
  }
  return {
    value,
    capturedValue,
    priorMaxDrawdown: priorMaxDrawdown * 100,
    capturedMaxDrawdown: capturedMaxDrawdown * 100,
    rollingTwelveMonthReturnP10: rollingQuantile?.value() ?? 0,
    cumulativeReturn: (value - 1) * 100,
    maxDrawdown: maxDrawdown * 100,
    trades,
    holding: position,
  };
}

const tenYearDates = dates.filter((date) => date >= '2016-01-01' && date <= '2025-12-31');
const tenYearPreviousDate = dates.filter((date) => date < tenYearDates[0]).at(-1) ?? null;
const fiveYearStart = '2021-01-01';
const earlyFiveYearDates = tenYearDates.filter((date) => date < fiveYearStart);
const fiveYearDates = tenYearDates.filter((date) => date >= fiveYearStart);
const currentYear = Number(dates.at(-1).slice(0, 4));
const currentYearDates = dates.filter((date) => date >= `${currentYear}-01-01`);
const previousYearDate = dates.filter((date) => date < `${currentYear}-01-01`).at(-1) ?? null;
const yearsElapsed = (new Date(`${tenYearDates.at(-1)}T00:00:00Z`) - new Date(`${tenYearDates[0]}T00:00:00Z`)) / (365.25 * 86400_000);
const earlyFiveYearsElapsed = (new Date(`${earlyFiveYearDates.at(-1)}T00:00:00Z`) - new Date(`${earlyFiveYearDates[0]}T00:00:00Z`)) / (365.25 * 86400_000);
const fiveYearsElapsed = (new Date(`${fiveYearDates.at(-1)}T00:00:00Z`) - new Date(`${fiveYearDates[0]}T00:00:00Z`)) / (365.25 * 86400_000);
const combinations = [];

for (let mask = 1; mask < 2 ** universe.length; mask += 1) {
  const size = popcount(mask);
  if (size < 3) continue;
  const selected = universe.filter((_, index) => mask & (1 << index));
  const codes = selected.map((item) => item.code);
  const combinationTenYearDates = throughLastCommonDate(codes, tenYearDates);
  const combinationCurrentYearDates = throughLastCommonDate(codes, currentYearDates);
  if (!combinationTenYearDates.length || !combinationCurrentYearDates.length) continue;
  const initialPosition = positionBefore(codes, combinationTenYearDates[0]);
  const tenYear = simulate(codes, combinationTenYearDates, initialPosition, tenYearPreviousDate, fiveYearStart, 252);
  const earlyFiveYearReturn = (tenYear.capturedValue - 1) * 100;
  const fiveYearReturn = (tenYear.value / tenYear.capturedValue - 1) * 100;
  // 仅在区间相接时复用期末持仓，避免把另一区间的期末信号当成年初持仓。
  const currentInitialPosition = previousYearDate === combinationTenYearDates.at(-1)
    ? tenYear.holding
    : positionBefore(codes, combinationCurrentYearDates[0]);
  const current = simulate(codes, combinationCurrentYearDates, currentInitialPosition, previousYearDate);
  combinations.push({
    id: codes.join('-'),
    size,
    codes,
    assetClasses: [...new Set(selected.map((item) => item.assetClass))],
    tenYearReturn: round(tenYear.cumulativeReturn),
    earlyFiveYearReturn: round(earlyFiveYearReturn),
    fiveYearReturn: round(fiveYearReturn),
    tenYearAnnualizedReturn: round(((1 + tenYear.cumulativeReturn / 100) ** (1 / yearsElapsed) - 1) * 100),
    earlyFiveYearAnnualizedReturn: round(((1 + earlyFiveYearReturn / 100) ** (1 / earlyFiveYearsElapsed) - 1) * 100),
    fiveYearAnnualizedReturn: round(((1 + fiveYearReturn / 100) ** (1 / fiveYearsElapsed) - 1) * 100),
    tenYearMaxDrawdown: round(tenYear.maxDrawdown),
    earlyFiveYearMaxDrawdown: round(tenYear.priorMaxDrawdown),
    fiveYearMaxDrawdown: round(tenYear.capturedMaxDrawdown),
    rollingTwelveMonthReturnP10: round(tenYear.rollingTwelveMonthReturnP10),
    tenYearTrades: tenYear.trades,
    currentYearReturn: round(current.cumulativeReturn),
    currentYearMaxDrawdown: round(current.maxDrawdown),
    currentYearTrades: current.trades,
    currentHolding: current.holding,
  });
}

const tenYearOrder = [...combinations].sort((left, right) => right.tenYearReturn - left.tenYearReturn);
const currentYearOrder = [...combinations].sort((left, right) => right.currentYearReturn - left.currentYearReturn);
tenYearOrder.forEach((item, index) => { item.tenYearRank = index + 1; });
currentYearOrder.forEach((item, index) => { item.currentYearRank = index + 1; });

function populationStats(values) {
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  const variance = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length;
  return { mean, standardDeviation: Math.sqrt(variance) || 1 };
}

const scoreMetrics = {
  earlyFiveYearAnnualizedReturn: populationStats(combinations.map((item) => item.earlyFiveYearAnnualizedReturn)),
  fiveYearAnnualizedReturn: populationStats(combinations.map((item) => item.fiveYearAnnualizedReturn)),
  currentYearReturn: populationStats(combinations.map((item) => item.currentYearReturn)),
  earlyFiveYearDrawdownAbsolute: populationStats(combinations.map((item) => Math.abs(item.earlyFiveYearMaxDrawdown))),
  fiveYearDrawdownAbsolute: populationStats(combinations.map((item) => Math.abs(item.fiveYearMaxDrawdown))),
  currentYearDrawdownAbsolute: populationStats(combinations.map((item) => Math.abs(item.currentYearMaxDrawdown))),
  rollingTwelveMonthReturnP10: populationStats(combinations.map((item) => item.rollingTwelveMonthReturnP10)),
};
const zScore = (value, stats) => (value - stats.mean) / stats.standardDeviation;
for (const item of combinations) {
  item.compositeScore = round(
    0.15 * zScore(item.earlyFiveYearAnnualizedReturn, scoreMetrics.earlyFiveYearAnnualizedReturn)
    + 0.2 * zScore(item.fiveYearAnnualizedReturn, scoreMetrics.fiveYearAnnualizedReturn)
    + 0.1 * zScore(item.currentYearReturn, scoreMetrics.currentYearReturn)
    - 0.15 * zScore(Math.abs(item.earlyFiveYearMaxDrawdown), scoreMetrics.earlyFiveYearDrawdownAbsolute)
    - 0.2 * zScore(Math.abs(item.fiveYearMaxDrawdown), scoreMetrics.fiveYearDrawdownAbsolute)
    - 0.1 * zScore(Math.abs(item.currentYearMaxDrawdown), scoreMetrics.currentYearDrawdownAbsolute)
    + 0.1 * zScore(item.rollingTwelveMonthReturnP10, scoreMetrics.rollingTwelveMonthReturnP10),
    6,
  );
}
const compositeOrder = [...combinations].sort((left, right) => right.compositeScore - left.compositeScore);
compositeOrder.forEach((item, index) => { item.compositeRank = index + 1; });

const result = {
  _comment: '页面“全组合收益排名”表格的数据，包括每个 ETF 组合的近10年、近5年、2026年收益、回撤、综合得分和排名。',
  version: combinationsVersion,
  strategy,
  generatedAt: new Date().toISOString(),
  rule: {
    frequency,
    initialPosition: 'previous-year-end-signal',
    momentumPeriod: 20,
    movingAveragePeriod: 28,
    holdRankLimit,
    minimumPoolSize: 3,
  },
  periods: {
    tenYear: { start: tenYearDates[0], end: tenYearDates.at(-1) },
    earlyFiveYear: { start: earlyFiveYearDates[0], end: earlyFiveYearDates.at(-1) },
    fiveYear: { start: fiveYearDates[0], end: fiveYearDates.at(-1) },
    currentYear: { year: currentYear, start: currentYearDates[0], end: currentYearDates.at(-1) },
  },
  universe,
  totalCombinations: combinations.length,
  bestTenYearId: tenYearOrder[0].id,
  bestCurrentYearId: currentYearOrder[0].id,
  bestCompositeId: compositeOrder[0].id,
  scoring: {
    formula: '0.15*z(earlyFiveYearAnnualizedReturn)+0.20*z(fiveYearAnnualizedReturn)+0.10*z(currentYearReturn)-0.15*z(abs(earlyFiveYearMaxDrawdown))-0.20*z(abs(fiveYearMaxDrawdown))-0.10*z(abs(currentYearMaxDrawdown))+0.10*z(rollingTwelveMonthReturnP10)',
    population: scoreMetrics,
  },
  combinations,
};

const replaceableFileErrorCodes = new Set(['EPERM', 'EACCES', 'EBUSY', 'EEXIST', 'ENOTEMPTY']);
const isReplaceableFileError = (error) => error instanceof Error && replaceableFileErrorCodes.has(String(error.code));
const pauseFileOperation = (milliseconds) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
const temporaryPath = `${outputPath}.${process.pid}.${Date.now()}.tmp`;
fs.writeFileSync(temporaryPath, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
let replaced = false;
let lastReplaceError;
for (let attempt = 0; attempt < 8 && !replaced; attempt += 1) {
  try {
    fs.renameSync(temporaryPath, outputPath);
    replaced = true;
  } catch (error) {
    if (!isReplaceableFileError(error)) throw error;
    lastReplaceError = error;
  }
  if (!replaced) {
    try {
      fs.copyFileSync(temporaryPath, outputPath);
      fs.unlinkSync(temporaryPath);
      replaced = true;
    } catch (error) {
      if (!isReplaceableFileError(error)) throw error;
      lastReplaceError = error;
    }
  }
  if (!replaced) pauseFileOperation(Math.min(50 * 2 ** attempt, 500));
}
if (!replaced) throw lastReplaceError;
console.log(JSON.stringify({
  outputPath,
  universeSize: universe.length,
  totalCombinations: combinations.length,
  bestComposite: compositeOrder[0],
  bestTenYear: tenYearOrder[0],
  bestCurrentYear: currentYearOrder[0],
}, null, 2));
