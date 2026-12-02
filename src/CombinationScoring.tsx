import type { AssetRotationCombination } from './market';
import type { HistoryGroup, RobustScoring } from '../shared/combination-scoring';

export const historyGroupLabels: Record<HistoryGroup, string> = {
  full: '完整5年', limited: '3—5年', observation: '观察组',
};
const pct = (value: number | null | undefined) => value == null ? '—' : `${value >= 0 ? '+' : ''}${value.toFixed(2)}%`;
const number = (value: number | null | undefined) => value == null ? '—' : value.toFixed(2);

export function RobustScoreExplanation({ scoring, combination }: { scoring: RobustScoring; combination: AssetRotationCombination }) {
  const metrics = combination.robustness;
  const weights = [35, 25, 25, 15];
  const rows = metrics ? [
    { label: '滚动12月净收益中位数', value: pct(metrics.rollingReturnMedian), p: metrics.percentiles?.returnMedian },
    { label: '滚动12月净收益低10%分位', value: pct(metrics.rollingReturnP10), p: metrics.percentiles?.returnP10 },
    { label: '滚动12月回撤幅度高90%分位', value: metrics.rollingDrawdownP90 == null ? '—' : `${metrics.rollingDrawdownP90.toFixed(2)}%`, p: metrics.percentiles?.drawdown },
    { label: '最长回本时间（含未修复）', value: `${metrics.recoveryDays} 个交易日`, p: metrics.percentiles?.recovery },
  ] : [];
  return <>
    <div className="score-explanation-head"><strong>滚动净收益评分</strong><span>同一历史组内按百分位计分，满分100</span></div>
    <div className="robust-score-description">
      <p>最近 {scoring.settings.lookbackYears} 年，每个月末及当前截止日回看完整12个月。先扣交易成本，再衡量通常收益、较差阶段回撤和回本速度。</p>
      <p>单边成本假设 <b>{scoring.settings.costBps} 基点（{(scoring.settings.costBps / 100).toFixed(3)}%）</b>，换仓买卖两边各扣一次；两倍成本用于压力测试。</p>
    </div>
    {metrics && <div className="score-example">
      <div className="score-example-head"><strong>{historyGroupLabels[metrics.historyGroup]}</strong><span>{metrics.scoreStart} 至 {metrics.historyEnd} · {metrics.windowCount} 个完整窗口</span></div>
      {rows.map((row, i) => <div className="robust-score-row" key={row.label}>
        <span>{row.label}</span><strong>{row.value}</strong><span>{weights[i]}%</span>
        <span>{row.p == null ? '未评分' : `${number(row.p)} × ${weights[i]}% = ${number(row.p * weights[i] / 100)}`}</span>
      </div>)}
      <div className="robust-score-row"><strong>综合得分</strong><strong>{metrics.percentiles ? combination.compositeScore.toFixed(2) : '历史不足，暂不评分'}</strong></div>
      <p>实际评分区间净收益 {pct(metrics.netReturn)}，年化 {pct(metrics.netAnnualizedReturn)}；两倍成本净收益 {pct(metrics.costStressReturn)}。当前尚未回本 {metrics.ongoingRecoveryDays} 个交易日。</p>
    </div>}
    <div className="score-explanation-notes">
      <p><b>历史分组</b>以所有成员均有有效信号的日期开始计时。完整5年、3—5年分别排名；不足3年或行情未更新的组合进入观察组，不参与评分。</p>
      <p><b>百分位</b>收益越高越好，回撤幅度和回本时间越低越好；并列取平均百分位。不同策略及历史组的分数不能当作绝对投资收益比较。</p>
      <p><b>参考数据</b>原10年、5年及今年收益列仍为未扣费历史参考，评分使用本说明中的净收益指标。</p>
    </div>
  </>;
}

export function ForwardValidation({ scoring }: { scoring: RobustScoring }) {
  const folds = scoring.validation.folds;
  return <details className="forward-validation">
    <summary>逐年前向验证 <span>用此前5年选前{scoring.settings.topCount}组，观察下一年 · 单边成本 {scoring.settings.costBps} 基点</span></summary>
    <p>每次选组合只用训练截止日前的数据，随后一年固定观察这些组合，起始等权分配、期间不再按排名替换。结果来自历史时间留出验证，不代表未来收益。</p>
    {folds.length ? <div className="forward-validation-scroll"><table>
      <thead><tr><th>观察区间</th><th>训练截止</th><th>候选 / 选中</th><th>扣费净收益</th><th>最大回撤</th><th>两倍成本收益</th><th>共同候选新评分</th><th>共同候选旧权重</th><th>候选数</th></tr></thead>
      <tbody>{folds.map(fold => <tr key={fold.year}>
        <td>{fold.testStart} — {fold.testEnd}{fold.partial ? '（未满年）' : ''}</td>
        <td>{fold.trainingEnd}</td><td>{fold.portfolio ? `${fold.portfolio.candidateCount} / ${fold.portfolio.selectedCount}` : '历史不足'}</td>
        <td>{pct(fold.portfolio?.netReturn)}</td><td>{pct(fold.portfolio?.maxDrawdown)}</td><td>{pct(fold.portfolio?.costStressReturn)}</td>
        <td>{pct(fold.matchedNew?.netReturn)}</td><td>{pct(fold.legacy?.netReturn)}</td><td>{fold.legacy?.candidateCount ?? '—'}</td>
      </tr>)}</tbody>
    </table></div> : <p>暂无满足五年训练历史的完整验证区间，继续积累数据。</p>}
    <p>新旧参照仅比较当时都有完整10年历史的同一批候选，旧权重按训练截止日重新划分前后5年。候选不足{scoring.settings.topCount}组时全部观察，不能据此判断排名优劣。每年独立建仓、平仓均扣费；未满年的结果不作全年收益解释。</p>
    <details><summary>查看当时选中的组合</summary>
      {folds.filter(fold => fold.portfolio).map(fold => <div className="forward-selected" key={fold.year}>
        <strong>{fold.year} 年 · 训练截至 {fold.trainingEnd}</strong>
        {fold.portfolio!.selections.map(item => <span key={item.id}>{item.codes.join(' / ')} · 训练分 {item.trainingScore.toFixed(2)} · 随后净收益 {pct(item.netReturn)}</span>)}
      </div>)}
    </details>
  </details>;
}
