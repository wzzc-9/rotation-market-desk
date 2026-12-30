import { useEffect, useMemo, useState } from 'react';
import { apiFetch } from './api';
import EChart from './EChart';
import { AnnualReturnChart, YearReturnChart } from './ReturnCharts';
import { formatPct } from './market';
import { RefreshCw } from 'lucide-react';
import { replay, calculate, type Close } from './timing';

export default function GrowthDividendTimingStrategy() {
  const [rows, setRows] = useState<Close[]>([]);
  const [range, setRange] = useState(0);
  const [buy, setBuy] = useState(5);
  const [sell, setSell] = useState(99);
  const [refresh, reload] = useState(0);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    setBusy(true);
    setError('');
    apiFetch('/api/strategy/growth-dividend?refresh=' + Number(refresh > 0), { signal: controller.signal })
      .then(async response => {
        const data = await response.json();
        if (!response.ok || !Array.isArray(data) || data.length < 1250) throw Error();
        if (!controller.signal.aborted) setRows(data);
      })
      .catch(() => { if (!controller.signal.aborted) setError('未能获取完整指数历史，请重试。'); })
      .finally(() => { if (!controller.signal.aborted) setBusy(false); });
    return () => controller.abort();
  }, [refresh]);

  const points = useMemo(() => calculate(rows, buy, sell), [rows, buy, sell]);
  const [year, setYear] = useState(0);
  const [since, setSince] = useState(0);
  const result = useMemo(() => points.length ? replay(points, buy, sell) : null, [points, buy, sell]);
  const last = points.at(-1);
  const controls = <div className="timing-controls">
    {[5,10,0].map(n => <button key={n} className={range === n ? 'active' : ''} onClick={() => setRange(n)}>{n ? '近'+n+'年' : '全部'}</button>)}
    <label>买点 <input type="number" min={1} max={49} value={buy} onChange={e=>setBuy(Math.min(49,Math.max(1,+e.target.value)))}/>%</label>
    <label>卖点 <input type="number" min={51} max={100} value={sell} onChange={e=>setSell(Math.min(100,Math.max(51,+e.target.value)))}/>%</label>
  </div>;
  if (!last || !result) return controls;
  const { annual, period } = result;
  const selected = period(year, year || Infinity);
  const summary = period(since);
  const filtered = annual.filter(a=>a.year >= since);
  const years = [...annual].reverse().map(a=><option key={a.year} value={a.year}>{a.year} 年</option>);
  const ytd = annual.at(-1)!;
  const rate = (n:number) => <strong className={n >= 0 ? 'up':'down'}>{formatPct(n)}</strong>;
  const start = (Number(last.date.slice(0,4))-range) + last.date.slice(4);
  const visible = range ? points.filter(p=>p.date>=start) : points;
  const changes = points.filter(p=>p.switched);
  const pct = last.percentile!.toFixed(1)+'%';
  function chart(percent: boolean) {
    const seriesRows = percent ? visible.filter(p=>p.percentile !== null) : visible;
    const line = (name:string, data:(number|null)[], color:string, dashed=false) => ({
      name, type:'line', showSymbol:false, data, itemStyle:{color},
      lineStyle:{color,width:dashed?1.5:2,type:dashed?'dashed':'solid'}
    });
    return {
      animation:false, grid:{left:48,right:24,top:20,bottom:64},
      legend:{bottom:0}, tooltip:{trigger:'axis',confine:true},
      xAxis:{type:'category',data:seriesRows.map(p=>p.date),axisLabel:{hideOverlap:true}},
      yAxis:percent?{type:'value',min:0,max:100,axisLabel:{formatter:'{value}%'}}:{type:'value',scale:true},
      series:[
        {...line(percent?'滚动分位 (%)':'比值',seriesRows.map(p=>percent?p.percentile:+p.ratio.toFixed(4)),'#2563eb'),
          markPoint:percent?undefined:{symbolSize:36,data:visible.filter(p=>p.switched).map(p=>({
            coord:[p.date,p.ratio],value:p.holding==='创业板'?'买':'卖',itemStyle:{color:p.holding==='创业板'?'#dc4242':'#2459bd'}
          }))}},
        line(buy+'% 线',seriesRows.map(p=>percent?buy:p.low===null?null:+p.low.toFixed(4)),'#099777',true),
        line(sell+'% 线',seriesRows.map(p=>percent?sell:p.high===null?null:+p.high.toFixed(4)),'#dc4242',true)
      ]
    };
  }
  return <div className="workspace-view strategy-view timing-view">
    <section className="view-heading strategy-heading">
      <div><span className="eyebrow">STRATEGY / INDEX ROTATION</span>
        <h1>创业板 / 中证红利择时</h1>
        <p>5 年分位 ≤ {buy}% 转入创业板，≥ {sell}% 转入中证红利，区间内延续持仓。</p>
      </div>
      <div className="strategy-heading-actions">    <button className="text-button" disabled={busy} onClick={()=>reload(refresh+1)}><RefreshCw size={14}/>{busy?'读取中…':'刷新数据'}</button>
    {error && <span role="alert">{error}</span>}
<span className="source-note">截至 {last.date}</span></div>
    </section>
    <section className="strategy-hero">
      <div className="signal-block"><span>当前指令</span><strong>{last.switched?'转入':'持有'} {last.holding}</strong><p>上次轮换 {changes.at(-1)?.date ?? '暂无'}</p></div>
      <div className="signal-stat"><span>今年以来收益率</span>{rate(ytd.returnRate)}<small>{ytd.year} 年 · 价格指数</small></div>
      <div className="signal-stat"><span>当前比值</span><strong>{last.ratio.toFixed(4)}</strong><small>{last.growth.toFixed(2)} ÷ {last.dividend.toFixed(2)}</small></div>
      <div className="signal-stat"><span>5 年滚动分位</span><strong>{pct}</strong><small>分位线 {last.low!.toFixed(4)} ～ {last.high!.toFixed(4)}</small></div>
    </section>
    <div className="strategy-layout">
      <section className="panel year-performance-panel">
        <div className="panel-title-row">
          <div><span className="eyebrow">EXECUTION</span><h3>操作节点与收益率</h3></div>
          <div className="performance-toolbar"><label htmlFor="timing-year">查看区间</label>
            <select id="timing-year" value={year} onChange={e=>setYear(+e.target.value)}><option value={0}>全部历史</option>{years}</select>
          </div>
        </div>
        <div className="year-performance-summary">
          <div><span>区间累计收益</span>{rate(selected.returnRate)}</div>
          <div><span>操作节点</span><strong>{selected.nodes.length}<i> 次</i></strong></div>
          <div><span>期末持仓</span><strong>{selected.last.holding}</strong></div>
          <div><span>期末持仓自建仓收益</span>{rate(selected.last.openReturn)}</div>
        </div>
        <YearReturnChart data={selected.curve} nodes={selected.nodes} year={year} title={(year ? year+' 年' : '全期')+'收益率曲线'}/>
        <div className="year-trades-wrap"><table className="year-trades-table">
          <thead><tr><th>日期</th><th>操作</th><th>调整前</th><th>调整后</th><th>触发条件</th><th>比值</th><th>创业板指收盘</th><th>中证红利收盘</th><th>单次收益</th><th>区间累计收益</th></tr></thead>
          <tbody>{[...selected.nodes].reverse().map(n=><tr key={n.date}>
            <td>{n.date}</td><td><span className={'trade-action '+n.action}>{n.action}</span></td>
            <td>{n.fromName ?? '空仓'}<small>{n.fromCode}</small></td><td>{n.toName}<small>{n.toCode}</small></td>
            <td>{n.reason}</td><td>{n.ratio.toFixed(4)}</td><td>{n.growth.toFixed(2)}</td><td>{n.dividend.toFixed(2)}</td>
            <td>{n.tradeReturn === null ? '—' : rate(n.tradeReturn)}</td><td>{rate(n.cumulativeReturn)}</td>
          </tr>)}
          {!selected.nodes.length && <tr><td colSpan={10}>本年无轮换，持续持有{selected.last.holding}</td></tr>}</tbody>
        </table></div>
        <div className="method-note">首个完整窗口收盘建仓，次日起按前一日持仓计算收益。单次收益从上次建仓算至本次调出，可跨年。价格指数不含分红，未扣费用和滑点。</div>
      </section>
      <section className="panel performance-panel">
        <div className="panel-title-row"><h3>年度收益回测</h3>
          <div className="performance-toolbar"><label htmlFor="timing-start">起始年份</label>
            <select id="timing-start" value={since || annual[0].year} onChange={e=>setSince(+e.target.value)}>{years}</select>
          </div>
        </div>
        <div className="backtest-summary">
          <div><span>累计收益</span>{rate(summary.returnRate)}</div>
          <div><span>年化收益</span>{summary.annualized === null ? '—' : rate(summary.annualized)}</div>
          <div><span>正收益年份</span><strong>{filtered.filter(a=>a.returnRate>0).length} / {filtered.length}</strong></div>
          <div><span>最大回撤</span>{rate(summary.maxDrawdown)}</div>
        </div>
        <div className="performance-content">
          <AnnualReturnChart data={[...filtered].reverse()}/>
          <div className="performance-table-wrap"><table className="performance-table">
            <thead><tr><th>年份</th><th>收益率</th><th>最大回撤</th><th>操作次数</th><th>期末持仓</th></tr></thead>
            <tbody>{[...filtered].reverse().map(a=><tr key={a.year}><td>{a.year}</td><td>{rate(a.returnRate)}</td><td>{rate(a.maxDrawdown)}</td><td>{a.trades}</td><td>{a.yearEndHolding}</td></tr>)}</tbody>
          </table></div>
        </div>
        <div className="method-note">回测基准日 {summary.startDate} · 截至 {last.date} · 首尾年份按实际覆盖期计算，操作次数包含首次建仓。</div>
      </section>
      <section className="panel performance-panel">
        <div className="panel-title-row"><h3>比价走势与策略参数</h3>{controls}</div>
        <div className="timing-chart-grid">
          <article className="panel"><h3>创业板指 ÷ 中证红利</h3><EChart option={chart(false)} className="timing-chart"/></article>
          <article className="panel"><h3>5 年滚动分位</h3><EChart option={chart(true)} className="timing-chart"/></article>
        </div>
        <div className="method-note">比值区间 {visible[0].date} 至 {last.date} · 分位从 {points[1249].date} 起计算，窗口含当日共 1250 个交易日。买卖分位调整后同步重算全部收益。</div>
      </section>
    </div>
  </div>;
}
