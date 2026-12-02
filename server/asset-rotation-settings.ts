export const dailyAssetStrategies = ['asset-rotation-daily-top1', 'asset-rotation-daily'] as const;
export type DailyAssetStrategy = typeof dailyAssetStrategies[number];
export type AssetStrategy = 'asset-rotation' | 'asset-rotation-top1' | DailyAssetStrategy;

export const dailyAssetSettings = {
  'asset-rotation-daily-top1': { source: 'asset-rotation-top1', holdRankLimit: 1, label: '全球大类资产 ETF 日度轮动（只持第 1 名）' },
  'asset-rotation-daily': { source: 'asset-rotation', holdRankLimit: 2, label: '全球大类资产 ETF 日度轮动（保持前 2 名）' },
} as const;

export function isDailyAssetStrategy(strategy: string): strategy is DailyAssetStrategy {
  return dailyAssetStrategies.some(item => item === strategy);
}

export function dailyAssetEnvironment(strategy: DailyAssetStrategy) {
  const settings = dailyAssetSettings[strategy];
  return {
    ASSET_ROTATION_DIRECTORY: strategy,
    ASSET_ROTATION_STRATEGY: strategy,
    ASSET_ROTATION_HOLD_RANK_LIMIT: String(settings.holdRankLimit),
    ASSET_ROTATION_FREQUENCY: 'daily',
    ASSET_ROTATION_BACKTEST_VERSION: `${strategy}-return20-ma28-daily-v1`,
    ASSET_ROTATION_COMBINATIONS_VERSION: `${strategy}-combinations-rolling-net-v1`,
    ASSET_ROTATION_LABEL: settings.label,
  };
}
