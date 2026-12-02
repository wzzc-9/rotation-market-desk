import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import type { ForwardFold, ForwardPortfolio, RobustCombinationMetrics, RobustScoring } from '../shared/combination-scoring.js';

type Database = Pool | PoolConnection;
type ScoredItem = { id: string; robustness?: RobustCombinationMetrics };
const dateText = (value: string | Date) => value instanceof Date
  ? `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}` : String(value).slice(0, 10);

// 独立扩展表不重写体量较大的旧结果表；旧批次可继续读取，新批次原子切换。
export async function createScoringSchema(database: Database) {
  const tables = [
    `CREATE TABLE IF NOT EXISTS combination_robust_settings (
      run_id BIGINT UNSIGNED NOT NULL COMMENT '组合批次主键',
      model VARCHAR(32) NOT NULL COMMENT '评分模型版本',
      cost_bps DECIMAL(10,4) NOT NULL COMMENT '单边综合交易成本基点',
      stress_multiplier SMALLINT UNSIGNED NOT NULL COMMENT '成本压力倍数',
      lookback_years SMALLINT UNSIGNED NOT NULL COMMENT '滚动评分回看年数',
      minimum_history_years SMALLINT UNSIGNED NOT NULL COMMENT '参与评分最短完整历史年数',
      training_years SMALLINT UNSIGNED NOT NULL COMMENT '向前验证训练年数',
      top_count SMALLINT UNSIGNED NOT NULL COMMENT '向前验证选取组合数上限',
      full_count INT UNSIGNED NOT NULL COMMENT '完整五年历史组数量',
      limited_count INT UNSIGNED NOT NULL COMMENT '三至五年历史组数量',
      observation_count INT UNSIGNED NOT NULL COMMENT '历史不足三年观察组数量',
      PRIMARY KEY(run_id), FOREIGN KEY(run_id) REFERENCES combination_runs(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='组合滚动评分设置与历史分组'`,
    `CREATE TABLE IF NOT EXISTS combination_robust_results (
      result_id BIGINT UNSIGNED NOT NULL COMMENT '组合结果主键',
      history_group VARCHAR(16) NOT NULL COMMENT 'full、limited或observation',
      history_start DATE NOT NULL COMMENT '所有成员均有可用信号的首日',
      history_end DATE NOT NULL COMMENT '评分行情截至日',
      score_start DATE NOT NULL COMMENT '实际评分窗口开始日',
      window_count SMALLINT UNSIGNED NOT NULL COMMENT '完整滚动十二月窗口数量',
      return_median DECIMAL(18,6) NULL COMMENT '扣费滚动十二月收益中位数百分比',
      return_p10 DECIMAL(18,6) NULL COMMENT '扣费滚动十二月收益第10百分位',
      drawdown_p90 DECIMAL(18,6) NULL COMMENT '滚动十二月回撤幅度第90百分位',
      recovery_days INT UNSIGNED NOT NULL COMMENT '最长回撤恢复交易日数含未修复',
      ongoing_days INT UNSIGNED NOT NULL COMMENT '截止日尚未修复回撤交易日数',
      net_return DECIMAL(18,6) NOT NULL COMMENT '实际评分区间扣费累计收益百分比',
      net_annualized DECIMAL(18,6) NOT NULL COMMENT '实际评分区间扣费年化收益百分比',
      stress_return DECIMAL(18,6) NOT NULL COMMENT '两倍成本压力累计收益百分比',
      pct_median DECIMAL(12,6) NULL COMMENT '收益中位数组内百分位分数',
      pct_p10 DECIMAL(12,6) NULL COMMENT '低分位收益组内百分位分数',
      pct_drawdown DECIMAL(12,6) NULL COMMENT '回撤组内反向百分位分数',
      pct_recovery DECIMAL(12,6) NULL COMMENT '回本时间组内反向百分位分数',
      PRIMARY KEY(result_id), KEY idx_robust_group(history_group,result_id),
      FOREIGN KEY(result_id) REFERENCES combination_results(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='组合扣费滚动指标与得分贡献'`,
    `CREATE TABLE IF NOT EXISTS combination_forward_folds (
      run_id BIGINT UNSIGNED NOT NULL COMMENT '组合批次主键',
      test_year SMALLINT UNSIGNED NOT NULL COMMENT '向前观察年份',
      training_start DATE NOT NULL COMMENT '五年训练区间开始',
      training_end DATE NOT NULL COMMENT '选取组合时可用数据截止日',
      test_start DATE NOT NULL COMMENT '随后观察区间开始',
      test_end DATE NOT NULL COMMENT '随后观察区间结束',
      is_partial TINYINT UNSIGNED NOT NULL COMMENT '当年尚未结束的区间标志',
      PRIMARY KEY(run_id,test_year), FOREIGN KEY(run_id) REFERENCES combination_runs(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='组合逐年前向验证区间'`,
    `CREATE TABLE IF NOT EXISTS combination_forward_portfolios (
      run_id BIGINT UNSIGNED NOT NULL COMMENT '组合批次主键',
      test_year SMALLINT UNSIGNED NOT NULL COMMENT '向前观察年份',
      kind VARCHAR(16) NOT NULL COMMENT 'new、matchedNew或legacy参照',
      candidate_count INT UNSIGNED NOT NULL COMMENT '当时满足历史要求的候选数量',
      selected_count SMALLINT UNSIGNED NOT NULL COMMENT '等权观察的组合数量',
      net_return DECIMAL(18,6) NOT NULL COMMENT '独立建平仓扣费后收益百分比',
      max_drawdown DECIMAL(18,6) NOT NULL COMMENT '等权组合净值最大回撤百分比',
      stress_return DECIMAL(18,6) NOT NULL COMMENT '两倍成本后收益百分比',
      PRIMARY KEY(run_id,test_year,kind), FOREIGN KEY(run_id) REFERENCES combination_runs(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='新评分与旧权重参照的前向结果'`,
    `CREATE TABLE IF NOT EXISTS combination_forward_selections (
      run_id BIGINT UNSIGNED NOT NULL COMMENT '组合批次主键',
      test_year SMALLINT UNSIGNED NOT NULL COMMENT '向前观察年份',
      kind VARCHAR(16) NOT NULL COMMENT 'new、matchedNew或legacy参照',
      selection_rank SMALLINT UNSIGNED NOT NULL COMMENT '训练结束时组内排名',
      combination_key VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT '当时选取的ETF组合代码',
      training_score DECIMAL(18,6) NOT NULL COMMENT '仅根据训练数据计算的得分',
      net_return DECIMAL(18,6) NOT NULL COMMENT '随后区间扣费收益百分比',
      max_drawdown DECIMAL(18,6) NOT NULL COMMENT '随后区间最大回撤百分比',
      stress_return DECIMAL(18,6) NOT NULL COMMENT '随后区间两倍成本收益百分比',
      PRIMARY KEY(run_id,test_year,kind,selection_rank), FOREIGN KEY(run_id) REFERENCES combination_runs(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='前向验证当时选中的候选组合'`,
  ];
  for (const sql of tables) await database.query(sql);
}

export async function saveRobustScoring(database: Database, runId: number, scoring: RobustScoring) {
  if (scoring.model !== 'rolling-net-v1') return;
  const s = scoring.settings;
  await database.execute(`INSERT INTO combination_robust_settings VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
    [runId, scoring.model, s.costBps, s.stressMultiplier, s.lookbackYears, s.minimumHistoryYears, s.trainingYears, s.topCount,
      scoring.groups.full, scoring.groups.limited, scoring.groups.observation]);
  for (const fold of scoring.validation.folds) {
    await database.execute('INSERT INTO combination_forward_folds VALUES(?,?,?,?,?,?,?)',
      [runId, fold.year, fold.trainingStart, fold.trainingEnd, fold.testStart, fold.testEnd, Number(fold.partial)]);
    for (const [kind, portfolio] of [['new', fold.portfolio], ['matchedNew', fold.matchedNew], ['legacy', fold.legacy]] as const) {
      if (!portfolio) continue;
      await database.execute('INSERT INTO combination_forward_portfolios VALUES(?,?,?,?,?,?,?,?)',
        [runId, fold.year, kind, portfolio.candidateCount, portfolio.selectedCount, portfolio.netReturn, portfolio.maxDrawdown, portfolio.costStressReturn]);
      if (portfolio.selections.length) await database.query(`INSERT INTO combination_forward_selections VALUES ${portfolio.selections.map(() => '(?,?,?,?,?,?,?,?,?)').join(',')}`,
        portfolio.selections.flatMap((item, index) => [runId, fold.year, kind, index + 1, item.id, item.trainingScore, item.netReturn, item.maxDrawdown, item.costStressReturn]));
    }
  }
}

export async function saveRobustResults(database: Database, items: ScoredItem[], ids: Map<string, number>) {
  const values = items.filter(item => item.robustness).map(item => {
    const m = item.robustness!;
    const id = ids.get(item.id);
    if (id === undefined) throw new Error('组合滚动评分结果关联失败');
    return [id, m.historyGroup, m.historyStart, m.historyEnd, m.scoreStart, m.windowCount, m.rollingReturnMedian, m.rollingReturnP10,
      m.rollingDrawdownP90, m.recoveryDays, m.ongoingRecoveryDays, m.netReturn, m.netAnnualizedReturn, m.costStressReturn,
      m.percentiles?.returnMedian ?? null, m.percentiles?.returnP10 ?? null, m.percentiles?.drawdown ?? null, m.percentiles?.recovery ?? null];
  });
  if (values.length) await database.query(`INSERT INTO combination_robust_results VALUES ${values.map(row => `(${row.map(() => '?').join(',')})`).join(',')}`, values.flat());
}

export async function loadRobustResults(database: Database, ids: number[]) {
  const output = new Map<number, RobustCombinationMetrics>();
  if (!ids.length) return output;
  const [rows] = await database.query<RowDataPacket[]>('SELECT * FROM combination_robust_results WHERE result_id IN (?)', [ids]);
  const numeric = (value: unknown) => value == null ? null : Number(value);
  for (const r of rows) output.set(Number(r.result_id), {
    historyGroup: r.history_group, historyStart: dateText(r.history_start), historyEnd: dateText(r.history_end), scoreStart: dateText(r.score_start),
    windowCount: Number(r.window_count), rollingReturnMedian: numeric(r.return_median), rollingReturnP10: numeric(r.return_p10),
    rollingDrawdownP90: numeric(r.drawdown_p90), recoveryDays: Number(r.recovery_days), ongoingRecoveryDays: Number(r.ongoing_days),
    netReturn: Number(r.net_return), netAnnualizedReturn: Number(r.net_annualized), costStressReturn: Number(r.stress_return),
    percentiles: r.pct_median == null ? null : { returnMedian: Number(r.pct_median), returnP10: Number(r.pct_p10), drawdown: Number(r.pct_drawdown), recovery: Number(r.pct_recovery) },
  });
  return output;
}

export async function loadRobustScoring(database: Database, runId: number): Promise<Omit<RobustScoring, 'formula' | 'population'> | null> {
  const [settings] = await database.query<RowDataPacket[]>('SELECT * FROM combination_robust_settings WHERE run_id=?', [runId]);
  const s = settings[0];
  if (!s) return null;
  const [folds] = await database.query<RowDataPacket[]>('SELECT * FROM combination_forward_folds WHERE run_id=? ORDER BY test_year', [runId]);
  const [portfolios] = await database.query<RowDataPacket[]>('SELECT * FROM combination_forward_portfolios WHERE run_id=? ORDER BY test_year,kind', [runId]);
  const [selections] = await database.query<RowDataPacket[]>('SELECT * FROM combination_forward_selections WHERE run_id=? ORDER BY test_year,kind,selection_rank', [runId]);
  const portfolioFor = (year: number, kind: string): ForwardPortfolio | null => {
    const p = portfolios.find(row => Number(row.test_year) === year && row.kind === kind);
    if (!p) return null;
    return { candidateCount: Number(p.candidate_count), selectedCount: Number(p.selected_count), netReturn: Number(p.net_return),
      maxDrawdown: Number(p.max_drawdown), costStressReturn: Number(p.stress_return),
      selections: selections.filter(row => Number(row.test_year) === year && row.kind === kind).map(row => ({
        id: row.combination_key, codes: String(row.combination_key).split('-'), trainingScore: Number(row.training_score),
        netReturn: Number(row.net_return), maxDrawdown: Number(row.max_drawdown), costStressReturn: Number(row.stress_return),
      })),
    };
  };
  return { model: s.model, settings: { costBps: Number(s.cost_bps), stressMultiplier: Number(s.stress_multiplier),
    lookbackYears: Number(s.lookback_years), minimumHistoryYears: Number(s.minimum_history_years), trainingYears: Number(s.training_years), topCount: Number(s.top_count) },
    groups: { full: Number(s.full_count), limited: Number(s.limited_count), observation: Number(s.observation_count) },
    validation: { folds: folds.map(r => ({ year: Number(r.test_year), trainingStart: dateText(r.training_start), trainingEnd: dateText(r.training_end),
      testStart: dateText(r.test_start), testEnd: dateText(r.test_end), partial: Boolean(r.is_partial), portfolio: portfolioFor(Number(r.test_year), 'new'),
      matchedNew: portfolioFor(Number(r.test_year), 'matchedNew'), legacy: portfolioFor(Number(r.test_year), 'legacy') } satisfies ForwardFold)) },
  };
}
