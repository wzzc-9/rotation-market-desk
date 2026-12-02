const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'scoring-optimizers-'));
after(() => fs.rmSync(workspace, { recursive: true, force: true }));
const symbols = ['510300', '513100', '518880', '511260', '588170'].map((code, index) => ({ code, marketCode: `sh${code}`, name: `合成ETF${index}`, category: 'A股宽基' }));
const histories = symbols.map((symbol, index) => {
  const rows = [];
  for (let time = Date.parse(index === 4 ? '2025-04-08' : '2010-01-01'), day = 0; time <= Date.parse('2026-12-02'); time += 86400000) {
    if ([0, 6].includes(new Date(time).getUTCDay())) continue;
    day += 1;
    const close = 10 * Math.exp(day * (.0001 + index * .00001)) * (1 + .08 * Math.sin(day / (13 + index * 2)));
    rows.push([new Date(time).toISOString().slice(0, 10), close, close, close, close, day % 7 ? 1000 : 10000]);
  }
  return { ...symbol, rows };
});

for (const [strategy, script, rank, frequency] of [
  ['rotation', 'optimize-rotation.cjs', 1, 'daily'],
  ['industry-ma20', 'optimize-industry-ma20.cjs', 1, 'daily'],
  ['asset-rotation', 'optimize-asset-rotation.cjs', 2, 'weekly'],
  ['asset-rotation-top1', 'optimize-asset-rotation.cjs', 1, 'weekly'],
  ['asset-rotation-daily', 'optimize-asset-rotation.cjs', 2, 'daily'],
  ['asset-rotation-daily-top1', 'optimize-asset-rotation.cjs', 1, 'daily'],
]) test(`${strategy}: full combination output contains grouped net scores and chronological validation`, () => {
  const directory = path.join(workspace, 'data', strategy);
  fs.mkdirSync(path.join(directory, 'history'), { recursive: true });
  fs.writeFileSync(path.join(directory, 'combination-config.json'), JSON.stringify({ version: 1, updatedAt: '2026-12-02', symbols }));
  for (const record of histories) fs.writeFileSync(path.join(directory, 'history', record.code + '.json'), JSON.stringify(record));
  execFileSync(process.execPath, [path.resolve('scripts', script)], { env: { ...process.env, ROTATION_CALCULATION_ROOT: workspace,
    COMBINATION_COST_BPS: '5', ASSET_ROTATION_DIRECTORY: strategy, ASSET_ROTATION_STRATEGY: strategy,
    ASSET_ROTATION_HOLD_RANK_LIMIT: String(rank), ASSET_ROTATION_FREQUENCY: frequency,
    ASSET_ROTATION_COMBINATIONS_VERSION: `${strategy}-rolling-net-test`,
  }, timeout: 30000, stdio: 'pipe' });
  const output = JSON.parse(fs.readFileSync(path.join(directory, 'combinations.json'), 'utf8'));
  assert.equal(output.strategy, strategy);
  assert.equal(output.totalCombinations, 16);
  assert.equal(output.scoring.model, 'rolling-net-v1');
  assert.equal(output.scoring.groups.full, 5);
  assert.equal(output.scoring.groups.observation, 11);
  const byRank = [...output.combinations].sort((a, b) => a.compositeRank - b.compositeRank);
  assert.ok(byRank.slice(0, 5).every(row => row.robustness.historyGroup === 'full'));
  assert.ok(byRank.slice(5).every(row => row.robustness.percentiles === null && row.compositeScore === 0));
  assert.equal(output.bestCompositeId, byRank[0].id);
  assert.ok(output.scoring.validation.folds.length > 0);
  assert.ok(output.scoring.validation.folds.every(fold => fold.trainingEnd < fold.testStart));
  assert.ok(output.scoring.validation.folds.every(fold => !fold.portfolio || fold.portfolio.selections.every(item => !item.codes.includes('588170'))));
});
