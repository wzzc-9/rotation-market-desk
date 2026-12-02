import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { HistoryGroup } from '../shared/combination-scoring.js';
import { dailyAssetStrategies, type DailyAssetStrategy } from './asset-rotation-settings.js';
import {
  getDailyAssetCombinations, getDailyAssetRotationSnapshot, recalculateDailyAssetCombinations,
  recalculateDailyAssetPool, replaceDailyAssetPool, updateDailyAssetPool,
  type AssetRotationCombinationDirection, type AssetRotationCombinationSort,
} from './market-service.js';

type CombinationQuery = {
  historyGroup?: HistoryGroup;
  sort?: string; direction?: string; page?: string; pageSize?: string; size?: string;
  tenYearDrawdown?: string; fiveYearDrawdown?: string; currentYearDrawdown?: string; codes?: string;
};

function combinations(strategy: DailyAssetStrategy, query: CombinationQuery, firstPage = false) {
  const sort = ['score', 'ten-year', 'five-year', 'current-year'].includes(query.sort ?? '') ? query.sort as AssetRotationCombinationSort : 'score';
  const direction: AssetRotationCombinationDirection = query.direction === 'asc' ? 'asc' : 'desc';
  return getDailyAssetCombinations(strategy, sort, direction, firstPage ? 1 : Number(query.page ?? 1), Number(query.pageSize ?? 25), {
    historyGroup: query.historyGroup,
    size: Number(query.size), tenYearDrawdown: Number(query.tenYearDrawdown),
    fiveYearDrawdown: Number(query.fiveYearDrawdown), currentYearDrawdown: Number(query.currentYearDrawdown),
    codes: String(query.codes ?? '').split(',').map(code => code.trim()).filter(Boolean),
  });
}

async function respond(request: FastifyRequest, reply: FastifyReply, operation: () => Promise<unknown>, failureStatus = 400) {
  try {
    const result = await operation();
    reply.header('Cache-Control', 'no-store');
    return result;
  } catch (error) {
    request.log.error(error);
    const message = error instanceof Error ? error.message : '日度轮动计算失败';
    return reply.code(message.includes('正在更新') ? 409 : failureStatus).send({ error: 'DAILY_ASSET_ROTATION_ERROR', message });
  }
}

export function registerDailyAssetRoutes(app: FastifyInstance) {
  for (const strategy of dailyAssetStrategies) {
    const base = `/api/strategy/${strategy}`;
    app.get<{ Querystring: { refresh?: string } }>(base, (request, reply) =>
      respond(request, reply, () => getDailyAssetRotationSnapshot(strategy, request.query.refresh === '1'), 502));
    app.get<{ Querystring: CombinationQuery }>(`${base}/combinations`, (request, reply) =>
      respond(request, reply, () => combinations(strategy, request.query), 500));
    app.post<{ Body: { code?: string } }>(`${base}/symbols`, (request, reply) =>
      respond(request, reply, () => updateDailyAssetPool(strategy, 'add', request.body?.code ?? '')));
    app.delete<{ Params: { code: string } }>(`${base}/symbols/:code`, (request, reply) =>
      respond(request, reply, () => updateDailyAssetPool(strategy, 'remove', request.params.code)));
    app.put<{ Body: { codes?: string[] } }>(`${base}/symbols`, (request, reply) =>
      respond(request, reply, () => replaceDailyAssetPool(strategy, Array.isArray(request.body?.codes) ? request.body.codes : [])));
    app.post(`${base}/recalculate`, (request, reply) =>
      respond(request, reply, () => recalculateDailyAssetPool(strategy)));
    app.post<{ Body: { code?: string } }>(`${base}/combinations/symbols`, (request, reply) =>
      respond(request, reply, () => updateDailyAssetPool(strategy, 'add', request.body?.code ?? '', true)));
    app.delete<{ Params: { code: string } }>(`${base}/combinations/symbols/:code`, (request, reply) =>
      respond(request, reply, () => updateDailyAssetPool(strategy, 'remove', request.params.code, true)));
    app.post<{ Querystring: CombinationQuery }>(`${base}/combinations/recalculate`, (request, reply) =>
      respond(request, reply, async () => {
        await recalculateDailyAssetCombinations(strategy);
        return combinations(strategy, request.query, true);
      }));
  }
}
