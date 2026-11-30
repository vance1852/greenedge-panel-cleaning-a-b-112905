import test from 'node:test';
import assert from 'node:assert/strict';
import { normalize } from './ingest.mjs';
import { evaluateJob } from './analysis.mjs';
import { planRechecks, optionFeasibility } from './recheck.mjs';
import { acceptJob, acceptAll, DECISIONS } from './workorder.mjs';

// 每窗口两个时间点的配对读数，满足常规 DiD 的最小共同样本数。
function twoSlotReading(rows) {
  const reading = [];
  for (const [panel, kind, output] of rows) {
    for (let slot = 0; slot < 2; slot++) {
      reading.push({ panel, kind, slot, output, irradiance: 50, cap: false });
    }
  }
  return reading;
}

function datasetWith(overrides = {}) {
  const records = {
    panels: [
      { id: 'T', family: 'X', fit: 2 },
      { id: 'R', family: 'X', fit: 2 },
      { id: 'O', family: 'Y', fit: 1 },
    ],
    reading: [
      { panel: 'T', kind: 'pre', output: 40, irradiance: 50, cap: false },
      { panel: 'R', kind: 'pre', output: 40, irradiance: 50, cap: false },
      { panel: 'O', kind: 'pre', output: 20, irradiance: 50, cap: false },
      // post：参考 R 进入限额，处理组没有合格参考
      { panel: 'T', kind: 'post', output: 48, irradiance: 60, cap: false },
      { panel: 'R', kind: 'post', output: 41, irradiance: 60, cap: true },
      { panel: 'O', kind: 'post', output: 24, irradiance: 60, cap: false },
    ],
    clean: [
      { job: 'J1', panel: 'T', state: 'route-complete' },
      { job: 'J1', panel: 'T', state: 'coverage-read', actualCoverage: 1 },
    ],
    treatment: { splitRegions: ['full'], actual: ['full'] },
    visits: {
      available: 1,
      options: [
        { id: 'pair-TR', fixtures: ['T', 'R'], constraint: 'same-window' },
        { id: 'solo-O', fixtures: ['O'], constraint: 'other-family' },
      ],
    },
    ...overrides,
  };
  return normalize(records);
}

test('复测优先选择能让待证工单形成配对的候选', () => {
  const dataset = datasetWith();
  const evaluations = dataset.jobs.map(job => evaluateJob(dataset, job));
  assert.equal(evaluations[0].verdict, 'inconclusive'); // 唯一同族参考被限额挡住
  const plan = planRechecks(dataset, evaluations);
  assert.deepEqual(plan.selected, ['pair-TR']);
  assert.equal(plan.ranking[0].resolves.some(r => r.job === 'J1'), true);
});

test('复测时间槽落在限额有效期内则不可行', () => {
  const dataset = datasetWith({
    caps: [{ panel: 'R', window: 'recheck', from: 90, to: 110, reason: 'limit' }],
  });
  const feasibility = optionFeasibility(
    dataset,
    { id: 'pair-TR', fixtures: ['T', 'R'], constraint: 'same-window' },
    'recheck'
  );
  assert.equal(feasibility.feasible, false);
  assert.ok(feasibility.blockers.some(b => b.code === 'cap-interval'));
});

test('更换组件在复测窗口不可用', () => {
  const dataset = datasetWith({
    replacements: [{ panel: 'R', windowsBefore: ['recheck'], reason: 'swap' }],
  });
  const feasibility = optionFeasibility(
    dataset,
    { id: 'pair-TR', fixtures: ['T', 'R'], constraint: 'same-window' },
    'recheck'
  );
  assert.equal(feasibility.feasible, false);
});

test('没有候选能解除阻塞时保留复测次数，不硬选', () => {
  const dataset = datasetWith({ visits: { available: 1, options: [] } });
  const evaluations = dataset.jobs.map(job => evaluateJob(dataset, job));
  const plan = planRechecks(dataset, evaluations);
  assert.deepEqual(plan.selected, []);
});

test('路线完成但无覆盖读数：安排重试且不消耗复测', () => {
  const dataset = normalize({
    panels: [{ id: 'T', family: 'X', fit: 2 }],
    reading: [],
    clean: [{ job: 'J2', panel: 'T', state: 'route-complete' }],
    visits: { available: 2, options: [] },
  });
  const evaluation = evaluateJob(dataset, dataset.jobs[0]);
  const plan = planRechecks(dataset, [evaluation]);
  const decision = acceptJob(evaluation, plan);
  assert.equal(decision.decision, DECISIONS.RETRY);
  assert.equal(decision.recheckUsed, null);
});

test('支持收益但仅半面积覆盖：扩大待检，结论限定已清区域', () => {
  const records = {
    panels: [
      { id: 'T', family: 'X', fit: 2 },
      { id: 'R', family: 'X', fit: 2 },
    ],
    reading: twoSlotReading([
      ['T', 'pre', 40],
      ['R', 'pre', 40],
      ['T', 'post', 48],
      ['R', 'post', 40],
    ]),
    clean: [
      { job: 'J3', panel: 'T', state: 'route-complete' },
      { job: 'J3', panel: 'T', state: 'coverage-read', actualCoverage: 0.5 },
    ],
    treatment: { splitRegions: ['upper', 'lower'], actual: ['upper'] },
    visits: { available: 0, options: [] },
  };
  const dataset = normalize(records);
  const evaluation = evaluateJob(dataset, dataset.jobs[0]);
  const plan = planRechecks(dataset, [evaluation]);
  const decision = acceptJob(evaluation, plan);
  assert.equal(evaluation.verdict, 'supported-benefit');
  assert.equal(decision.decision, DECISIONS.EXPAND);
  assert.deepEqual(decision.applicableTo, ['upper']);
});

test('全面积覆盖且支持收益：确认工单', () => {
  const records = {
    panels: [
      { id: 'T', family: 'X', fit: 2 },
      { id: 'R', family: 'X', fit: 2 },
    ],
    reading: twoSlotReading([
      ['T', 'pre', 40],
      ['R', 'pre', 40],
      ['T', 'post', 48],
      ['R', 'post', 40],
    ]),
    clean: [
      { job: 'J4', panel: 'T', state: 'route-complete' },
      { job: 'J4', panel: 'T', state: 'coverage-read', actualCoverage: 1 },
    ],
    treatment: { splitRegions: ['full'], actual: ['full'] },
    visits: { available: 0, options: [] },
  };
  const dataset = normalize(records);
  const evaluation = evaluateJob(dataset, dataset.jobs[0]);
  const plan = planRechecks(dataset, [evaluation]);
  assert.equal(acceptJob(evaluation, plan).decision, DECISIONS.CONFIRM);
});

test('可判断无收益时即使覆盖完整也不确认，转扩大待检', () => {
  const records = {
    panels: [
      { id: 'T', family: 'X', fit: 2 },
      { id: 'R', family: 'X', fit: 2 },
    ],
    reading: twoSlotReading([
      ['T', 'pre', 40],
      ['R', 'pre', 40],
      ['T', 'post', 40],
      ['R', 'post', 42],
    ]),
    clean: [
      { job: 'J5', panel: 'T', state: 'route-complete' },
      { job: 'J5', panel: 'T', state: 'coverage-read', actualCoverage: 1 },
    ],
    treatment: { splitRegions: ['full'], actual: ['full'] },
    visits: { available: 0, options: [] },
  };
  const dataset = normalize(records);
  const evaluation = evaluateJob(dataset, dataset.jobs[0]);
  const plan = planRechecks(dataset, [evaluation]);
  const decision = acceptJob(evaluation, plan);
  assert.equal(evaluation.verdict, 'no-benefit');
  assert.equal(decision.decision, DECISIONS.EXPAND);
});

test('acceptAll 逐工单返回决策', () => {
  const dataset = datasetWith();
  const evaluations = dataset.jobs.map(job => evaluateJob(dataset, job));
  const plan = planRechecks(dataset, evaluations);
  const decisions = acceptAll(evaluations, plan, { recheckApplied: false });
  assert.equal(decisions[0].job, 'J1');
  assert.equal(decisions[0].decision, DECISIONS.PENDING);
});
