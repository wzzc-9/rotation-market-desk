import { timingHistory } from './timing.js';
import Fastify from 'fastify';
import type { HistoryGroup } from '../shared/combination-scoring.js';
import { isDailyAssetStrategy } from './asset-rotation-settings.js';
import { registerDailyAssetRoutes } from './daily-asset-routes.js';
import { getAfterCloseSchedulerStatus, startAfterCloseScheduler } from './after-close-scheduler.js';
import { getAdjacentTradingDate, getAssetRotationCombinations, getAssetRotationSnapshot, getAssetRotationTop1Combinations, getAssetRotationTop1Snapshot, getBullPointSnapshot, getDualEtfSnapshot, getIndustryMa20Combinations, getIndustryMa20Snapshot, getKdjTurningPointSnapshot, getMacdConfluenceSnapshot, getMacdKdjSnapshot, getMacdPullbackSnapshot, getMa5ResonanceSnapshot, getMarketHistory, getRotationCombinations, getRotationSnapshot, getVolumeSnapshot, listBullPointSnapshotDates, listKdjTurningPointSnapshotDates, listMacdKdjSnapshotDates, listMacdPullbackSnapshotDates, listMa5ResonanceSnapshotDates, listMacdSnapshotDates, listVolumeSnapshotDates, recalculateAssetCombinationPool, recalculateAssetRotationPool, recalculateAssetRotationTop1CombinationPool, recalculateAssetRotationTop1Pool, recalculateIndustryMa20CombinationPool, recalculateIndustryMa20Pool, recalculateRotationCombinationPool, recalculateRotationPool, replaceAssetRotationPool, replaceAssetRotationTop1Pool, replaceIndustryMa20Pool, replaceRotationPool, searchEtfs, updateAssetCombinationPool, updateAssetRotationPool, updateAssetRotationTop1CombinationPool, updateAssetRotationTop1Pool, updateDualEtfPool, updateIndustryMa20CombinationPool, updateIndustryMa20Pool, updateRotationCombinationPool, updateRotationPool, type AssetRotationCombinationDirection, type AssetRotationCombinationSort, type HistoryPeriod } from './market-service.js';
import { closeMysqlStore, deleteMysqlSavedRotationPool, initializeMysqlStore, listMysqlSavedRotationPools, mysqlStoreStats, saveMysqlRotationPool, type MysqlSavedPoolStrategy } from './mysql-store.js';

const app = Fastify({ logger: true });
registerDailyAssetRoutes(app);

app.get<{ Querystring: { refresh?: string } }>('/api/strategy/growth-dividend', async (request, reply) => {
  reply.header('Cache-Control', 'no-store');
  try {
    return await timingHistory(request.query.refresh === '1');
  } catch (error) {
    request.log.error(error);
    return reply.code(502).send({ message: '指数历史读取失败' });
  }
});
type CombinationQuery = {
  historyGroup?: HistoryGroup;
  sort?: AssetRotationCombinationSort;
  direction?: AssetRotationCombinationDirection;
  page?: string;
  pageSize?: string;
  size?: string;
  tenYearDrawdown?: string;
  fiveYearDrawdown?: string;
  currentYearDrawdown?: string;
  codes?: string;
};
const combinationFilters = (query: CombinationQuery) => ({
  historyGroup: query.historyGroup,
  size: Number(query.size),
  tenYearDrawdown: Number(query.tenYearDrawdown),
  fiveYearDrawdown: Number(query.fiveYearDrawdown),
  currentYearDrawdown: Number(query.currentYearDrawdown),
  codes: String(query.codes ?? '').split(',').map((code) => code.trim()).filter(Boolean),
});
const savedPoolStrategy = (strategy: string): MysqlSavedPoolStrategy => {
  if (isDailyAssetStrategy(strategy)) return strategy;
  if (strategy === 'rotation' || strategy === 'asset-rotation' || strategy === 'asset-rotation-top1' || strategy === 'industry-ma20') return strategy;
  throw new Error('该策略不支持保存轮动标的池');
};
const allowedCorsOrigins = new Set([
  'https://wzzc-9.github.io',
  'http://127.0.0.1:4173',
  'http://127.0.0.1:4174',
  'http://localhost:4173',
  ...String(process.env.CORS_ORIGINS ?? '').split(',').map((origin) => origin.trim()).filter(Boolean),
]);

app.addHook('onRequest', async (request, reply) => {
  const origin = request.headers.origin;
  if (origin && allowedCorsOrigins.has(origin)) {
    reply.header('Access-Control-Allow-Origin', origin);
    reply.header('Access-Control-Allow-Methods', 'GET, HEAD, POST, PUT, DELETE, OPTIONS');
    reply.header('Access-Control-Allow-Headers', 'Content-Type');
    reply.header('Vary', 'Origin');
  }
  if (request.method === 'OPTIONS') return reply.code(204).send();
});

app.get('/', async () => ({ status: 'ok', service: 'rotation-market-desk-api' }));

app.get('/api/health', async () => ({ status: 'ok', time: new Date().toISOString(), database: await mysqlStoreStats() }));

app.get('/api/automation/after-close', async (_request, reply) => {
  reply.header('Cache-Control', 'no-store');
  return getAfterCloseSchedulerStatus();
});

app.get<{ Querystring: { refresh?: string } }>('/api/strategy/rotation', async (request, reply) => {
  try {
    const snapshot = await getRotationSnapshot(request.query.refresh === '1');
    reply.header('Cache-Control', 'no-store');
    return snapshot;
  } catch (error) {
    request.log.error(error);
    return reply.code(502).send({
      error: 'UPSTREAM_MARKET_DATA_ERROR',
      message: error instanceof Error ? error.message : '行情服务暂时不可用',
    });
  }
});

app.get<{ Querystring: CombinationQuery }>('/api/strategy/rotation/combinations', async (request, reply) => {
  try {
    const sort = ['score', 'ten-year', 'five-year', 'current-year'].includes(request.query.sort ?? '') ? request.query.sort! : 'score';
    const direction = request.query.direction === 'asc' ? 'asc' : 'desc';
    const result = await getRotationCombinations(sort, direction, Number(request.query.page ?? 1), Number(request.query.pageSize ?? 25), combinationFilters(request.query));
    reply.header('Cache-Control', 'no-store');
    return result;
  } catch (error) {
    request.log.error(error);
    return reply.code(500).send({ error: 'ROTATION_COMBINATIONS_ERROR', message: error instanceof Error ? error.message : '策略 1 全组合回测数据读取失败' });
  }
});

app.post<{ Body: { code?: string } }>('/api/strategy/rotation/combinations/symbols', async (request, reply) => {
  try {
    const draft = await updateRotationCombinationPool('add', request.body?.code ?? '');
    reply.header('Cache-Control', 'no-store');
    return draft;
  } catch (error) {
    request.log.error(error);
    const message = error instanceof Error ? error.message : 'ETF 加入组合池失败';
    return reply.code(message.includes('正在更新') ? 409 : 400).send({ error: 'ROTATION_COMBINATION_POOL_UPDATE_ERROR', message });
  }
});

app.delete<{ Params: { code: string } }>('/api/strategy/rotation/combinations/symbols/:code', async (request, reply) => {
  try {
    const draft = await updateRotationCombinationPool('remove', request.params.code);
    reply.header('Cache-Control', 'no-store');
    return draft;
  } catch (error) {
    request.log.error(error);
    const message = error instanceof Error ? error.message : 'ETF 移出组合池失败';
    return reply.code(message.includes('正在更新') ? 409 : 400).send({ error: 'ROTATION_COMBINATION_POOL_UPDATE_ERROR', message });
  }
});

app.post<{ Querystring: CombinationQuery }>('/api/strategy/rotation/combinations/recalculate', async (request, reply) => {
  try {
    await recalculateRotationCombinationPool();
    const sort = ['score', 'ten-year', 'five-year', 'current-year'].includes(request.query.sort ?? '') ? request.query.sort! : 'score';
    const direction = request.query.direction === 'asc' ? 'asc' : 'desc';
    const result = await getRotationCombinations(sort, direction, 1, Number(request.query.pageSize ?? 25), combinationFilters(request.query));
    reply.header('Cache-Control', 'no-store');
    return result;
  } catch (error) {
    request.log.error(error);
    const message = error instanceof Error ? error.message : '策略 1 全组合收益排名重新计算失败';
    return reply.code(message.includes('正在更新') ? 409 : 400).send({ error: 'ROTATION_COMBINATION_RECALCULATE_ERROR', message });
  }
});

app.get<{ Querystring: { refresh?: string } }>('/api/strategy/asset-rotation', async (request, reply) => {
  try {
    const snapshot = await getAssetRotationSnapshot(request.query.refresh === '1');
    reply.header('Cache-Control', 'no-store');
    return snapshot;
  } catch (error) {
    request.log.error(error);
    return reply.code(502).send({
      error: 'UPSTREAM_MARKET_DATA_ERROR',
      message: error instanceof Error ? error.message : '大类资产轮动行情暂时不可用',
    });
  }
});

app.get<{ Querystring: CombinationQuery }>('/api/strategy/asset-rotation/combinations', async (request, reply) => {
  try {
    const sort = ['score', 'ten-year', 'five-year', 'current-year'].includes(request.query.sort ?? '') ? request.query.sort! : 'score';
    const direction = request.query.direction === 'asc' ? 'asc' : 'desc';
    const result = await getAssetRotationCombinations(sort, direction, Number(request.query.page ?? 1), Number(request.query.pageSize ?? 25), combinationFilters(request.query));
    reply.header('Cache-Control', 'no-store');
    return result;
  } catch (error) {
    request.log.error(error);
    return reply.code(500).send({
      error: 'ASSET_COMBINATIONS_ERROR',
      message: error instanceof Error ? error.message : '策略 2 组合回测数据读取失败',
    });
  }
});

app.get<{ Querystring: { refresh?: string } }>('/api/strategy/asset-rotation-top1', async (request, reply) => {
  try {
    const snapshot = await getAssetRotationTop1Snapshot(request.query.refresh === '1');
    reply.header('Cache-Control', 'no-store');
    return snapshot;
  } catch (error) {
    request.log.error(error);
    return reply.code(502).send({
      error: 'UPSTREAM_MARKET_DATA_ERROR',
      message: error instanceof Error ? error.message : '大类资产只持第 1 名轮动行情暂时不可用',
    });
  }
});

app.post<{ Body: { code?: string } }>('/api/strategy/asset-rotation/combinations/symbols', async (request, reply) => {
  try {
    const draft = await updateAssetCombinationPool('add', request.body?.code ?? '');
    reply.header('Cache-Control', 'no-store');
    return draft;
  } catch (error) {
    request.log.error(error);
    const message = error instanceof Error ? error.message : 'ETF 加入组合池失败';
    return reply.code(message.includes('正在更新') ? 409 : 400).send({ error: 'ASSET_COMBINATION_POOL_UPDATE_ERROR', message });
  }
});

app.delete<{ Params: { code: string } }>('/api/strategy/asset-rotation/combinations/symbols/:code', async (request, reply) => {
  try {
    const draft = await updateAssetCombinationPool('remove', request.params.code);
    reply.header('Cache-Control', 'no-store');
    return draft;
  } catch (error) {
    request.log.error(error);
    const message = error instanceof Error ? error.message : 'ETF 移出组合池失败';
    return reply.code(message.includes('正在更新') ? 409 : 400).send({ error: 'ASSET_COMBINATION_POOL_UPDATE_ERROR', message });
  }
});

app.post<{ Querystring: CombinationQuery }>('/api/strategy/asset-rotation/combinations/recalculate', async (request, reply) => {
  try {
    await recalculateAssetCombinationPool();
    const sort = ['score', 'ten-year', 'five-year', 'current-year'].includes(request.query.sort ?? '') ? request.query.sort! : 'score';
    const direction = request.query.direction === 'asc' ? 'asc' : 'desc';
    const result = await getAssetRotationCombinations(sort, direction, 1, Number(request.query.pageSize ?? 25), combinationFilters(request.query));
    reply.header('Cache-Control', 'no-store');
    return result;
  } catch (error) {
    request.log.error(error);
    const message = error instanceof Error ? error.message : '全组合收益排名重新计算失败';
    return reply.code(message.includes('正在更新') ? 409 : 400).send({ error: 'ASSET_COMBINATION_RECALCULATE_ERROR', message });
  }
});

app.get<{ Querystring: CombinationQuery }>('/api/strategy/asset-rotation-top1/combinations', async (request, reply) => {
  try {
    const sort = ['score', 'ten-year', 'five-year', 'current-year'].includes(request.query.sort ?? '') ? request.query.sort! : 'score';
    const direction = request.query.direction === 'asc' ? 'asc' : 'desc';
    const result = await getAssetRotationTop1Combinations(sort, direction, Number(request.query.page ?? 1), Number(request.query.pageSize ?? 25), combinationFilters(request.query));
    reply.header('Cache-Control', 'no-store');
    return result;
  } catch (error) {
    request.log.error(error);
    return reply.code(500).send({
      error: 'ASSET_TOP1_COMBINATIONS_ERROR',
      message: error instanceof Error ? error.message : '只持第 1 名策略组合回测数据读取失败',
    });
  }
});

app.post<{ Body: { code?: string } }>('/api/strategy/asset-rotation-top1/combinations/symbols', async (request, reply) => {
  try {
    const draft = await updateAssetRotationTop1CombinationPool('add', request.body?.code ?? '');
    reply.header('Cache-Control', 'no-store');
    return draft;
  } catch (error) {
    request.log.error(error);
    const message = error instanceof Error ? error.message : 'ETF 加入组合池失败';
    return reply.code(message.includes('正在更新') ? 409 : 400).send({ error: 'ASSET_TOP1_COMBINATION_POOL_UPDATE_ERROR', message });
  }
});

app.delete<{ Params: { code: string } }>('/api/strategy/asset-rotation-top1/combinations/symbols/:code', async (request, reply) => {
  try {
    const draft = await updateAssetRotationTop1CombinationPool('remove', request.params.code);
    reply.header('Cache-Control', 'no-store');
    return draft;
  } catch (error) {
    request.log.error(error);
    const message = error instanceof Error ? error.message : 'ETF 移出组合池失败';
    return reply.code(message.includes('正在更新') ? 409 : 400).send({ error: 'ASSET_TOP1_COMBINATION_POOL_UPDATE_ERROR', message });
  }
});

app.post<{ Querystring: CombinationQuery }>('/api/strategy/asset-rotation-top1/combinations/recalculate', async (request, reply) => {
  try {
    await recalculateAssetRotationTop1CombinationPool();
    const sort = ['score', 'ten-year', 'five-year', 'current-year'].includes(request.query.sort ?? '') ? request.query.sort! : 'score';
    const direction = request.query.direction === 'asc' ? 'asc' : 'desc';
    const result = await getAssetRotationTop1Combinations(sort, direction, 1, Number(request.query.pageSize ?? 25), combinationFilters(request.query));
    reply.header('Cache-Control', 'no-store');
    return result;
  } catch (error) {
    request.log.error(error);
    const message = error instanceof Error ? error.message : '只持第 1 名策略组合排名重新计算失败';
    return reply.code(message.includes('正在更新') ? 409 : 400).send({ error: 'ASSET_TOP1_COMBINATION_RECALCULATE_ERROR', message });
  }
});

app.get<{ Querystring: { refresh?: string } }>('/api/strategy/industry-ma20', async (request, reply) => {
  try {
    const snapshot = await getIndustryMa20Snapshot(request.query.refresh === '1');
    reply.header('Cache-Control', 'no-store');
    return snapshot;
  } catch (error) {
    request.log.error(error);
    return reply.code(502).send({ error: 'INDUSTRY_MA20_DATA_ERROR', message: error instanceof Error ? error.message : '行业 ETF 20 日均线行情暂时不可用' });
  }
});

app.get<{ Querystring: CombinationQuery }>('/api/strategy/industry-ma20/combinations', async (request, reply) => {
  try {
    const sort = ['score', 'ten-year', 'five-year', 'current-year'].includes(request.query.sort ?? '') ? request.query.sort! : 'score';
    const direction = request.query.direction === 'asc' ? 'asc' : 'desc';
    const result = await getIndustryMa20Combinations(sort, direction, Number(request.query.page ?? 1), Number(request.query.pageSize ?? 25), combinationFilters(request.query));
    reply.header('Cache-Control', 'no-store');
    return result;
  } catch (error) {
    request.log.error(error);
    return reply.code(500).send({ error: 'INDUSTRY_MA20_COMBINATIONS_ERROR', message: error instanceof Error ? error.message : '行业 ETF 组合排名读取失败' });
  }
});

app.post<{ Body: { code?: string } }>('/api/strategy/industry-ma20/combinations/symbols', async (request, reply) => {
  try {
    const draft = await updateIndustryMa20CombinationPool('add', request.body?.code ?? '');
    reply.header('Cache-Control', 'no-store');
    return draft;
  } catch (error) {
    request.log.error(error);
    const message = error instanceof Error ? error.message : 'ETF 加入组合池失败';
    return reply.code(message.includes('正在更新') ? 409 : 400).send({ error: 'INDUSTRY_MA20_COMBINATION_UPDATE_ERROR', message });
  }
});

app.delete<{ Params: { code: string } }>('/api/strategy/industry-ma20/combinations/symbols/:code', async (request, reply) => {
  try {
    const draft = await updateIndustryMa20CombinationPool('remove', request.params.code);
    reply.header('Cache-Control', 'no-store');
    return draft;
  } catch (error) {
    request.log.error(error);
    const message = error instanceof Error ? error.message : 'ETF 移出组合池失败';
    return reply.code(message.includes('正在更新') ? 409 : 400).send({ error: 'INDUSTRY_MA20_COMBINATION_UPDATE_ERROR', message });
  }
});

app.post<{ Querystring: CombinationQuery }>('/api/strategy/industry-ma20/combinations/recalculate', async (request, reply) => {
  try {
    await recalculateIndustryMa20CombinationPool();
    const sort = ['score', 'ten-year', 'five-year', 'current-year'].includes(request.query.sort ?? '') ? request.query.sort! : 'score';
    const direction = request.query.direction === 'asc' ? 'asc' : 'desc';
    const result = await getIndustryMa20Combinations(sort, direction, 1, Number(request.query.pageSize ?? 25), combinationFilters(request.query));
    reply.header('Cache-Control', 'no-store');
    return result;
  } catch (error) {
    request.log.error(error);
    const message = error instanceof Error ? error.message : '行业 ETF 组合排名重新计算失败';
    return reply.code(message.includes('正在更新') ? 409 : 400).send({ error: 'INDUSTRY_MA20_COMBINATION_RECALCULATE_ERROR', message });
  }
});

app.get<{ Querystring: { refresh?: string } }>('/api/strategy/dual-etf', async (request, reply) => {
  try {
    const snapshot = await getDualEtfSnapshot(request.query.refresh === '1');
    reply.header('Cache-Control', 'no-store');
    return snapshot;
  } catch (error) {
    request.log.error(error);
    return reply.code(502).send({
      error: 'UPSTREAM_MARKET_DATA_ERROR',
      message: error instanceof Error ? error.message : '双 ETF 动量轮动行情暂时不可用',
    });
  }
});

app.get<{ Querystring: { q?: string } }>('/api/etfs/search', async (request, reply) => {
  try {
    const results = await searchEtfs(request.query.q ?? '');
    reply.header('Cache-Control', 'no-store');
    return { results };
  } catch (error) {
    request.log.error(error);
    return reply.code(502).send({ error: 'ETF_SEARCH_ERROR', message: error instanceof Error ? error.message : 'ETF 搜索暂时不可用' });
  }
});

app.get<{ Params: { strategy: string } }>('/api/strategy/:strategy/saved-pools', async (request, reply) => {
  try {
    const pools = await listMysqlSavedRotationPools(savedPoolStrategy(request.params.strategy));
    reply.header('Cache-Control', 'no-store');
    return { pools };
  } catch (error) {
    request.log.error(error);
    return reply.code(400).send({ error: 'SAVED_POOL_LIST_ERROR', message: error instanceof Error ? error.message : '已保存标的池读取失败' });
  }
});

app.post<{ Params: { strategy: string }; Body: { name?: string; codes?: string[] } }>('/api/strategy/:strategy/saved-pools', async (request, reply) => {
  try {
    const savedPool = await saveMysqlRotationPool(
      savedPoolStrategy(request.params.strategy),
      String(request.body?.name ?? ''),
      Array.isArray(request.body?.codes) ? request.body.codes : [],
    );
    reply.header('Cache-Control', 'no-store');
    return { savedPool };
  } catch (error) {
    request.log.error(error);
    return reply.code(400).send({ error: 'SAVED_POOL_SAVE_ERROR', message: error instanceof Error ? error.message : '标的池保存失败' });
  }
});

app.delete<{ Params: { strategy: string; id: string } }>('/api/strategy/:strategy/saved-pools/:id', async (request, reply) => {
  try {
    await deleteMysqlSavedRotationPool(savedPoolStrategy(request.params.strategy), Number(request.params.id));
    reply.header('Cache-Control', 'no-store');
    return { success: true };
  } catch (error) {
    request.log.error(error);
    return reply.code(400).send({ error: 'SAVED_POOL_DELETE_ERROR', message: error instanceof Error ? error.message : '已保存标的池删除失败' });
  }
});

app.post<{ Body: { code?: string } }>('/api/strategy/rotation/symbols', async (request, reply) => {
  try {
    const draft = await updateRotationPool('add', request.body?.code ?? '');
    reply.header('Cache-Control', 'no-store');
    return draft;
  } catch (error) {
    request.log.error(error);
    const message = error instanceof Error ? error.message : 'ETF 加入失败';
    return reply.code(message.includes('正在更新') ? 409 : 400).send({ error: 'ROTATION_POOL_UPDATE_ERROR', message });
  }
});

app.delete<{ Params: { code: string } }>('/api/strategy/rotation/symbols/:code', async (request, reply) => {
  try {
    const draft = await updateRotationPool('remove', request.params.code);
    reply.header('Cache-Control', 'no-store');
    return draft;
  } catch (error) {
    request.log.error(error);
    const message = error instanceof Error ? error.message : 'ETF 移除失败';
    return reply.code(message.includes('正在更新') ? 409 : 400).send({ error: 'ROTATION_POOL_UPDATE_ERROR', message });
  }
});

app.put<{ Body: { codes?: string[] } }>('/api/strategy/rotation/symbols', async (request, reply) => {
  try {
    const draft = await replaceRotationPool(Array.isArray(request.body?.codes) ? request.body.codes : []);
    reply.header('Cache-Control', 'no-store');
    return draft;
  } catch (error) {
    request.log.error(error);
    const message = error instanceof Error ? error.message : '轮动标的池替换失败';
    return reply.code(message.includes('正在更新') ? 409 : 400).send({ error: 'ROTATION_POOL_REPLACE_ERROR', message });
  }
});

app.post('/api/strategy/rotation/recalculate', async (request, reply) => {
  try {
    const snapshot = await recalculateRotationPool();
    reply.header('Cache-Control', 'no-store');
    return snapshot;
  } catch (error) {
    request.log.error(error);
    const message = error instanceof Error ? error.message : '策略 1 重新计算失败';
    return reply.code(message.includes('正在更新') ? 409 : 400).send({ error: 'ROTATION_POOL_RECALCULATE_ERROR', message });
  }
});

app.post<{ Body: { code?: string } }>('/api/strategy/asset-rotation/symbols', async (request, reply) => {
  try {
    const snapshot = await updateAssetRotationPool('add', request.body?.code ?? '');
    reply.header('Cache-Control', 'no-store');
    return snapshot;
  } catch (error) {
    request.log.error(error);
    const message = error instanceof Error ? error.message : 'ETF 加入失败';
    return reply.code(message.includes('正在更新') ? 409 : 400).send({ error: 'ASSET_POOL_UPDATE_ERROR', message });
  }
});

app.delete<{ Params: { code: string } }>('/api/strategy/asset-rotation/symbols/:code', async (request, reply) => {
  try {
    const snapshot = await updateAssetRotationPool('remove', request.params.code);
    reply.header('Cache-Control', 'no-store');
    return snapshot;
  } catch (error) {
    request.log.error(error);
    const message = error instanceof Error ? error.message : 'ETF 移除失败';
    return reply.code(message.includes('正在更新') ? 409 : 400).send({ error: 'ASSET_POOL_UPDATE_ERROR', message });
  }
});

app.put<{ Body: { codes?: string[] } }>('/api/strategy/asset-rotation/symbols', async (request, reply) => {
  try {
    const draft = await replaceAssetRotationPool(Array.isArray(request.body?.codes) ? request.body.codes : []);
    reply.header('Cache-Control', 'no-store');
    return draft;
  } catch (error) {
    request.log.error(error);
    const message = error instanceof Error ? error.message : '轮动标的池替换失败';
    return reply.code(message.includes('正在更新') ? 409 : 400).send({ error: 'ASSET_POOL_REPLACE_ERROR', message });
  }
});

app.post('/api/strategy/asset-rotation/recalculate', async (request, reply) => {
  try {
    const snapshot = await recalculateAssetRotationPool();
    reply.header('Cache-Control', 'no-store');
    return snapshot;
  } catch (error) {
    request.log.error(error);
    const message = error instanceof Error ? error.message : '策略 2 重新计算失败';
    return reply.code(message.includes('正在更新') ? 409 : 400).send({ error: 'ASSET_POOL_RECALCULATE_ERROR', message });
  }
});

app.post<{ Body: { code?: string } }>('/api/strategy/asset-rotation-top1/symbols', async (request, reply) => {
  try {
    const snapshot = await updateAssetRotationTop1Pool('add', request.body?.code ?? '');
    reply.header('Cache-Control', 'no-store');
    return snapshot;
  } catch (error) {
    request.log.error(error);
    const message = error instanceof Error ? error.message : 'ETF 加入失败';
    return reply.code(message.includes('正在更新') ? 409 : 400).send({ error: 'ASSET_TOP1_POOL_UPDATE_ERROR', message });
  }
});

app.delete<{ Params: { code: string } }>('/api/strategy/asset-rotation-top1/symbols/:code', async (request, reply) => {
  try {
    const snapshot = await updateAssetRotationTop1Pool('remove', request.params.code);
    reply.header('Cache-Control', 'no-store');
    return snapshot;
  } catch (error) {
    request.log.error(error);
    const message = error instanceof Error ? error.message : 'ETF 移除失败';
    return reply.code(message.includes('正在更新') ? 409 : 400).send({ error: 'ASSET_TOP1_POOL_UPDATE_ERROR', message });
  }
});

app.put<{ Body: { codes?: string[] } }>('/api/strategy/asset-rotation-top1/symbols', async (request, reply) => {
  try {
    const draft = await replaceAssetRotationTop1Pool(Array.isArray(request.body?.codes) ? request.body.codes : []);
    reply.header('Cache-Control', 'no-store');
    return draft;
  } catch (error) {
    request.log.error(error);
    const message = error instanceof Error ? error.message : '轮动标的池替换失败';
    return reply.code(message.includes('正在更新') ? 409 : 400).send({ error: 'ASSET_TOP1_POOL_REPLACE_ERROR', message });
  }
});

app.post('/api/strategy/asset-rotation-top1/recalculate', async (request, reply) => {
  try {
    const snapshot = await recalculateAssetRotationTop1Pool();
    reply.header('Cache-Control', 'no-store');
    return snapshot;
  } catch (error) {
    request.log.error(error);
    const message = error instanceof Error ? error.message : '只持第 1 名策略重新计算失败';
    return reply.code(message.includes('正在更新') ? 409 : 400).send({ error: 'ASSET_TOP1_POOL_RECALCULATE_ERROR', message });
  }
});

app.post<{ Body: { code?: string } }>('/api/strategy/industry-ma20/symbols', async (request, reply) => {
  try {
    const draft = await updateIndustryMa20Pool('add', request.body?.code ?? '');
    reply.header('Cache-Control', 'no-store');
    return draft;
  } catch (error) {
    request.log.error(error);
    const message = error instanceof Error ? error.message : 'ETF 加入失败';
    return reply.code(message.includes('正在更新') ? 409 : 400).send({ error: 'INDUSTRY_MA20_POOL_UPDATE_ERROR', message });
  }
});

app.delete<{ Params: { code: string } }>('/api/strategy/industry-ma20/symbols/:code', async (request, reply) => {
  try {
    const draft = await updateIndustryMa20Pool('remove', request.params.code);
    reply.header('Cache-Control', 'no-store');
    return draft;
  } catch (error) {
    request.log.error(error);
    const message = error instanceof Error ? error.message : 'ETF 移除失败';
    return reply.code(message.includes('正在更新') ? 409 : 400).send({ error: 'INDUSTRY_MA20_POOL_UPDATE_ERROR', message });
  }
});

app.put<{ Body: { codes?: string[] } }>('/api/strategy/industry-ma20/symbols', async (request, reply) => {
  try {
    const draft = await replaceIndustryMa20Pool(Array.isArray(request.body?.codes) ? request.body.codes : []);
    reply.header('Cache-Control', 'no-store');
    return draft;
  } catch (error) {
    request.log.error(error);
    const message = error instanceof Error ? error.message : '轮动标的池替换失败';
    return reply.code(message.includes('正在更新') ? 409 : 400).send({ error: 'INDUSTRY_MA20_POOL_REPLACE_ERROR', message });
  }
});

app.post('/api/strategy/industry-ma20/recalculate', async (request, reply) => {
  try {
    const snapshot = await recalculateIndustryMa20Pool();
    reply.header('Cache-Control', 'no-store');
    return snapshot;
  } catch (error) {
    request.log.error(error);
    const message = error instanceof Error ? error.message : '行业 ETF 20 日均线重新计算失败';
    return reply.code(message.includes('正在更新') ? 409 : 400).send({ error: 'INDUSTRY_MA20_POOL_RECALCULATE_ERROR', message });
  }
});

app.post<{ Body: { code?: string } }>('/api/strategy/dual-etf/symbols', async (request, reply) => {
  try {
    const snapshot = await updateDualEtfPool('add', request.body?.code ?? '');
    reply.header('Cache-Control', 'no-store');
    return snapshot;
  } catch (error) {
    request.log.error(error);
    const message = error instanceof Error ? error.message : 'ETF 加入失败';
    return reply.code(message.includes('正在更新') ? 409 : 400).send({ error: 'DUAL_ETF_POOL_UPDATE_ERROR', message });
  }
});

app.delete<{ Params: { code: string } }>('/api/strategy/dual-etf/symbols/:code', async (request, reply) => {
  try {
    const snapshot = await updateDualEtfPool('remove', request.params.code);
    reply.header('Cache-Control', 'no-store');
    return snapshot;
  } catch (error) {
    request.log.error(error);
    const message = error instanceof Error ? error.message : 'ETF 移除失败';
    return reply.code(message.includes('正在更新') ? 409 : 400).send({ error: 'DUAL_ETF_POOL_UPDATE_ERROR', message });
  }
});

app.get<{ Querystring: { refresh?: string; date?: string } }>('/api/strategy/macd-confluence', async (request, reply) => {
  try {
    const snapshot = await getMacdConfluenceSnapshot(request.query.refresh === '1', request.query.date);
    reply.header('Cache-Control', 'no-store');
    return snapshot;
  } catch (error) {
    request.log.error(error);
    const message = error instanceof Error ? error.message : 'MACD 行情扫描暂时不可用';
    return reply.code(message.startsWith('本地快照不存在') ? 404 : 502).send({
      error: 'UPSTREAM_MARKET_DATA_ERROR',
      message,
    });
  }
});

app.get('/api/strategy/macd-confluence/dates', async (_request, reply) => {
  reply.header('Cache-Control', 'no-store');
  return { dates: listMacdSnapshotDates() };
});

app.get<{ Querystring: { refresh?: string; date?: string } }>('/api/strategy/macd-pullback', async (request, reply) => {
  try {
    const snapshot = await getMacdPullbackSnapshot(request.query.refresh === '1', request.query.date);
    reply.header('Cache-Control', 'no-store');
    return snapshot;
  } catch (error) {
    request.log.error(error);
    const message = error instanceof Error ? error.message : 'MACD 零轴回踩扫描暂时不可用';
    return reply.code(message.startsWith('本地快照不存在') ? 404 : 502).send({
      error: 'UPSTREAM_MARKET_DATA_ERROR',
      message,
    });
  }
});

app.get('/api/strategy/macd-pullback/dates', async (_request, reply) => {
  reply.header('Cache-Control', 'no-store');
  return { dates: listMacdPullbackSnapshotDates() };
});

app.get<{ Querystring: { refresh?: string; date?: string } }>('/api/strategy/macd-kdj', async (request, reply) => {
  try {
    const snapshot = await getMacdKdjSnapshot(request.query.refresh === '1', request.query.date);
    reply.header('Cache-Control', 'no-store');
    return snapshot;
  } catch (error) {
    request.log.error(error);
    const message = error instanceof Error ? error.message : 'MACD + KDJ 共振扫描暂时不可用';
    return reply.code(message.startsWith('本地快照不存在') ? 404 : 502).send({
      error: 'UPSTREAM_MARKET_DATA_ERROR',
      message,
    });
  }
});

app.get('/api/strategy/macd-kdj/dates', async (_request, reply) => {
  reply.header('Cache-Control', 'no-store');
  return { dates: listMacdKdjSnapshotDates() };
});

app.get<{ Querystring: { refresh?: string; date?: string } }>('/api/strategy/kdj-turning-point', async (request, reply) => {
  try {
    const snapshot = await getKdjTurningPointSnapshot(request.query.refresh === '1', request.query.date);
    reply.header('Cache-Control', 'no-store');
    return snapshot;
  } catch (error) {
    request.log.error(error);
    const message = error instanceof Error ? error.message : 'KDJ 低位拐点扫描暂时不可用';
    return reply.code(message.startsWith('本地快照不存在') ? 404 : 502).send({
      error: 'UPSTREAM_MARKET_DATA_ERROR',
      message,
    });
  }
});

app.get('/api/strategy/kdj-turning-point/dates', async (_request, reply) => {
  reply.header('Cache-Control', 'no-store');
  return { dates: listKdjTurningPointSnapshotDates() };
});

app.get<{ Querystring: { refresh?: string; date?: string } }>('/api/strategy/volume-signals', async (request, reply) => {
  try {
    const snapshot = await getVolumeSnapshot(request.query.refresh === '1', request.query.date);
    reply.header('Cache-Control', 'no-store');
    return snapshot;
  } catch (error) {
    request.log.error(error);
    return reply.code(502).send({
      error: 'UPSTREAM_MARKET_DATA_ERROR',
      message: error instanceof Error ? error.message : '量能三信号扫描暂时不可用',
    });
  }
});

app.get('/api/strategy/volume-signals/dates', async (_request, reply) => {
  reply.header('Cache-Control', 'no-store');
  return { dates: listVolumeSnapshotDates() };
});

app.get<{ Querystring: { refresh?: string; date?: string } }>('/api/strategy/ma5-resonance', async (request, reply) => {
  try {
    const snapshot = await getMa5ResonanceSnapshot(request.query.refresh === '1', request.query.date);
    reply.header('Cache-Control', 'no-store');
    return snapshot;
  } catch (error) {
    request.log.error(error);
    const message = error instanceof Error ? error.message : '5 日线回踩共振扫描暂时不可用';
    return reply.code(message.startsWith('本地快照不存在') ? 404 : 502).send({
      error: 'UPSTREAM_MARKET_DATA_ERROR',
      message,
    });
  }
});

app.get('/api/strategy/ma5-resonance/dates', async (_request, reply) => {
  reply.header('Cache-Control', 'no-store');
  return { dates: listMa5ResonanceSnapshotDates() };
});

app.get<{ Querystring: { refresh?: string; date?: string } }>('/api/strategy/bull-points', async (request, reply) => {
  try {
    const snapshot = await getBullPointSnapshot(request.query.refresh === '1', request.query.date);
    reply.header('Cache-Control', 'no-store');
    return snapshot;
  } catch (error) {
    request.log.error(error);
    return reply.code(502).send({
      error: 'UPSTREAM_MARKET_DATA_ERROR',
      message: error instanceof Error ? error.message : '多空趋势多点扫描暂时不可用',
    });
  }
});

app.get('/api/strategy/bull-points/dates', async (_request, reply) => {
  reply.header('Cache-Control', 'no-store');
  return { dates: listBullPointSnapshotDates() };
});

app.get<{ Querystring: { date?: string; direction?: string } }>('/api/market/trading-date', async (request, reply) => {
  const { date, direction } = request.query;
  if (!date || (direction !== 'previous' && direction !== 'next')) {
    return reply.code(400).send({ error: 'INVALID_TRADING_DATE_QUERY', message: '请提供 YYYYMMDD 日期和 previous 或 next 方向' });
  }
  try {
    const adjacentDate = await getAdjacentTradingDate(date, direction);
    reply.header('Cache-Control', 'no-store');
    return { date: adjacentDate };
  } catch (error) {
    request.log.error(error);
    return reply.code(502).send({
      error: 'UPSTREAM_MARKET_DATA_ERROR',
      message: error instanceof Error ? error.message : '交易日历服务暂时不可用',
    });
  }
});

app.get<{ Params: { code: string }; Querystring: { period?: HistoryPeriod; refresh?: string } }>('/api/market/:code/history', async (request, reply) => {
  const period = request.query.period ?? 'day';
  if (!['minute', 'day', 'week', 'month'].includes(period)) {
    return reply.code(400).send({ error: 'INVALID_PERIOD', message: '周期必须是 minute、day、week 或 month' });
  }
  try {
    const history = await getMarketHistory(request.params.code, period, request.query.refresh === '1');
    reply.header('Cache-Control', 'no-store');
    return history;
  } catch (error) {
    request.log.error(error);
    return reply.code(502).send({
      error: 'UPSTREAM_MARKET_DATA_ERROR',
      message: error instanceof Error ? error.message : '历史行情服务暂时不可用',
    });
  }
});

const port = Number(process.env.PORT ?? 3001);
const host = process.env.HOST ?? '0.0.0.0';
const databaseEnabled = await initializeMysqlStore();
if (!databaseEnabled) throw new Error('缺少 MySQL 配置，纯数据库模式无法启动');
app.log.info('MySQL persistence enabled');
const afterCloseScheduler = await startAfterCloseScheduler({
  info: (message, details) => app.log.info(details ?? {}, message),
  error: (message, details) => app.log.error(details ?? {}, message),
});
app.addHook('onClose', async () => {
  afterCloseScheduler.stop();
  await closeMysqlStore();
});
await app.listen({ port, host });
