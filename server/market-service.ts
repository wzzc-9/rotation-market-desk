import { execFile } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, relative, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { DuckDBInstance } from '@duckdb/node-api';
import { fetchTencentMarketJson } from '../scripts/tencent-market.cjs';
import { dailyAssetEnvironment, dailyAssetSettings, dailyAssetStrategies, isDailyAssetStrategy, type AssetStrategy, type DailyAssetStrategy } from './asset-rotation-settings.js';
import { activateMysqlStrategyPoolCache, flushMysqlWrites, getMysqlCombinationPage, getMysqlEtfDailyPriceHistories, getMysqlEtfs, importCombinationFile, isMysqlEnabled, listMysqlObjects, queueMysqlObjectDelete, queueMysqlObjectWrite, readMysqlObject, replaceMysqlObjects, upsertMysqlEtfDailyPrices } from './mysql-store.js';
import type { HistoryGroup } from '../shared/combination-scoring.js';

export type MarketCategory = 'A股宽基' | '海外指数' | '商品' | '债券';
type IndexStrategy = 'rotation' | AssetStrategy | 'dual-etf' | 'industry-ma20';

type SymbolConfig = {
  marketCode: string;
  code: string;
  name: string;
  category: MarketCategory;
};

export type EtfSearchResult = SymbolConfig;

export type AssetRotationConfig = {
  version: number;
  updatedAt: string;
  symbols: SymbolConfig[];
};

export type AssetRotationBacktest = {
  version: string;
  strategy: IndexStrategy;
  configVersion: number;
  generatedAt: string;
  period: { start: string; end: string };
  symbols: SymbolConfig[];
  annualReturns: Array<{
    year: number;
    returnRate: number;
    maxDrawdown: number;
    trades: number;
    availableAssets: number;
    yearEndHolding: string;
  }>;
  summary: {
    cumulativeReturn: number;
    annualizedReturn: number;
    positiveYears: number;
    worstDrawdown: number;
  };
};

export type AssetRotationCombinationSort = 'score' | 'ten-year' | 'five-year' | 'current-year';
export type AssetRotationCombinationDirection = 'asc' | 'desc';

type AssetRotationCombinationFilters = {
  historyGroup?: HistoryGroup;
  size?: number;
  tenYearDrawdown?: number;
  fiveYearDrawdown?: number;
  currentYearDrawdown?: number;
  codes?: string[];
};

export type AssetRotationCombination = {
  id: string;
  size: number;
  codes: string[];
  assetClasses: string[];
  tenYearReturn: number;
  earlyFiveYearReturn: number;
  fiveYearReturn: number;
  tenYearAnnualizedReturn: number;
  earlyFiveYearAnnualizedReturn: number;
  fiveYearAnnualizedReturn: number;
  tenYearMaxDrawdown: number;
  earlyFiveYearMaxDrawdown: number;
  fiveYearMaxDrawdown: number;
  rollingTwelveMonthReturnP10: number;
  tenYearTrades: number;
  currentYearReturn: number;
  currentYearMaxDrawdown: number;
  currentYearTrades: number;
  currentHolding: string | null;
  tenYearRank: number;
  currentYearRank: number;
  compositeScore: number;
  compositeRank: number;
};

type AssetRotationScoreMetricPopulation = {
  mean: number;
  standardDeviation: number;
};

type AssetRotationScoring = {
  formula: string;
  population: {
    tenYearAnnualizedReturn?: AssetRotationScoreMetricPopulation;
    earlyFiveYearAnnualizedReturn?: AssetRotationScoreMetricPopulation;
    fiveYearAnnualizedReturn: AssetRotationScoreMetricPopulation;
    currentYearReturn: AssetRotationScoreMetricPopulation;
    tenYearDrawdownAbsolute?: AssetRotationScoreMetricPopulation;
    earlyFiveYearDrawdownAbsolute?: AssetRotationScoreMetricPopulation;
    fiveYearDrawdownAbsolute: AssetRotationScoreMetricPopulation;
    currentYearDrawdownAbsolute: AssetRotationScoreMetricPopulation;
    rollingTwelveMonthReturnP10?: AssetRotationScoreMetricPopulation;
  };
};

export type AssetRotationCombinations = {
  version: string;
  strategy: 'rotation' | AssetStrategy | 'industry-ma20';
  generatedAt: string;
  periods: {
    tenYear: { start: string; end: string };
    earlyFiveYear?: { start: string; end: string };
    fiveYear: { start: string; end: string };
    currentYear: { year: number; start: string; end: string };
  };
  universe: Array<{ code: string; name: string; assetClass: string; firstDate: string; lastDate: string }>;
  totalCombinations: number;
  bestTenYearId: string;
  bestCurrentYearId: string;
  scoring: AssetRotationScoring;
  combinations: AssetRotationCombination[];
};

type TencentRow = [string, string, string, string, string, string, ...string[]];

type TencentQuote = {
  name: string;
  price?: number;
  previousClose?: number;
  open?: number;
  high?: number;
  low?: number;
  volume?: number;
  date?: string;
  timestamp?: string;
};

type Candle = {
  date: string;
  open: number;
  close: number;
  low: number;
  high: number;
  volume: number;
};

export type RankedMarket = {
  code: string;
  name: string;
  category: MarketCategory;
  candles: Candle[];
  price: number;
  previousClose: number;
  change: number;
  ma20: number;
  momentum: number;
  rank: number;
  aboveMa: boolean;
  volumeRatio: number;
  signal: '持有' | '观察' | '规避';
};

export type RotationSnapshot = {
  markets: RankedMarket[];
  poolDraft?: AssetRotationPoolDraft;
  yearPerformance: RotationYearPerformance;
  provider: string;
  fetchedAt: string;
  lastTradingDate: string;
  cached: boolean;
  backtest?: AssetRotationBacktest;
};

export type AssetRotationPoolDraft = {
  dirty: boolean;
  activeVersion: number;
  version: number;
  updatedAt: string;
  symbols: SymbolConfig[];
};

export type RotationTradeNode = {
  date: string;
  action: '买入' | '轮换' | '清仓';
  fromCode: string | null;
  fromName: string | null;
  toCode: string | null;
  toName: string | null;
  reason: string;
  tradeReturn: number | null;
  cumulativeReturn: number;
};

export type RotationEquityPoint = {
  date: string;
  returnRate: number;
};

export type RotationYearPerformance = {
  year: number;
  startDate: string;
  lastTradingDate: string;
  cumulativeReturn: number;
  nodeCount: number;
  currentHolding: string | null;
  currentTradeReturn: number | null;
  equityCurve: RotationEquityPoint[];
  nodes: RotationTradeNode[];
};

export type HistoryPeriod = 'minute' | 'day' | 'week' | 'month';

export type MarketHistory = {
  code: string;
  name: string;
  period: HistoryPeriod;
  date: string;
  previousClose: number;
  candles: Candle[];
  points: Array<{ time: string; price: number; volume: number }>;
  provider: string;
  fetchedAt: string;
  cached: boolean;
};

export type MacdSignal = {
  code: string;
  name: string;
  close: number;
  change: number;
  currentPrice?: number;
  changeSinceSignal?: number;
  dif: number;
  dea: number;
  histogram: number;
  histogramChange: number;
  signal: '金叉共振' | '多头延续';
};

export type MacdSnapshot = {
  signals: MacdSignal[];
  firstCrossCount: number;
  storageDate: string;
  provider: string;
  fetchedAt: string;
  lastTradingDate: string;
  cached: boolean;
  scannedCount: number;
  excludedCount: number;
};

export type MacdPullbackSignal = {
  code: string;
  name: string;
  close: number;
  change: number;
  currentPrice?: number;
  changeSinceSignal?: number;
  ma20: number;
  supportDistance: number;
  pullback: number;
  volumeRatio: number;
  crossDaysAgo: number;
  dif: number;
  dea: number;
  score: number;
  signal: '回踩观察';
};

export type MacdPullbackSnapshot = {
  signals: MacdPullbackSignal[];
  storageDate: string;
  provider: string;
  fetchedAt: string;
  lastTradingDate: string;
  cached: boolean;
  scannedCount: number;
  excludedCount: number;
};

export type MacdKdjSignal = {
  code: string;
  name: string;
  close: number;
  change: number;
  currentPrice?: number;
  changeSinceSignal?: number;
  dif: number;
  dea: number;
  histogram: number;
  k: number;
  d: number;
  j: number;
  kdjCrossDaysAgo: number;
  divergence: boolean;
  score: number;
  signal: '低位双金叉' | '底背离共振';
};

export type MacdKdjSnapshot = {
  signals: MacdKdjSignal[];
  storageDate: string;
  provider: string;
  fetchedAt: string;
  lastTradingDate: string;
  cached: boolean;
  scannedCount: number;
  excludedCount: number;
  lowCrossCount: number;
  divergenceCount: number;
};

export type KdjTurningPointSignal = {
  code: string;
  name: string;
  close: number;
  change: number;
  currentPrice?: number;
  changeSinceSignal?: number;
  k: number;
  d: number;
  j: number;
  score: number;
  signal: '低位金叉买点' | '超卖金叉买点';
};

export type KdjTurningPointSnapshot = {
  signals: KdjTurningPointSignal[];
  storageDate: string;
  provider: string;
  fetchedAt: string;
  lastTradingDate: string;
  cached: boolean;
  scannedCount: number;
  excludedCount: number;
  lowCrossCount: number;
  oversoldCrossCount: number;
};

export type VolumeSignal = {
  code: string;
  name: string;
  close: number;
  change: number;
  currentPrice?: number;
  changeSinceSignal?: number;
  ma25: number;
  supportDistance: number;
  pullback: number;
  volumeMa5: number;
  volumeMa60: number;
  volumeRatio: number;
  priceCrossDaysAgo: number;
  volumeCrossDaysAgo: number;
  score: number;
  signal: '量价同步突破' | '量能共振支撑' | '缩量回踩蓄力';
};

export type VolumeSnapshot = {
  signals: VolumeSignal[];
  storageDate: string;
  provider: string;
  fetchedAt: string;
  lastTradingDate: string;
  cached: boolean;
  scannedCount: number;
  excludedCount: number;
  breakoutCount: number;
  supportCount: number;
  pullbackCount: number;
};

export type Ma5ResonanceSignal = {
  code: string;
  name: string;
  close: number;
  change: number;
  currentPrice?: number;
  changeSinceSignal?: number;
  ma5: number;
  ma10: number;
  ma20: number;
  supportDistance: number;
  pullback: number;
  volumeRatio: number;
  score: number;
  signal: '5 日线回踩确认' | '多均线共振';
};

export type Ma5ResonanceSnapshot = {
  signals: Ma5ResonanceSignal[];
  storageDate: string;
  provider: string;
  fetchedAt: string;
  lastTradingDate: string;
  cached: boolean;
  scannedCount: number;
  excludedCount: number;
};

export type BullPointSignal = {
  code: string;
  name: string;
  close: number;
  change: number;
  currentPrice?: number;
  changeSinceSignal?: number;
  var1: number;
  trendLine: number;
  previousVar1: number;
  previousTrendLine: number;
  crossSpread: number;
  signal: '多点';
};

export type BullPointSnapshot = {
  signals: BullPointSignal[];
  storageDate: string;
  provider: string;
  fetchedAt: string;
  lastTradingDate: string;
  cached: boolean;
  scannedCount: number;
  excludedCount: number;
};

const cacheTtlMs = 30_000;
const execFileAsync = promisify(execFile);
const rotationDirectory = resolve(process.cwd(), 'data', 'rotation');
const rotationHistoryDirectory = resolve(rotationDirectory, 'history');
const rotationConfigPath = resolve(rotationDirectory, 'config.json');
const rotationPendingConfigPath = resolve(rotationDirectory, 'pending-config.json');
const rotationCombinationConfigPath = resolve(rotationDirectory, 'combination-config.json');
const rotationCombinationPendingConfigPath = resolve(rotationDirectory, 'combination-pending-config.json');
const rotationBacktestPath = resolve(rotationDirectory, 'backtest.json');
const rotationCombinationsPath = resolve(rotationDirectory, 'combinations.json');
const rotationYearPerformanceDirectory = resolve(rotationDirectory, 'year-performance');
const assetRotationDirectory = resolve(process.cwd(), 'data', 'asset-rotation');
const assetRotationHistoryDirectory = resolve(assetRotationDirectory, 'history');
const assetRotationConfigPath = resolve(assetRotationDirectory, 'config.json');
const assetRotationPendingConfigPath = resolve(assetRotationDirectory, 'pending-config.json');
const assetCombinationConfigPath = resolve(assetRotationDirectory, 'combination-config.json');
const assetCombinationPendingConfigPath = resolve(assetRotationDirectory, 'combination-pending-config.json');
const assetRotationBacktestPath = resolve(assetRotationDirectory, 'backtest.json');
const assetRotationCombinationsPath = resolve(assetRotationDirectory, 'combinations.json');
const assetRotationTop1Directory = resolve(process.cwd(), 'data', 'asset-rotation-top1');
const assetRotationTop1HistoryDirectory = resolve(assetRotationTop1Directory, 'history');
const assetRotationTop1ConfigPath = resolve(assetRotationTop1Directory, 'config.json');
const assetRotationTop1PendingConfigPath = resolve(assetRotationTop1Directory, 'pending-config.json');
const assetRotationTop1CombinationConfigPath = resolve(assetRotationTop1Directory, 'combination-config.json');
const assetRotationTop1CombinationPendingConfigPath = resolve(assetRotationTop1Directory, 'combination-pending-config.json');
const assetRotationTop1BacktestPath = resolve(assetRotationTop1Directory, 'backtest.json');
const assetRotationTop1CombinationsPath = resolve(assetRotationTop1Directory, 'combinations.json');
const dualEtfDirectory = resolve(process.cwd(), 'data', 'dual-etf');
const dualEtfHistoryDirectory = resolve(dualEtfDirectory, 'history');
const dualEtfConfigPath = resolve(dualEtfDirectory, 'config.json');
const dualEtfBacktestPath = resolve(dualEtfDirectory, 'backtest.json');
const industryMa20Directory = resolve(process.cwd(), 'data', 'industry-ma20');
const industryMa20HistoryDirectory = resolve(industryMa20Directory, 'history');
const industryMa20ConfigPath = resolve(industryMa20Directory, 'config.json');
const industryMa20PendingConfigPath = resolve(industryMa20Directory, 'pending-config.json');
const industryMa20CombinationConfigPath = resolve(industryMa20Directory, 'combination-config.json');
const industryMa20CombinationPendingConfigPath = resolve(industryMa20Directory, 'combination-pending-config.json');
const industryMa20BacktestPath = resolve(industryMa20Directory, 'backtest.json');
const industryMa20CombinationsPath = resolve(industryMa20Directory, 'combinations.json');
const industryMa20YearPerformanceDirectory = resolve(industryMa20Directory, 'year-performance');
const stockDailyDataSource = configuredStockDailyDataSource();
const macdSnapshotVersion = `macd-10-20-7-first-cross-full-v1-${stockDailyDataSource}`;
const macdSnapshotDirectory = resolve(process.cwd(), 'data', 'macd-snapshots');
const macdPullbackSnapshotVersion = `macd-5-34-5-zero-axis-pullback-v1-${stockDailyDataSource}`;
const macdPullbackSnapshotDirectory = resolve(process.cwd(), 'data', 'macd-pullback-snapshots');
const macdKdjSnapshotVersion = `macd-12-26-9-kdj-9-3-3-resonance-v1-${stockDailyDataSource}`;
const macdKdjSnapshotDirectory = resolve(process.cwd(), 'data', 'macd-kdj-snapshots');
const kdjTurningPointSnapshotVersion = `kdj-9-3-3-low-turning-point-v1-${stockDailyDataSource}`;
const kdjTurningPointSnapshotDirectory = resolve(process.cwd(), 'data', 'kdj-turning-point-snapshots');
const volumeSnapshotVersion = `volume-ma25-volume-ma5-60-three-signals-v2-${stockDailyDataSource}`;
const volumeSnapshotDirectory = resolve(process.cwd(), 'data', 'volume-snapshots');
const ma5ResonanceSnapshotVersion = `ma5-ma10-ma20-pullback-resonance-v1-${stockDailyDataSource}`;
const ma5ResonanceSnapshotDirectory = resolve(process.cwd(), 'data', 'ma5-resonance-snapshots');
const bullPointSnapshotVersion = `bull-point-hhv21-hhv6-ma34-ma6-v1-${stockDailyDataSource}`;
const bullPointSnapshotDirectory = resolve(process.cwd(), 'data', 'bull-point-snapshots');
const assetRotationYearPerformanceDirectory = resolve(assetRotationDirectory, 'year-performance');
const assetRotationTop1YearPerformanceDirectory = resolve(assetRotationTop1Directory, 'year-performance');
const dualEtfYearPerformanceDirectory = resolve(dualEtfDirectory, 'year-performance');
let cachedSnapshot: RotationSnapshot | null = null;
let cachedAt = 0;
let cachedAssetRotationSnapshot: RotationSnapshot | null = null;
let cachedAssetRotationAt = 0;
let cachedAssetRotationTop1Snapshot: RotationSnapshot | null = null;
let cachedAssetRotationTop1At = 0;
let cachedDualEtfSnapshot: RotationSnapshot | null = null;
let cachedDualEtfAt = 0;
let cachedIndustryMa20Snapshot: RotationSnapshot | null = null;
let cachedIndustryMa20At = 0;
let rotationPoolUpdateInFlight = false;
let rotationCombinationPoolUpdateInFlight = false;
let assetRotationPoolUpdateInFlight = false;
let assetRotationTop1PoolUpdateInFlight = false;
let assetCombinationPoolUpdateInFlight = false;
let assetCombinationPoolRecalculationInFlight: Promise<AssetRotationPoolDraft> | null = null;
let assetRotationTop1CombinationPoolUpdateInFlight = false;
let assetRotationTop1CombinationPoolRecalculationInFlight: Promise<AssetRotationPoolDraft> | null = null;
let dualEtfPoolUpdateInFlight = false;
let industryMa20PoolUpdateInFlight = false;
let industryMa20CombinationPoolUpdateInFlight = false;
const macdScansInFlight = new Map<string, Promise<MacdSnapshot>>();
const macdPullbackScansInFlight = new Map<string, Promise<MacdPullbackSnapshot>>();
const macdKdjScansInFlight = new Map<string, Promise<MacdKdjSnapshot>>();
const kdjTurningPointScansInFlight = new Map<string, Promise<KdjTurningPointSnapshot>>();
const volumeScansInFlight = new Map<string, Promise<VolumeSnapshot>>();
const ma5ResonanceScansInFlight = new Map<string, Promise<Ma5ResonanceSnapshot>>();
const bullPointScansInFlight = new Map<string, Promise<BullPointSnapshot>>();
const historyCache = new Map<string, { value: MarketHistory; cachedAt: number }>();
const tradingDateCache = new Map<string, string>();

const dailyAssetStates = Object.fromEntries(dailyAssetStrategies.map(strategy => {
  const directory = resolve(process.cwd(), 'data', strategy);
  return [strategy, {
    configPath: resolve(directory, 'config.json'),
    pendingPath: resolve(directory, 'pending-config.json'),
    combinationConfigPath: resolve(directory, 'combination-config.json'),
    combinationPendingPath: resolve(directory, 'combination-pending-config.json'),
    backtestPath: resolve(directory, 'backtest.json'),
    combinationsPath: resolve(directory, 'combinations.json'),
    historyDirectory: resolve(directory, 'history'),
    yearDirectory: resolve(directory, 'year-performance'),
    snapshot: null as RotationSnapshot | null,
    cachedAt: 0,
    poolUpdating: false,
    combinationUpdating: false,
    combinationCalculation: null as Promise<AssetRotationPoolDraft> | null,
  }];
})) as Record<DailyAssetStrategy, {
  configPath: string; pendingPath: string; combinationConfigPath: string; combinationPendingPath: string;
  backtestPath: string; combinationsPath: string; historyDirectory: string; yearDirectory: string;
  snapshot: RotationSnapshot | null; cachedAt: number; poolUpdating: boolean; combinationUpdating: boolean;
  combinationCalculation: Promise<AssetRotationPoolDraft> | null;
}>;

function readDailyAssetConfig(strategy: DailyAssetStrategy, combination = false, pending = false) {
  const state = dailyAssetStates[strategy];
  const path = combination ? pending ? state.combinationPendingPath : state.combinationConfigPath : pending ? state.pendingPath : state.configPath;
  return readStrategyConfig(path, dailyAssetSettings[strategy].label);
}

function dailyAssetPoolDraft(strategy: DailyAssetStrategy, combination = false): AssetRotationPoolDraft {
  const state = dailyAssetStates[strategy];
  const active = readDailyAssetConfig(strategy, combination);
  const pendingPath = combination ? state.combinationPendingPath : state.pendingPath;
  const pending = storedFileExists(pendingPath) ? readDailyAssetConfig(strategy, combination, true) : null;
  const dirty = Boolean(pending && !sameSymbolSet(active.symbols, pending.symbols));
  const current = dirty ? pending! : active;
  return { dirty, activeVersion: active.version, version: current.version, updatedAt: current.updatedAt, symbols: current.symbols };
}

function writeDailyAssetPoolDraft(strategy: DailyAssetStrategy, config: AssetRotationConfig, combination = false) {
  const state = dailyAssetStates[strategy];
  const active = readDailyAssetConfig(strategy, combination);
  const pendingPath = combination ? state.combinationPendingPath : state.pendingPath;
  if (sameSymbolSet(active.symbols, config.symbols)) {
    if (storedFileExists(pendingPath)) deleteStoredFile(pendingPath);
  } else {
    writeStrategyConfig(pendingPath, config);
  }
  return dailyAssetPoolDraft(strategy, combination);
}

const round = (value: number, digits = 3) => Number(value.toFixed(digits));

function isMarketCategory(value: unknown): value is MarketCategory {
  return value === 'A股宽基' || value === '海外指数' || value === '商品' || value === '债券';
}

function isSymbolConfig(value: unknown): value is SymbolConfig {
  if (!value || typeof value !== 'object') return false;
  const item = value as Partial<SymbolConfig>;
  return typeof item.marketCode === 'string'
    && /^(sh|sz)\d{6}$/.test(item.marketCode)
    && typeof item.code === 'string'
    && /^\d{6}$/.test(item.code)
    && item.marketCode.endsWith(item.code)
    && typeof item.name === 'string'
    && item.name.length > 0
    && isMarketCategory(item.category);
}

function readStoredText(path: string) {
  const stored = readMysqlObject(path);
  if (stored === null) throw new Error(`数据库中缺少业务对象：${relative(process.cwd(), path)}`);
  return stored;
}

function storedFileExists(path: string) {
  return readMysqlObject(path) !== null;
}

function deleteStoredFile(path: string) {
  void queueMysqlObjectDelete(path);
}

function storedJsonNames(directory: string) {
  return [...new Set(listMysqlObjects(directory).map((key) => basename(key)))];
}

const calculationWorkspacePrefix = 'rotation-market-desk-';

function calculationPath(workspaceRoot: string, projectPath: string) {
  const projectRelativePath = relative(process.cwd(), projectPath);
  if (!projectRelativePath || projectRelativePath.startsWith('..') || resolve(process.cwd(), projectRelativePath) !== resolve(projectPath)) {
    throw new Error(`计算文件不在项目目录内：${projectPath}`);
  }
  return resolve(workspaceRoot, projectRelativePath);
}

function createCalculationWorkspace() {
  if (!isMysqlEnabled()) throw new Error('计算任务需要 MySQL');
  const workspaceRoot = mkdtempSync(resolve(tmpdir(), calculationWorkspacePrefix));
  const dataDirectory = resolve(process.cwd(), 'data');
  for (const key of listMysqlObjects(dataDirectory)) {
    const logicalPath = resolve(process.cwd(), key);
    const content = readMysqlObject(logicalPath);
    if (content === null) continue;
    const stagedPath = calculationPath(workspaceRoot, logicalPath);
    mkdirSync(dirname(stagedPath), { recursive: true });
    writeFileSync(stagedPath, content, 'utf8');
  }
  return workspaceRoot;
}

function removeCalculationWorkspace(workspaceRoot: string) {
  const relativeToTemp = relative(tmpdir(), workspaceRoot);
  if (relativeToTemp.startsWith('..') || !basename(workspaceRoot).startsWith(calculationWorkspacePrefix)) {
    throw new Error(`拒绝清理非计算临时目录：${workspaceRoot}`);
  }
  rmSync(workspaceRoot, { recursive: true, force: true });
}

function writeCalculationText(workspaceRoot: string, logicalPath: string, content: string) {
  const stagedPath = calculationPath(workspaceRoot, logicalPath);
  mkdirSync(dirname(stagedPath), { recursive: true });
  writeFileSync(stagedPath, content, 'utf8');
}

function calculationJsonFiles(workspaceRoot: string, logicalDirectory: string) {
  const stagedDirectory = calculationPath(workspaceRoot, logicalDirectory);
  if (!existsSync(stagedDirectory)) return [];
  return readdirSync(stagedDirectory)
    .filter((name) => name.endsWith('.json'))
    .map((name) => resolve(logicalDirectory, name));
}

function calculationArtifacts(workspaceRoot: string, logicalPaths: string[]) {
  return logicalPaths.map((logicalPath) => {
    const stagedPath = calculationPath(workspaceRoot, logicalPath);
    if (!existsSync(stagedPath)) throw new Error(`计算结果缺失：${relative(workspaceRoot, stagedPath)}`);
    return { path: logicalPath, content: readFileSync(stagedPath, 'utf8') };
  });
}

async function syncCalculationArtifacts(workspaceRoot: string, logicalPaths: string[]) {
  await replaceMysqlObjects(calculationArtifacts(workspaceRoot, logicalPaths));
}

function readStrategyConfig(path: string, label: string): AssetRotationConfig {
  const config = JSON.parse(readStoredText(path)) as Partial<AssetRotationConfig>;
  if (!Number.isInteger(config.version) || !Array.isArray(config.symbols) || !config.symbols.every(isSymbolConfig)) {
    throw new Error(`${label}标的池配置无效`);
  }
  if (config.symbols.length < 2 || config.symbols.length > 20) throw new Error(`${label}标的池数量必须为 2—20 只`);
  if (new Set(config.symbols.map((item) => item.code)).size !== config.symbols.length) throw new Error(`${label}标的池存在重复代码`);
  return config as AssetRotationConfig;
}

function readRotationConfig() {
  return readStrategyConfig(rotationConfigPath, '宽基轮动');
}

function readRotationPendingConfig() {
  return storedFileExists(rotationPendingConfigPath)
    ? readStrategyConfig(rotationPendingConfigPath, '宽基轮动待应用')
    : null;
}

function readAssetRotationConfig() {
  return readStrategyConfig(assetRotationConfigPath, '大类资产轮动');
}

function readAssetRotationPendingConfig() {
  return storedFileExists(assetRotationPendingConfigPath)
    ? readStrategyConfig(assetRotationPendingConfigPath, '大类资产轮动待应用')
    : null;
}

function readAssetRotationTop1Config() {
  return readStrategyConfig(assetRotationTop1ConfigPath, '大类资产轮动只持第 1 名');
}

function readAssetRotationTop1PendingConfig() {
  return storedFileExists(assetRotationTop1PendingConfigPath)
    ? readStrategyConfig(assetRotationTop1PendingConfigPath, '大类资产轮动只持第 1 名待应用')
    : null;
}

function readIndustryMa20Config() {
  return readStrategyConfig(industryMa20ConfigPath, '行业 ETF 20 日均线');
}

function readIndustryMa20PendingConfig() {
  return storedFileExists(industryMa20PendingConfigPath)
    ? readStrategyConfig(industryMa20PendingConfigPath, '行业 ETF 20 日均线待应用')
    : null;
}

function sameSymbolSet(left: Array<{ code: string }>, right: Array<{ code: string }>) {
  return left.map((item) => item.code).sort().join(',') === right.map((item) => item.code).sort().join(',');
}

export function getRotationPoolDraft(): AssetRotationPoolDraft {
  const active = readRotationConfig();
  const pending = readRotationPendingConfig();
  const dirty = Boolean(pending && !sameSymbolSet(active.symbols, pending.symbols));
  const current = dirty ? pending! : active;
  return {
    dirty,
    activeVersion: active.version,
    version: current.version,
    updatedAt: current.updatedAt,
    symbols: current.symbols,
  };
}

function writeRotationPoolDraft(config: AssetRotationConfig) {
  const active = readRotationConfig();
  if (sameSymbolSet(active.symbols, config.symbols)) {
    if (storedFileExists(rotationPendingConfigPath)) deleteStoredFile(rotationPendingConfigPath);
  } else {
    writeStrategyConfig(rotationPendingConfigPath, config);
  }
  return getRotationPoolDraft();
}

function readRotationCombinationConfig() {
  return readStrategyConfig(rotationCombinationConfigPath, '宽基全组合收益排名');
}

function readRotationCombinationPendingConfig() {
  return storedFileExists(rotationCombinationPendingConfigPath)
    ? readStrategyConfig(rotationCombinationPendingConfigPath, '宽基全组合收益排名待应用')
    : null;
}

export function getRotationCombinationPoolDraft(): AssetRotationPoolDraft {
  const active = readRotationCombinationConfig();
  const pending = readRotationCombinationPendingConfig();
  const dirty = Boolean(pending && !sameSymbolSet(active.symbols, pending.symbols));
  const current = dirty ? pending! : active;
  return {
    dirty,
    activeVersion: active.version,
    version: current.version,
    updatedAt: current.updatedAt,
    symbols: current.symbols,
  };
}

function writeRotationCombinationPoolDraft(config: AssetRotationConfig) {
  const active = readRotationCombinationConfig();
  if (sameSymbolSet(active.symbols, config.symbols)) {
    if (storedFileExists(rotationCombinationPendingConfigPath)) deleteStoredFile(rotationCombinationPendingConfigPath);
  } else {
    writeStrategyConfig(rotationCombinationPendingConfigPath, config);
  }
  return getRotationCombinationPoolDraft();
}

export function getAssetRotationPoolDraft(): AssetRotationPoolDraft {
  const active = readAssetRotationConfig();
  const pending = readAssetRotationPendingConfig();
  const dirty = Boolean(pending && !sameSymbolSet(active.symbols, pending.symbols));
  const current = dirty ? pending! : active;
  return {
    dirty,
    activeVersion: active.version,
    version: current.version,
    updatedAt: current.updatedAt,
    symbols: current.symbols,
  };
}

function writeAssetRotationPoolDraft(config: AssetRotationConfig) {
  const active = readAssetRotationConfig();
  if (sameSymbolSet(active.symbols, config.symbols)) {
    if (storedFileExists(assetRotationPendingConfigPath)) deleteStoredFile(assetRotationPendingConfigPath);
  } else {
    writeStrategyConfig(assetRotationPendingConfigPath, config);
  }
  return getAssetRotationPoolDraft();
}

export function getAssetRotationTop1PoolDraft(): AssetRotationPoolDraft {
  const active = readAssetRotationTop1Config();
  const pending = readAssetRotationTop1PendingConfig();
  const dirty = Boolean(pending && !sameSymbolSet(active.symbols, pending.symbols));
  const current = dirty ? pending! : active;
  return {
    dirty,
    activeVersion: active.version,
    version: current.version,
    updatedAt: current.updatedAt,
    symbols: current.symbols,
  };
}

function writeAssetRotationTop1PoolDraft(config: AssetRotationConfig) {
  const active = readAssetRotationTop1Config();
  if (sameSymbolSet(active.symbols, config.symbols)) {
    if (storedFileExists(assetRotationTop1PendingConfigPath)) deleteStoredFile(assetRotationTop1PendingConfigPath);
  } else {
    writeStrategyConfig(assetRotationTop1PendingConfigPath, config);
  }
  return getAssetRotationTop1PoolDraft();
}

function readAssetCombinationConfig() {
  return readStrategyConfig(assetCombinationConfigPath, '全组合收益排名');
}

function readAssetCombinationPendingConfig() {
  return storedFileExists(assetCombinationPendingConfigPath)
    ? readStrategyConfig(assetCombinationPendingConfigPath, '全组合收益排名待应用')
    : null;
}

export function getAssetCombinationPoolDraft(): AssetRotationPoolDraft {
  const active = readAssetCombinationConfig();
  const pending = readAssetCombinationPendingConfig();
  const dirty = Boolean(pending && !sameSymbolSet(active.symbols, pending.symbols));
  const current = dirty ? pending! : active;
  return {
    dirty,
    activeVersion: active.version,
    version: current.version,
    updatedAt: current.updatedAt,
    symbols: current.symbols,
  };
}

function writeAssetCombinationPoolDraft(config: AssetRotationConfig) {
  const active = readAssetCombinationConfig();
  if (sameSymbolSet(active.symbols, config.symbols)) {
    if (storedFileExists(assetCombinationPendingConfigPath)) deleteStoredFile(assetCombinationPendingConfigPath);
  } else {
    writeStrategyConfig(assetCombinationPendingConfigPath, config);
  }
  return getAssetCombinationPoolDraft();
}

function readAssetRotationTop1CombinationConfig() {
  return readStrategyConfig(assetRotationTop1CombinationConfigPath, '只持第 1 名全组合收益排名');
}

function readAssetRotationTop1CombinationPendingConfig() {
  return storedFileExists(assetRotationTop1CombinationPendingConfigPath)
    ? readStrategyConfig(assetRotationTop1CombinationPendingConfigPath, '只持第 1 名全组合收益排名待应用')
    : null;
}

export function getAssetRotationTop1CombinationPoolDraft(): AssetRotationPoolDraft {
  const active = readAssetRotationTop1CombinationConfig();
  const pending = readAssetRotationTop1CombinationPendingConfig();
  const dirty = Boolean(pending && !sameSymbolSet(active.symbols, pending.symbols));
  const current = dirty ? pending! : active;
  return {
    dirty,
    activeVersion: active.version,
    version: current.version,
    updatedAt: current.updatedAt,
    symbols: current.symbols,
  };
}

function writeAssetRotationTop1CombinationPoolDraft(config: AssetRotationConfig) {
  const active = readAssetRotationTop1CombinationConfig();
  if (sameSymbolSet(active.symbols, config.symbols)) {
    if (storedFileExists(assetRotationTop1CombinationPendingConfigPath)) deleteStoredFile(assetRotationTop1CombinationPendingConfigPath);
  } else {
    writeStrategyConfig(assetRotationTop1CombinationPendingConfigPath, config);
  }
  return getAssetRotationTop1CombinationPoolDraft();
}

export function getIndustryMa20PoolDraft(): AssetRotationPoolDraft {
  const active = readIndustryMa20Config();
  const pending = readIndustryMa20PendingConfig();
  const dirty = Boolean(pending && !sameSymbolSet(active.symbols, pending.symbols));
  const current = dirty ? pending! : active;
  return { dirty, activeVersion: active.version, version: current.version, updatedAt: current.updatedAt, symbols: current.symbols };
}

function writeIndustryMa20PoolDraft(config: AssetRotationConfig) {
  const active = readIndustryMa20Config();
  if (sameSymbolSet(active.symbols, config.symbols)) {
    if (storedFileExists(industryMa20PendingConfigPath)) deleteStoredFile(industryMa20PendingConfigPath);
  } else {
    writeStrategyConfig(industryMa20PendingConfigPath, config);
  }
  return getIndustryMa20PoolDraft();
}

function readIndustryMa20CombinationConfig() {
  return readStrategyConfig(industryMa20CombinationConfigPath, '行业 ETF 20 日均线全组合收益排名');
}

function readIndustryMa20CombinationPendingConfig() {
  return storedFileExists(industryMa20CombinationPendingConfigPath)
    ? readStrategyConfig(industryMa20CombinationPendingConfigPath, '行业 ETF 20 日均线全组合收益排名待应用')
    : null;
}

export function getIndustryMa20CombinationPoolDraft(): AssetRotationPoolDraft {
  const active = readIndustryMa20CombinationConfig();
  const pending = readIndustryMa20CombinationPendingConfig();
  const dirty = Boolean(pending && !sameSymbolSet(active.symbols, pending.symbols));
  const current = dirty ? pending! : active;
  return { dirty, activeVersion: active.version, version: current.version, updatedAt: current.updatedAt, symbols: current.symbols };
}

function writeIndustryMa20CombinationPoolDraft(config: AssetRotationConfig) {
  const active = readIndustryMa20CombinationConfig();
  if (sameSymbolSet(active.symbols, config.symbols)) {
    if (storedFileExists(industryMa20CombinationPendingConfigPath)) deleteStoredFile(industryMa20CombinationPendingConfigPath);
  } else {
    writeStrategyConfig(industryMa20CombinationPendingConfigPath, config);
  }
  return getIndustryMa20CombinationPoolDraft();
}

function readDualEtfConfig() {
  return readStrategyConfig(dualEtfConfigPath, '双 ETF 动量轮动');
}

function writeTextAtomic(path: string, content: string) {
  if (!isMysqlEnabled()) throw new Error('MySQL 尚未初始化');
  void queueMysqlObjectWrite(path, content);
}

function strategyConfigText(path: string, config: AssetRotationConfig) {
  const comment = path === rotationConfigPath || path === rotationPendingConfigPath
    ? '页面“宽基 20 日动量轮动”中的“轮动标的池”配置；修改后需重新计算，才会更新行情、近10年回测和2026年交易节点。'
    : path === rotationCombinationConfigPath || path === rotationCombinationPendingConfigPath
      ? '页面“宽基 20 日动量轮动”的“全组合收益排名”中的“组合池”配置；仅这里的 ETF 参与组合枚举和排名计算。'
      : path === assetRotationConfigPath || path === assetRotationPendingConfigPath
    ? '页面“全球大类资产 ETF 轮动”中的“轮动标的池”配置；修改后需重新计算，才会更新行情、近10年回测和2026年交易节点。'
      : path === assetRotationTop1ConfigPath || path === assetRotationTop1PendingConfigPath
        ? '页面“全球大类资产 ETF 轮动（只持第 1 名）”中的轮动标的池配置；持仓跌出第 1 名或跌破 MA28 时轮换。'
        : path === assetRotationTop1CombinationConfigPath || path === assetRotationTop1CombinationPendingConfigPath
          ? '页面“全球大类资产 ETF 轮动（只持第 1 名）”中的全组合收益排名配置。'
      : path === assetCombinationConfigPath || path === assetCombinationPendingConfigPath
      ? '页面“全组合收益排名”中的“组合池”配置；仅这里的 ETF 参与组合枚举和排名计算。'
      : path === industryMa20ConfigPath || path === industryMa20PendingConfigPath
        ? '页面“行业 ETF 20 日均线”中的“轮动标的池”配置；放量突破 MA20 入场，跌破 MA20 退出。'
        : path === industryMa20CombinationConfigPath || path === industryMa20CombinationPendingConfigPath
          ? '页面“行业 ETF 20 日均线”的“全组合收益排名”组合池配置。'
      : null;
  return `${JSON.stringify(comment ? { _comment: comment, ...config } : config, null, 2)}\n`;
}

function writeStrategyConfig(path: string, config: AssetRotationConfig) {
  writeTextAtomic(path, strategyConfigText(path, config));
}

function strategyBacktestVersion(strategy: IndexStrategy) {
  if (isDailyAssetStrategy(strategy)) return dailyAssetEnvironment(strategy).ASSET_ROTATION_BACKTEST_VERSION;
  return strategy === 'asset-rotation'
    ? 'asset-rotation-return20-ma28-weekly-v2'
    : strategy === 'asset-rotation-top1'
      ? 'asset-rotation-top1-return20-ma28-weekly-v1'
    : strategy === 'dual-etf'
      ? 'dual-etf-return20-ma20-daily-v1'
      : strategy === 'industry-ma20'
        ? 'industry-ma20-breakout-volume15-daily-v1'
      : 'rotation-ma20-daily-v2';
}

function readStrategyBacktest(path: string, strategy: IndexStrategy, config: AssetRotationConfig, label: string): AssetRotationBacktest {
  const backtest = JSON.parse(readStoredText(path)) as AssetRotationBacktest;
  const expectedVersion = strategyBacktestVersion(strategy);
  if (
    backtest.version !== expectedVersion
    || backtest.strategy !== strategy
    || !Array.isArray(backtest.symbols)
    || !sameSymbolSet(backtest.symbols, config.symbols)
    || !Array.isArray(backtest.annualReturns)
  ) throw new Error(`${label}近 10 年回测与当前标的池不一致，请重新计算`);
  return backtest;
}

function readRotationBacktest(config = readRotationConfig()) {
  return readStrategyBacktest(rotationBacktestPath, 'rotation', config, '宽基轮动');
}

function readAssetRotationBacktest(config = readAssetRotationConfig()) {
  return readStrategyBacktest(assetRotationBacktestPath, 'asset-rotation', config, '大类资产轮动');
}

function readAssetRotationTop1Backtest(config = readAssetRotationTop1Config()) {
  return readStrategyBacktest(assetRotationTop1BacktestPath, 'asset-rotation-top1', config, '大类资产轮动只持第 1 名');
}

function readIndustryMa20Backtest(config = readIndustryMa20Config()) {
  return readStrategyBacktest(industryMa20BacktestPath, 'industry-ma20', config, '行业 ETF 20 日均线');
}

export async function getRotationCombinations(sort: AssetRotationCombinationSort, direction: AssetRotationCombinationDirection, page: number, pageSize: number, filters: AssetRotationCombinationFilters = {}) {
  const databasePage = await getMysqlCombinationPage('rotation', sort, direction, page, pageSize, filters);
  if (!databasePage) throw new Error('MySQL 中缺少策略 1 组合排名数据');
  return { ...databasePage, poolDraft: getRotationCombinationPoolDraft() };
}

export async function getAssetRotationCombinations(sort: AssetRotationCombinationSort, direction: AssetRotationCombinationDirection, page: number, pageSize: number, filters: AssetRotationCombinationFilters = {}) {
  const databasePage = await getMysqlCombinationPage('asset-rotation', sort, direction, page, pageSize, filters);
  if (!databasePage) throw new Error('MySQL 中缺少策略 2 组合排名数据');
  return { ...databasePage, poolDraft: getAssetCombinationPoolDraft() };
}

export async function getAssetRotationTop1Combinations(sort: AssetRotationCombinationSort, direction: AssetRotationCombinationDirection, page: number, pageSize: number, filters: AssetRotationCombinationFilters = {}) {
  let databasePage = await getMysqlCombinationPage('asset-rotation-top1', sort, direction, page, pageSize, filters);
  if (!databasePage) {
    await recalculateAssetRotationTop1CombinationPool();
    databasePage = await getMysqlCombinationPage('asset-rotation-top1', sort, direction, page, pageSize, filters);
  }
  if (!databasePage) throw new Error('MySQL 中缺少只持第 1 名策略组合排名数据');
  return { ...databasePage, poolDraft: getAssetRotationTop1CombinationPoolDraft() };
}

export async function getIndustryMa20Combinations(sort: AssetRotationCombinationSort, direction: AssetRotationCombinationDirection, page: number, pageSize: number, filters: AssetRotationCombinationFilters = {}) {
  let databasePage = await getMysqlCombinationPage('industry-ma20', sort, direction, page, pageSize, filters);
  if (!databasePage) {
    await recalculateIndustryMa20CombinationPool();
    databasePage = await getMysqlCombinationPage('industry-ma20', sort, direction, page, pageSize, filters);
  }
  if (!databasePage) throw new Error('MySQL 中缺少行业 ETF 20 日均线组合排名数据');
  return { ...databasePage, poolDraft: getIndustryMa20CombinationPoolDraft() };
}

function readDualEtfBacktest(config = readDualEtfConfig()) {
  return readStrategyBacktest(dualEtfBacktestPath, 'dual-etf', config, '双 ETF 动量轮动');
}

function writeRotationYearPerformance(
  strategy: IndexStrategy,
  performance: RotationYearPerformance,
  provider: string,
  calculatedAt: string,
) {
  const directory = isDailyAssetStrategy(strategy) ? dailyAssetStates[strategy].yearDirectory : strategy === 'asset-rotation'
    ? assetRotationYearPerformanceDirectory
    : strategy === 'asset-rotation-top1'
      ? assetRotationTop1YearPerformanceDirectory
    : strategy === 'dual-etf'
      ? dualEtfYearPerformanceDirectory
      : strategy === 'industry-ma20'
        ? industryMa20YearPerformanceDirectory
      : rotationYearPerformanceDirectory;
  const strategyConfig = isDailyAssetStrategy(strategy) ? readDailyAssetConfig(strategy) : strategy === 'asset-rotation'
    ? readAssetRotationConfig()
    : strategy === 'asset-rotation-top1'
      ? readAssetRotationTop1Config()
    : strategy === 'dual-etf'
      ? readDualEtfConfig()
      : strategy === 'industry-ma20'
        ? readIndustryMa20Config()
      : readRotationConfig();
  const path = resolve(directory, `${performance.year}.json`);
  const record = {
    version: isDailyAssetStrategy(strategy) ? `${strategy}-year-performance-v1` : strategy === 'asset-rotation'
      ? 'asset-rotation-year-performance-v5'
      : strategy === 'asset-rotation-top1'
        ? 'asset-rotation-top1-year-performance-v1'
      : strategy === 'dual-etf'
        ? 'dual-etf-year-performance-v2'
        : strategy === 'industry-ma20'
          ? 'industry-ma20-year-performance-v1'
        : 'rotation-year-performance-v5',
    strategy,
    configVersion: strategyConfig.version,
    symbols: strategyConfig.symbols,
    provider,
    calculatedAt,
    ...performance,
  };
  writeTextAtomic(path, `${JSON.stringify(record, null, 2)}\n`);
}

function readRotationYearPerformance(strategy: IndexStrategy, year: number) {
  const directory = isDailyAssetStrategy(strategy) ? dailyAssetStates[strategy].yearDirectory : strategy === 'asset-rotation'
    ? assetRotationYearPerformanceDirectory
    : strategy === 'asset-rotation-top1'
      ? assetRotationTop1YearPerformanceDirectory
    : strategy === 'dual-etf'
      ? dualEtfYearPerformanceDirectory
      : strategy === 'industry-ma20'
        ? industryMa20YearPerformanceDirectory
      : rotationYearPerformanceDirectory;
  const path = resolve(directory, `${year}.json`);
  if (!storedFileExists(path)) return null;
  try {
    const record = JSON.parse(readStoredText(path)) as RotationYearPerformance & { strategy?: string; version?: string; configVersion?: number; symbols?: SymbolConfig[] };
    const expectedVersion = isDailyAssetStrategy(strategy) ? `${strategy}-year-performance-v1` : strategy === 'asset-rotation'
      ? 'asset-rotation-year-performance-v5'
      : strategy === 'asset-rotation-top1'
        ? 'asset-rotation-top1-year-performance-v1'
      : strategy === 'dual-etf'
        ? 'dual-etf-year-performance-v2'
        : strategy === 'industry-ma20'
          ? 'industry-ma20-year-performance-v1'
        : 'rotation-year-performance-v5';
    const expectedConfig = isDailyAssetStrategy(strategy) ? readDailyAssetConfig(strategy) : strategy === 'asset-rotation'
      ? readAssetRotationConfig()
      : strategy === 'asset-rotation-top1'
        ? readAssetRotationTop1Config()
      : strategy === 'dual-etf'
        ? readDualEtfConfig()
        : strategy === 'industry-ma20'
          ? readIndustryMa20Config()
        : readRotationConfig();
    const expectedCodes = new Set(expectedConfig.symbols.map((symbol) => symbol.code));
    if (
      record.version !== expectedVersion
      || record.strategy !== strategy
      || !Array.isArray(record.symbols)
      || !sameSymbolSet(record.symbols, expectedConfig.symbols)
      || record.year !== year
      || !Array.isArray(record.nodes)
      || !Array.isArray(record.equityCurve)
      || typeof record.lastTradingDate !== 'string'
      || record.nodeCount !== record.nodes.length
      || record.equityCurve.some((point) => typeof point.date !== 'string' || typeof point.returnRate !== 'number')
      || (record.currentTradeReturn !== null && typeof record.currentTradeReturn !== 'number')
      || record.nodes.some((node) => node.tradeReturn !== null && typeof node.tradeReturn !== 'number')
      || record.nodes.some((node) => (node.fromCode !== null && !expectedCodes.has(node.fromCode)) || (node.toCode !== null && !expectedCodes.has(node.toCode)))
    ) return null;
    return record;
  } catch {
    return null;
  }
}

type TushareResponse = {
  code: number;
  msg?: string;
  data?: { fields?: string[]; items?: Array<Array<string | number | null>> };
};

type HithinkResponse<T> = {
  code: number;
  message?: string;
  request_id?: string;
  data?: T;
};

type StockDailyDataSource = 'tushare' | 'hithink';

type HithinkDailyDumpUrl = {
  presigned_url?: string;
};

type HithinkDailyRow = {
  ts_code: string;
  trade_date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  pre_close: number;
  pct_chg: number;
  vol: number;
};

type DailyRow = { tsCode: string; tradeDate: string; close: number; previousClose: number; change: number };
type PullbackDailyRow = DailyRow & { open: number; high: number; low: number; volume: number };
type CandidateSignal = Omit<MacdSignal, 'name'> & { tsCode: string };
type PullbackCandidate = Omit<MacdPullbackSignal, 'name'> & { tsCode: string };
type MacdKdjCandidate = Omit<MacdKdjSignal, 'name'> & { tsCode: string };
type VolumeCandidate = Omit<VolumeSignal, 'name'> & { tsCode: string };
type Ma5ResonanceCandidate = Omit<Ma5ResonanceSignal, 'name'> & { tsCode: string };
type BullPointCandidate = Omit<BullPointSignal, 'name'> & { tsCode: string };

function environmentValue(name: string) {
  if (process.env[name] !== undefined) return process.env[name]?.trim();
  try {
    const entry = readFileSync(resolve(process.cwd(), '.env.local'), 'utf8')
      .split(/\r?\n/)
      .find((line) => line.startsWith(`${name}=`));
    return entry?.slice(name.length + 1).trim();
  } catch {
    return undefined;
  }
}

function configuredStockDailyDataSource(): StockDailyDataSource {
  const source = (environmentValue('STOCK_DAILY_DATA_SOURCE') ?? 'tushare').toLowerCase();
  if (source === 'tushare' || source === 'hithink') return source;
  throw new Error('STOCK_DAILY_DATA_SOURCE 只能设置为 tushare 或 hithink');
}

const hithinkDataDirectory = resolve(process.cwd(), 'data', 'hithink-finance');
const hithinkFullDailyDumpConfig = environmentValue('HITHINK_DAILY_K_CACHE_PATH');
const hithinkIncrementalDailyDumpConfig = environmentValue('HITHINK_DAILY_K_INCREMENTAL_PATH');
const hithinkFullDailyDumpPath = hithinkFullDailyDumpConfig
  ? resolve(process.cwd(), hithinkFullDailyDumpConfig)
  : resolve(hithinkDataDirectory, 'daily-k.parquet');
const hithinkIncrementalDailyDumpPath = hithinkIncrementalDailyDumpConfig
  ? resolve(process.cwd(), hithinkIncrementalDailyDumpConfig)
  : resolve(hithinkDataDirectory, 'daily-k-10d.parquet');
const configuredHithinkRefreshHours = Number(environmentValue('HITHINK_DAILY_K_REFRESH_HOURS') ?? 6);
const hithinkRefreshHours = Number.isFinite(configuredHithinkRefreshHours)
  ? Math.max(1, configuredHithinkRefreshHours)
  : 6;
let hithinkDatabase: DuckDBInstance | null = null;
let hithinkDumpSyncInFlight: Promise<void> | null = null;
let hithinkWindowLoadInFlight: Promise<void> | null = null;
let hithinkWindow: { start: string; end: string; rowsByDate: Map<string, HithinkDailyRow[]> } | null = null;

function tushareToken() {
  return environmentValue('TUSHARE_TOKEN');
}

async function callTushare(apiName: string, params: Record<string, string | number>, requestedFields = '') {
  const token = tushareToken();
  if (!token) throw new Error('未配置 TUSHARE_TOKEN，无法扫描全市场 MACD 信号');
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await fetch('https://api.tushare.pro', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'rotation-market-desk/1.0' },
      body: JSON.stringify({ api_name: apiName, token, params, fields: requestedFields }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`Tushare ${apiName} 接口返回 HTTP ${response.status}`);
    const payload = await response.json() as TushareResponse;
    if (payload.code === 0) {
      const fields = payload.data?.fields ?? [];
      return (payload.data?.items ?? []).map((values) => Object.fromEntries(fields.map((field, index) => [field, values[index]])));
    }
    if (attempt === 0 && payload.msg?.includes('频率超限')) {
      await wait(61_000);
      continue;
    }
    throw new Error(payload.msg || `Tushare ${apiName} 请求失败`);
  }
  throw new Error(`Tushare ${apiName} 请求失败`);
}

function stockDailyProviderLabel() {
  return stockDailyDataSource === 'hithink'
    ? '同花顺金融数据服务全市场日线 + 腾讯证券公开行情'
    : 'Tushare 日线 + 腾讯证券公开行情';
}

function hithinkApiKey() {
  return environmentValue('HITHINK_FINANCE_API_KEY');
}

function hithinkDateMilliseconds(date: string) {
  return Date.parse(`${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6)}T00:00:00+08:00`);
}

function hithinkTradeDateText(milliseconds: number) {
  return new Date(milliseconds + 8 * 60 * 60 * 1_000).toISOString().slice(0, 10).replaceAll('-', '');
}

function sqlPath(path: string) {
  return `'${path.replaceAll("'", "''")}'`;
}

function hithinkDumpNeedsRefresh() {
  if (!existsSync(hithinkIncrementalDailyDumpPath)) return true;
  return Date.now() - statSync(hithinkIncrementalDailyDumpPath).mtimeMs >= hithinkRefreshHours * 60 * 60 * 1_000;
}

async function requestHithinkDumpUrl(endpoint: string) {
  const apiKey = hithinkApiKey();
  if (!apiKey) throw new Error('未配置 HITHINK_FINANCE_API_KEY，无法下载同花顺全市场日线数据');
  const response = await fetch(`https://fuyao.aicubes.cn${endpoint}`, {
    headers: { 'X-api-key': apiKey, 'User-Agent': 'rotation-market-desk/1.0' },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`同花顺数据包签名接口返回 HTTP ${response.status}`);
  const payload = await response.json() as HithinkResponse<HithinkDailyDumpUrl>;
  if (payload.code !== 0 || !payload.data?.presigned_url) {
    const suffix = payload.request_id ? `（请求标识：${payload.request_id}）` : '';
    throw new Error(`${payload.message || '同花顺数据包签名失败'}${suffix}`);
  }
  return payload.data.presigned_url;
}

async function downloadHithinkDump(endpoint: string, targetPath: string) {
  const url = await requestHithinkDumpUrl(endpoint);
  mkdirSync(dirname(targetPath), { recursive: true });
  const temporaryPath = `${targetPath}.${process.pid}.${Date.now()}.part`;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(20 * 60_000) });
    if (!response.ok || !response.body) throw new Error(`同花顺数据包下载返回 HTTP ${response.status}`);
    await pipeline(Readable.fromWeb(response.body), createWriteStream(temporaryPath));
    renameSync(temporaryPath, targetPath);
  } catch (error) {
    rmSync(temporaryPath, { force: true });
    throw error;
  }
}

async function ensureHithinkDailyDumps() {
  if (hithinkDumpSyncInFlight) return hithinkDumpSyncInFlight;
  hithinkDumpSyncInFlight = (async () => {
    if (!existsSync(hithinkFullDailyDumpPath)) {
      await downloadHithinkDump('/api/dump/market-dumps/daily-k/download-url', hithinkFullDailyDumpPath);
    }
    if (hithinkDumpNeedsRefresh()) {
      await downloadHithinkDump('/api/dump/market-dumps/daily-k-10d/download-url', hithinkIncrementalDailyDumpPath);
    }
  })();
  try {
    await hithinkDumpSyncInFlight;
  } finally {
    hithinkDumpSyncInFlight = null;
  }
}

async function getHithinkDatabase() {
  if (!hithinkDatabase) hithinkDatabase = await DuckDBInstance.create(':memory:', { threads: '4' });
  return hithinkDatabase;
}

async function loadHithinkDailyWindow(start: string, end: string) {
  if (hithinkWindow && start >= hithinkWindow.start && end <= hithinkWindow.end) return;
  if (hithinkWindowLoadInFlight) {
    await hithinkWindowLoadInFlight;
    if (hithinkWindow && start >= hithinkWindow.start && end <= hithinkWindow.end) return;
  }
  hithinkWindowLoadInFlight = (async () => {
    await ensureHithinkDailyDumps();
    const sourcePaths = [hithinkFullDailyDumpPath, hithinkIncrementalDailyDumpPath].filter(existsSync);
    const windowStart = shiftCalendarDate(start, -14);
    const startMilliseconds = hithinkDateMilliseconds(windowStart);
    const endMilliseconds = hithinkDateMilliseconds(end);
    const sources = sourcePaths.map((path, priority) => `
      SELECT *, ${priority} AS source_priority
      FROM read_parquet(${sqlPath(path)})
      WHERE date_ms >= ${startMilliseconds} AND date_ms <= ${endMilliseconds}
    `).join('\nUNION ALL\n');
    const database = await getHithinkDatabase();
    const connection = await database.connect();
    try {
      const result = await connection.runAndReadAll(`
        WITH raw AS (${sources}),
        deduplicated AS (
          SELECT *, ROW_NUMBER() OVER (PARTITION BY thscode, date_ms ORDER BY source_priority DESC) AS row_rank
          FROM raw
        ),
        daily AS (
          SELECT
            thscode,
            date_ms,
            open_price,
            high_price,
            low_price,
            close_price,
            volume,
            LAG(close_price) OVER (PARTITION BY thscode ORDER BY date_ms) AS pre_close
          FROM deduplicated
          WHERE row_rank = 1
        )
        SELECT
          thscode,
          date_ms,
          open_price,
          high_price,
          low_price,
          close_price,
          volume,
          pre_close
        FROM daily
        WHERE date_ms >= ${hithinkDateMilliseconds(start)} AND date_ms <= ${endMilliseconds}
        ORDER BY date_ms, thscode
      `);
      const rowsByDate = new Map<string, HithinkDailyRow[]>();
      for (const row of result.getRowObjectsJS()) {
        const close = Number(row.close_price);
        const previousClose = row.pre_close === null || row.pre_close === undefined ? Number.NaN : Number(row.pre_close);
        const item: HithinkDailyRow = {
          ts_code: String(row.thscode),
          trade_date: hithinkTradeDateText(Number(row.date_ms)),
          open: Number(row.open_price),
          high: Number(row.high_price),
          low: Number(row.low_price),
          close,
          pre_close: previousClose,
          pct_chg: Number.isFinite(previousClose) && previousClose !== 0 ? ((close / previousClose) - 1) * 100 : Number.NaN,
          vol: Number(row.volume),
        };
        const dailyRows = rowsByDate.get(item.trade_date) ?? [];
        dailyRows.push(item);
        rowsByDate.set(item.trade_date, dailyRows);
      }
      hithinkWindow = { start, end, rowsByDate };
    } finally {
      connection.closeSync();
    }
  })();
  try {
    await hithinkWindowLoadInFlight;
  } finally {
    hithinkWindowLoadInFlight = null;
  }
}

async function prepareStockDailyData(queryDays: string[]) {
  if (stockDailyDataSource !== 'hithink' || queryDays.length === 0) return;
  await loadHithinkDailyWindow(queryDays[0], queryDays.at(-1)!);
}

async function callDailyMarket(apiName: string, params: Record<string, string | number>, requestedFields = '') {
  if (stockDailyDataSource === 'tushare') return callTushare(apiName, params, requestedFields);
  if (apiName !== 'daily' || typeof params.trade_date !== 'string') {
    throw new Error('同花顺全市场日线适配器仅支持按交易日读取 daily 数据');
  }
  const tradeDate = params.trade_date;
  await loadHithinkDailyWindow(tradeDate, tradeDate);
  return hithinkWindow?.rowsByDate.get(tradeDate) ?? [];
}

function dateText(date: Date) {
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  return `${yyyy}${mm}${dd}`;
}

function normalizeSnapshotDate(value: string | undefined) {
  const date = value ?? dateText(new Date());
  if (!/^\d{8}$/.test(date)) throw new Error('日期必须使用 YYYYMMDD 格式');
  return date;
}

function shiftCalendarDate(date: string, days: number) {
  const value = new Date(`${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6)}T12:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return `${value.getUTCFullYear()}${String(value.getUTCMonth() + 1).padStart(2, '0')}${String(value.getUTCDate()).padStart(2, '0')}`;
}

async function latestTradingDateOnOrBefore(date: string) {
  const cached = tradingDateCache.get(date);
  if (cached) return cached;
  const formattedDate = `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6)}`;
  const payload = await fetchTencentMarketJson(`fqkline/get?param=sh000001,day,,${formattedDate},10,qfq`) as { data?: Record<string, { qfqday?: TencentRow[]; day?: TencentRow[] }> };
  const block = payload.data?.sh000001;
  const latest = (block?.qfqday ?? block?.day ?? [])
    .map((row) => row[0])
    .filter((value) => value <= formattedDate)
    .sort()
    .at(-1)
    ?.replaceAll('-', '');
  if (!latest) throw new Error(`无法确定 ${date} 之前的最近交易日`);
  tradingDateCache.set(date, latest);
  return latest;
}

export async function getAdjacentTradingDate(date: string, direction: 'previous' | 'next') {
  const requestedDate = normalizeSnapshotDate(date);
  const actualDate = await latestTradingDateOnOrBefore(requestedDate);
  if (direction === 'previous') return latestTradingDateOnOrBefore(shiftCalendarDate(actualDate, -1));

  const latestDate = await latestTradingDateOnOrBefore(dateText(new Date()));
  if (actualDate >= latestDate) return null;

  const startDate = shiftCalendarDate(actualDate, 1);
  const endDate = shiftCalendarDate(actualDate, 40) < latestDate ? shiftCalendarDate(actualDate, 40) : latestDate;
  const formattedStart = `${startDate.slice(0, 4)}-${startDate.slice(4, 6)}-${startDate.slice(6)}`;
  const formattedEnd = `${endDate.slice(0, 4)}-${endDate.slice(4, 6)}-${endDate.slice(6)}`;
  const payload = await fetchTencentMarketJson(`fqkline/get?param=sh000001,day,${formattedStart},${formattedEnd},40,qfq`) as { data?: Record<string, { qfqday?: TencentRow[]; day?: TencentRow[] }> };
  const block = payload.data?.sh000001;
  const next = (block?.qfqday ?? block?.day ?? [])
    .map((row) => row[0].replaceAll('-', ''))
    .filter((value) => value > actualDate && value <= latestDate)
    .sort()
    .at(0);
  if (!next) throw new Error(`无法确定 ${actualDate} 之后的最近交易日`);
  return next;
}

export async function isChinaTradingDay(date: string) {
  const requestedDate = normalizeSnapshotDate(date);
  return (await latestTradingDateOnOrBefore(requestedDate)) === requestedDate;
}

function macdSnapshotPath(date: string) {
  return resolve(macdSnapshotDirectory, `${date}.json`);
}

function readMacdSnapshot(date: string): MacdSnapshot | null {
  const path = macdSnapshotPath(date);
  if (!storedFileExists(path)) return null;
  try {
    const snapshot = JSON.parse(readStoredText(path)) as MacdSnapshot & { version?: string };
    if (snapshot.version !== macdSnapshotVersion || !Array.isArray(snapshot.signals) || !snapshot.lastTradingDate) return null;
    return {
      ...snapshot,
      firstCrossCount: snapshot.signals.length,
      storageDate: date,
      cached: true,
    };
  } catch {
    return null;
  }
}

function writeMacdSnapshot(snapshot: MacdSnapshot) {
  const path = macdSnapshotPath(snapshot.storageDate);
  writeTextAtomic(path, `${JSON.stringify({ ...snapshot, version: macdSnapshotVersion, cached: false }, null, 2)}\n`);
}

export function listMacdSnapshotDates() {
  return storedJsonNames(macdSnapshotDirectory)
    .map((file) => /^(\d{8})\.json$/.exec(file)?.[1])
    .filter((date): date is string => Boolean(date))
    .sort((a, b) => b.localeCompare(a));
}

function macdPullbackSnapshotPath(date: string) {
  return resolve(macdPullbackSnapshotDirectory, `${date}.json`);
}

function readMacdPullbackSnapshot(date: string): MacdPullbackSnapshot | null {
  const path = macdPullbackSnapshotPath(date);
  if (!storedFileExists(path)) return null;
  try {
    const snapshot = JSON.parse(readStoredText(path)) as MacdPullbackSnapshot & { version?: string };
    if (snapshot.version !== macdPullbackSnapshotVersion || !Array.isArray(snapshot.signals) || !snapshot.lastTradingDate) return null;
    return { ...snapshot, storageDate: date, cached: true };
  } catch {
    return null;
  }
}

function writeMacdPullbackSnapshot(snapshot: MacdPullbackSnapshot) {
  const path = macdPullbackSnapshotPath(snapshot.storageDate);
  writeTextAtomic(path, `${JSON.stringify({ ...snapshot, version: macdPullbackSnapshotVersion, cached: false }, null, 2)}\n`);
}

export function listMacdPullbackSnapshotDates() {
  return storedJsonNames(macdPullbackSnapshotDirectory)
    .map((file) => /^(\d{8})\.json$/.exec(file)?.[1])
    .filter((date): date is string => Boolean(date))
    .sort((left, right) => right.localeCompare(left));
}

function macdKdjSnapshotPath(date: string) {
  return resolve(macdKdjSnapshotDirectory, `${date}.json`);
}

function readMacdKdjSnapshot(date: string): MacdKdjSnapshot | null {
  const path = macdKdjSnapshotPath(date);
  if (!storedFileExists(path)) return null;
  try {
    const snapshot = JSON.parse(readStoredText(path)) as MacdKdjSnapshot & { version?: string };
    if (snapshot.version !== macdKdjSnapshotVersion || !Array.isArray(snapshot.signals) || !snapshot.lastTradingDate) return null;
    return { ...snapshot, storageDate: date, cached: true };
  } catch {
    return null;
  }
}

function writeMacdKdjSnapshot(snapshot: MacdKdjSnapshot) {
  const path = macdKdjSnapshotPath(snapshot.storageDate);
  writeTextAtomic(path, `${JSON.stringify({ ...snapshot, version: macdKdjSnapshotVersion, cached: false }, null, 2)}\n`);
}

export function listMacdKdjSnapshotDates() {
  return storedJsonNames(macdKdjSnapshotDirectory)
    .map((file) => /^(\d{8})\.json$/.exec(file)?.[1])
    .filter((date): date is string => Boolean(date))
    .sort((left, right) => right.localeCompare(left));
}

function kdjTurningPointSnapshotPath(date: string) {
  return resolve(kdjTurningPointSnapshotDirectory, `${date}.json`);
}

function readKdjTurningPointSnapshot(date: string): KdjTurningPointSnapshot | null {
  const path = kdjTurningPointSnapshotPath(date);
  if (!storedFileExists(path)) return null;
  try {
    const snapshot = JSON.parse(readStoredText(path)) as KdjTurningPointSnapshot & { version?: string };
    if (snapshot.version !== kdjTurningPointSnapshotVersion || !Array.isArray(snapshot.signals) || !snapshot.lastTradingDate) return null;
    return { ...snapshot, storageDate: date, cached: true };
  } catch {
    return null;
  }
}

function writeKdjTurningPointSnapshot(snapshot: KdjTurningPointSnapshot) {
  const path = kdjTurningPointSnapshotPath(snapshot.storageDate);
  writeTextAtomic(path, `${JSON.stringify({ ...snapshot, version: kdjTurningPointSnapshotVersion, cached: false }, null, 2)}\n`);
}

export function listKdjTurningPointSnapshotDates() {
  return storedJsonNames(kdjTurningPointSnapshotDirectory)
    .map((file) => /^(\d{8})\.json$/.exec(file)?.[1])
    .filter((date): date is string => Boolean(date))
    .sort((left, right) => right.localeCompare(left));
}

function volumeSnapshotPath(date: string) {
  return resolve(volumeSnapshotDirectory, `${date}.json`);
}

function readVolumeSnapshot(date: string): VolumeSnapshot | null {
  const path = volumeSnapshotPath(date);
  if (!storedFileExists(path)) return null;
  try {
    const snapshot = JSON.parse(readStoredText(path)) as VolumeSnapshot & { version?: string };
    if (snapshot.version !== volumeSnapshotVersion || !Array.isArray(snapshot.signals) || !snapshot.lastTradingDate) return null;
    return { ...snapshot, storageDate: date, cached: true };
  } catch {
    return null;
  }
}

function writeVolumeSnapshot(snapshot: VolumeSnapshot) {
  const path = volumeSnapshotPath(snapshot.storageDate);
  writeTextAtomic(path, `${JSON.stringify({ ...snapshot, version: volumeSnapshotVersion, cached: false }, null, 2)}\n`);
}

export function listVolumeSnapshotDates() {
  return storedJsonNames(volumeSnapshotDirectory)
    .map((file) => /^(\d{8})\.json$/.exec(file)?.[1])
    .filter((date): date is string => Boolean(date))
    .sort((left, right) => right.localeCompare(left));
}

function ma5ResonanceSnapshotPath(date: string) {
  return resolve(ma5ResonanceSnapshotDirectory, `${date}.json`);
}

function readMa5ResonanceSnapshot(date: string): Ma5ResonanceSnapshot | null {
  const path = ma5ResonanceSnapshotPath(date);
  if (!storedFileExists(path)) return null;
  try {
    const snapshot = JSON.parse(readStoredText(path)) as Ma5ResonanceSnapshot & { version?: string };
    if (snapshot.version !== ma5ResonanceSnapshotVersion || !Array.isArray(snapshot.signals) || !snapshot.lastTradingDate) return null;
    return { ...snapshot, storageDate: date, cached: true };
  } catch {
    return null;
  }
}

function writeMa5ResonanceSnapshot(snapshot: Ma5ResonanceSnapshot) {
  const path = ma5ResonanceSnapshotPath(snapshot.storageDate);
  writeTextAtomic(path, `${JSON.stringify({ ...snapshot, version: ma5ResonanceSnapshotVersion, cached: false }, null, 2)}\n`);
}

export function listMa5ResonanceSnapshotDates() {
  return storedJsonNames(ma5ResonanceSnapshotDirectory)
    .map((file) => /^(\d{8})\.json$/.exec(file)?.[1])
    .filter((date): date is string => Boolean(date))
    .sort((left, right) => right.localeCompare(left));
}

function bullPointSnapshotPath(date: string) {
  return resolve(bullPointSnapshotDirectory, `${date}.json`);
}

function readBullPointSnapshot(date: string): BullPointSnapshot | null {
  const path = bullPointSnapshotPath(date);
  if (!storedFileExists(path)) return null;
  try {
    const snapshot = JSON.parse(readStoredText(path)) as BullPointSnapshot & { version?: string };
    if (snapshot.version !== bullPointSnapshotVersion || !Array.isArray(snapshot.signals) || !snapshot.lastTradingDate) return null;
    return { ...snapshot, storageDate: date, cached: true };
  } catch {
    return null;
  }
}

function writeBullPointSnapshot(snapshot: BullPointSnapshot) {
  const path = bullPointSnapshotPath(snapshot.storageDate);
  writeTextAtomic(path, `${JSON.stringify({ ...snapshot, version: bullPointSnapshotVersion, cached: false }, null, 2)}\n`);
}

export function listBullPointSnapshotDates() {
  return storedJsonNames(bullPointSnapshotDirectory)
    .map((file) => /^(\d{8})\.json$/.exec(file)?.[1])
    .filter((date): date is string => Boolean(date))
    .sort((left, right) => right.localeCompare(left));
}

function recentWeekdays(count: number, endDate = new Date()) {
  const dates: string[] = [];
  const cursor = new Date(endDate);
  while (dates.length < count) {
    const day = cursor.getDay();
    if (day !== 0 && day !== 6) dates.push(dateText(cursor));
    cursor.setDate(cursor.getDate() - 1);
  }
  return dates.reverse();
}

const wait = (milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds));

function ema(values: number[], period: number) {
  const multiplier = 2 / (period + 1);
  return values.reduce<number[]>((result, value, index) => {
    result.push(index === 0 ? value : value * multiplier + result[index - 1] * (1 - multiplier));
    return result;
  }, []);
}

function simpleMovingAverage(values: number[], period: number) {
  return values.map((_, index) => {
    if (index < period - 1) return Number.NaN;
    return values.slice(index - period + 1, index + 1).reduce((sum, value) => sum + value, 0) / period;
  });
}

function calculateMacd(closes: number[], fastPeriod = 10, slowPeriod = 20, signalPeriod = 7) {
  const fastEma = ema(closes, fastPeriod);
  const slowEma = ema(closes, slowPeriod);
  const dif = fastEma.map((value, index) => value - slowEma[index]);
  const dea = ema(dif, signalPeriod);
  return { dif, dea, histogram: dif.map((value, index) => 2 * (value - dea[index])) };
}

function calculateKdj(rows: PullbackDailyRow[], period = 9) {
  const k: number[] = [];
  const d: number[] = [];
  const j: number[] = [];
  rows.forEach((row, index) => {
    const window = rows.slice(Math.max(0, index - period + 1), index + 1);
    const lowest = Math.min(...window.map((item) => item.low));
    const highest = Math.max(...window.map((item) => item.high));
    const rsv = highest === lowest ? 50 : ((row.close - lowest) / (highest - lowest)) * 100;
    const previousK = k[index - 1] ?? 50;
    const previousD = d[index - 1] ?? 50;
    k.push((2 * previousK + rsv) / 3);
    d.push((2 * previousD + k[index]) / 3);
    j.push(3 * k[index] - 2 * d[index]);
  });
  return { k, d, j };
}

function marketCode(tsCode: string) {
  const [code, exchange] = tsCode.split('.');
  const prefix = exchange === 'SH' ? 'sh' : exchange === 'BJ' ? 'bj' : 'sz';
  return `${prefix}${code}`;
}

async function fetchTencentQuotes(tsCodes: string[]) {
  const quotes = new Map<string, TencentQuote>();
  for (let index = 0; index < tsCodes.length; index += 50) {
    const codes = tsCodes.slice(index, index + 50);
    const url = `https://qt.gtimg.cn/q=${codes.map(marketCode).join(',')}`;
    let text = '';
    let lastError: unknown;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        const response = await fetch(url, {
          headers: { 'User-Agent': 'Mozilla/5.0 rotation-market-desk/1.0' },
          signal: AbortSignal.timeout(12_000),
        });
        if (!response.ok) throw new Error(`腾讯实时行情接口返回 HTTP ${response.status}`);
        text = new TextDecoder('gb18030').decode(await response.arrayBuffer());
        lastError = undefined;
        break;
      } catch (error) {
        lastError = error;
        if (attempt < 3) await new Promise((resolvePromise) => setTimeout(resolvePromise, attempt * 500));
      }
    }
    if (lastError) throw lastError;
    for (const quote of text.split(';')) {
      const match = /v_(?:sh|sz|bj)(\d+)="([^"]*)"/.exec(quote);
      if (!match) continue;
      const fields = match[2].split('~');
      const code = fields[2] || match[1];
      const name = fields[1];
      const price = Number(fields[3]);
      const previousClose = Number(fields[4]);
      const open = Number(fields[5]);
      const volume = Number(fields[6]);
      const timestamp = fields[30];
      const high = Number(fields[33]);
      const low = Number(fields[34]);
      const date = /^\d{8}/.test(timestamp) ? `${timestamp.slice(0, 4)}-${timestamp.slice(4, 6)}-${timestamp.slice(6, 8)}` : undefined;
      if (name) {
        quotes.set(code, {
          name,
          price: Number.isFinite(price) && price > 0 ? price : undefined,
          previousClose: Number.isFinite(previousClose) && previousClose > 0 ? previousClose : undefined,
          open: Number.isFinite(open) && open > 0 ? open : undefined,
          high: Number.isFinite(high) && high > 0 ? high : undefined,
          low: Number.isFinite(low) && low > 0 ? low : undefined,
          volume: Number.isFinite(volume) && volume >= 0 ? volume : undefined,
          date,
          timestamp,
        });
      }
    }
  }
  return quotes;
}

async function fetchTencentNames(tsCodes: string[]) {
  const quotes = await fetchTencentQuotes(tsCodes);
  return new Map([...quotes].map(([code, quote]) => [code, quote.name]));
}

async function withCurrentPrices(snapshot: MacdSnapshot) {
  try {
    const tsCodes = snapshot.signals.map((item) => `${item.code}.${item.code.startsWith('6') ? 'SH' : 'SZ'}`);
    const quotes = await fetchTencentQuotes(tsCodes);
    return {
      ...snapshot,
      signals: snapshot.signals.map((signal) => {
        const currentPrice = quotes.get(signal.code)?.price;
        return {
          ...signal,
          currentPrice: currentPrice === undefined ? undefined : round(currentPrice),
          changeSinceSignal: currentPrice === undefined || signal.close <= 0
            ? undefined
            : round(((currentPrice / signal.close) - 1) * 100, 2),
        };
      }),
    };
  } catch {
    return snapshot;
  }
}

async function withCurrentPullbackPrices(snapshot: MacdPullbackSnapshot) {
  try {
    const tsCodes = snapshot.signals.map((item) => `${item.code}.${item.code.startsWith('6') ? 'SH' : 'SZ'}`);
    const quotes = await fetchTencentQuotes(tsCodes);
    return {
      ...snapshot,
      signals: snapshot.signals.map((signal) => {
        const currentPrice = quotes.get(signal.code)?.price;
        return {
          ...signal,
          currentPrice: currentPrice === undefined ? undefined : round(currentPrice),
          changeSinceSignal: currentPrice === undefined || signal.close <= 0
            ? undefined
            : round(((currentPrice / signal.close) - 1) * 100, 2),
        };
      }),
    };
  } catch {
    return snapshot;
  }
}

async function withCurrentMacdKdjPrices(snapshot: MacdKdjSnapshot) {
  try {
    const tsCodes = snapshot.signals.map((item) => `${item.code}.${item.code.startsWith('6') ? 'SH' : 'SZ'}`);
    const quotes = await fetchTencentQuotes(tsCodes);
    return {
      ...snapshot,
      signals: snapshot.signals.map((signal) => {
        const currentPrice = quotes.get(signal.code)?.price;
        return {
          ...signal,
          currentPrice: currentPrice === undefined ? undefined : round(currentPrice),
          changeSinceSignal: currentPrice === undefined || signal.close <= 0
            ? undefined
            : round(((currentPrice / signal.close) - 1) * 100, 2),
        };
      }),
    };
  } catch {
    return snapshot;
  }
}

async function withCurrentKdjTurningPointPrices(snapshot: KdjTurningPointSnapshot) {
  try {
    const tsCodes = snapshot.signals.map((item) => `${item.code}.${item.code.startsWith('6') ? 'SH' : 'SZ'}`);
    const quotes = await fetchTencentQuotes(tsCodes);
    return {
      ...snapshot,
      signals: snapshot.signals.map((signal) => {
        const currentPrice = quotes.get(signal.code)?.price;
        return {
          ...signal,
          currentPrice: currentPrice === undefined ? undefined : round(currentPrice),
          changeSinceSignal: currentPrice === undefined || signal.close <= 0
            ? undefined
            : round(((currentPrice / signal.close) - 1) * 100, 2),
        };
      }),
    };
  } catch {
    return snapshot;
  }
}

async function withCurrentVolumePrices(snapshot: VolumeSnapshot) {
  try {
    const tsCodes = snapshot.signals.map((item) => `${item.code}.${item.code.startsWith('6') ? 'SH' : 'SZ'}`);
    const quotes = await fetchTencentQuotes(tsCodes);
    return {
      ...snapshot,
      signals: snapshot.signals.map((signal) => {
        const currentPrice = quotes.get(signal.code)?.price;
        return {
          ...signal,
          currentPrice: currentPrice === undefined ? undefined : round(currentPrice),
          changeSinceSignal: currentPrice === undefined || signal.close <= 0
            ? undefined
            : round(((currentPrice / signal.close) - 1) * 100, 2),
        };
      }),
    };
  } catch {
    return snapshot;
  }
}

async function withCurrentMa5ResonancePrices(snapshot: Ma5ResonanceSnapshot) {
  try {
    const tsCodes = snapshot.signals.map((item) => `${item.code}.${item.code.startsWith('6') ? 'SH' : 'SZ'}`);
    const quotes = await fetchTencentQuotes(tsCodes);
    return {
      ...snapshot,
      signals: snapshot.signals.map((signal) => {
        const currentPrice = quotes.get(signal.code)?.price;
        return {
          ...signal,
          currentPrice: currentPrice === undefined ? undefined : round(currentPrice),
          changeSinceSignal: currentPrice === undefined || signal.close <= 0
            ? undefined
            : round(((currentPrice / signal.close) - 1) * 100, 2),
        };
      }),
    };
  } catch {
    return snapshot;
  }
}

async function withCurrentBullPointPrices(snapshot: BullPointSnapshot) {
  try {
    const tsCodes = snapshot.signals.map((item) => `${item.code}.${item.code.startsWith('6') ? 'SH' : 'SZ'}`);
    const quotes = await fetchTencentQuotes(tsCodes);
    return {
      ...snapshot,
      signals: snapshot.signals.map((signal) => {
        const currentPrice = quotes.get(signal.code)?.price;
        return {
          ...signal,
          currentPrice: currentPrice === undefined ? undefined : round(currentPrice),
          changeSinceSignal: currentPrice === undefined || signal.close <= 0
            ? undefined
            : round(((currentPrice / signal.close) - 1) * 100, 2),
        };
      }),
    };
  } catch {
    return snapshot;
  }
}

function parseRow(row: TencentRow): Candle {
  return {
    date: row[0],
    open: Number(row[1]),
    close: Number(row[2]),
    high: Number(row[3]),
    low: Number(row[4]),
    volume: Number(row[5]),
  };
}

async function fetchSymbol(config: SymbolConfig) {
  const payload = await fetchTencentMarketJson(`fqkline/get?param=${config.marketCode},day,,,320,qfq`) as {
    data?: Record<string, { qfqday?: TencentRow[]; day?: TencentRow[] }>;
  };
  const block = payload.data?.[config.marketCode];
  const rows = block?.qfqday ?? block?.day ?? [];
  if (rows.length < 20) throw new Error(`${config.code} 有效日线不足 20 条`);

  return {
    ...config,
    rawLastDate: rows.at(-1)![0],
    history: rows.map(parseRow),
    candles: rows.slice(-90).map(parseRow),
  };
}

async function fetchFullQfqSymbol(config: SymbolConfig) {
  const endYear = Number(shanghaiClock().date.slice(0, 4));
  const rows = new Map<string, TencentRow>();
  for (let startYear = 2015; startYear <= endYear; startYear += 2) {
    const endRangeYear = Math.min(startYear + 1, endYear);
    const start = `${startYear}-01-01`;
    const end = `${endRangeYear}-12-31`;
    const path = `fqkline/get?param=${config.marketCode},day,${start},${end},640,qfq`;
    let lastError: unknown;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        const payload = await fetchTencentMarketJson(path) as {
          data?: Record<string, { qfqday?: TencentRow[]; day?: TencentRow[] }>;
        };
        const block = payload.data?.[config.marketCode];
        for (const row of block?.qfqday ?? block?.day ?? []) rows.set(row[0], row);
        lastError = undefined;
        break;
      } catch (error) {
        lastError = error;
        if (attempt < 3) await new Promise((resolvePromise) => setTimeout(resolvePromise, attempt * 400));
      }
    }
    if (lastError) throw lastError;
  }
  const history = [...rows.values()]
    .sort((left, right) => left[0].localeCompare(right[0]))
    .map(parseRow);
  if (history.length < 20) throw new Error(`${config.code} 完整前复权日线不足 20 条`);
  return {
    ...config,
    rawLastDate: history.at(-1)!.date,
    history,
    candles: history.slice(-90),
  };
}

async function fetchQfqSymbolRange(config: SymbolConfig, start: string, end: string) {
  const path = `fqkline/get?param=${config.marketCode},day,${start},${end},640,qfq`;
  let lastError: unknown;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const payload = await fetchTencentMarketJson(path) as {
        data?: Record<string, { qfqday?: TencentRow[]; day?: TencentRow[] }>;
      };
      const block = payload.data?.[config.marketCode];
      const rows = block?.qfqday ?? block?.day ?? [];
      if (!rows.length) throw new Error(`${config.code} 未返回 ${start} 至 ${end} 的增量行情`);
      return rows.map(parseRow).sort((left, right) => left.date.localeCompare(right.date));
    } catch (error) {
      lastError = error;
      if (attempt < 3) await new Promise((resolvePromise) => setTimeout(resolvePromise, attempt * 400));
    }
  }
  throw lastError instanceof Error ? lastError : new Error(`${config.code} 增量行情获取失败`);
}

function calculateRotationYearPerformance(markets: Awaited<ReturnType<typeof fetchSymbol>>[]): RotationYearPerformance {
  const names = new Map(markets.map((market) => [market.code, market.name]));
  const closes = new Map(markets.map((market) => [
    market.code,
    new Map(market.history.map((candle) => [candle.date, candle.close])),
  ]));
  const indicators = new Map(markets.map((market) => {
    const byDate = new Map<string, { close: number; ma20: number; momentum: number }>();
    market.history.forEach((candle, index) => {
      if (index < 19) return;
      const ma20 = market.history.slice(index - 19, index + 1)
        .reduce((sum, item) => sum + item.close, 0) / 20;
      byDate.set(candle.date, { close: candle.close, ma20, momentum: candle.close / ma20 - 1 });
    });
    return [market.code, byDate] as const;
  }));
  const dates = [...new Set(markets.flatMap((market) => market.history.map((candle) => candle.date)))].sort();
  const lastTradingDate = dates.at(-1)!;
  const year = Number(lastTradingDate.slice(0, 4));
  const yearStart = `${year}-01-01`;
  const yearDates = dates.filter((date) => date >= yearStart);

  const positionFor = (date: string) => {
    const leader = markets
      .map((market) => ({ code: market.code, ...indicators.get(market.code)?.get(date) }))
      .filter((item): item is { code: string; close: number; ma20: number; momentum: number } => Number.isFinite(item.momentum))
      .sort((left, right) => right.momentum - left.momentum)[0];
    return leader && leader.close > leader.ma20 ? leader.code : null;
  };

  const previousYearDate = dates.filter((date) => date < yearStart).at(-1) ?? null;
  let previousDate = previousYearDate;
  let position = previousYearDate ? positionFor(previousYearDate) : null;
  let value = 1;
  let operationStartValue = value;
  const equityCurve: RotationEquityPoint[] = [];
  const nodes: RotationTradeNode[] = [];

  for (const date of yearDates) {
    if (position && previousDate) {
      const previousClose = closes.get(position)?.get(previousDate);
      const currentClose = closes.get(position)?.get(date);
      if (previousClose && currentClose) value *= currentClose / previousClose;
    }
    equityCurve.push({ date, returnRate: round((value - 1) * 100, 4) });

    const nextPosition = positionFor(date);
    if (nextPosition !== position) {
      const action = position ? (nextPosition ? '轮换' : '清仓') : '买入';
      nodes.push({
        date,
        action,
        fromCode: position,
        fromName: position ? names.get(position) ?? position : null,
        toCode: nextPosition,
        toName: nextPosition ? names.get(nextPosition) ?? nextPosition : null,
        reason: nextPosition ? `${names.get(nextPosition) ?? nextPosition} 动量排名第 1 且站上 MA20` : '领先标的未站上 MA20，转为空仓',
        tradeReturn: action === '买入' ? null : round((value / operationStartValue - 1) * 100, 2),
        cumulativeReturn: round((value - 1) * 100, 2),
      });
      operationStartValue = value;
    }
    position = nextPosition;
    previousDate = date;
  }

  return {
    year,
    startDate: yearDates[0] ?? lastTradingDate,
    lastTradingDate,
    cumulativeReturn: round((value - 1) * 100, 2),
    nodeCount: nodes.length,
    currentHolding: position ? names.get(position) ?? position : null,
    currentTradeReturn: position ? round((value / operationStartValue - 1) * 100, 2) : null,
    equityCurve,
    nodes,
  };
}

function calculateDualEtfYearPerformance(markets: Awaited<ReturnType<typeof fetchSymbol>>[]): RotationYearPerformance {
  const names = new Map(markets.map((market) => [market.code, market.name]));
  const closes = new Map(markets.map((market) => [
    market.code,
    new Map(market.history.map((candle) => [candle.date, candle.close])),
  ]));
  const indicators = new Map(markets.map((market) => {
    const byDate = new Map<string, { close: number; ma20: number; momentum: number }>();
    market.history.forEach((candle, index) => {
      if (index < 20) return;
      const ma20 = market.history.slice(index - 19, index + 1)
        .reduce((sum, item) => sum + item.close, 0) / 20;
      byDate.set(candle.date, {
        close: candle.close,
        ma20,
        momentum: candle.close / market.history[index - 20].close - 1,
      });
    });
    return [market.code, byDate] as const;
  }));
  const dates = [...new Set(markets.flatMap((market) => market.history.map((candle) => candle.date)))].sort();
  const lastTradingDate = dates.at(-1)!;
  const year = Number(lastTradingDate.slice(0, 4));
  const yearStart = `${year}-01-01`;
  const yearDates = dates.filter((date) => date >= yearStart);

  const positionFor = (date: string) => {
    const leader = markets
      .map((market) => ({ code: market.code, ...indicators.get(market.code)?.get(date) }))
      .filter((item): item is { code: string; close: number; ma20: number; momentum: number } => Number.isFinite(item.momentum))
      .sort((left, right) => right.momentum - left.momentum)[0];
    return leader && leader.close >= leader.ma20 ? leader.code : null;
  };

  const previousYearDate = dates.filter((date) => date < yearStart).at(-1) ?? null;
  let previousDate = previousYearDate;
  let position = previousYearDate ? positionFor(previousYearDate) : null;
  let value = 1;
  let operationStartValue = value;
  const equityCurve: RotationEquityPoint[] = [];
  const nodes: RotationTradeNode[] = [];

  for (const date of yearDates) {
    if (position && previousDate) {
      const previousClose = closes.get(position)?.get(previousDate);
      const currentClose = closes.get(position)?.get(date);
      if (previousClose && currentClose) value *= currentClose / previousClose;
    }
    equityCurve.push({ date, returnRate: round((value - 1) * 100, 4) });

    const nextPosition = positionFor(date);
    if (nextPosition !== position) {
      const action = position ? (nextPosition ? '轮换' : '清仓') : '买入';
      const fromName = position ? names.get(position) ?? position : null;
      const toName = nextPosition ? names.get(nextPosition) ?? nextPosition : null;
      nodes.push({
        date,
        action,
        fromCode: position,
        fromName,
        toCode: nextPosition,
        toName,
        reason: nextPosition
          ? position
            ? `${toName} 20日涨幅升至第 1 且站上 MA20，轮换持仓`
            : `${toName} 20日涨幅排名第 1 且站上 MA20`
          : '领先 ETF 未站上 MA20，转为空仓',
        tradeReturn: action === '买入' ? null : round((value / operationStartValue - 1) * 100, 2),
        cumulativeReturn: round((value - 1) * 100, 2),
      });
      operationStartValue = value;
    }
    position = nextPosition;
    previousDate = date;
  }

  return {
    year,
    startDate: yearDates[0] ?? lastTradingDate,
    lastTradingDate,
    cumulativeReturn: round((value - 1) * 100, 2),
    nodeCount: nodes.length,
    currentHolding: position ? names.get(position) ?? position : null,
    currentTradeReturn: position ? round((value / operationStartValue - 1) * 100, 2) : null,
    equityCurve,
    nodes,
  };
}

function calculateIndustryMa20YearPerformance(markets: Awaited<ReturnType<typeof fetchSymbol>>[]): RotationYearPerformance {
  const names = new Map(markets.map((market) => [market.code, market.name]));
  const closes = new Map(markets.map((market) => [
    market.code,
    new Map(market.history.map((candle) => [candle.date, candle.close])),
  ]));
  const indicators = new Map(markets.map((market) => {
    const byDate = new Map<string, { close: number; ma20: number; momentum: number; crossAbove: boolean; volumeRatio: number }>();
    market.history.forEach((candle, index) => {
      if (index < 20) return;
      const ma20 = market.history.slice(index - 19, index + 1).reduce((sum, item) => sum + item.close, 0) / 20;
      const previousMa20 = market.history.slice(index - 20, index).reduce((sum, item) => sum + item.close, 0) / 20;
      const averageVolume = market.history.slice(index - 5, index).reduce((sum, item) => sum + item.volume, 0) / 5;
      byDate.set(candle.date, {
        close: candle.close,
        ma20,
        momentum: candle.close / market.history[index - 20].close - 1,
        crossAbove: market.history[index - 1].close <= previousMa20 && candle.close > ma20,
        volumeRatio: averageVolume > 0 ? candle.volume / averageVolume : 0,
      });
    });
    return [market.code, byDate] as const;
  }));
  const dates = [...new Set(markets.flatMap((market) => market.history.map((candle) => candle.date)))].sort();
  const lastTradingDate = dates.at(-1)!;
  const year = Number(lastTradingDate.slice(0, 4));
  const yearStart = `${year}-01-01`;
  const yearDates = dates.filter((date) => date >= yearStart);
  const rankingFor = (date: string) => markets
    .map((market) => ({ code: market.code, ...indicators.get(market.code)?.get(date) }))
    .filter((item): item is { code: string; close: number; ma20: number; momentum: number; crossAbove: boolean; volumeRatio: number } => Number.isFinite(item.momentum))
    .sort((left, right) => right.momentum - left.momentum);
  const nextPositionFor = (date: string, current: string | null) => {
    const ranked = rankingFor(date);
    const holding = current ? ranked.find((item) => item.code === current) : null;
    if (holding && holding.close >= holding.ma20) return current;
    return ranked.find((item) => item.crossAbove && item.volumeRatio >= 1.5)?.code ?? null;
  };

  let position: string | null = null;
  for (const date of dates) {
    if (date >= yearStart) break;
    position = nextPositionFor(date, position);
  }
  let previousDate = dates.filter((date) => date < yearStart).at(-1) ?? null;
  let value = 1;
  let operationStartValue = value;
  const equityCurve: RotationEquityPoint[] = [];
  const nodes: RotationTradeNode[] = [];
  for (const date of yearDates) {
    if (position && previousDate) {
      const previousClose = closes.get(position)?.get(previousDate);
      const currentClose = closes.get(position)?.get(date);
      if (previousClose && currentClose) value *= currentClose / previousClose;
    }
    equityCurve.push({ date, returnRate: round((value - 1) * 100, 4) });
    const ranked = rankingFor(date);
    const nextPosition = nextPositionFor(date, position);
    if (nextPosition !== position) {
      const action = position ? (nextPosition ? '轮换' : '清仓') : '买入';
      const fromName = position ? names.get(position) ?? position : null;
      const toName = nextPosition ? names.get(nextPosition) ?? nextPosition : null;
      const entry = nextPosition ? ranked.find((item) => item.code === nextPosition) : null;
      nodes.push({
        date,
        action,
        fromCode: position,
        fromName,
        toCode: nextPosition,
        toName,
        reason: nextPosition
          ? `${toName} 放量突破 MA20（量比 ${entry?.volumeRatio.toFixed(2) ?? '--'}）`
          : `${fromName ?? '持仓 ETF'} 收盘跌破 MA20，转为空仓`,
        tradeReturn: action === '买入' ? null : round((value / operationStartValue - 1) * 100, 2),
        cumulativeReturn: round((value - 1) * 100, 2),
      });
      operationStartValue = value;
    }
    position = nextPosition;
    previousDate = date;
  }
  return {
    year,
    startDate: yearDates[0] ?? lastTradingDate,
    lastTradingDate,
    cumulativeReturn: round((value - 1) * 100, 2),
    nodeCount: nodes.length,
    currentHolding: position ? names.get(position) ?? position : null,
    currentTradeReturn: position ? round((value / operationStartValue - 1) * 100, 2) : null,
    equityCurve,
    nodes,
  };
}

function mergeCurrentQuote<T extends Awaited<ReturnType<typeof fetchSymbol>>>(market: T, quote?: TencentQuote): T & {
  realtimePreviousClose?: number;
  realtimeTimestamp?: string;
} {
  if (!quote?.date || quote.price === undefined || quote.date < market.rawLastDate) {
    return { ...market, realtimePreviousClose: undefined, realtimeTimestamp: undefined };
  }

  const history = [...market.history];
  const previous = history.at(-1)!;
  const sameTradingDate = quote.date === previous.date;
  const open = quote.open ?? (sameTradingDate ? previous.open : quote.previousClose) ?? quote.price;
  const high = quote.high ?? Math.max(open, quote.price);
  const low = quote.low ?? Math.min(open, quote.price);
  const current: Candle = {
    date: quote.date,
    open,
    close: quote.price,
    high: Math.max(high, open, quote.price),
    low: Math.min(low, open, quote.price),
    volume: quote.volume ?? (sameTradingDate ? previous.volume : 0),
  };
  if (sameTradingDate) history[history.length - 1] = current;
  else history.push(current);

  return {
    ...market,
    rawLastDate: quote.date,
    history,
    candles: history.slice(-90),
    realtimePreviousClose: quote.previousClose,
    realtimeTimestamp: quote.timestamp,
  };
}

function shanghaiClock(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const value = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value ?? '';
  return {
    date: `${value('year')}-${value('month')}-${value('day')}`,
    minutes: Number(value('hour')) * 60 + Number(value('minute')),
  };
}

function isCompletedTradingDay(quoteDate: string, now = new Date()) {
  const shanghai = shanghaiClock(now);
  if (quoteDate < shanghai.date) return true;
  return quoteDate === shanghai.date && shanghai.minutes >= 15 * 60 + 5;
}

export function calculateAssetRotationYearPerformance(markets: Awaited<ReturnType<typeof fetchSymbol>>[], holdRankLimit = 2, frequency: 'weekly' | 'daily' = 'weekly'): RotationYearPerformance {
  const names = new Map(markets.map((market) => [market.code, market.name]));
  const closes = new Map(markets.map((market) => [
    market.code,
    new Map(market.history.map((candle) => [candle.date, candle.close])),
  ]));
  const indicators = new Map(markets.map((market) => {
    const byDate = new Map<string, { close: number; ma28: number; momentum: number }>();
    market.history.forEach((candle, index) => {
      if (index < 27) return;
      const ma28 = market.history.slice(index - 27, index + 1)
        .reduce((sum, item) => sum + item.close, 0) / 28;
      byDate.set(candle.date, {
        close: candle.close,
        ma28,
        momentum: candle.close / market.history[index - 20].close - 1,
      });
    });
    return [market.code, byDate] as const;
  }));
  const dates = [...new Set(markets.flatMap((market) => market.history.map((candle) => candle.date)))].sort();
  const lastTradingDate = dates.at(-1)!;
  const year = Number(lastTradingDate.slice(0, 4));
  const yearStart = `${year}-01-01`;
  const yearDates = dates.filter((date) => date >= yearStart);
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
  const rankingFor = (date: string) => markets
    .map((market) => ({ code: market.code, ...indicators.get(market.code)?.get(date) }))
    .filter((item): item is { code: string; close: number; ma28: number; momentum: number } => Number.isFinite(item.momentum))
    .sort((left, right) => right.momentum - left.momentum);
  const positionFor = (date: string, current: string | null) => {
    const ranked = rankingFor(date);
    if (current) {
      const holdingRank = ranked.findIndex((item) => item.code === current);
      if (holdingRank >= 0 && holdingRank < holdRankLimit && ranked[holdingRank].close >= ranked[holdingRank].ma28) return current;
    }
    const leader = ranked[0];
    return leader && leader.close >= leader.ma28 ? leader.code : null;
  };

  let position: string | null = null;
  for (const date of dates) {
    if (date >= yearStart) break;
    if (reviewDates.has(date)) position = positionFor(date, position);
  }

  let previousDate = dates.filter((date) => date < yearStart).at(-1) ?? null;
  let value = 1;
  let operationStartValue = value;
  const equityCurve: RotationEquityPoint[] = [];
  const nodes: RotationTradeNode[] = [];
  for (const date of yearDates) {
    if (position && previousDate) {
      const previousClose = closes.get(position)?.get(previousDate);
      const currentClose = closes.get(position)?.get(date);
      if (previousClose && currentClose) value *= currentClose / previousClose;
    }
    equityCurve.push({ date, returnRate: round((value - 1) * 100, 4) });
    if (reviewDates.has(date)) {
      const nextPosition = positionFor(date, position);
      if (nextPosition !== position) {
        const action = position ? (nextPosition ? '轮换' : '清仓') : '买入';
        const fromName = position ? names.get(position) ?? position : null;
        const toName = nextPosition ? names.get(nextPosition) ?? nextPosition : null;
        nodes.push({
          date,
          action,
          fromCode: position,
          fromName,
          toCode: nextPosition,
          toName,
          reason: nextPosition
            ? position
              ? `${fromName} 跌出涨幅前 ${holdRankLimit} 或跌破 MA28，轮换至排名第 1 的 ${toName}`
              : `${toName} 20日涨幅排名第 1 且站上 MA28`
            : `持仓跌出涨幅前 ${holdRankLimit} 或跌破 MA28，且领先标的不满足入场条件`,
          tradeReturn: action === '买入' ? null : round((value / operationStartValue - 1) * 100, 2),
          cumulativeReturn: round((value - 1) * 100, 2),
        });
        operationStartValue = value;
      }
      position = nextPosition;
    }
    previousDate = date;
  }

  return {
    year,
    startDate: yearDates[0] ?? lastTradingDate,
    lastTradingDate,
    cumulativeReturn: round((value - 1) * 100, 2),
    nodeCount: nodes.length,
    currentHolding: position ? names.get(position) ?? position : null,
    currentTradeReturn: position ? round((value / operationStartValue - 1) * 100, 2) : null,
    equityCurve,
    nodes,
  };
}

function getSymbol(code: string) {
  const symbol = [...readRotationConfig().symbols, ...readAssetRotationConfig().symbols, ...readAssetRotationTop1Config().symbols, ...dailyAssetStrategies.flatMap(strategy => readDailyAssetConfig(strategy).symbols), ...readDualEtfConfig().symbols, ...readIndustryMa20Config().symbols].find((item) => item.code === code);
  if (symbol) return symbol;
  if (code === '000922') return { marketCode: 'sh000922', code, name: '中证红利', category: 'A股宽基' as const };
  if (/^[03]\d{5}$/.test(code)) return { marketCode: `sz${code}`, code, name: code, category: 'A股宽基' as const };
  if (/^6\d{5}$/.test(code)) return { marketCode: `sh${code}`, code, name: code, category: 'A股宽基' as const };
  throw new Error(`不支持的行情代码：${code}`);
}

function parseMinuteRows(rows: string[]) {
  let previousVolume = 0;
  return rows.map((row) => {
    const [time, priceText, volumeText] = row.trim().split(/\s+/);
    const cumulativeVolume = Number(volumeText);
    const point = {
      time: `${time.slice(0, 2)}:${time.slice(2)}`,
      price: Number(priceText),
      volume: Math.max(0, cumulativeVolume - previousVolume),
    };
    previousVolume = cumulativeVolume;
    return point;
  }).filter((point) => Number.isFinite(point.price) && Number.isFinite(point.volume));
}

async function fetchMinuteHistory(config: SymbolConfig): Promise<MarketHistory> {
  const payload = await fetchTencentMarketJson(`minute/query?code=${config.marketCode}`) as { data?: Record<string, { data?: { data?: string[]; date?: string }; qt?: Record<string, string[]> }> };
  const block = payload.data?.[config.marketCode];
  const points = parseMinuteRows(block?.data?.data ?? []);
  if (points.length === 0) throw new Error(`${config.code} 暂无有效分时数据`);
  const rawDate = block?.data?.date ?? '';
  return {
    code: config.code,
    name: config.name,
    period: 'minute',
    date: rawDate.length === 8 ? `${rawDate.slice(0, 4)}-${rawDate.slice(4, 6)}-${rawDate.slice(6)}` : rawDate,
    previousClose: Number(block?.qt?.[config.marketCode]?.[4]) || points[0].price,
    candles: [],
    points,
    provider: '腾讯证券公开行情',
    fetchedAt: new Date().toISOString(),
    cached: false,
  };
}

async function fetchKlineHistory(config: SymbolConfig, period: Exclude<HistoryPeriod, 'minute'>): Promise<MarketHistory> {
  const payload = await fetchTencentMarketJson(`fqkline/get?param=${config.marketCode},${period},,,640,qfq`) as { data?: Record<string, Record<string, TencentRow[]>> };
  const block = payload.data?.[config.marketCode] ?? {};
  const rows = block[`qfq${period}`] ?? block[period] ?? [];
  const candles = rows.map(parseRow);
  if (candles.length < 20) throw new Error(`${config.code} 有效 ${period} K线不足 20 条`);
  return {
    code: config.code,
    name: config.name,
    period,
    date: candles.at(-1)!.date,
    previousClose: candles.at(-2)?.close ?? candles.at(-1)!.close,
    candles,
    points: [],
    provider: '腾讯证券公开行情',
    fetchedAt: new Date().toISOString(),
    cached: false,
  };
}

export async function getMarketHistory(code: string, period: HistoryPeriod, forceRefresh = false): Promise<MarketHistory> {
  const cacheKey = `${code}:${period}`;
  const cached = historyCache.get(cacheKey);
  if (!forceRefresh && cached && Date.now() - cached.cachedAt < cacheTtlMs) return { ...cached.value, cached: true };
  const config = getSymbol(code);
  const history = period === 'minute' ? await fetchMinuteHistory(config) : await fetchKlineHistory(config, period);
  historyCache.set(cacheKey, { value: history, cachedAt: Date.now() });
  return history;
}

function inferEtfCategory(name: string): MarketCategory {
  if (/黄金|白银|有色|能源|豆粕|商品|原油|化工|煤炭/i.test(name)) return '商品';
  if (/国债|债券|信用债|城投债|可转债|短融|政金债/i.test(name)) return '债券';
  if (/纳指|标普|恒生|中概|港股|日经|德国|法国|东南亚|沙特|海外|QDII/i.test(name)) return '海外指数';
  return 'A股宽基';
}

async function resolveRotationPoolSymbols(codes: string[]): Promise<SymbolConfig[]> {
  const storedEtfs = await getMysqlEtfs(codes);
  const missingCodes = codes.filter((code) => !storedEtfs.has(code));
  if (missingCodes.length) throw new Error(`ETF 基础信息不存在：${missingCodes.join('、')}`);
  return codes.map((code) => {
    const etf = storedEtfs.get(code)!;
    const category = ['A股宽基', '海外指数', '商品', '债券'].includes(etf.category)
      ? etf.category as MarketCategory
      : inferEtfCategory(etf.name);
    return {
      marketCode: etf.marketCode || `${code.startsWith('5') ? 'sh' : 'sz'}${code}`,
      code,
      name: etf.name,
      category,
    };
  });
}

export async function searchEtfs(query: string): Promise<EtfSearchResult[]> {
  const normalized = query.trim();
  if (normalized.length < 2 || normalized.length > 30) return [];
  const response = await fetch(`https://smartbox.gtimg.cn/s3/?q=${encodeURIComponent(normalized)}&t=all`, {
    headers: { 'User-Agent': 'Mozilla/5.0 rotation-market-desk/1.0' },
    signal: AbortSignal.timeout(12_000),
  });
  if (!response.ok) throw new Error(`ETF 搜索接口返回 HTTP ${response.status}`);
  const text = await response.text();
  const rawHint = /v_hint="([\s\S]*)"/.exec(text)?.[1] ?? '';
  const decodedHint = rawHint.replace(/\\u([0-9a-f]{4})/gi, (_match, code) => String.fromCharCode(Number.parseInt(code, 16)));
  const results = decodedHint
    .split('^')
    .map((item) => item.split('~'))
    .filter((fields) => {
      const isShanghaiOrShenzhen = fields[0] === 'sh' || fields[0] === 'sz';
      const isSixDigitCode = /^\d{6}$/.test(fields[1] ?? '');
      const isEtf = (fields[4] ?? '').toUpperCase() === 'ETF' || /ETF/i.test(fields[2] ?? '');
      return isShanghaiOrShenzhen && isSixDigitCode && isEtf;
    })
    .map(([market, code, name]) => ({
      marketCode: `${market}${code}`,
      code,
      name,
      category: inferEtfCategory(name),
    }));
  return [...new Map(results.map((item) => [item.code, item])).values()].slice(0, 12);
}

export async function updateDailyAssetPool(strategy: DailyAssetStrategy, action: 'add' | 'remove', code: string, combination = false) {
  const state = dailyAssetStates[strategy];
  const lock = combination ? 'combinationUpdating' : 'poolUpdating';
  if (state[lock]) throw new Error('标的池正在更新，请稍后再试');
  const normalizedCode = code.trim();
  if (!/^\d{6}$/.test(normalizedCode)) throw new Error('ETF 代码必须为 6 位数字');
  state[lock] = true;
  try {
    const pendingPath = combination ? state.combinationPendingPath : state.pendingPath;
    const current = readDailyAssetConfig(strategy, combination, storedFileExists(pendingPath));
    const config = await (combination ? nextAssetCombinationConfig : nextRotationConfig)(current, action, normalizedCode);
    const draft = writeDailyAssetPoolDraft(strategy, config, combination);
    await flushMysqlWrites();
    return draft;
  } finally { state[lock] = false; }
}

export async function replaceDailyAssetPool(strategy: DailyAssetStrategy, codes: string[]) {
  const state = dailyAssetStates[strategy];
  if (state.poolUpdating) throw new Error('标的池正在更新，请稍后再试');
  const normalizedCodes = [...new Set(codes.map(code => String(code).trim()))];
  if (normalizedCodes.length < 2 || normalizedCodes.length > 20) throw new Error('轮动标的池需包含 2 至 20 只 ETF');
  if (normalizedCodes.some(code => !/^\d{6}$/.test(code))) throw new Error('ETF 代码必须为 6 位数字');
  state.poolUpdating = true;
  try {
    const symbols = await resolveRotationPoolSymbols(normalizedCodes);
    const current = readDailyAssetConfig(strategy, false, storedFileExists(state.pendingPath));
    const draft = writeDailyAssetPoolDraft(strategy, { version: current.version + 1, updatedAt: new Date().toISOString(), symbols });
    await flushMysqlWrites();
    return draft;
  } finally { state.poolUpdating = false; }
}

export async function recalculateDailyAssetPool(strategy: DailyAssetStrategy) {
  const state = dailyAssetStates[strategy];
  if (state.poolUpdating) throw new Error('标的池正在更新，请稍后再试');
  state.poolUpdating = true;
  try {
    const config = readDailyAssetConfig(strategy, false, storedFileExists(state.pendingPath));
    const snapshot = await rebuildRotationPool(strategy, config);
    if (storedFileExists(state.pendingPath)) deleteStoredFile(state.pendingPath);
    await flushMysqlWrites();
    return { ...snapshot, poolDraft: dailyAssetPoolDraft(strategy) };
  } finally { state.poolUpdating = false; }
}

export function recalculateDailyAssetCombinations(strategy: DailyAssetStrategy): Promise<AssetRotationPoolDraft> {
  const state = dailyAssetStates[strategy];
  if (state.combinationCalculation) return state.combinationCalculation;
  if (state.combinationUpdating) throw new Error('组合池正在更新，请稍后再试');
  const calculation = calculateDailyAssetCombinations(strategy);
  state.combinationCalculation = calculation;
  const clear = () => { if (state.combinationCalculation === calculation) state.combinationCalculation = null; };
  void calculation.then(clear, clear);
  return calculation;
}

async function calculateDailyAssetCombinations(strategy: DailyAssetStrategy) {
  const state = dailyAssetStates[strategy];
  state.combinationUpdating = true;
  let workspaceRoot: string | undefined;
  try {
    const config = readDailyAssetConfig(strategy, true, storedFileExists(state.combinationPendingPath));
    workspaceRoot = createCalculationWorkspace();
    writeCalculationText(workspaceRoot, state.combinationConfigPath, strategyConfigText(state.combinationConfigPath, config));
    await prepareCombinationHistory(config, workspaceRoot, state.historyDirectory, 28, true);
    await execFileAsync(process.execPath, [resolve(process.cwd(), 'scripts', 'optimize-asset-rotation.cjs')], {
      cwd: process.cwd(),
      env: { ...process.env, ...dailyAssetEnvironment(strategy), ROTATION_CALCULATION_ROOT: workspaceRoot },
      timeout: 900_000,
      maxBuffer: 2 * 1024 * 1024,
    });
    const documents = calculationArtifacts(workspaceRoot, [state.combinationConfigPath]);
    await importCombinationFile(calculationPath(workspaceRoot, state.combinationsPath), strategy, undefined, documents);
    if (storedFileExists(state.combinationPendingPath)) deleteStoredFile(state.combinationPendingPath);
    await flushMysqlWrites();
    return dailyAssetPoolDraft(strategy, true);
  } finally {
    if (workspaceRoot) removeCalculationWorkspace(workspaceRoot);
    state.combinationUpdating = false;
  }
}

export async function getDailyAssetCombinations(strategy: DailyAssetStrategy, sort: AssetRotationCombinationSort, direction: AssetRotationCombinationDirection, page: number, pageSize: number, filters: AssetRotationCombinationFilters = {}) {
  let result = await getMysqlCombinationPage(strategy, sort, direction, page, pageSize, filters);
  if (!result) {
    await recalculateDailyAssetCombinations(strategy);
    result = await getMysqlCombinationPage(strategy, sort, direction, page, pageSize, filters);
  }
  if (!result) throw new Error('MySQL 中缺少日度轮动组合排名数据');
  return { ...result, poolDraft: dailyAssetPoolDraft(strategy, true) };
}

async function rebuildRotationPool(strategy: IndexStrategy, config: AssetRotationConfig): Promise<RotationSnapshot> {
  const dailyState = isDailyAssetStrategy(strategy) ? dailyAssetStates[strategy] : null;
  const isAssetTop1 = strategy === 'asset-rotation-top1';
  const isAsset = strategy === 'asset-rotation' || isAssetTop1 || Boolean(dailyState);
  const isDual = strategy === 'dual-etf';
  const isIndustry = strategy === 'industry-ma20';
  const configPath = dailyState?.configPath ?? (isAssetTop1 ? assetRotationTop1ConfigPath : isAsset ? assetRotationConfigPath : isDual ? dualEtfConfigPath : isIndustry ? industryMa20ConfigPath : rotationConfigPath);
  const backtestPath = dailyState?.backtestPath ?? (isAssetTop1 ? assetRotationTop1BacktestPath : isAsset ? assetRotationBacktestPath : isDual ? dualEtfBacktestPath : isIndustry ? industryMa20BacktestPath : rotationBacktestPath);
  const historyDirectory = dailyState?.historyDirectory ?? (isAssetTop1 ? assetRotationTop1HistoryDirectory : isAsset ? assetRotationHistoryDirectory : isDual ? dualEtfHistoryDirectory : isIndustry ? industryMa20HistoryDirectory : rotationHistoryDirectory);
  const downloadScript = isAsset ? 'download-asset-rotation-history.cjs' : isDual ? 'download-dual-etf-history.cjs' : isIndustry ? 'download-industry-ma20-history.cjs' : 'download-history.cjs';
  const backtestScript = isAsset ? 'backtest-asset-rotation.cjs' : isDual ? 'backtest-dual-etf.cjs' : isIndustry ? 'backtest-industry-ma20.cjs' : 'backtest.cjs';
  const onlyMissingKey = isAsset ? 'ASSET_ROTATION_ONLY_MISSING' : isDual ? 'DUAL_ETF_ONLY_MISSING' : isIndustry ? 'INDUSTRY_MA20_ONLY_MISSING' : 'ROTATION_ONLY_MISSING';
  const assetTop1Environment = isDailyAssetStrategy(strategy) ? dailyAssetEnvironment(strategy) : isAssetTop1 ? {
    ASSET_ROTATION_DIRECTORY: 'asset-rotation-top1',
    ASSET_ROTATION_STRATEGY: 'asset-rotation-top1',
    ASSET_ROTATION_HOLD_RANK_LIMIT: '1',
    ASSET_ROTATION_BACKTEST_VERSION: strategyBacktestVersion(strategy),
    ASSET_ROTATION_LABEL: '全球大类资产 ETF 轮动（只持第 1 名）',
  } : {};
  const workspaceRoot = createCalculationWorkspace();
  let artifactsCommitted = false;
  const configContent = strategyConfigText(configPath, config);
  writeCalculationText(workspaceRoot, configPath, configContent);
  try {
    const cacheHit = await activateMysqlStrategyPoolCache(strategy, config.symbols, configPath, configContent, strategyBacktestVersion(strategy));
    if (cacheHit) {
      artifactsCommitted = true;
      const historyState = await prepareCombinationHistory(config, workspaceRoot, historyDirectory, isIndustry ? 21 : 28, isDailyAssetStrategy(strategy));
      if (!historyState.historyRevised) {
        if (isDailyAssetStrategy(strategy)) {
          dailyAssetStates[strategy].snapshot = null;
          const snapshot = await getDailyAssetRotationSnapshot(strategy, false);
          await flushMysqlWrites();
          return snapshot;
        }
        if (isAssetTop1) {
          cachedAssetRotationTop1Snapshot = null;
          cachedAssetRotationTop1At = 0;
          const snapshot = await getAssetRotationTop1Snapshot(false);
          await flushMysqlWrites();
          return snapshot;
        }
        if (isAsset) {
          cachedAssetRotationSnapshot = null;
          cachedAssetRotationAt = 0;
          const snapshot = await getAssetRotationSnapshot(false);
          await flushMysqlWrites();
          return snapshot;
        }
        if (isDual) {
          cachedDualEtfSnapshot = null;
          cachedDualEtfAt = 0;
          const snapshot = await getDualEtfSnapshot(false);
          await flushMysqlWrites();
          return snapshot;
        }
        if (isIndustry) {
          cachedIndustryMa20Snapshot = null;
          cachedIndustryMa20At = 0;
          const snapshot = await getIndustryMa20Snapshot(false);
          await flushMysqlWrites();
          return snapshot;
        }
        cachedSnapshot = null;
        cachedAt = 0;
        const snapshot = await getRotationSnapshot(false);
        await flushMysqlWrites();
        return snapshot;
      }
    }
    await stageMysqlEtfHistories(workspaceRoot, historyDirectory, config.symbols);
    await execFileAsync(process.execPath, [resolve(process.cwd(), 'scripts', downloadScript)], {
      cwd: process.cwd(),
      env: { ...process.env, ...assetTop1Environment, ROTATION_CALCULATION_ROOT: workspaceRoot, [onlyMissingKey]: '1' },
      timeout: 180_000,
      maxBuffer: 2 * 1024 * 1024,
    });
    await execFileAsync(process.execPath, [resolve(process.cwd(), 'scripts', backtestScript)], {
      cwd: process.cwd(),
      env: { ...process.env, ...assetTop1Environment, ROTATION_CALCULATION_ROOT: workspaceRoot },
      timeout: 60_000,
      maxBuffer: 2 * 1024 * 1024,
    });
    await syncCalculationArtifacts(workspaceRoot, [configPath, backtestPath, ...calculationJsonFiles(workspaceRoot, historyDirectory)]);
    artifactsCommitted = true;
    if (isDailyAssetStrategy(strategy)) {
      readStrategyBacktest(backtestPath, strategy, config, dailyAssetSettings[strategy].label);
      dailyAssetStates[strategy].snapshot = null;
      const snapshot = await getDailyAssetRotationSnapshot(strategy, true);
      await flushMysqlWrites();
      return snapshot;
    }
    if (isAssetTop1) {
      readAssetRotationTop1Backtest(config);
      cachedAssetRotationTop1Snapshot = null;
      cachedAssetRotationTop1At = 0;
      const snapshot = await getAssetRotationTop1Snapshot(true);
      await flushMysqlWrites();
      return snapshot;
    }
    if (isAsset) {
      readAssetRotationBacktest(config);
      cachedAssetRotationSnapshot = null;
      cachedAssetRotationAt = 0;
      const snapshot = await getAssetRotationSnapshot(true);
      await flushMysqlWrites();
      return snapshot;
    }
    if (isDual) {
      readDualEtfBacktest(config);
      cachedDualEtfSnapshot = null;
      cachedDualEtfAt = 0;
      const snapshot = await getDualEtfSnapshot(true);
      await flushMysqlWrites();
      return snapshot;
    }
    if (isIndustry) {
      readIndustryMa20Backtest(config);
      cachedIndustryMa20Snapshot = null;
      cachedIndustryMa20At = 0;
      const snapshot = await getIndustryMa20Snapshot(true);
      await flushMysqlWrites();
      return snapshot;
    }
    readRotationBacktest(config);
    cachedSnapshot = null;
    cachedAt = 0;
    const snapshot = await getRotationSnapshot(true);
    await flushMysqlWrites();
    return snapshot;
  } catch (error) {
    if (isDailyAssetStrategy(strategy)) {
      dailyAssetStates[strategy].snapshot = null;
      dailyAssetStates[strategy].cachedAt = 0;
    } else if (isAssetTop1) {
      cachedAssetRotationTop1Snapshot = null;
      cachedAssetRotationTop1At = 0;
    } else if (isAsset) {
      cachedAssetRotationSnapshot = null;
      cachedAssetRotationAt = 0;
    } else if (isDual) {
      cachedDualEtfSnapshot = null;
      cachedDualEtfAt = 0;
    } else if (isIndustry) {
      cachedIndustryMa20Snapshot = null;
      cachedIndustryMa20At = 0;
    } else {
      cachedSnapshot = null;
      cachedAt = 0;
    }
    if (artifactsCommitted) {
      try {
        const recoveredSnapshot = isDailyAssetStrategy(strategy)
          ? await getDailyAssetRotationSnapshot(strategy, false)
          : isAssetTop1
          ? await getAssetRotationTop1Snapshot(false)
          : isAsset
            ? await getAssetRotationSnapshot(false)
          : isDual
            ? await getDualEtfSnapshot(false)
            : isIndustry
              ? await getIndustryMa20Snapshot(false)
            : await getRotationSnapshot(false);
        await flushMysqlWrites();
        return recoveredSnapshot;
      } catch (recoveryError) {
        await flushMysqlWrites();
        throw new Error(`标的池和历史回测已更新，但最新行情快照生成失败：${recoveryError instanceof Error ? recoveryError.message : '未知错误'}`);
      }
    }
    await flushMysqlWrites();
    throw new Error(`标的池更新失败，数据库未切换：${error instanceof Error ? error.message : '未知错误'}`);
  } finally {
    removeCalculationWorkspace(workspaceRoot);
  }
}

export type DatabaseCalculationTask =
  | 'rotation-history' | 'rotation-backtest' | 'rotation-optimize'
  | 'asset-history' | 'asset-backtest' | 'asset-optimize'
  | 'dual-history' | 'dual-backtest'
  | 'industry-history' | 'industry-backtest' | 'industry-optimize';

export async function runDatabaseCalculationTask(task: DatabaseCalculationTask) {
  const definitions: Record<DatabaseCalculationTask, {
    script: string;
    timeout: number;
    historyDirectory?: string;
    outputPath?: string;
    combinationStrategy?: 'rotation' | 'asset-rotation' | 'industry-ma20';
  }> = {
    'rotation-history': { script: 'download-history.cjs', timeout: 180_000, historyDirectory: rotationHistoryDirectory },
    'rotation-backtest': { script: 'backtest.cjs', timeout: 60_000, outputPath: rotationBacktestPath },
    'rotation-optimize': { script: 'optimize-rotation.cjs', timeout: 900_000, outputPath: rotationCombinationsPath, combinationStrategy: 'rotation' },
    'asset-history': { script: 'download-asset-rotation-history.cjs', timeout: 180_000, historyDirectory: assetRotationHistoryDirectory },
    'asset-backtest': { script: 'backtest-asset-rotation.cjs', timeout: 60_000, outputPath: assetRotationBacktestPath },
    'asset-optimize': { script: 'optimize-asset-rotation.cjs', timeout: 900_000, outputPath: assetRotationCombinationsPath, combinationStrategy: 'asset-rotation' },
    'dual-history': { script: 'download-dual-etf-history.cjs', timeout: 180_000, historyDirectory: dualEtfHistoryDirectory },
    'dual-backtest': { script: 'backtest-dual-etf.cjs', timeout: 60_000, outputPath: dualEtfBacktestPath },
    'industry-history': { script: 'download-industry-ma20-history.cjs', timeout: 180_000, historyDirectory: industryMa20HistoryDirectory },
    'industry-backtest': { script: 'backtest-industry-ma20.cjs', timeout: 60_000, outputPath: industryMa20BacktestPath },
    'industry-optimize': { script: 'optimize-industry-ma20.cjs', timeout: 900_000, outputPath: industryMa20CombinationsPath, combinationStrategy: 'industry-ma20' },
  };
  const definition = definitions[task];
  const workspaceRoot = createCalculationWorkspace();
  try {
    const databaseHistoryInput = task === 'rotation-backtest'
      ? { directory: rotationHistoryDirectory, symbols: readRotationConfig().symbols }
      : task === 'rotation-optimize'
        ? { directory: rotationHistoryDirectory, symbols: readRotationCombinationConfig().symbols }
        : task === 'asset-backtest'
          ? { directory: assetRotationHistoryDirectory, symbols: readAssetRotationConfig().symbols }
          : task === 'asset-optimize'
            ? { directory: assetRotationHistoryDirectory, symbols: readAssetCombinationConfig().symbols }
            : task === 'dual-backtest'
              ? { directory: dualEtfHistoryDirectory, symbols: readDualEtfConfig().symbols }
              : task === 'industry-backtest'
                ? { directory: industryMa20HistoryDirectory, symbols: readIndustryMa20Config().symbols }
                : task === 'industry-optimize'
                  ? { directory: industryMa20HistoryDirectory, symbols: readIndustryMa20CombinationConfig().symbols }
              : null;
    if (databaseHistoryInput) await stageMysqlEtfHistories(workspaceRoot, databaseHistoryInput.directory, databaseHistoryInput.symbols);
    await execFileAsync(process.execPath, [resolve(process.cwd(), 'scripts', definition.script)], {
      cwd: process.cwd(),
      env: { ...process.env, ROTATION_CALCULATION_ROOT: workspaceRoot },
      timeout: definition.timeout,
      maxBuffer: 2 * 1024 * 1024,
    });
    if (definition.combinationStrategy && definition.outputPath) {
      return await importCombinationFile(calculationPath(workspaceRoot, definition.outputPath), definition.combinationStrategy);
    }
    const paths = definition.historyDirectory
      ? calculationJsonFiles(workspaceRoot, definition.historyDirectory)
      : definition.outputPath ? [definition.outputPath] : [];
    await syncCalculationArtifacts(workspaceRoot, paths);
    return { updatedObjects: paths.length };
  } finally {
    removeCalculationWorkspace(workspaceRoot);
  }
}

async function nextRotationConfig(current: AssetRotationConfig, action: 'add' | 'remove', normalizedCode: string) {
  let symbols = [...current.symbols];
  if (action === 'add') {
    if (symbols.some((item) => item.code === normalizedCode)) throw new Error('该 ETF 已在标的池中');
    if (symbols.length >= 20) throw new Error('标的池最多支持 20 只 ETF');
    const candidate = (await searchEtfs(normalizedCode)).find((item) => item.code === normalizedCode);
    if (!candidate) throw new Error('未找到对应的沪深 ETF');
    symbols.push(candidate);
  } else {
    if (!symbols.some((item) => item.code === normalizedCode)) throw new Error('该 ETF 不在标的池中');
    if (symbols.length <= 2) throw new Error('标的池至少保留 2 只 ETF');
    symbols = symbols.filter((item) => item.code !== normalizedCode);
  }
  return { version: current.version + 1, updatedAt: new Date().toISOString(), symbols };
}

async function nextAssetCombinationConfig(current: AssetRotationConfig, action: 'add' | 'remove', normalizedCode: string) {
  let symbols = [...current.symbols];
  if (action === 'add') {
    if (symbols.some((item) => item.code === normalizedCode)) throw new Error('该 ETF 已在组合池中');
    if (symbols.length >= 20) throw new Error('组合池最多支持 20 只 ETF');
    const candidate = (await searchEtfs(normalizedCode)).find((item) => item.code === normalizedCode);
    if (!candidate) throw new Error('未找到对应的沪深 ETF');
    symbols.push(candidate);
  } else {
    if (!symbols.some((item) => item.code === normalizedCode)) throw new Error('该 ETF 不在组合池中');
    if (symbols.length <= 3) throw new Error('组合池至少保留 3 只 ETF');
    symbols = symbols.filter((item) => item.code !== normalizedCode);
  }
  return { version: current.version + 1, updatedAt: new Date().toISOString(), symbols };
}

export async function updateRotationPool(action: 'add' | 'remove', code: string) {
  if (rotationPoolUpdateInFlight) throw new Error('标的池正在更新，请稍后再试');
  const normalizedCode = code.trim();
  if (!/^\d{6}$/.test(normalizedCode)) throw new Error('ETF 代码必须为 6 位数字');
  rotationPoolUpdateInFlight = true;
  try {
    const current = readRotationPendingConfig() ?? readRotationConfig();
    const draft = writeRotationPoolDraft(await nextRotationConfig(current, action, normalizedCode));
    await flushMysqlWrites();
    return draft;
  } finally {
    rotationPoolUpdateInFlight = false;
  }
}

export async function replaceRotationPool(codes: string[]) {
  if (rotationPoolUpdateInFlight) throw new Error('标的池正在更新，请稍后再试');
  const normalizedCodes = [...new Set(codes.map((code) => String(code).trim()))];
  if (normalizedCodes.length < 2 || normalizedCodes.length > 20) throw new Error('轮动标的池需包含 2 至 20 只 ETF');
  if (normalizedCodes.some((code) => !/^\d{6}$/.test(code))) throw new Error('ETF 代码必须为 6 位数字');
  const symbols = await resolveRotationPoolSymbols(normalizedCodes);
  rotationPoolUpdateInFlight = true;
  try {
    const current = readRotationPendingConfig() ?? readRotationConfig();
    const draft = writeRotationPoolDraft({
      version: current.version + 1,
      updatedAt: new Date().toISOString(),
      symbols,
    });
    await flushMysqlWrites();
    return draft;
  } finally {
    rotationPoolUpdateInFlight = false;
  }
}

export async function recalculateRotationPool() {
  if (rotationPoolUpdateInFlight) throw new Error('标的池正在更新，请稍后再试');
  const active = readRotationConfig();
  const pending = readRotationPendingConfig();
  const config = pending && !sameSymbolSet(active.symbols, pending.symbols) ? pending : active;
  rotationPoolUpdateInFlight = true;
  try {
    const snapshot = await rebuildRotationPool('rotation', config);
    if (storedFileExists(rotationPendingConfigPath)) deleteStoredFile(rotationPendingConfigPath);
    await flushMysqlWrites();
    return { ...snapshot, poolDraft: getRotationPoolDraft() };
  } finally {
    rotationPoolUpdateInFlight = false;
  }
}

export async function updateRotationCombinationPool(action: 'add' | 'remove', code: string) {
  if (rotationCombinationPoolUpdateInFlight) throw new Error('组合池正在更新，请稍后再试');
  const normalizedCode = code.trim();
  if (!/^\d{6}$/.test(normalizedCode)) throw new Error('ETF 代码必须为 6 位数字');
  rotationCombinationPoolUpdateInFlight = true;
  try {
    const current = readRotationCombinationPendingConfig() ?? readRotationCombinationConfig();
    const draft = writeRotationCombinationPoolDraft(await nextAssetCombinationConfig(current, action, normalizedCode));
    await flushMysqlWrites();
    return draft;
  } finally {
    rotationCombinationPoolUpdateInFlight = false;
  }
}

export async function recalculateRotationCombinationPool() {
  if (rotationCombinationPoolUpdateInFlight) throw new Error('组合池正在更新，请稍后再试');
  const pending = readRotationCombinationPendingConfig();
  const config = pending && !sameSymbolSet(readRotationCombinationConfig().symbols, pending.symbols)
    ? pending
    : readRotationCombinationConfig();
  rotationCombinationPoolUpdateInFlight = true;
  const workspaceRoot = createCalculationWorkspace();
  writeCalculationText(workspaceRoot, rotationCombinationConfigPath, strategyConfigText(rotationCombinationConfigPath, config));
  try {
    await prepareCombinationHistory(config, workspaceRoot, rotationHistoryDirectory);
    await execFileAsync(process.execPath, [resolve(process.cwd(), 'scripts', 'optimize-rotation.cjs')], {
      cwd: process.cwd(),
      env: { ...process.env, ROTATION_CALCULATION_ROOT: workspaceRoot },
      timeout: 900_000,
      maxBuffer: 2 * 1024 * 1024,
    });
    const documents = calculationArtifacts(workspaceRoot, [rotationCombinationConfigPath]);
    await importCombinationFile(calculationPath(workspaceRoot, rotationCombinationsPath), 'rotation', undefined, documents);
    if (storedFileExists(rotationCombinationPendingConfigPath)) deleteStoredFile(rotationCombinationPendingConfigPath);
    await flushMysqlWrites();
    return getRotationCombinationPoolDraft();
  } catch (error) {
    await flushMysqlWrites();
    throw new Error(`组合池更新失败，数据库未切换：${error instanceof Error ? error.message : '未知错误'}`);
  } finally {
    removeCalculationWorkspace(workspaceRoot);
    rotationCombinationPoolUpdateInFlight = false;
  }
}

export async function updateAssetRotationPool(action: 'add' | 'remove', code: string) {
  if (assetRotationPoolUpdateInFlight) throw new Error('标的池正在更新，请稍后再试');
  const normalizedCode = code.trim();
  if (!/^\d{6}$/.test(normalizedCode)) throw new Error('ETF 代码必须为 6 位数字');
  assetRotationPoolUpdateInFlight = true;
  try {
    const current = readAssetRotationPendingConfig() ?? readAssetRotationConfig();
    const draft = writeAssetRotationPoolDraft(await nextRotationConfig(current, action, normalizedCode));
    await flushMysqlWrites();
    return draft;
  } finally {
    assetRotationPoolUpdateInFlight = false;
  }
}

export async function replaceAssetRotationPool(codes: string[]) {
  if (assetRotationPoolUpdateInFlight) throw new Error('标的池正在更新，请稍后再试');
  const normalizedCodes = [...new Set(codes.map((code) => String(code).trim()))];
  if (normalizedCodes.length < 2 || normalizedCodes.length > 20) throw new Error('轮动标的池需包含 2 至 20 只 ETF');
  if (normalizedCodes.some((code) => !/^\d{6}$/.test(code))) throw new Error('ETF 代码必须为 6 位数字');
  const symbols = await resolveRotationPoolSymbols(normalizedCodes);
  assetRotationPoolUpdateInFlight = true;
  try {
    const current = readAssetRotationPendingConfig() ?? readAssetRotationConfig();
    const draft = writeAssetRotationPoolDraft({
      version: current.version + 1,
      updatedAt: new Date().toISOString(),
      symbols,
    });
    await flushMysqlWrites();
    return draft;
  } finally {
    assetRotationPoolUpdateInFlight = false;
  }
}

export async function recalculateAssetRotationPool() {
  if (assetRotationPoolUpdateInFlight) throw new Error('标的池正在更新，请稍后再试');
  const active = readAssetRotationConfig();
  const pending = readAssetRotationPendingConfig();
  const config = pending && !sameSymbolSet(active.symbols, pending.symbols) ? pending : active;
  assetRotationPoolUpdateInFlight = true;
  try {
    const snapshot = await rebuildRotationPool('asset-rotation', config);
    if (storedFileExists(assetRotationPendingConfigPath)) deleteStoredFile(assetRotationPendingConfigPath);
    await flushMysqlWrites();
    return { ...snapshot, poolDraft: getAssetRotationPoolDraft() };
  } finally {
    assetRotationPoolUpdateInFlight = false;
  }
}

export async function updateAssetRotationTop1Pool(action: 'add' | 'remove', code: string) {
  if (assetRotationTop1PoolUpdateInFlight) throw new Error('标的池正在更新，请稍后再试');
  const normalizedCode = code.trim();
  if (!/^\d{6}$/.test(normalizedCode)) throw new Error('ETF 代码必须为 6 位数字');
  assetRotationTop1PoolUpdateInFlight = true;
  try {
    const current = readAssetRotationTop1PendingConfig() ?? readAssetRotationTop1Config();
    const draft = writeAssetRotationTop1PoolDraft(await nextRotationConfig(current, action, normalizedCode));
    await flushMysqlWrites();
    return draft;
  } finally {
    assetRotationTop1PoolUpdateInFlight = false;
  }
}

export async function replaceAssetRotationTop1Pool(codes: string[]) {
  if (assetRotationTop1PoolUpdateInFlight) throw new Error('标的池正在更新，请稍后再试');
  const normalizedCodes = [...new Set(codes.map((code) => String(code).trim()))];
  if (normalizedCodes.length < 2 || normalizedCodes.length > 20) throw new Error('轮动标的池需包含 2 至 20 只 ETF');
  if (normalizedCodes.some((code) => !/^\d{6}$/.test(code))) throw new Error('ETF 代码必须为 6 位数字');
  const symbols = await resolveRotationPoolSymbols(normalizedCodes);
  assetRotationTop1PoolUpdateInFlight = true;
  try {
    const current = readAssetRotationTop1PendingConfig() ?? readAssetRotationTop1Config();
    const draft = writeAssetRotationTop1PoolDraft({
      version: current.version + 1,
      updatedAt: new Date().toISOString(),
      symbols,
    });
    await flushMysqlWrites();
    return draft;
  } finally {
    assetRotationTop1PoolUpdateInFlight = false;
  }
}

export async function recalculateAssetRotationTop1Pool() {
  if (assetRotationTop1PoolUpdateInFlight) throw new Error('标的池正在更新，请稍后再试');
  const active = readAssetRotationTop1Config();
  const pending = readAssetRotationTop1PendingConfig();
  const config = pending && !sameSymbolSet(active.symbols, pending.symbols) ? pending : active;
  assetRotationTop1PoolUpdateInFlight = true;
  try {
    const snapshot = await rebuildRotationPool('asset-rotation-top1', config);
    if (storedFileExists(assetRotationTop1PendingConfigPath)) deleteStoredFile(assetRotationTop1PendingConfigPath);
    await flushMysqlWrites();
    return { ...snapshot, poolDraft: getAssetRotationTop1PoolDraft() };
  } finally {
    assetRotationTop1PoolUpdateInFlight = false;
  }
}

export async function updateAssetCombinationPool(action: 'add' | 'remove', code: string) {
  if (assetCombinationPoolUpdateInFlight) throw new Error('组合池正在更新，请稍后再试');
  const normalizedCode = code.trim();
  if (!/^\d{6}$/.test(normalizedCode)) throw new Error('ETF 代码必须为 6 位数字');
  assetCombinationPoolUpdateInFlight = true;
  try {
    const current = readAssetCombinationPendingConfig() ?? readAssetCombinationConfig();
    const draft = writeAssetCombinationPoolDraft(await nextAssetCombinationConfig(current, action, normalizedCode));
    await flushMysqlWrites();
    return draft;
  } finally {
    assetCombinationPoolUpdateInFlight = false;
  }
}

export async function updateAssetRotationTop1CombinationPool(action: 'add' | 'remove', code: string) {
  if (assetRotationTop1CombinationPoolUpdateInFlight) throw new Error('组合池正在更新，请稍后再试');
  const normalizedCode = code.trim();
  if (!/^\d{6}$/.test(normalizedCode)) throw new Error('ETF 代码必须为 6 位数字');
  assetRotationTop1CombinationPoolUpdateInFlight = true;
  try {
    const current = readAssetRotationTop1CombinationPendingConfig() ?? readAssetRotationTop1CombinationConfig();
    const draft = writeAssetRotationTop1CombinationPoolDraft(await nextAssetCombinationConfig(current, action, normalizedCode));
    await flushMysqlWrites();
    return draft;
  } finally {
    assetRotationTop1CombinationPoolUpdateInFlight = false;
  }
}

function historyRecordContent(symbol: SymbolConfig, history: Candle[]) {
  return `${JSON.stringify({
    code: symbol.code,
    name: symbol.name,
    rows: history.map((candle) => [candle.date, candle.open, candle.close, candle.high, candle.low, candle.volume]),
  })}\n`;
}

async function mysqlEtfHistories(symbols: SymbolConfig[]) {
  const stored = await getMysqlEtfDailyPriceHistories(symbols.map((symbol) => symbol.code));
  return new Map(symbols.map((symbol) => [symbol.code, (stored.get(symbol.code) ?? []).map((price) => ({
    date: price.tradeDate,
    open: price.open,
    close: price.close,
    high: price.high,
    low: price.low,
    volume: price.volume,
  }))]));
}

async function stageMysqlEtfHistories(workspaceRoot: string, historyDirectory: string, symbols: SymbolConfig[]) {
  const histories = await mysqlEtfHistories(symbols);
  for (const symbol of symbols) {
    const history = histories.get(symbol.code) ?? [];
    if (!history.length) continue;
    writeCalculationText(workspaceRoot, resolve(historyDirectory, `${symbol.code}.json`), historyRecordContent(symbol, history));
  }
  return histories;
}

async function prepareCombinationHistory(config: AssetRotationConfig, workspaceRoot: string, historyDirectory: string, minimumHistory = 28, completedOnly = false) {
  const quoteCodes = config.symbols.map((symbol) => {
    const exchange = symbol.marketCode.startsWith('sh') ? 'SH' : symbol.marketCode.startsWith('bj') ? 'BJ' : 'SZ';
    return `${symbol.code}.${exchange}`;
  });
  const quotes = await fetchTencentQuotes(quoteCodes);
  const missingQuotes = config.symbols.filter((symbol) => {
    const quote = quotes.get(symbol.code);
    return !quote?.date || quote.price === undefined;
  });
  if (missingQuotes.length) throw new Error(`以下 ETF 未返回有效实时行情：${missingQuotes.map((item) => item.code).join('、')}`);

  const persistentHistories: Array<{ path: string; content: string }> = [];
  let historyRevised = false;
  const databaseHistories = await mysqlEtfHistories(config.symbols);
  for (const symbol of config.symbols) {
    const logicalPath = resolve(historyDirectory, `${symbol.code}.json`);
    const quote = quotes.get(symbol.code)!;
    const quoteDate = quote.date!;
    const completed = isCompletedTradingDay(quoteDate);
    let completedHistory = databaseHistories.get(symbol.code) ?? [];
    const storedLastDate = completedHistory.at(-1)?.date ?? '';

    if (storedLastDate < quoteDate) {
      let symbolHistoryRevised = false;
      if (storedLastDate) {
        const incremental = await fetchQfqSymbolRange(symbol, storedLastDate, quoteDate);
        const storedOverlap = completedHistory.find((candle) => candle.date === storedLastDate);
        const fetchedOverlap = incremental.find((candle) => candle.date === storedLastDate);
        symbolHistoryRevised = Boolean(storedOverlap && fetchedOverlap && (
          Math.abs(storedOverlap.open - fetchedOverlap.open) > 1e-8
          || Math.abs(storedOverlap.close - fetchedOverlap.close) > 1e-8
          || Math.abs(storedOverlap.high - fetchedOverlap.high) > 1e-8
          || Math.abs(storedOverlap.low - fetchedOverlap.low) > 1e-8
        ));
        if (symbolHistoryRevised) {
          historyRevised = true;
          const downloaded = await fetchFullQfqSymbol(symbol);
          completedHistory = downloaded.history.filter((candle) => completed || candle.date < quoteDate);
        } else {
          const merged = new Map(completedHistory.map((candle) => [candle.date, candle]));
          for (const candle of incremental) if (completed || candle.date < quoteDate) merged.set(candle.date, candle);
          completedHistory = [...merged.values()].sort((left, right) => left.date.localeCompare(right.date));
        }
      } else {
        const downloaded = await fetchFullQfqSymbol(symbol);
        completedHistory = downloaded.history.filter((candle) => completed || candle.date < quoteDate);
      }
      if (completed) {
        completedHistory = mergeCurrentQuote({ ...symbol, rawLastDate: completedHistory.at(-1)!.date, history: completedHistory, candles: completedHistory.slice(-90) }, quote).history;
      }
      if (symbolHistoryRevised || completedHistory.at(-1)?.date !== storedLastDate) {
        const content = historyRecordContent(symbol, completedHistory);
        persistentHistories.push({ path: logicalPath, content });
      }
    }

    if (completedOnly && !completed) completedHistory = completedHistory.filter(candle => candle.date < quoteDate);
    if (completedHistory.length < minimumHistory) throw new Error(`${symbol.code} 可用历史行情不足 ${minimumHistory} 条`);
    const temporaryMarket = mergeCurrentQuote({
      ...symbol,
      rawLastDate: completedHistory.at(-1)!.date,
      history: completedHistory,
      candles: completedHistory.slice(-90),
    }, quote);
    writeCalculationText(workspaceRoot, logicalPath, historyRecordContent(symbol, completedOnly && !completed ? completedHistory : temporaryMarket.history));
  }

  if (persistentHistories.length) await replaceMysqlObjects(persistentHistories);
  return { historyRevised };
}

export function recalculateAssetCombinationPool(): Promise<AssetRotationPoolDraft> {
  // Multiple browser tabs can submit the same long-running calculation. Reuse it
  // so callers receive its final result instead of a misleading conflict error.
  if (assetCombinationPoolRecalculationInFlight) return assetCombinationPoolRecalculationInFlight;
  if (assetCombinationPoolUpdateInFlight) throw new Error('组合池正在更新，请稍后再试');

  const calculation = calculateAssetCombinationPool();
  assetCombinationPoolRecalculationInFlight = calculation;
  const clearCalculation = () => {
    if (assetCombinationPoolRecalculationInFlight === calculation) assetCombinationPoolRecalculationInFlight = null;
  };
  void calculation.then(clearCalculation, clearCalculation);
  return calculation;
}

async function calculateAssetCombinationPool(): Promise<AssetRotationPoolDraft> {
  const pending = readAssetCombinationPendingConfig();
  const config = pending && !sameSymbolSet(readAssetCombinationConfig().symbols, pending.symbols)
    ? pending
    : readAssetCombinationConfig();
  assetCombinationPoolUpdateInFlight = true;
  const workspaceRoot = createCalculationWorkspace();
  writeCalculationText(workspaceRoot, assetCombinationConfigPath, strategyConfigText(assetCombinationConfigPath, config));
  try {
    await prepareCombinationHistory(config, workspaceRoot, assetRotationHistoryDirectory);
    await execFileAsync(process.execPath, [resolve(process.cwd(), 'scripts', 'optimize-asset-rotation.cjs')], {
      cwd: process.cwd(),
      env: { ...process.env, ROTATION_CALCULATION_ROOT: workspaceRoot },
      timeout: 900_000,
      maxBuffer: 2 * 1024 * 1024,
    });
    const documents = calculationArtifacts(workspaceRoot, [assetCombinationConfigPath]);
    await importCombinationFile(calculationPath(workspaceRoot, assetRotationCombinationsPath), 'asset-rotation', undefined, documents);
    if (storedFileExists(assetCombinationPendingConfigPath)) deleteStoredFile(assetCombinationPendingConfigPath);
    await flushMysqlWrites();
    return getAssetCombinationPoolDraft();
  } catch (error) {
    await flushMysqlWrites();
    throw new Error(`组合排名计算失败，数据库未切换：${error instanceof Error ? error.message : '未知错误'}`);
  } finally {
    removeCalculationWorkspace(workspaceRoot);
    assetCombinationPoolUpdateInFlight = false;
  }
}

export function recalculateAssetRotationTop1CombinationPool(): Promise<AssetRotationPoolDraft> {
  if (assetRotationTop1CombinationPoolRecalculationInFlight) return assetRotationTop1CombinationPoolRecalculationInFlight;
  if (assetRotationTop1CombinationPoolUpdateInFlight) throw new Error('组合池正在更新，请稍后再试');

  const calculation = calculateAssetRotationTop1CombinationPool();
  assetRotationTop1CombinationPoolRecalculationInFlight = calculation;
  const clearCalculation = () => {
    if (assetRotationTop1CombinationPoolRecalculationInFlight === calculation) assetRotationTop1CombinationPoolRecalculationInFlight = null;
  };
  void calculation.then(clearCalculation, clearCalculation);
  return calculation;
}

async function calculateAssetRotationTop1CombinationPool(): Promise<AssetRotationPoolDraft> {
  const pending = readAssetRotationTop1CombinationPendingConfig();
  const config = pending && !sameSymbolSet(readAssetRotationTop1CombinationConfig().symbols, pending.symbols)
    ? pending
    : readAssetRotationTop1CombinationConfig();
  assetRotationTop1CombinationPoolUpdateInFlight = true;
  const workspaceRoot = createCalculationWorkspace();
  writeCalculationText(workspaceRoot, assetRotationTop1CombinationConfigPath, strategyConfigText(assetRotationTop1CombinationConfigPath, config));
  try {
    await prepareCombinationHistory(config, workspaceRoot, assetRotationTop1HistoryDirectory);
    await execFileAsync(process.execPath, [resolve(process.cwd(), 'scripts', 'optimize-asset-rotation.cjs')], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        ROTATION_CALCULATION_ROOT: workspaceRoot,
        ASSET_ROTATION_DIRECTORY: 'asset-rotation-top1',
        ASSET_ROTATION_STRATEGY: 'asset-rotation-top1',
        ASSET_ROTATION_HOLD_RANK_LIMIT: '1',
        ASSET_ROTATION_COMBINATIONS_VERSION: 'asset-rotation-top1-combinations-weekly-rolling-net-v1',
        ASSET_ROTATION_LABEL: '全球大类资产 ETF 轮动（只持第 1 名）',
      },
      timeout: 900_000,
      maxBuffer: 2 * 1024 * 1024,
    });
    const documents = calculationArtifacts(workspaceRoot, [assetRotationTop1CombinationConfigPath]);
    await importCombinationFile(calculationPath(workspaceRoot, assetRotationTop1CombinationsPath), 'asset-rotation-top1', undefined, documents);
    if (storedFileExists(assetRotationTop1CombinationPendingConfigPath)) deleteStoredFile(assetRotationTop1CombinationPendingConfigPath);
    await flushMysqlWrites();
    return getAssetRotationTop1CombinationPoolDraft();
  } catch (error) {
    await flushMysqlWrites();
    throw new Error(`组合排名计算失败，数据库未切换：${error instanceof Error ? error.message : '未知错误'}`);
  } finally {
    removeCalculationWorkspace(workspaceRoot);
    assetRotationTop1CombinationPoolUpdateInFlight = false;
  }
}

export async function updateIndustryMa20Pool(action: 'add' | 'remove', code: string) {
  if (industryMa20PoolUpdateInFlight) throw new Error('标的池正在更新，请稍后再试');
  const normalizedCode = code.trim();
  if (!/^\d{6}$/.test(normalizedCode)) throw new Error('ETF 代码必须为 6 位数字');
  industryMa20PoolUpdateInFlight = true;
  try {
    const current = readIndustryMa20PendingConfig() ?? readIndustryMa20Config();
    const draft = writeIndustryMa20PoolDraft(await nextRotationConfig(current, action, normalizedCode));
    await flushMysqlWrites();
    return draft;
  } finally {
    industryMa20PoolUpdateInFlight = false;
  }
}

export async function replaceIndustryMa20Pool(codes: string[]) {
  if (industryMa20PoolUpdateInFlight) throw new Error('标的池正在更新，请稍后再试');
  const normalizedCodes = [...new Set(codes.map((code) => String(code).trim()))];
  if (normalizedCodes.length < 2 || normalizedCodes.length > 20) throw new Error('轮动标的池需包含 2 至 20 只 ETF');
  if (normalizedCodes.some((code) => !/^\d{6}$/.test(code))) throw new Error('ETF 代码必须为 6 位数字');
  const symbols = await resolveRotationPoolSymbols(normalizedCodes);
  industryMa20PoolUpdateInFlight = true;
  try {
    const current = readIndustryMa20PendingConfig() ?? readIndustryMa20Config();
    const draft = writeIndustryMa20PoolDraft({ version: current.version + 1, updatedAt: new Date().toISOString(), symbols });
    await flushMysqlWrites();
    return draft;
  } finally {
    industryMa20PoolUpdateInFlight = false;
  }
}

export async function recalculateIndustryMa20Pool() {
  if (industryMa20PoolUpdateInFlight) throw new Error('标的池正在更新，请稍后再试');
  const active = readIndustryMa20Config();
  const pending = readIndustryMa20PendingConfig();
  const config = pending && !sameSymbolSet(active.symbols, pending.symbols) ? pending : active;
  industryMa20PoolUpdateInFlight = true;
  try {
    const snapshot = await rebuildRotationPool('industry-ma20', config);
    if (storedFileExists(industryMa20PendingConfigPath)) deleteStoredFile(industryMa20PendingConfigPath);
    await flushMysqlWrites();
    return { ...snapshot, poolDraft: getIndustryMa20PoolDraft() };
  } finally {
    industryMa20PoolUpdateInFlight = false;
  }
}

export async function updateIndustryMa20CombinationPool(action: 'add' | 'remove', code: string) {
  if (industryMa20CombinationPoolUpdateInFlight) throw new Error('组合池正在更新，请稍后再试');
  const normalizedCode = code.trim();
  if (!/^\d{6}$/.test(normalizedCode)) throw new Error('ETF 代码必须为 6 位数字');
  industryMa20CombinationPoolUpdateInFlight = true;
  try {
    const current = readIndustryMa20CombinationPendingConfig() ?? readIndustryMa20CombinationConfig();
    const draft = writeIndustryMa20CombinationPoolDraft(await nextAssetCombinationConfig(current, action, normalizedCode));
    await flushMysqlWrites();
    return draft;
  } finally {
    industryMa20CombinationPoolUpdateInFlight = false;
  }
}

export async function recalculateIndustryMa20CombinationPool() {
  if (industryMa20CombinationPoolUpdateInFlight) throw new Error('组合池正在更新，请稍后再试');
  const pending = readIndustryMa20CombinationPendingConfig();
  const config = pending && !sameSymbolSet(readIndustryMa20CombinationConfig().symbols, pending.symbols)
    ? pending
    : readIndustryMa20CombinationConfig();
  industryMa20CombinationPoolUpdateInFlight = true;
  const workspaceRoot = createCalculationWorkspace();
  writeCalculationText(workspaceRoot, industryMa20CombinationConfigPath, strategyConfigText(industryMa20CombinationConfigPath, config));
  try {
    await prepareCombinationHistory(config, workspaceRoot, industryMa20HistoryDirectory, 21);
    await execFileAsync(process.execPath, [resolve(process.cwd(), 'scripts', 'optimize-industry-ma20.cjs')], {
      cwd: process.cwd(),
      env: { ...process.env, ROTATION_CALCULATION_ROOT: workspaceRoot },
      timeout: 900_000,
      maxBuffer: 2 * 1024 * 1024,
    });
    const documents = calculationArtifacts(workspaceRoot, [industryMa20CombinationConfigPath]);
    await importCombinationFile(calculationPath(workspaceRoot, industryMa20CombinationsPath), 'industry-ma20', undefined, documents);
    if (storedFileExists(industryMa20CombinationPendingConfigPath)) deleteStoredFile(industryMa20CombinationPendingConfigPath);
    await flushMysqlWrites();
    return getIndustryMa20CombinationPoolDraft();
  } catch (error) {
    await flushMysqlWrites();
    throw new Error(`组合排名计算失败，数据库未切换：${error instanceof Error ? error.message : '未知错误'}`);
  } finally {
    removeCalculationWorkspace(workspaceRoot);
    industryMa20CombinationPoolUpdateInFlight = false;
  }
}

export async function updateDualEtfPool(action: 'add' | 'remove', code: string) {
  if (dualEtfPoolUpdateInFlight) throw new Error('标的池正在更新，请稍后再试');
  const normalizedCode = code.trim();
  if (!/^\d{6}$/.test(normalizedCode)) throw new Error('ETF 代码必须为 6 位数字');
  dualEtfPoolUpdateInFlight = true;
  try {
    return await rebuildRotationPool('dual-etf', await nextRotationConfig(readDualEtfConfig(), action, normalizedCode));
  } finally {
    dualEtfPoolUpdateInFlight = false;
  }
}

function snapshotMatchesConfig(snapshot: RotationSnapshot, config: AssetRotationConfig) {
  const expectedCodes = new Set(config.symbols.map((symbol) => symbol.code));
  const backtestMatches = snapshot.backtest
    && snapshot.backtest.version === strategyBacktestVersion(snapshot.backtest.strategy)
    && sameSymbolSet(snapshot.backtest.symbols, config.symbols);
  const yearNodesMatch = snapshot.yearPerformance.nodes.every((node) => (
    (node.fromCode === null || expectedCodes.has(node.fromCode))
    && (node.toCode === null || expectedCodes.has(node.toCode))
  ));
  return sameSymbolSet(snapshot.markets, config.symbols) && Boolean(backtestMatches) && yearNodesMatch;
}

export async function getRotationSnapshot(forceRefresh = false): Promise<RotationSnapshot> {
  const config = readRotationConfig();
  if (!forceRefresh && cachedSnapshot && Date.now() - cachedAt < cacheTtlMs && snapshotMatchesConfig(cachedSnapshot, config)) {
    return { ...cachedSnapshot, poolDraft: getRotationPoolDraft(), cached: true };
  }

  const fetched = [];
  for (const symbol of config.symbols) fetched.push(await fetchSymbol(symbol));
  const lastTradingDate = fetched.map((item) => item.rawLastDate).sort().at(-1)!;
  const year = Number(lastTradingDate.slice(0, 4));
  const storedYearPerformance = forceRefresh ? null : readRotationYearPerformance('rotation', year);
  const yearPerformance = storedYearPerformance?.lastTradingDate === lastTradingDate
    ? storedYearPerformance
    : calculateRotationYearPerformance(fetched);

  const calculated = fetched.map((market) => {
    const last = market.candles.at(-1)!;
    const previous = market.candles.at(-2)!;
    const ma20 = market.candles.slice(-20).reduce((sum, candle) => sum + candle.close, 0) / 20;
    const averageVolume = market.candles.slice(-6, -1).reduce((sum, candle) => sum + candle.volume, 0) / 5;
    return {
      code: market.code,
      name: market.name,
      category: market.category,
      candles: market.candles,
      price: round(last.close),
      previousClose: round(previous.close),
      change: ((last.close / previous.close) - 1) * 100,
      ma20: round(ma20),
      momentum: ((last.close / ma20) - 1) * 100,
      aboveMa: last.close > ma20,
      volumeRatio: averageVolume > 0 ? last.volume / averageVolume : 0,
    };
  });

  const markets: RankedMarket[] = calculated
    .sort((a, b) => b.momentum - a.momentum)
    .map((market, index) => ({
      ...market,
      rank: index + 1,
      signal: market.aboveMa ? (index === 0 ? '持有' : '观察') : '规避',
    }));

  const provider = '腾讯证券公开行情';
  const fetchedAt = new Date().toISOString();
  const snapshot: RotationSnapshot = {
    markets,
    poolDraft: getRotationPoolDraft(),
    yearPerformance,
    provider,
    fetchedAt,
    lastTradingDate,
    cached: false,
    backtest: readRotationBacktest(config),
  };
  if (yearPerformance !== storedYearPerformance) writeRotationYearPerformance('rotation', yearPerformance, provider, fetchedAt);
  cachedSnapshot = snapshot;
  cachedAt = Date.now();
  return snapshot;
}

async function getAssetRotationSnapshotFor(strategy: AssetStrategy, forceRefresh = false): Promise<RotationSnapshot> {
  const dailyState = isDailyAssetStrategy(strategy) ? dailyAssetStates[strategy] : null;
  const isTop1 = strategy === 'asset-rotation-top1' || strategy === 'asset-rotation-daily-top1';
  const config = isDailyAssetStrategy(strategy) ? readDailyAssetConfig(strategy) : isTop1 ? readAssetRotationTop1Config() : readAssetRotationConfig();
  const cachedSnapshotForStrategy = dailyState ? dailyState.snapshot : isTop1 ? cachedAssetRotationTop1Snapshot : cachedAssetRotationSnapshot;
  const cachedAtForStrategy = dailyState ? dailyState.cachedAt : isTop1 ? cachedAssetRotationTop1At : cachedAssetRotationAt;
  const poolDraft = isDailyAssetStrategy(strategy) ? () => dailyAssetPoolDraft(strategy) : isTop1 ? getAssetRotationTop1PoolDraft : getAssetRotationPoolDraft;
  const backtestPath = dailyState?.backtestPath ?? (isTop1 ? assetRotationTop1BacktestPath : assetRotationBacktestPath);
  if (!storedFileExists(backtestPath)) return rebuildRotationPool(strategy, config);
  if (!forceRefresh && cachedSnapshotForStrategy && Date.now() - cachedAtForStrategy < cacheTtlMs && snapshotMatchesConfig(cachedSnapshotForStrategy, config)) {
    return { ...cachedSnapshotForStrategy, poolDraft: poolDraft(), cached: true };
  }

  let quotes = new Map<string, TencentQuote>();
  const quoteCodes = config.symbols.map((symbol) => {
    const exchange = symbol.marketCode.startsWith('sh') ? 'SH' : symbol.marketCode.startsWith('bj') ? 'BJ' : 'SZ';
    return `${symbol.code}.${exchange}`;
  });
  try {
    quotes = await fetchTencentQuotes(quoteCodes);
  } catch (error) {
    if (forceRefresh) throw error;
  }
  const hasRealtimeQuotes = [...quotes.values()].some((quote) => quote.price !== undefined && quote.date !== undefined);
  if (forceRefresh && !hasRealtimeQuotes) throw new Error('实时行情未返回有效数据，请稍后重试');
  const completedTradingDay = [...quotes.values()].some((quote) => quote.date && isCompletedTradingDay(quote.date));
  const fetchedBase = await Promise.all(config.symbols.map((symbol) => (
    completedTradingDay ? fetchFullQfqSymbol(symbol) : fetchSymbol(symbol)
  )));
  const fetched = fetchedBase.map((market) => mergeCurrentQuote(market, quotes.get(market.code)));
  if (completedTradingDay) {
    const completedPrices = fetched.flatMap((market) => market.history.map((candle) => ({
      etfCode: market.code,
      tradeDate: candle.date,
      open: candle.open,
      close: candle.close,
      high: candle.high,
      low: candle.low,
      volume: candle.volume,
    })));
    await upsertMysqlEtfDailyPrices(completedPrices);
  }
  const lastTradingDate = fetched.map((item) => item.rawLastDate).sort().at(-1)!;
  const signalMarkets = dailyState ? fetched.map(market => ({
    ...market,
    history: isCompletedTradingDay(market.rawLastDate) ? market.history : market.history.filter(candle => candle.date < market.rawLastDate),
  })) : fetched;
  const signalDate = signalMarkets.map(market => market.history.at(-1)?.date).filter((date): date is string => Boolean(date)).sort().at(-1);
  if (!signalDate) throw new Error('缺少已收盘的有效交易日行情');
  const year = Number(signalDate.slice(0, 4));
  // A live quote changes the marked-to-market value even when the trading date is unchanged.
  const storedYearPerformance = forceRefresh || hasRealtimeQuotes ? null : readRotationYearPerformance(strategy, year);
  const yearPerformance = storedYearPerformance?.lastTradingDate === signalDate
    ? storedYearPerformance
    : calculateAssetRotationYearPerformance(signalMarkets, isTop1 ? 1 : 2, dailyState ? 'daily' : 'weekly');
  const currentHoldingCode = fetched.find((market) => market.name === yearPerformance.currentHolding)?.code ?? null;
  const calculated = fetched.map((market) => {
    const last = market.history.at(-1)!;
    const previous = market.history.at(-2)!;
    const previousClose = market.realtimePreviousClose ?? previous.close;
    const ma28 = market.history.slice(-28).reduce((sum, candle) => sum + candle.close, 0) / 28;
    const previous20 = market.history.at(-21)!;
    const averageVolume = market.history.slice(-6, -1).reduce((sum, candle) => sum + candle.volume, 0) / 5;
    return {
      code: market.code,
      name: market.name,
      category: market.category,
      candles: market.candles,
      price: round(last.close),
      previousClose: round(previousClose),
      change: ((last.close / previousClose) - 1) * 100,
      ma20: round(ma28),
      momentum: ((last.close / previous20.close) - 1) * 100,
      aboveMa: last.close >= ma28,
      volumeRatio: averageVolume > 0 ? last.volume / averageVolume : 0,
    };
  });
  const markets: RankedMarket[] = calculated
    .sort((left, right) => right.momentum - left.momentum)
    .map((market, index) => ({
      ...market,
      rank: index + 1,
      signal: market.code === currentHoldingCode ? '持有' : market.aboveMa && index < (isTop1 ? 1 : 2) ? '观察' : '规避',
    }));
  const provider = hasRealtimeQuotes
    ? '腾讯证券公开前复权日线（信号）+ 腾讯实时原始报价（现价）'
    : '腾讯证券公开前复权日线（实时行情暂不可用）';
  const fetchedAt = new Date().toISOString();
  const snapshot: RotationSnapshot = {
    markets,
    yearPerformance,
    provider,
    fetchedAt,
    lastTradingDate,
    cached: false,
    backtest: readStrategyBacktest(backtestPath, strategy, config, isDailyAssetStrategy(strategy) ? dailyAssetSettings[strategy].label : '大类资产轮动'),
    poolDraft: poolDraft(),
  };
  if (yearPerformance !== storedYearPerformance) writeRotationYearPerformance(strategy, yearPerformance, provider, fetchedAt);
  if (dailyState) {
    dailyState.snapshot = snapshot;
    dailyState.cachedAt = Date.now();
  } else if (isTop1) {
    cachedAssetRotationTop1Snapshot = snapshot;
    cachedAssetRotationTop1At = Date.now();
  } else {
    cachedAssetRotationSnapshot = snapshot;
    cachedAssetRotationAt = Date.now();
  }
  return snapshot;
}

export function getAssetRotationSnapshot(forceRefresh = false) {
  return getAssetRotationSnapshotFor('asset-rotation', forceRefresh);
}

export function getAssetRotationTop1Snapshot(forceRefresh = false) {
  return getAssetRotationSnapshotFor('asset-rotation-top1', forceRefresh);
}

export function getDailyAssetRotationSnapshot(strategy: DailyAssetStrategy, forceRefresh = false) {
  return getAssetRotationSnapshotFor(strategy, forceRefresh);
}

export async function getIndustryMa20Snapshot(forceRefresh = false): Promise<RotationSnapshot> {
  const config = readIndustryMa20Config();
  if (!storedFileExists(industryMa20BacktestPath)) return rebuildRotationPool('industry-ma20', config);
  if (!forceRefresh && cachedIndustryMa20Snapshot && Date.now() - cachedIndustryMa20At < cacheTtlMs && snapshotMatchesConfig(cachedIndustryMa20Snapshot, config)) {
    return { ...cachedIndustryMa20Snapshot, poolDraft: getIndustryMa20PoolDraft(), cached: true };
  }

  let quotes = new Map<string, TencentQuote>();
  let completedTradingDay = false;
  if (forceRefresh) {
    const quoteCodes = config.symbols.map((symbol) => {
      const exchange = symbol.marketCode.startsWith('sh') ? 'SH' : symbol.marketCode.startsWith('bj') ? 'BJ' : 'SZ';
      return `${symbol.code}.${exchange}`;
    });
    quotes = await fetchTencentQuotes(quoteCodes);
    if (![...quotes.values()].some((quote) => quote.price !== undefined && quote.date !== undefined)) {
      throw new Error('实时行情未返回有效数据，请稍后重试');
    }
    completedTradingDay = [...quotes.values()].some((quote) => quote.date && isCompletedTradingDay(quote.date));
  }
  const fetchedBase = await Promise.all(config.symbols.map((symbol) => (
    completedTradingDay ? fetchFullQfqSymbol(symbol) : fetchSymbol(symbol)
  )));
  const fetched = fetchedBase.map((market) => mergeCurrentQuote(market, quotes.get(market.code)));
  if (completedTradingDay) {
    await upsertMysqlEtfDailyPrices(fetched.flatMap((market) => market.history.map((candle) => ({
      etfCode: market.code,
      tradeDate: candle.date,
      open: candle.open,
      close: candle.close,
      high: candle.high,
      low: candle.low,
      volume: candle.volume,
    }))));
  }
  const lastTradingDate = fetched.map((item) => item.rawLastDate).sort().at(-1)!;
  const year = Number(lastTradingDate.slice(0, 4));
  const storedYearPerformance = forceRefresh ? null : readRotationYearPerformance('industry-ma20', year);
  const yearPerformance = storedYearPerformance?.lastTradingDate === lastTradingDate
    ? storedYearPerformance
    : calculateIndustryMa20YearPerformance(fetched);
  const currentHoldingCode = fetched.find((market) => market.name === yearPerformance.currentHolding)?.code ?? null;
  const calculated = fetched.map((market) => {
    const last = market.history.at(-1)!;
    const previous = market.history.at(-2)!;
    const previousClose = market.realtimePreviousClose ?? previous.close;
    const ma20 = market.history.slice(-20).reduce((sum, candle) => sum + candle.close, 0) / 20;
    const previousMa20 = market.history.slice(-21, -1).reduce((sum, candle) => sum + candle.close, 0) / 20;
    const previous20 = market.history.at(-21)!;
    const averageVolume = market.history.slice(-6, -1).reduce((sum, candle) => sum + candle.volume, 0) / 5;
    const volumeRatio = averageVolume > 0 ? last.volume / averageVolume : 0;
    return {
      code: market.code,
      name: market.name,
      category: market.category,
      candles: market.candles,
      price: round(last.close),
      previousClose: round(previousClose),
      change: ((last.close / previousClose) - 1) * 100,
      ma20: round(ma20),
      momentum: ((last.close / previous20.close) - 1) * 100,
      aboveMa: last.close >= ma20,
      volumeRatio,
      entrySignal: previous.close <= previousMa20 && last.close > ma20 && volumeRatio >= 1.5,
    };
  });
  const markets: RankedMarket[] = calculated
    .sort((left, right) => right.momentum - left.momentum)
    .map((market, index) => ({
      ...market,
      rank: index + 1,
      signal: market.code === currentHoldingCode ? '持有' : market.entrySignal ? '观察' : '规避',
    }));
  const provider = forceRefresh ? '腾讯证券公开日线 + 实时行情' : '腾讯证券公开行情';
  const fetchedAt = new Date().toISOString();
  const snapshot: RotationSnapshot = {
    markets,
    poolDraft: getIndustryMa20PoolDraft(),
    yearPerformance,
    provider,
    fetchedAt,
    lastTradingDate,
    cached: false,
    backtest: readIndustryMa20Backtest(config),
  };
  if (yearPerformance !== storedYearPerformance) writeRotationYearPerformance('industry-ma20', yearPerformance, provider, fetchedAt);
  cachedIndustryMa20Snapshot = snapshot;
  cachedIndustryMa20At = Date.now();
  return snapshot;
}

export async function getDualEtfSnapshot(forceRefresh = false): Promise<RotationSnapshot> {
  const config = readDualEtfConfig();
  if (!forceRefresh && cachedDualEtfSnapshot && Date.now() - cachedDualEtfAt < cacheTtlMs && snapshotMatchesConfig(cachedDualEtfSnapshot, config)) {
    return { ...cachedDualEtfSnapshot, cached: true };
  }

  const fetched = [];
  for (const symbol of config.symbols) fetched.push(await fetchSymbol(symbol));
  const lastTradingDate = fetched.map((item) => item.rawLastDate).sort().at(-1)!;
  const year = Number(lastTradingDate.slice(0, 4));
  const storedYearPerformance = forceRefresh ? null : readRotationYearPerformance('dual-etf', year);
  const yearPerformance = storedYearPerformance?.lastTradingDate === lastTradingDate
    ? storedYearPerformance
    : calculateDualEtfYearPerformance(fetched);
  const currentHoldingCode = fetched.find((market) => market.name === yearPerformance.currentHolding)?.code ?? null;
  const calculated = fetched.map((market) => {
    const last = market.history.at(-1)!;
    const previous = market.history.at(-2)!;
    const previous20 = market.history.at(-21)!;
    const ma20 = market.history.slice(-20).reduce((sum, candle) => sum + candle.close, 0) / 20;
    const averageVolume = market.history.slice(-6, -1).reduce((sum, candle) => sum + candle.volume, 0) / 5;
    return {
      code: market.code,
      name: market.name,
      category: market.category,
      candles: market.candles,
      price: round(last.close),
      previousClose: round(previous.close),
      change: ((last.close / previous.close) - 1) * 100,
      ma20: round(ma20),
      momentum: ((last.close / previous20.close) - 1) * 100,
      aboveMa: last.close >= ma20,
      volumeRatio: averageVolume > 0 ? last.volume / averageVolume : 0,
    };
  });
  const markets: RankedMarket[] = calculated
    .sort((left, right) => right.momentum - left.momentum)
    .map((market, index) => ({
      ...market,
      rank: index + 1,
      signal: market.code === currentHoldingCode ? '持有' : market.aboveMa && index === 0 ? '观察' : '规避',
    }));
  const provider = '腾讯证券公开行情';
  const fetchedAt = new Date().toISOString();
  const snapshot: RotationSnapshot = {
    markets,
    yearPerformance,
    provider,
    fetchedAt,
    lastTradingDate,
    cached: false,
    backtest: readDualEtfBacktest(config),
  };
  if (yearPerformance !== storedYearPerformance) writeRotationYearPerformance('dual-etf', yearPerformance, provider, fetchedAt);
  cachedDualEtfSnapshot = snapshot;
  cachedDualEtfAt = Date.now();
  return snapshot;
}

export async function getMacdConfluenceSnapshot(forceRefresh = false, requestedDate?: string): Promise<MacdSnapshot> {
  const today = dateText(new Date());
  const currentTradingDate = await latestTradingDateOnOrBefore(today);
  const storageDate = requestedDate
    ? await latestTradingDateOnOrBefore(normalizeSnapshotDate(requestedDate))
    : currentTradingDate;
  if (!forceRefresh) {
    const stored = readMacdSnapshot(storageDate);
    if (stored) return requestedDate && storageDate !== currentTradingDate ? withCurrentPrices(stored) : stored;
  }
  const runningScan = macdScansInFlight.get(storageDate);
  if (runningScan) {
    const snapshot = await runningScan;
    return requestedDate && storageDate !== currentTradingDate ? withCurrentPrices(snapshot) : snapshot;
  }
  const scan = buildMacdConfluenceSnapshot(storageDate);
  macdScansInFlight.set(storageDate, scan);
  try {
    const snapshot = await scan;
    return requestedDate && storageDate !== currentTradingDate ? withCurrentPrices(snapshot) : snapshot;
  } finally {
    macdScansInFlight.delete(storageDate);
  }
}

async function buildMacdConfluenceSnapshot(storageDate: string): Promise<MacdSnapshot> {
  // Empty daily responses are naturally skipped for weekends and public holidays.
  // 115 weekdays yields at least 100 open-market sessions around public holidays.
  const queryDays = recentWeekdays(115, new Date(`${storageDate.slice(0, 4)}-${storageDate.slice(4, 6)}-${storageDate.slice(6)}T12:00:00`));
  await prepareStockDailyData(queryDays);

  const dailyByCode = new Map<string, DailyRow[]>();
  const availableDays = new Set<string>();
  const excludedByBoard = new Set<string>();
  for (const [index, tradeDate] of queryDays.entries()) {
    if (stockDailyDataSource === 'tushare' && index > 0 && index % 45 === 0) await wait(61_000);
    const rows = await callDailyMarket('daily', { trade_date: tradeDate }, 'ts_code,trade_date,close,pre_close,pct_chg');
    if (rows.length > 0) availableDays.add(tradeDate);
    for (const row of rows) {
      const tsCode = String(row.ts_code);
      const code = tsCode.split('.')[0];
      if (tsCode.endsWith('.BJ') || code.startsWith('30') || code.startsWith('688') || code.startsWith('689')) {
        excludedByBoard.add(tsCode);
        continue;
      }
      const close = Number(row.close);
      const previousClose = Number(row.pre_close);
      if (!Number.isFinite(close) || !Number.isFinite(previousClose)) continue;
      const series = dailyByCode.get(tsCode) ?? [];
      series.push({
        tsCode,
        tradeDate: String(row.trade_date),
        close,
        previousClose,
        change: Number(row.pct_chg),
      });
      dailyByCode.set(tsCode, series);
    }
  }

  const tradingDays = [...availableDays].sort();
  if (tradingDays.length < 100) throw new Error('当前日线数据源返回的有效日线不足 100 条，无法计算 MACD（10,20,7）');

  const candidates: CandidateSignal[] = [];
  let scannedCount = 0;
  for (const [tsCode, rows] of dailyByCode) {
    rows.sort((a, b) => a.tradeDate.localeCompare(b.tradeDate));
    if (rows.length < 100) continue;
    scannedCount += 1;
    const closes = rows.map((row) => row.close);
    const { dif, dea, histogram } = calculateMacd(closes);
    const lastIndex = rows.length - 1;
    const previousIndex = lastIndex - 1;
    const goldCross = dif[lastIndex] > dea[lastIndex] && dif[previousIndex] <= dea[previousIndex];
    if (!goldCross) continue;
    candidates.push({
      tsCode,
      code: tsCode.split('.')[0],
      close: round(rows[lastIndex].close),
      change: round(rows[lastIndex].change, 2),
      dif: round(dif[lastIndex], 4),
      dea: round(dea[lastIndex], 4),
      histogram: round(histogram[lastIndex], 4),
      histogramChange: round(histogram[lastIndex] - histogram[previousIndex], 4),
      signal: '金叉共振',
    });
  }

  candidates.sort((a, b) => {
    if (a.signal !== b.signal) return a.signal === '金叉共振' ? -1 : 1;
    return b.histogramChange - a.histogramChange;
  });
  const names = await fetchTencentNames(candidates.map((item) => item.tsCode));
  const namedCandidates = candidates.filter((item) => {
    const name = names.get(item.code);
    return Boolean(name) && !name.toUpperCase().includes('ST');
  });
  const signals: MacdSignal[] = namedCandidates
    .map(({ tsCode: _tsCode, ...item }) => ({ ...item, name: names.get(item.code)! }));
  const snapshot: MacdSnapshot = {
    signals,
    firstCrossCount: signals.length,
    storageDate: tradingDays.at(-1)!,
    provider: stockDailyProviderLabel(),
    fetchedAt: new Date().toISOString(),
    lastTradingDate: tradingDays.at(-1)!,
    cached: false,
    scannedCount,
    excludedCount: excludedByBoard.size + candidates.length - namedCandidates.length,
  };
  writeMacdSnapshot(snapshot);
  await flushMysqlWrites();
  return snapshot;
}

export async function getMacdPullbackSnapshot(forceRefresh = false, requestedDate?: string): Promise<MacdPullbackSnapshot> {
  const today = dateText(new Date());
  const currentTradingDate = await latestTradingDateOnOrBefore(today);
  const storageDate = requestedDate
    ? await latestTradingDateOnOrBefore(normalizeSnapshotDate(requestedDate))
    : currentTradingDate;
  if (!forceRefresh) {
    const stored = readMacdPullbackSnapshot(storageDate);
    if (stored) return requestedDate && storageDate !== currentTradingDate ? withCurrentPullbackPrices(stored) : stored;
  }
  const runningScan = macdPullbackScansInFlight.get(storageDate);
  if (runningScan) {
    const snapshot = await runningScan;
    return requestedDate && storageDate !== currentTradingDate ? withCurrentPullbackPrices(snapshot) : snapshot;
  }
  const scan = buildMacdPullbackSnapshot(storageDate);
  macdPullbackScansInFlight.set(storageDate, scan);
  try {
    const snapshot = await scan;
    return requestedDate && storageDate !== currentTradingDate ? withCurrentPullbackPrices(snapshot) : snapshot;
  } finally {
    macdPullbackScansInFlight.delete(storageDate);
  }
}

async function buildMacdPullbackSnapshot(storageDate: string): Promise<MacdPullbackSnapshot> {
  const queryDays = recentWeekdays(115, new Date(`${storageDate.slice(0, 4)}-${storageDate.slice(4, 6)}-${storageDate.slice(6)}T12:00:00`));
  await prepareStockDailyData(queryDays);
  const dailyByCode = new Map<string, PullbackDailyRow[]>();
  const availableDays = new Set<string>();
  const excludedByBoard = new Set<string>();

  for (const [index, tradeDate] of queryDays.entries()) {
    if (stockDailyDataSource === 'tushare' && index > 0 && index % 45 === 0) await wait(61_000);
    const rows = await callDailyMarket('daily', { trade_date: tradeDate }, 'ts_code,trade_date,open,high,low,close,pre_close,pct_chg,vol');
    if (rows.length > 0) availableDays.add(tradeDate);
    for (const row of rows) {
      const tsCode = String(row.ts_code);
      const code = tsCode.split('.')[0];
      if (tsCode.endsWith('.BJ') || code.startsWith('30') || code.startsWith('688') || code.startsWith('689')) {
        excludedByBoard.add(tsCode);
        continue;
      }
      const values = [row.open, row.high, row.low, row.close, row.pre_close, row.vol].map(Number);
      if (values.some((value) => !Number.isFinite(value))) continue;
      const [open, high, low, close, previousClose, volume] = values;
      const series = dailyByCode.get(tsCode) ?? [];
      series.push({
        tsCode,
        tradeDate: String(row.trade_date),
        open,
        high,
        low,
        close,
        previousClose,
        volume,
        change: Number(row.pct_chg),
      });
      dailyByCode.set(tsCode, series);
    }
  }

  const tradingDays = [...availableDays].sort();
  if (tradingDays.length < 100) throw new Error('当前日线数据源返回的有效日线不足 100 条，无法计算 MACD（5,34,5）');

  const candidates: PullbackCandidate[] = [];
  let scannedCount = 0;
  for (const [tsCode, rows] of dailyByCode) {
    rows.sort((left, right) => left.tradeDate.localeCompare(right.tradeDate));
    if (rows.length < 100) continue;
    scannedCount += 1;
    const closes = rows.map((row) => row.close);
    const { dif, dea } = calculateMacd(closes, 5, 34, 5);
    const lastIndex = rows.length - 1;
    const last = rows[lastIndex];
    if (dif[lastIndex] <= 0 || dea[lastIndex] <= 0) continue;

    let crossIndex = -1;
    for (let index = lastIndex - 2; index >= Math.max(1, lastIndex - 20); index -= 1) {
      if (dif[index] > dea[index] && dif[index - 1] <= dea[index - 1] && dif[index] > 0 && dea[index] > 0) {
        crossIndex = index;
        break;
      }
    }
    if (crossIndex < 0) continue;

    const ma20 = rows.slice(-20).reduce((sum, row) => sum + row.close, 0) / 20;
    const previousMa20 = rows.slice(-21, -1).reduce((sum, row) => sum + row.close, 0) / 20;
    const recentHigh = Math.max(...rows.slice(crossIndex).map((row) => row.high));
    const averageVolume = rows.slice(-6, -1).reduce((sum, row) => sum + row.volume, 0) / 5;
    const supportDistance = ((last.close / ma20) - 1) * 100;
    const pullback = ((last.close / recentHigh) - 1) * 100;
    const volumeRatio = averageVolume > 0 ? last.volume / averageVolume : Infinity;
    const stableCandle = ((last.close / last.open) - 1) * 100 >= -0.5;
    if (ma20 <= previousMa20
      || supportDistance < -1.5 || supportDistance > 4
      || pullback < -12 || pullback > -1
      || volumeRatio > 0.9
      || last.change < -2.5
      || !stableCandle) continue;

    const crossDaysAgo = lastIndex - crossIndex;
    const score = Math.max(0, 100
      - Math.abs(supportDistance) * 10
      - Math.abs(pullback + 4) * 2
      - volumeRatio * 10
      - crossDaysAgo * 0.3
      + Math.max(0, last.change) * 2);
    candidates.push({
      tsCode,
      code: tsCode.split('.')[0],
      close: round(last.close),
      change: round(last.change, 2),
      ma20: round(ma20),
      supportDistance: round(supportDistance, 2),
      pullback: round(pullback, 2),
      volumeRatio: round(volumeRatio, 2),
      crossDaysAgo,
      dif: round(dif[lastIndex], 4),
      dea: round(dea[lastIndex], 4),
      score: round(score, 1),
      signal: '回踩观察',
    });
  }

  candidates.sort((left, right) => right.score - left.score);
  const names = await fetchTencentNames(candidates.map((item) => item.tsCode));
  const namedCandidates = candidates.filter((item) => {
    const name = names.get(item.code);
    return Boolean(name) && !name.toUpperCase().includes('ST');
  });
  const signals: MacdPullbackSignal[] = namedCandidates.map(({ tsCode: _tsCode, ...item }) => ({
    ...item,
    name: names.get(item.code)!,
  }));
  const snapshot: MacdPullbackSnapshot = {
    signals,
    storageDate: tradingDays.at(-1)!,
    provider: stockDailyProviderLabel(),
    fetchedAt: new Date().toISOString(),
    lastTradingDate: tradingDays.at(-1)!,
    cached: false,
    scannedCount,
    excludedCount: excludedByBoard.size + candidates.length - namedCandidates.length,
  };
  writeMacdPullbackSnapshot(snapshot);
  await flushMysqlWrites();
  return snapshot;
}

export async function getMacdKdjSnapshot(forceRefresh = false, requestedDate?: string): Promise<MacdKdjSnapshot> {
  const today = dateText(new Date());
  const currentTradingDate = await latestTradingDateOnOrBefore(today);
  const storageDate = requestedDate
    ? await latestTradingDateOnOrBefore(normalizeSnapshotDate(requestedDate))
    : currentTradingDate;
  if (!forceRefresh) {
    const stored = readMacdKdjSnapshot(storageDate);
    if (stored) return requestedDate && storageDate !== currentTradingDate ? withCurrentMacdKdjPrices(stored) : stored;
  }
  const runningScan = macdKdjScansInFlight.get(storageDate);
  if (runningScan) {
    const snapshot = await runningScan;
    return requestedDate && storageDate !== currentTradingDate ? withCurrentMacdKdjPrices(snapshot) : snapshot;
  }
  const scan = buildMacdKdjSnapshot(storageDate);
  macdKdjScansInFlight.set(storageDate, scan);
  try {
    const snapshot = await scan;
    return requestedDate && storageDate !== currentTradingDate ? withCurrentMacdKdjPrices(snapshot) : snapshot;
  } finally {
    macdKdjScansInFlight.delete(storageDate);
  }
}

async function buildMacdKdjSnapshot(storageDate: string): Promise<MacdKdjSnapshot> {
  const queryDays = recentWeekdays(115, new Date(`${storageDate.slice(0, 4)}-${storageDate.slice(4, 6)}-${storageDate.slice(6)}T12:00:00`));
  await prepareStockDailyData(queryDays);
  const dailyByCode = new Map<string, PullbackDailyRow[]>();
  const availableDays = new Set<string>();
  const excludedByBoard = new Set<string>();

  for (const [index, tradeDate] of queryDays.entries()) {
    if (stockDailyDataSource === 'tushare' && index > 0 && index % 45 === 0) await wait(61_000);
    const rows = await callDailyMarket('daily', { trade_date: tradeDate }, 'ts_code,trade_date,open,high,low,close,pre_close,pct_chg,vol');
    if (rows.length > 0) availableDays.add(tradeDate);
    for (const row of rows) {
      const tsCode = String(row.ts_code);
      const code = tsCode.split('.')[0];
      if (tsCode.endsWith('.BJ') || code.startsWith('30') || code.startsWith('688') || code.startsWith('689')) {
        excludedByBoard.add(tsCode);
        continue;
      }
      const values = [row.open, row.high, row.low, row.close, row.pre_close, row.vol].map(Number);
      if (values.some((value) => !Number.isFinite(value))) continue;
      const [open, high, low, close, previousClose, volume] = values;
      const series = dailyByCode.get(tsCode) ?? [];
      series.push({
        tsCode,
        tradeDate: String(row.trade_date),
        open,
        high,
        low,
        close,
        previousClose,
        volume,
        change: Number(row.pct_chg),
      });
      dailyByCode.set(tsCode, series);
    }
  }

  const tradingDays = [...availableDays].sort();
  if (tradingDays.length < 100) throw new Error('当前日线数据源返回的有效日线不足 100 条，无法计算 MACD + KDJ');

  const candidates: MacdKdjCandidate[] = [];
  let scannedCount = 0;
  for (const [tsCode, rows] of dailyByCode) {
    rows.sort((left, right) => left.tradeDate.localeCompare(right.tradeDate));
    if (rows.length < 100) continue;
    scannedCount += 1;
    const closes = rows.map((row) => row.close);
    const { dif, dea, histogram } = calculateMacd(closes, 12, 26, 9);
    const { k, d, j } = calculateKdj(rows, 9);
    const lastIndex = rows.length - 1;
    const last = rows[lastIndex];
    const macdGoldCross = dif[lastIndex] > dea[lastIndex] && dif[lastIndex - 1] <= dea[lastIndex - 1];
    if (!macdGoldCross) continue;

    let kdjCrossIndex = -1;
    for (let index = lastIndex; index >= Math.max(1, lastIndex - 4); index -= 1) {
      if (k[index] > d[index] && k[index - 1] <= d[index - 1] && Math.max(k[index], d[index]) <= 25) {
        kdjCrossIndex = index;
        break;
      }
    }
    if (kdjCrossIndex < 0) continue;

    const firstWave = rows.slice(lastIndex - 40, lastIndex - 20);
    const secondWave = rows.slice(lastIndex - 20, lastIndex);
    const firstHistogram = histogram.slice(lastIndex - 40, lastIndex - 20);
    const secondHistogram = histogram.slice(lastIndex - 20, lastIndex);
    const firstPriceLow = Math.min(...firstWave.map((row) => row.low));
    const secondPriceLow = Math.min(...secondWave.map((row) => row.low));
    const firstHistogramLow = Math.min(...firstHistogram);
    const secondHistogramLow = Math.min(...secondHistogram);
    const divergence = secondPriceLow < firstPriceLow
      && firstHistogramLow < 0
      && secondHistogramLow < 0
      && secondHistogramLow > firstHistogramLow
      && dif[lastIndex] <= 0;
    const kdjCrossDaysAgo = lastIndex - kdjCrossIndex;
    const score = Math.min(100, 72
      + (divergence ? 16 : 0)
      + Math.max(0, 10 - kdjCrossDaysAgo * 2)
      + Math.max(0, (25 - Math.max(k[kdjCrossIndex], d[kdjCrossIndex])) / 5));
    candidates.push({
      tsCode,
      code: tsCode.split('.')[0],
      close: round(last.close),
      change: round(last.change, 2),
      dif: round(dif[lastIndex], 4),
      dea: round(dea[lastIndex], 4),
      histogram: round(histogram[lastIndex], 4),
      k: round(k[lastIndex], 2),
      d: round(d[lastIndex], 2),
      j: round(j[lastIndex], 2),
      kdjCrossDaysAgo,
      divergence,
      score: round(score, 1),
      signal: divergence ? '底背离共振' : '低位双金叉',
    });
  }

  candidates.sort((left, right) => Number(right.divergence) - Number(left.divergence) || right.score - left.score);
  const names = await fetchTencentNames(candidates.map((item) => item.tsCode));
  const namedCandidates = candidates.filter((item) => {
    const name = names.get(item.code);
    return Boolean(name) && !name.toUpperCase().includes('ST');
  });
  const signals: MacdKdjSignal[] = namedCandidates.map(({ tsCode: _tsCode, ...item }) => ({
    ...item,
    name: names.get(item.code)!,
  }));
  const snapshot: MacdKdjSnapshot = {
    signals,
    storageDate: tradingDays.at(-1)!,
    provider: stockDailyProviderLabel(),
    fetchedAt: new Date().toISOString(),
    lastTradingDate: tradingDays.at(-1)!,
    cached: false,
    scannedCount,
    excludedCount: excludedByBoard.size + candidates.length - namedCandidates.length,
    lowCrossCount: signals.filter((signal) => signal.signal === '低位双金叉').length,
    divergenceCount: signals.filter((signal) => signal.signal === '底背离共振').length,
  };
  writeMacdKdjSnapshot(snapshot);
  await flushMysqlWrites();
  return snapshot;
}

export async function getKdjTurningPointSnapshot(forceRefresh = false, requestedDate?: string): Promise<KdjTurningPointSnapshot> {
  const today = dateText(new Date());
  const currentTradingDate = await latestTradingDateOnOrBefore(today);
  const storageDate = requestedDate
    ? await latestTradingDateOnOrBefore(normalizeSnapshotDate(requestedDate))
    : currentTradingDate;
  if (!forceRefresh) {
    const stored = readKdjTurningPointSnapshot(storageDate);
    if (stored) return requestedDate && storageDate !== currentTradingDate ? withCurrentKdjTurningPointPrices(stored) : stored;
  }
  const runningScan = kdjTurningPointScansInFlight.get(storageDate);
  if (runningScan) {
    const snapshot = await runningScan;
    return requestedDate && storageDate !== currentTradingDate ? withCurrentKdjTurningPointPrices(snapshot) : snapshot;
  }
  const scan = buildKdjTurningPointSnapshot(storageDate);
  kdjTurningPointScansInFlight.set(storageDate, scan);
  try {
    const snapshot = await scan;
    return requestedDate && storageDate !== currentTradingDate ? withCurrentKdjTurningPointPrices(snapshot) : snapshot;
  } finally {
    kdjTurningPointScansInFlight.delete(storageDate);
  }
}

async function buildKdjTurningPointSnapshot(storageDate: string): Promise<KdjTurningPointSnapshot> {
  const queryDays = recentWeekdays(115, new Date(`${storageDate.slice(0, 4)}-${storageDate.slice(4, 6)}-${storageDate.slice(6)}T12:00:00`));
  await prepareStockDailyData(queryDays);
  const dailyByCode = new Map<string, PullbackDailyRow[]>();
  const availableDays = new Set<string>();
  const excludedByBoard = new Set<string>();

  for (const [index, tradeDate] of queryDays.entries()) {
    if (stockDailyDataSource === 'tushare' && index > 0 && index % 45 === 0) await wait(61_000);
    const rows = await callDailyMarket('daily', { trade_date: tradeDate }, 'ts_code,trade_date,open,high,low,close,pre_close,pct_chg,vol');
    if (rows.length > 0) availableDays.add(tradeDate);
    for (const row of rows) {
      const tsCode = String(row.ts_code);
      const code = tsCode.split('.')[0];
      if (tsCode.endsWith('.BJ') || code.startsWith('30') || code.startsWith('688') || code.startsWith('689')) {
        excludedByBoard.add(tsCode);
        continue;
      }
      const values = [row.open, row.high, row.low, row.close, row.pre_close, row.vol].map(Number);
      if (values.some((value) => !Number.isFinite(value))) continue;
      const [open, high, low, close, previousClose, volume] = values;
      const series = dailyByCode.get(tsCode) ?? [];
      series.push({
        tsCode,
        tradeDate: String(row.trade_date),
        open,
        high,
        low,
        close,
        previousClose,
        volume,
        change: Number(row.pct_chg),
      });
      dailyByCode.set(tsCode, series);
    }
  }

  const tradingDays = [...availableDays].sort();
  if (tradingDays.length < 100) throw new Error('当前日线数据源返回的有效日线不足 100 条，无法计算 KDJ 低位拐点');

  const candidates: Array<Omit<KdjTurningPointSignal, 'name'> & { tsCode: string }> = [];
  let scannedCount = 0;
  for (const [tsCode, rows] of dailyByCode) {
    rows.sort((left, right) => left.tradeDate.localeCompare(right.tradeDate));
    if (rows.length < 100) continue;
    scannedCount += 1;
    const { k, d, j } = calculateKdj(rows, 9);
    const lastIndex = rows.length - 1;
    const last = rows[lastIndex];
    const goldenCross = k[lastIndex] > d[lastIndex] && k[lastIndex - 1] <= d[lastIndex - 1];
    const lowCross = goldenCross && Math.max(k[lastIndex], d[lastIndex]) <= 25;
    if (!lowCross) continue;

    const oversold = Math.min(j[lastIndex], j[lastIndex - 1]) <= 0;
    const lowLevel = Math.max(k[lastIndex], d[lastIndex]);
    const score = Math.min(100, 72
      + Math.max(0, 25 - lowLevel) * 0.8
      + Math.max(0, -Math.min(j[lastIndex], j[lastIndex - 1])) * 0.2
      + (oversold ? 10 : 0)
      + Math.max(0, last.change) * 1.2);
    candidates.push({
      tsCode,
      code: tsCode.split('.')[0],
      close: round(last.close),
      change: round(last.change, 2),
      k: round(k[lastIndex], 2),
      d: round(d[lastIndex], 2),
      j: round(j[lastIndex], 2),
      score: round(score, 1),
      signal: oversold ? '超卖金叉买点' : '低位金叉买点',
    });
  }

  candidates.sort((left, right) => Number(right.signal === '超卖金叉买点') - Number(left.signal === '超卖金叉买点') || right.score - left.score);
  const names = await fetchTencentNames(candidates.map((item) => item.tsCode));
  const namedCandidates = candidates.filter((item) => {
    const name = names.get(item.code);
    return Boolean(name) && !name.toUpperCase().includes('ST');
  });
  const signals: KdjTurningPointSignal[] = namedCandidates.map(({ tsCode: _tsCode, ...item }) => ({
    ...item,
    name: names.get(item.code)!,
  }));
  const snapshot: KdjTurningPointSnapshot = {
    signals,
    storageDate: tradingDays.at(-1)!,
    provider: stockDailyProviderLabel(),
    fetchedAt: new Date().toISOString(),
    lastTradingDate: tradingDays.at(-1)!,
    cached: false,
    scannedCount,
    excludedCount: excludedByBoard.size + candidates.length - namedCandidates.length,
    lowCrossCount: signals.filter((signal) => signal.signal === '低位金叉买点').length,
    oversoldCrossCount: signals.filter((signal) => signal.signal === '超卖金叉买点').length,
  };
  writeKdjTurningPointSnapshot(snapshot);
  await flushMysqlWrites();
  return snapshot;
}

export async function getVolumeSnapshot(forceRefresh = false, requestedDate?: string): Promise<VolumeSnapshot> {
  const today = dateText(new Date());
  const currentTradingDate = await latestTradingDateOnOrBefore(today);
  const storageDate = requestedDate
    ? await latestTradingDateOnOrBefore(normalizeSnapshotDate(requestedDate))
    : currentTradingDate;
  if (!forceRefresh) {
    const stored = readVolumeSnapshot(storageDate);
    if (stored) return requestedDate && storageDate !== currentTradingDate ? withCurrentVolumePrices(stored) : stored;
  }
  const runningScan = volumeScansInFlight.get(storageDate);
  if (runningScan) {
    const snapshot = await runningScan;
    return requestedDate && storageDate !== currentTradingDate ? withCurrentVolumePrices(snapshot) : snapshot;
  }
  const scan = buildVolumeSnapshot(storageDate);
  volumeScansInFlight.set(storageDate, scan);
  try {
    const snapshot = await scan;
    return requestedDate && storageDate !== currentTradingDate ? withCurrentVolumePrices(snapshot) : snapshot;
  } finally {
    volumeScansInFlight.delete(storageDate);
  }
}

async function buildVolumeSnapshot(storageDate: string): Promise<VolumeSnapshot> {
  const queryDays = recentWeekdays(115, new Date(`${storageDate.slice(0, 4)}-${storageDate.slice(4, 6)}-${storageDate.slice(6)}T12:00:00`));
  await prepareStockDailyData(queryDays);
  const dailyByCode = new Map<string, PullbackDailyRow[]>();
  const availableDays = new Set<string>();
  const excludedByBoard = new Set<string>();

  for (const [index, tradeDate] of queryDays.entries()) {
    if (stockDailyDataSource === 'tushare' && index > 0 && index % 45 === 0) await wait(61_000);
    const rows = await callDailyMarket('daily', { trade_date: tradeDate }, 'ts_code,trade_date,open,high,low,close,pre_close,pct_chg,vol');
    if (rows.length > 0) availableDays.add(tradeDate);
    for (const row of rows) {
      const tsCode = String(row.ts_code);
      const code = tsCode.split('.')[0];
      if (tsCode.endsWith('.BJ') || code.startsWith('30') || code.startsWith('688') || code.startsWith('689')) {
        excludedByBoard.add(tsCode);
        continue;
      }
      const values = [row.open, row.high, row.low, row.close, row.pre_close, row.vol].map(Number);
      if (values.some((value) => !Number.isFinite(value))) continue;
      const [open, high, low, close, previousClose, volume] = values;
      const series = dailyByCode.get(tsCode) ?? [];
      series.push({
        tsCode,
        tradeDate: String(row.trade_date),
        open,
        high,
        low,
        close,
        previousClose,
        volume,
        change: Number(row.pct_chg),
      });
      dailyByCode.set(tsCode, series);
    }
  }

  const tradingDays = [...availableDays].sort();
  if (tradingDays.length < 100) throw new Error('当前日线数据源返回的有效日线不足 100 条，无法计算量能三信号');
  const lastTradingDate = tradingDays.at(-1)!;
  const candidates: VolumeCandidate[] = [];
  let scannedCount = 0;

  for (const [tsCode, rows] of dailyByCode) {
    rows.sort((left, right) => left.tradeDate.localeCompare(right.tradeDate));
    if (rows.length < 100) continue;
    scannedCount += 1;
    const lastIndex = rows.length - 1;
    const last = rows[lastIndex];
    if (last.tradeDate !== lastTradingDate || last.volume <= 0) continue;
    const closes = rows.map((row) => row.close);
    const volumes = rows.map((row) => row.volume);
    const ma25 = simpleMovingAverage(closes, 25);
    const volumeMa5 = simpleMovingAverage(volumes, 5);
    const volumeMa60 = simpleMovingAverage(volumes, 60);
    const currentMa25 = ma25[lastIndex];
    const currentVolumeMa5 = volumeMa5[lastIndex];
    const currentVolumeMa60 = volumeMa60[lastIndex];
    if (![currentMa25, currentVolumeMa5, currentVolumeMa60].every(Number.isFinite) || currentVolumeMa60 <= 0) continue;

    let priceCrossIndex = -1;
    let volumeCrossIndex = -1;
    for (let index = lastIndex; index >= Math.max(60, lastIndex - 4); index -= 1) {
      if (priceCrossIndex < 0 && closes[index] > ma25[index] && closes[index - 1] <= ma25[index - 1]) priceCrossIndex = index;
      if (volumeCrossIndex < 0 && volumeMa5[index] > volumeMa60[index] && volumeMa5[index - 1] <= volumeMa60[index - 1]) volumeCrossIndex = index;
    }

    const supportDistance = ((last.close / currentMa25) - 1) * 100;
    const recentHigh = Math.max(...rows.slice(-20).map((row) => row.high));
    const pullback = ((last.close / recentHigh) - 1) * 100;
    const volumeRatio = currentVolumeMa5 / currentVolumeMa60;
    const trendUp = currentMa25 > ma25[lastIndex - 5];
    const touchedSupport = last.low <= currentMa25 * 1.025 && last.close >= currentMa25 * 0.98;
    const stableCandle = last.close >= last.open * 0.98 && last.change >= -3;
    const volumeTurningUp = currentVolumeMa5 > volumeMa5[lastIndex - 1]
      && volumeMa5[lastIndex - 1] <= volumeMa5[lastIndex - 2] * 1.02;
    const volumeContracting = (volumes[lastIndex] < volumes[lastIndex - 1] && volumes[lastIndex - 1] < volumes[lastIndex - 2])
      || (currentVolumeMa5 < volumeMa5[lastIndex - 1] && volumeMa5[lastIndex - 1] < volumeMa5[lastIndex - 2]);
    const synchronousBreakout = priceCrossIndex >= 0
      && volumeCrossIndex >= 0
      && lastIndex - volumeCrossIndex <= 1
      && Math.abs(priceCrossIndex - volumeCrossIndex) <= 1
      && trendUp
      && supportDistance > 0
      && supportDistance <= 10
      && currentVolumeMa5 > currentVolumeMa60
      && currentVolumeMa5 > volumeMa5[lastIndex - 1];
    const resonanceSupport = trendUp
      && touchedSupport
      && stableCandle
      && supportDistance <= 3
      && volumeRatio >= 0.9
      && volumeRatio <= 1.2
      && volumeTurningUp;
    const contractingPullback = trendUp
      && touchedSupport
      && stableCandle
      && supportDistance <= 5
      && pullback >= -15
      && pullback <= -2
      && volumeRatio > 1
      && volumeRatio <= 1.6
      && volumeCrossIndex < 0
      && volumeContracting;
    const signal = synchronousBreakout
      ? '量价同步突破'
      : resonanceSupport
        ? '量能共振支撑'
        : contractingPullback
          ? '缩量回踩蓄力'
          : null;
    if (!signal) continue;

    const priceCrossDaysAgo = priceCrossIndex < 0 ? -1 : lastIndex - priceCrossIndex;
    const volumeCrossDaysAgo = volumeCrossIndex < 0 ? -1 : lastIndex - volumeCrossIndex;
    const baseScore = signal === '量价同步突破' ? 90 : signal === '量能共振支撑' ? 82 : 76;
    const score = Math.min(100, Math.max(0, baseScore
      - Math.abs(supportDistance) * 1.5
      - Math.abs(volumeRatio - 1) * 12
      - Math.max(0, Math.abs(pullback) - 6) * 0.6
      + Math.max(0, last.change) * 0.8));
    candidates.push({
      tsCode,
      code: tsCode.split('.')[0],
      close: round(last.close),
      change: round(last.change, 2),
      ma25: round(currentMa25),
      supportDistance: round(supportDistance, 2),
      pullback: round(pullback, 2),
      volumeMa5: round(currentVolumeMa5, 2),
      volumeMa60: round(currentVolumeMa60, 2),
      volumeRatio: round(volumeRatio, 2),
      priceCrossDaysAgo,
      volumeCrossDaysAgo,
      score: round(score, 1),
      signal,
    });
  }

  const signalOrder: Record<VolumeSignal['signal'], number> = { '量价同步突破': 0, '量能共振支撑': 1, '缩量回踩蓄力': 2 };
  candidates.sort((left, right) => signalOrder[left.signal] - signalOrder[right.signal] || right.score - left.score);
  const names = await fetchTencentNames(candidates.map((item) => item.tsCode));
  const namedCandidates = candidates.filter((item) => {
    const name = names.get(item.code);
    return Boolean(name) && !name.toUpperCase().includes('ST');
  });
  const signals: VolumeSignal[] = namedCandidates.map(({ tsCode: _tsCode, ...item }) => ({
    ...item,
    name: names.get(item.code)!,
  }));
  const snapshot: VolumeSnapshot = {
    signals,
    storageDate: lastTradingDate,
    provider: stockDailyProviderLabel(),
    fetchedAt: new Date().toISOString(),
    lastTradingDate,
    cached: false,
    scannedCount,
    excludedCount: excludedByBoard.size + candidates.length - namedCandidates.length,
    breakoutCount: signals.filter((signal) => signal.signal === '量价同步突破').length,
    supportCount: signals.filter((signal) => signal.signal === '量能共振支撑').length,
    pullbackCount: signals.filter((signal) => signal.signal === '缩量回踩蓄力').length,
  };
  writeVolumeSnapshot(snapshot);
  await flushMysqlWrites();
  return snapshot;
}

export async function getMa5ResonanceSnapshot(forceRefresh = false, requestedDate?: string): Promise<Ma5ResonanceSnapshot> {
  const today = dateText(new Date());
  const currentTradingDate = await latestTradingDateOnOrBefore(today);
  const storageDate = requestedDate
    ? await latestTradingDateOnOrBefore(normalizeSnapshotDate(requestedDate))
    : currentTradingDate;
  if (!forceRefresh) {
    const stored = readMa5ResonanceSnapshot(storageDate);
    if (stored) return requestedDate && storageDate !== currentTradingDate ? withCurrentMa5ResonancePrices(stored) : stored;
  }
  const runningScan = ma5ResonanceScansInFlight.get(storageDate);
  if (runningScan) {
    const snapshot = await runningScan;
    return requestedDate && storageDate !== currentTradingDate ? withCurrentMa5ResonancePrices(snapshot) : snapshot;
  }
  const scan = buildMa5ResonanceSnapshot(storageDate);
  ma5ResonanceScansInFlight.set(storageDate, scan);
  try {
    const snapshot = await scan;
    return requestedDate && storageDate !== currentTradingDate ? withCurrentMa5ResonancePrices(snapshot) : snapshot;
  } finally {
    ma5ResonanceScansInFlight.delete(storageDate);
  }
}

async function buildMa5ResonanceSnapshot(storageDate: string): Promise<Ma5ResonanceSnapshot> {
  const queryDays = recentWeekdays(115, new Date(`${storageDate.slice(0, 4)}-${storageDate.slice(4, 6)}-${storageDate.slice(6)}T12:00:00`));
  await prepareStockDailyData(queryDays);
  const dailyByCode = new Map<string, PullbackDailyRow[]>();
  const availableDays = new Set<string>();
  const excludedByBoard = new Set<string>();

  for (const [index, tradeDate] of queryDays.entries()) {
    if (stockDailyDataSource === 'tushare' && index > 0 && index % 45 === 0) await wait(61_000);
    const rows = await callDailyMarket('daily', { trade_date: tradeDate }, 'ts_code,trade_date,open,high,low,close,pre_close,pct_chg,vol');
    if (rows.length > 0) availableDays.add(tradeDate);
    for (const row of rows) {
      const tsCode = String(row.ts_code);
      const code = tsCode.split('.')[0];
      if (tsCode.endsWith('.BJ') || code.startsWith('30') || code.startsWith('688') || code.startsWith('689')) {
        excludedByBoard.add(tsCode);
        continue;
      }
      const values = [row.open, row.high, row.low, row.close, row.pre_close, row.vol].map(Number);
      if (values.some((value) => !Number.isFinite(value))) continue;
      const [open, high, low, close, previousClose, volume] = values;
      const series = dailyByCode.get(tsCode) ?? [];
      series.push({
        tsCode,
        tradeDate: String(row.trade_date),
        open,
        high,
        low,
        close,
        previousClose,
        volume,
        change: Number(row.pct_chg),
      });
      dailyByCode.set(tsCode, series);
    }
  }

  const tradingDays = [...availableDays].sort();
  if (tradingDays.length < 65) throw new Error('当前日线数据源返回的有效日线不足 65 条，无法计算 5 日线回踩共振');
  const lastTradingDate = tradingDays.at(-1)!;
  const candidates: Ma5ResonanceCandidate[] = [];
  let scannedCount = 0;

  for (const [tsCode, rows] of dailyByCode) {
    rows.sort((left, right) => left.tradeDate.localeCompare(right.tradeDate));
    if (rows.length < 65) continue;
    const lastIndex = rows.length - 1;
    const last = rows[lastIndex];
    if (last.tradeDate !== lastTradingDate || last.volume <= 0) continue;
    scannedCount += 1;

    const closes = rows.map((row) => row.close);
    const volumes = rows.map((row) => row.volume);
    const ma5 = simpleMovingAverage(closes, 5);
    const ma10 = simpleMovingAverage(closes, 10);
    const ma20 = simpleMovingAverage(closes, 20);
    const currentMa5 = ma5[lastIndex];
    const currentMa10 = ma10[lastIndex];
    const currentMa20 = ma20[lastIndex];
    const previousVolume = volumes.slice(-6, -1).reduce((sum, value) => sum + value, 0) / 5;
    if (![currentMa5, currentMa10, currentMa20, ma5[lastIndex - 3], ma10[lastIndex - 3], ma20[lastIndex - 3]].every(Number.isFinite) || previousVolume <= 0) continue;

    const supportDistance = ((last.close / currentMa5) - 1) * 100;
    const recentHigh = Math.max(...rows.slice(-20).map((row) => row.high));
    const pullback = ((last.close / recentHigh) - 1) * 100;
    const volumeRatio = last.volume / previousVolume;
    const aligned = currentMa5 > currentMa10 && currentMa10 > currentMa20;
    const slopesUp = currentMa5 > ma5[lastIndex - 3]
      && currentMa10 > ma10[lastIndex - 3]
      && currentMa20 >= ma20[lastIndex - 3];
    const touchesMa5 = last.low <= currentMa5 * 1.01 && last.close >= currentMa5;
    const stableCandle = last.close >= last.open * 0.99 && last.change >= -2.5 && last.change <= 5.5;
    const inPullbackRange = pullback >= -12 && pullback <= -0.2;
    if (!aligned || !slopesUp || !touchesMa5 || !stableCandle || !inPullbackRange || last.close < currentMa20) continue;

    const reclaiming = rows[lastIndex - 1].close <= ma5[lastIndex - 1] * 1.008 && last.close > currentMa5;
    const contracted = volumeRatio >= 0.45 && volumeRatio <= 0.9;
    const compactAlignment = ((currentMa5 / currentMa20) - 1) * 100 <= 8;
    const signal = reclaiming && contracted && compactAlignment
      ? '多均线共振'
      : contracted
        ? '5 日线回踩确认'
        : null;
    if (!signal) continue;

    const baseScore = signal === '多均线共振' ? 88 : 80;
    const score = Math.min(100, Math.max(0, baseScore
      - Math.abs(supportDistance) * 8
      - Math.abs(pullback + 4) * 1.4
      - Math.abs(volumeRatio - 0.72) * 14
      + Math.max(0, last.change) * 1.2));
    candidates.push({
      tsCode,
      code: tsCode.split('.')[0],
      close: round(last.close),
      change: round(last.change, 2),
      ma5: round(currentMa5),
      ma10: round(currentMa10),
      ma20: round(currentMa20),
      supportDistance: round(supportDistance, 2),
      pullback: round(pullback, 2),
      volumeRatio: round(volumeRatio, 2),
      score: round(score, 1),
      signal,
    });
  }

  const signalOrder: Record<Ma5ResonanceSignal['signal'], number> = { '多均线共振': 0, '5 日线回踩确认': 1 };
  candidates.sort((left, right) => signalOrder[left.signal] - signalOrder[right.signal] || right.score - left.score);
  const names = await fetchTencentNames(candidates.map((item) => item.tsCode));
  const namedCandidates = candidates.filter((item) => {
    const name = names.get(item.code);
    return Boolean(name) && !name.toUpperCase().includes('ST');
  });
  const signals: Ma5ResonanceSignal[] = namedCandidates.map(({ tsCode: _tsCode, ...item }) => ({
    ...item,
    name: names.get(item.code)!,
  }));
  const snapshot: Ma5ResonanceSnapshot = {
    signals,
    storageDate: lastTradingDate,
    provider: stockDailyProviderLabel(),
    fetchedAt: new Date().toISOString(),
    lastTradingDate,
    cached: false,
    scannedCount,
    excludedCount: excludedByBoard.size + candidates.length - namedCandidates.length,
  };
  writeMa5ResonanceSnapshot(snapshot);
  await flushMysqlWrites();
  return snapshot;
}

export async function getBullPointSnapshot(forceRefresh = false, requestedDate?: string): Promise<BullPointSnapshot> {
  const today = dateText(new Date());
  const currentTradingDate = await latestTradingDateOnOrBefore(today);
  const storageDate = requestedDate
    ? await latestTradingDateOnOrBefore(normalizeSnapshotDate(requestedDate))
    : currentTradingDate;
  if (!forceRefresh) {
    const stored = readBullPointSnapshot(storageDate);
    if (stored) return requestedDate && storageDate !== currentTradingDate ? withCurrentBullPointPrices(stored) : stored;
  }
  const runningScan = bullPointScansInFlight.get(storageDate);
  if (runningScan) {
    const snapshot = await runningScan;
    return requestedDate && storageDate !== currentTradingDate ? withCurrentBullPointPrices(snapshot) : snapshot;
  }
  const scan = buildBullPointSnapshot(storageDate);
  bullPointScansInFlight.set(storageDate, scan);
  try {
    const snapshot = await scan;
    return requestedDate && storageDate !== currentTradingDate ? withCurrentBullPointPrices(snapshot) : snapshot;
  } finally {
    bullPointScansInFlight.delete(storageDate);
  }
}

async function buildBullPointSnapshot(storageDate: string): Promise<BullPointSnapshot> {
  const queryDays = recentWeekdays(70, new Date(`${storageDate.slice(0, 4)}-${storageDate.slice(4, 6)}-${storageDate.slice(6)}T12:00:00`));
  await prepareStockDailyData(queryDays);
  const dailyByCode = new Map<string, PullbackDailyRow[]>();
  const availableDays = new Set<string>();
  const excludedByBoard = new Set<string>();

  for (const [index, tradeDate] of queryDays.entries()) {
    if (stockDailyDataSource === 'tushare' && index > 0 && index % 45 === 0) await wait(61_000);
    const rows = await callDailyMarket('daily', { trade_date: tradeDate }, 'ts_code,trade_date,open,high,low,close,pre_close,pct_chg,vol');
    if (rows.length > 0) availableDays.add(tradeDate);
    for (const row of rows) {
      const tsCode = String(row.ts_code);
      const code = tsCode.split('.')[0];
      if (tsCode.endsWith('.BJ') || code.startsWith('30') || code.startsWith('688') || code.startsWith('689')) {
        excludedByBoard.add(tsCode);
        continue;
      }
      const values = [row.open, row.high, row.low, row.close, row.pre_close, row.vol].map(Number);
      if (values.some((value) => !Number.isFinite(value))) continue;
      const [open, high, low, close, previousClose, volume] = values;
      const series = dailyByCode.get(tsCode) ?? [];
      series.push({
        tsCode,
        tradeDate: String(row.trade_date),
        open,
        high,
        low,
        close,
        previousClose,
        volume,
        change: Number(row.pct_chg),
      });
      dailyByCode.set(tsCode, series);
    }
  }

  const tradingDays = [...availableDays].sort();
  if (tradingDays.length < 45) throw new Error('当前日线数据源返回的有效日线不足 45 条，无法计算多空趋势多点');
  const lastTradingDate = tradingDays.at(-1)!;
  const candidates: BullPointCandidate[] = [];
  let scannedCount = 0;

  for (const [tsCode, rows] of dailyByCode) {
    rows.sort((left, right) => left.tradeDate.localeCompare(right.tradeDate));
    if (rows.length < 45) continue;
    const lastIndex = rows.length - 1;
    const last = rows[lastIndex];
    if (last.tradeDate !== lastTradingDate) continue;
    scannedCount += 1;

    const var1 = rows.map((row, index) => {
      if (index < 20) return Number.NaN;
      const window = rows.slice(index - 20, index + 1);
      const highest = Math.max(...window.map((item) => item.high));
      const lowest = Math.min(...window.map((item) => item.low));
      const range = highest - lowest;
      return range <= 0 ? Number.NaN : 100 - (90 * (highest - row.close)) / range;
    });
    const rawSix = rows.map((row, index) => {
      if (index < 5) return Number.NaN;
      const window = rows.slice(index - 5, index + 1);
      const highest = Math.max(...window.map((item) => item.high));
      const lowest = Math.min(...window.map((item) => item.low));
      const range = highest - lowest;
      return range <= 0 ? Number.NaN : (100 * (highest - row.close)) / range;
    });
    const var3 = simpleMovingAverage(rawSix, 34).map((value) => 100 - value);
    const trendLine = simpleMovingAverage(var3, 6);
    const values = [var1[lastIndex], trendLine[lastIndex], var1[lastIndex - 1], trendLine[lastIndex - 1]];
    if (!values.every(Number.isFinite)) continue;
    const crossedUp = var1[lastIndex] > trendLine[lastIndex]
      && var1[lastIndex - 1] <= trendLine[lastIndex - 1];
    if (!crossedUp) continue;

    candidates.push({
      tsCode,
      code: tsCode.split('.')[0],
      close: round(last.close),
      change: round(last.change, 2),
      var1: round(var1[lastIndex], 2),
      trendLine: round(trendLine[lastIndex], 2),
      previousVar1: round(var1[lastIndex - 1], 2),
      previousTrendLine: round(trendLine[lastIndex - 1], 2),
      crossSpread: round(var1[lastIndex] - trendLine[lastIndex], 2),
      signal: '多点',
    });
  }

  candidates.sort((left, right) => right.crossSpread - left.crossSpread || right.change - left.change);
  const names = await fetchTencentNames(candidates.map((item) => item.tsCode));
  const namedCandidates = candidates.filter((item) => {
    const name = names.get(item.code);
    return Boolean(name) && !name.toUpperCase().includes('ST');
  });
  const signals: BullPointSignal[] = namedCandidates.map(({ tsCode: _tsCode, ...item }) => ({
    ...item,
    name: names.get(item.code)!,
  }));
  const snapshot: BullPointSnapshot = {
    signals,
    storageDate: lastTradingDate,
    provider: stockDailyProviderLabel(),
    fetchedAt: new Date().toISOString(),
    lastTradingDate,
    cached: false,
    scannedCount,
    excludedCount: excludedByBoard.size + candidates.length - namedCandidates.length,
  };
  writeBullPointSnapshot(snapshot);
  await flushMysqlWrites();
  return snapshot;
}
