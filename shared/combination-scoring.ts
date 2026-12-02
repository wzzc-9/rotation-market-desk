export type HistoryGroup = 'full' | 'limited' | 'observation';

export type RobustCombinationMetrics = {
  historyGroup: HistoryGroup;
  historyStart: string;
  historyEnd: string;
  scoreStart: string;
  windowCount: number;
  rollingReturnMedian: number | null;
  rollingReturnP10: number | null;
  rollingDrawdownP90: number | null;
  recoveryDays: number;
  ongoingRecoveryDays: number;
  netReturn: number;
  netAnnualizedReturn: number;
  costStressReturn: number;
  percentiles: { returnMedian: number; returnP10: number; drawdown: number; recovery: number } | null;
};

export type ForwardSelection = {
  id: string;
  codes: string[];
  trainingScore: number;
  netReturn: number;
  maxDrawdown: number;
  costStressReturn: number;
};

export type ForwardPortfolio = {
  candidateCount: number;
  selectedCount: number;
  netReturn: number;
  maxDrawdown: number;
  costStressReturn: number;
  selections: ForwardSelection[];
};

export type ForwardFold = {
  year: number;
  trainingStart: string;
  trainingEnd: string;
  testStart: string;
  testEnd: string;
  partial: boolean;
  portfolio: ForwardPortfolio | null;
  matchedNew: ForwardPortfolio | null;
  legacy: ForwardPortfolio | null;
};

export type RobustScoring = {
  model: 'rolling-net-v1';
  formula: string;
  population: Record<string, { mean: number; standardDeviation: number }>;
  settings: {
    costBps: number;
    stressMultiplier: number;
    lookbackYears: number;
    minimumHistoryYears: number;
    trainingYears: number;
    topCount: number;
  };
  groups: Record<HistoryGroup, number>;
  validation: { folds: ForwardFold[] };
};
