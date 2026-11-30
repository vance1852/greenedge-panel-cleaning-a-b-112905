import test from 'node:test';
import assert from 'node:assert/strict';
import { normalize } from './ingest.mjs';
import {
  evaluatePair,
  evaluateJob,
  eligibleReferences,
  coverageScope,
  VERDICTS,
  THRESHOLDS,
} from './analysis.mjs';

// 构造同窗口同时间戳的合成数据集：treated/reference 在 pre 一致，post 仅 treated 抬升。
function makeDataset(overrides = {}) {
  const stamps = { pre: [10, 20, 30], post: [40, 50, 60] };
  const rows = [];
  const push = (panel, window, output, cap = false) => {
    stamps[window].forEach((stamp, i) => {
      rows.push({ panel, window, kind: window === 'pre' ? 'pre' : 'post', stamp,
        output: Array.isArray(output) ? output[i] : output, irradiance: 50, cap });
    });
  };
  push('T', 'pre', 40);
  push('T', 'post', 48); // 清洁后抬升
  push('R', 'pre', 40);
  push('R', 'post', 40); // 参考不变：共同辐照变化被差分抵消
  const records = {
    panels: [
      { id: 'T', family: 'X', fit: 2 },
      { id: 'R', family: 'X', fit: 2 },
    ],
    reading: rows,
    clean: [
      { job: 'J1', panel: 'T', state: 'route-complete' },
      { job: 'J1', panel: 'T', state: 'coverage-read', actualCoverage: 1 },
    ],
    treatment: { plannedCoverage: 1, splitRegions: ['full'], actual: ['full'] },
    visits: { available: 0, options: [] },
    ...overrides,
  };
  return normalize(records);
}

test('清洁组件相对未动参考出现正 DiD，结论支持有收益', () => {
  const dataset = makeDataset();
  const pair = evaluatePair(dataset, 'T', 'R');
  assert.equal(pair.eligible, true);
  assert.equal(pair.verdict, VERDICTS.SUPPORTED);
  assert.ok(pair.estimate.did > 0);
});

test('两侧同时上升且幅度相同时 DiD 为零，判定方向不明而非有收益', () => {
  const dataset = makeDataset();
  // 把参考 post 改成与处理组同幅上升，模拟辐照整体抬升的混淆情形。
  for (const r of dataset.readings) if (r.panel === 'R' && r.window === 'post') r.output = 48;
  const pair = evaluatePair(dataset, 'T', 'R');
  assert.ok(Math.abs(pair.estimate.did) < 1e-9);
  assert.equal(pair.verdict, VERDICTS.INCONCLUSIVE);
});

test('参考串 post 进入限额后被排除，继续归一化不会把结论算反', () => {
  const dataset = makeDataset();
  // 限额把参考 post 压低：若误用，处理组相对收益会被夸大。
  for (const r of dataset.readings) if (r.panel === 'R' && r.window === 'post') r.cap = true;
  const pair = evaluatePair(dataset, 'T', 'R');
  assert.equal(pair.eligible, false);
  assert.ok(pair.blockers.some(b => b.code === 'cap-point' && b.window === 'post'));
  assert.equal(eligibleReferences(dataset, 'T').length, 0);
});

test('限额有效期 [from,to] 覆盖的时间点整段剔除', () => {
  const records = {
    panels: [
      { id: 'T', family: 'X', fit: 2 },
      { id: 'R', family: 'X', fit: 2 },
    ],
    reading: [],
    caps: [{ panel: 'R', window: 'post', from: 45, to: 55, reason: 'inverter-limit' }],
    clean: [{ job: 'J1', panel: 'T', state: 'route-complete' }],
    visits: { available: 0, options: [] },
  };
  const stamps = { pre: [10, 20, 30], post: [40, 50, 60] };
  for (const [window, list] of Object.entries(stamps)) {
    for (const stamp of list) {
      for (const panel of ['T', 'R']) {
        records.reading.push({ panel, window, stamp, output: 40, irradiance: 50, cap: false });
      }
    }
  }
  const dataset = normalize(records);
  const pair = evaluatePair(dataset, 'T', 'R');
  assert.equal(pair.eligible, false);
  assert.ok(pair.blockers.some(b => b.code === 'cap-interval'));
  assert.equal(pair.sampleCounts.post, 2); // 50 落在有效期内被剔除
});

test('组件在窗口前被更换则历史配对失效', () => {
  const dataset = makeDataset({
    replacements: [{ panel: 'R', windowsBefore: ['pre', 'post'], reason: 'swap' }],
  });
  const pair = evaluatePair(dataset, 'T', 'R');
  assert.equal(pair.eligible, false);
  assert.ok(pair.blockers.some(b => b.code === 'replaced-before'));
});

test('共同样本不足时结论为方向不明并记录缺口原因', () => {
  const dataset = makeDataset();
  dataset.readings = dataset.readings.filter(
    r => !(r.panel === 'R' && r.window === 'pre' && r.stamp !== 10)
  );
  const pair = evaluatePair(dataset, 'T', 'R');
  assert.equal(pair.verdict, VERDICTS.INCONCLUSIVE);
  assert.ok(pair.blockers.some(b => b.code === 'insufficient-pre-pairs'));
});

test('辐照为零的点不参与性能比计算', () => {
  const dataset = makeDataset();
  for (const r of dataset.readings) if (r.stamp === 10) r.irradiance = 0;
  const pair = evaluatePair(dataset, 'T', 'R');
  assert.equal(pair.sampleCounts.pre, 2);
});

test('部分覆盖时结论只外推到已清区域', () => {
  const partial = coverageScope({
    actualCoverage: 0.5,
    regions: ['upper'],
    splitRegions: ['upper', 'lower'],
  });
  assert.deepEqual(partial.applicableTo, ['upper']);
  assert.deepEqual(partial.uncoveredRegions, ['lower']);
  const none = coverageScope({ actualCoverage: null, regions: [], splitRegions: ['full'] });
  assert.equal(none.code, 'no-coverage-read');
  const negligible = coverageScope({
    actualCoverage: THRESHOLDS.retryCoverage - 0.01,
    regions: [],
    splitRegions: ['full'],
  });
  assert.equal(negligible.code, 'negligible');
});

test('多参考投票：多数支持且无反对票才确认有收益', () => {
  const stamps = { pre: [10, 20, 30], post: [40, 50, 60] };
  const reading = [];
  const emit = (panel, preOut, postOut) => {
    for (const [window, list] of Object.entries(stamps)) {
      for (const stamp of list) {
        reading.push({
          panel, window, stamp,
          output: window === 'pre' ? preOut : postOut, irradiance: 50, cap: false,
        });
      }
    }
  };
  // 每个参考额外提供第二个同窗口时间点，满足最小共同样本数。
  const emit2 = (panel, preOut, postOut) => {
    for (const window of ['pre', 'post']) {
      reading.push({ panel, window, stamp: window === 'pre' ? 35 : 65,
        output: window === 'pre' ? preOut : postOut, irradiance: 50, cap: false });
    }
  };
  emit('T', 40, 48);
  emit('R1', 40, 40); // 支持
  emit('R2', 40, 40); // 支持
  emit('R3', 40, 48); // 无差异，方向不明
  emit2('T', 40, 48);
  emit2('R1', 40, 40);
  emit2('R2', 40, 40);
  emit2('R3', 40, 48);
  const dataset = normalize({
    panels: [
      { id: 'T', family: 'X', fit: 2 },
      { id: 'R1', family: 'X', fit: 2 },
      { id: 'R2', family: 'X', fit: 2 },
      { id: 'R3', family: 'X', fit: 2 },
    ],
    reading,
    clean: [
      { job: 'J1', panel: 'T', state: 'route-complete' },
      { job: 'J1', panel: 'T', state: 'coverage-read', actualCoverage: 1 },
    ],
    treatment: { splitRegions: ['full'], actual: ['full'] },
    visits: { available: 0, options: [] },
  });
  const job = dataset.jobs[0];
  const evaluation = evaluateJob(dataset, job);
  assert.equal(evaluation.verdict, VERDICTS.SUPPORTED);
  assert.equal(evaluation.votes[VERDICTS.SUPPORTED], 2);
  assert.equal(evaluation.votes[VERDICTS.INCONCLUSIVE], 1);
});

test('同窗口复测模式用横截面归一化，单时点配对即可判定', () => {
  const records = {
    panels: [
      { id: 'T', family: 'X', fit: 2 },
      { id: 'R', family: 'X', fit: 2 },
    ],
    reading: [
      { panel: 'T', window: 'recheck', kind: 'recheck', stamp: 99, output: 43, irradiance: 65, cap: false },
      { panel: 'R', window: 'recheck', kind: 'recheck', stamp: 99, output: 40, irradiance: 65, cap: false },
    ],
    clean: [{ job: 'J1', panel: 'T', state: 'route-complete' }],
    visits: { available: 0, options: [] },
  };
  const dataset = normalize(records);
  const pair = evaluatePair(dataset, 'T', 'R', { postWindow: 'recheck' });
  assert.equal(pair.mode, 'same-window-recheck');
  assert.equal(pair.eligible, true);
  assert.equal(pair.verdict, VERDICTS.SUPPORTED);
});
