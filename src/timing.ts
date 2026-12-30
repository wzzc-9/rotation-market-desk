export type Close = { date: string; growth: number; dividend: number };

export function calculate(rows: Close[], buy: number, sell: number) {
  const ratios = rows.map(row => row.growth / row.dividend);
  const window: number[] = [];
  let holding = '中证红利';
  function quantile(percent: number) {
    const pos = percent * (window.length - 1) / 100;
    const i = Math.floor(pos);
    return window[i] + (window[Math.ceil(pos)] - window[i]) * (pos - i);
  }
  return rows.map((row, i) => {
    const ratio = ratios[i];
    if (i >= 1250) window.splice(window.indexOf(ratios[i - 1250]), 1);
    const rank = window.findIndex(x => x > ratio);
    const index = rank < 0 ? window.length : rank;
    window.splice(index, 0, ratio);
    const ready = window.length === 1250;
    const percentile = ready ? (index + 1) * 100 / 1250 : null;
    const previous = holding;
    if (percentile !== null) {
      if (percentile <= buy) holding = '创业板';
      if (percentile >= sell) holding = '中证红利';
    }
    return { ...row, ratio, percentile, holding, switched: previous !== holding,
      low: ready ? quantile(buy) : null, high: ready ? quantile(sell) : null };
  });
}

import type { RotationTradeNode } from './market';

type TimingNode = RotationTradeNode & Close & { ratio: number };

export function replay(points: ReturnType<typeof calculate>, buy: number, sell: number) {
  const valid = points.filter(p => p.percentile !== null);
  let equity = 1;
  let entry = 1;
  const days = valid.map((p, i) => {
    const prev = valid[i - 1];
    if (prev) {
      const key = prev.holding === '创业板' ? 'growth' : 'dividend';
      equity *= p[key] / prev[key];
    }
    const closed = (equity / entry - 1) * 100;
    const node: TimingNode | null = !prev || p.switched ? {
      growth: p.growth, dividend: p.dividend, ratio: p.ratio,
      date: p.date, action: prev ? '轮换' : '买入',
      fromName: prev?.holding ?? null, fromCode: prev ? (prev.holding === '创业板' ? '399006' : '000922') : null,
      toName: p.holding, toCode: p.holding === '创业板' ? '399006' : '000922',
      reason: !prev ? '首个有效分位日' : p.percentile!.toFixed(2) + '% ' + (p.holding === '创业板' ? '≤ ' + buy : '≥ ' + sell) + '%',
      tradeReturn: prev ? closed : null, cumulativeReturn: (equity - 1) * 100
    } : null;
    if (node) entry = equity;
    return { date:p.date, growth:p.growth, dividend:p.dividend, year:Number(p.date.slice(0,4)), equity, node, holding:p.holding, openReturn:(equity / entry - 1) * 100 };
  });

  function period(start = 0, end = Infinity) {
    const selected = days.filter(d => d.year >= start && d.year <= end);
    const base = days[days.indexOf(selected[0]) - 1] ?? selected[0];
    let peak = base.equity;
    let maxDrawdown = 0;
    const nodes: TimingNode[] = [];
    const curve = selected.map(({date, equity, node, growth, dividend}) => {
      peak = Math.max(peak, equity);
      maxDrawdown = Math.min(maxDrawdown, (equity / peak - 1) * 100);
      const returnRate = (equity / base.equity - 1) * 100;
      if (node) nodes.push({...node, cumulativeReturn:returnRate});
      return {date, returnRate,
        growthReturn: (growth / base.growth - 1) * 100,
        dividendReturn: (dividend / base.dividend - 1) * 100
      };
    });
    const last = selected.at(-1)!;
    const years = (Date.parse(last.date) - Date.parse(base.date)) / 31557600000;
    return { nodes, curve, last, maxDrawdown, startDate:base.date, returnRate:curve.at(-1)!.returnRate,
      annualized:years > 0 ? ((last.equity / base.equity) ** (1 / years) - 1) * 100 : null };
  }
  const annual = [...new Set(days.map(d=>d.year))].map(year => {
    const result = period(year, year);
    return {year, returnRate:result.returnRate, maxDrawdown:result.maxDrawdown, trades:result.nodes.length,
      availableAssets:2, yearEndHolding:result.last.holding};
  });
  return { period, annual };
}
