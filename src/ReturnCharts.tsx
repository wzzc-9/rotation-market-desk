import { useMemo } from 'react';
import type { EChartsCoreOption } from 'echarts/core';
import type { AnnualReturn } from './backtest';
import type { RotationYearPerformance } from './market';
import EChart from './EChart';

export function AnnualReturnChart({ data }: { data: AnnualReturn[] }) {
  const ordered = useMemo(() => [...data].reverse(), [data]);
  const option = useMemo<EChartsCoreOption>(() => ({
    animationDuration: 500,
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'shadow' },
      formatter: (items: unknown) => {
        const item = (items as Array<{ name: string; value: number }>)[0];
        return `${item.name}年<br/>策略收益：${item.value > 0 ? '+' : ''}${item.value.toFixed(2)}%`;
      },
      backgroundColor: '#ffffff',
      borderColor: '#d8e0e7',
      textStyle: { color: '#1c2833' },
    },
    grid: { left: 48, right: 14, top: 18, bottom: 34 },
    xAxis: {
      type: 'category',
      data: ordered.map((item) => String(item.year)),
      axisLabel: { color: '#6b7885', fontSize: 13, interval: 0, hideOverlap: true },
      axisLine: { lineStyle: { color: '#d8e0e7' } },
      axisTick: { show: false },
    },
    yAxis: {
      type: 'value',
      axisLabel: { color: '#6b7885', fontSize: 13, formatter: '{value}%' },
      splitLine: { lineStyle: { color: '#e8edf1' } },
    },
    series: [{
      type: 'bar',
      barMaxWidth: 28,
      data: ordered.map((item) => ({
        value: item.returnRate,
        itemStyle: { color: item.returnRate >= 0 ? '#d94e4e' : '#168a64', borderRadius: 1 },
      })),
    }],
  }), [ordered]);
  return <EChart option={option} className="annual-return-chart" />;
}

export function YearReturnChart({ data, nodes, year, title = "今年收益率曲线" }: { data: Array<RotationYearPerformance['equityCurve'][number] & { growthReturn?: number; dividendReturn?: number }>; nodes: RotationYearPerformance['nodes']; year: number; title?: string }) {
  const latestReturn = data.at(-1)?.returnRate ?? 0;
  const compare = data[0]?.growthReturn !== undefined;
  const lineColor = latestReturn >= 0 ? '#c94f4f' : '#16815f';
  const option = useMemo<EChartsCoreOption>(() => {
    const returnByDate = new Map(data.map((point) => [point.date, point.returnRate]));
    const nodeByDate = new Map(nodes.map((node) => [node.date, node]));
    const operationLabel = { 买入: '买', 轮换: '换', 清仓: '清' } as const;
    const operationColor = { 买入: '#c94f4f', 轮换: '#b57b20', 清仓: '#16815f' } as const;
    return {
    animationDuration: 450,
    legend: compare ? { top: 0, itemWidth: 18, itemGap: 14, textStyle: { fontSize: 12 } } : undefined,
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'cross', lineStyle: { color: '#8996a1' } },
      formatter: (items: unknown) => {
        const entries = items as Array<{ axisValue: string; value: number; marker: string; seriesName: string }>;
        const item = entries[0];
        if (!item) return '';
        const node = nodeByDate.get(item.axisValue);
        const operation = node
          ? `<br/><span style="color:${operationColor[node.action]}">${node.action}：${node.fromName ?? '空仓'} → ${node.toName ?? '空仓'}</span>${node.tradeReturn === null ? '' : `<br/>单次收益：${node.tradeReturn >= 0 ? '+' : ''}${node.tradeReturn.toFixed(2)}%`}`
          : '';
        if (compare) {
          const lines = entries.map(e => e.marker + e.seriesName + '　' + (e.value >= 0 ? '+' : '') + e.value.toFixed(2) + '%');
          return item.axisValue + '<br/>' + lines.join('<br/>') + operation;
        }
        return `${item.axisValue}<br/>累计收益：<strong style="color:${item.value >= 0 ? '#b94b4b' : '#16815f'}">${item.value >= 0 ? '+' : ''}${Number(item.value).toFixed(2)}%</strong>${operation}`;
      },
      backgroundColor: '#ffffff',
      borderColor: '#d8e0e7',
      textStyle: { color: '#1c2833', fontSize: 12 },
    },
    grid: { left: 58, right: 22, top: compare ? 48 : 24, bottom: 40 },
    xAxis: {
      type: 'category',
      boundaryGap: false,
      data: data.map((point) => point.date),
      axisLabel: {
        color: '#74808c',
        fontSize: 11,
        interval: Math.max(Math.floor(data.length / 7) - 1, 0),
        formatter: (value: string) => year ? value.slice(5) : value.slice(0,7),
      },
      axisLine: { lineStyle: { color: '#d8e0e7' } },
      axisTick: { show: false },
    },
    yAxis: {
      type: 'value',
      scale: true,
      axisLabel: { color: '#74808c', fontSize: 11, formatter: (value: number) => `${value.toFixed(0)}%` },
      splitLine: { lineStyle: { color: '#e8edf1' } },
    },
    series: [{
      name: compare ? '择时策略' : `${year} 年累计收益`,
      z: 4,
      type: 'line',
      data: data.map((point) => point.returnRate),
      showSymbol: false,
      symbol: 'circle',
      symbolSize: 5,
      lineStyle: { color: lineColor, width: 2 },
      itemStyle: { color: lineColor },
      markLine: {
        symbol: 'none',
        silent: true,
        lineStyle: { color: '#8e9aa5', type: 'dashed', width: 1 },
        label: { show: false },
        data: [{ yAxis: 0 }],
      },
      markPoint: {
        symbol: 'circle',
        symbolSize: 25,
        symbolOffset: [0, -14],
        tooltip: {
          trigger: 'item',
          formatter: (params: { data?: { node?: RotationYearPerformance['nodes'][number]; returnRate?: number } }) => {
            const marker = params.data;
            const node = marker?.node;
            if (!node || marker.returnRate === undefined) return '';
            return `${node.date}<br/><span style="color:${operationColor[node.action]}">${node.action}：${node.fromName ?? '空仓'} → ${node.toName ?? '空仓'}</span><br/>累计收益：${marker.returnRate >= 0 ? '+' : ''}${marker.returnRate.toFixed(2)}%${node.tradeReturn === null ? '' : `<br/>单次收益：${node.tradeReturn >= 0 ? '+' : ''}${node.tradeReturn.toFixed(2)}%`}`;
          },
        },
        label: {
          show: true,
          color: '#ffffff',
          fontSize: 10,
          fontWeight: 700,
          formatter: (params: { data?: { operationLabel?: string } }) => params.data?.operationLabel ?? '',
        },
        data: nodes.flatMap((node) => {
          const returnRate = returnByDate.get(node.date);
          return returnRate === undefined ? [] : [{
            name: node.action,
            operationLabel: operationLabel[node.action],
            coord: [node.date, returnRate],
            value: returnRate,
            returnRate,
            node,
            itemStyle: {
              color: operationColor[node.action],
              borderColor: '#ffffff',
              borderWidth: 2,
              shadowBlur: 5,
              shadowColor: 'rgba(36, 49, 60, .18)',
            },
          }];
        }),
      },
    }, ...(compare ? [
      { name: '创业板指', color: '#2964da', data: data.map(p => p.growthReturn) },
      { name: '中证红利', color: '#af750d', data: data.map(p => p.dividendReturn) },
    ].map(series => ({ ...series, type: 'line', showSymbol: false, lineStyle: { width: 1.5 } })) : [])],
  };
  }, [compare, data, lineColor, nodes, year]);

  return (
    <div className="year-return-chart-block">
      <div className="year-return-chart-heading">
        <div><strong>{title}</strong><span>{compare ? '同期累计收益 · 点击图例可显示或隐藏曲线' : '按每个交易日收盘后的策略净值计算'}</span></div>
        <span className={latestReturn >= 0 ? 'up' : 'down'}>{latestReturn >= 0 ? '+' : ''}{latestReturn.toFixed(2)}%</span>
      </div>
      {data.length > 0 ? <EChart option={option} className="year-return-chart" /> : <div className="year-return-chart-empty">刷新行情后生成每日收益率曲线</div>}
    </div>
  );
}
