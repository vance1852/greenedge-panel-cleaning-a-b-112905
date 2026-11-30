// 复测机会规划：工位只有有限几次复测，优先补能让工单形成可证结论的配对观测。
// 只产出建议与排程，不向设备下发任何指令。

import { cappedIntervalAt, isReplacedAt, panelReadings, THRESHOLDS } from './analysis.mjs';

// 单个候选复测在指定窗口是否可行：两侧组件未被更换、时间槽不落在限额有效期内。
export function optionFeasibility(dataset, option, window = 'recheck') {
  const blockers = [];
  for (const panelId of option.fixtures) {
    if (isReplacedAt(dataset, panelId, window)) {
      blockers.push({ code: 'replaced', panel: panelId });
    }
    const interval = cappedIntervalAt(dataset, panelId, window);
    if (interval) blockers.push({ code: 'cap-interval', panel: panelId, interval });
  }
  if (option.constraint === 'other-family') {
    const families = new Set(
      option.fixtures.map(id => dataset.panels.find(p => p.id === id)?.family)
    );
    if (families.size < 2) blockers.push({ code: 'single-family-only', option: option.id });
  }
  return { option: option.id, feasible: blockers.length === 0, blockers };
}

// 复测能补上的缺口：某窗口现存共同未限样本不足，或该配对当前没有合格参考。
function pairGap(dataset, treatedId, referenceId, window) {
  const minSamples =
    window === 'recheck' ? THRESHOLDS.minRecheckSamples : THRESHOLDS.minCommonSamples;
  const usable = panelId =>
    panelReadings(dataset, panelId)
      .filter(r => r.window === window && !r.cap && r.irradiance > 0)
      .filter(r => {
        const interval = cappedIntervalAt(dataset, panelId, window);
        return !interval || r.stamp < interval.from || r.stamp > interval.to;
      });
  const treated = usable(treatedId);
  const reference = usable(referenceId);
  const stamps = new Set(reference.map(r => r.stamp));
  const common = treated.filter(r => stamps.has(r.stamp)).length;
  return {
    window,
    common,
    short: common < minSamples,
  };
}

// 对每张待证工单评估各候选复测的价值：可解除的阻塞数、可形成的新配对数。
export function planRechecks(dataset, jobEvaluations, options = {}) {
  const available = dataset.visits.available;
  const candidates = dataset.visits.options;
  const inconclusiveJobs = jobEvaluations.filter(
    j => j.verdict === 'inconclusive' || j.scope.code === 'partial'
  );

  const scored = candidates.map(option => {
    const feasibility = optionFeasibility(dataset, option, options.window ?? 'recheck');
    const resolves = [];
    for (const job of inconclusiveJobs) {
      if (!option.fixtures.includes(job.panel)) continue;
      const mates = option.fixtures.filter(id => id !== job.panel);
      const gaps = mates.map(mate => pairGap(dataset, job.panel, mate, options.window ?? 'recheck'));
      const createsPair = gaps.some(g => g.short) || job.references.length === 0;
      const unblocks = job.blockedReasons
        .filter(b => b.code.startsWith('cap') || b.code.startsWith('insufficient'))
        .filter(b => option.fixtures.includes(b.panel) || mates.includes(b.reference)).length;
      if (feasibility.feasible && (createsPair || unblocks > 0)) {
        resolves.push({ job: job.job, unblocks, createsPair });
      }
    }
    return {
      option: option.id,
      fixtures: option.fixtures,
      constraint: option.constraint,
      feasibility,
      resolves,
      value: resolves.reduce((sum, r) => sum + r.unblocks + (r.createsPair ? 2 : 0), 0),
    };
  });

  // 价值高者优先；同价值时优先同窗口同组配对（same-window 约束更稳）。
  // 价值为 0 的候选不入选：有限复测次数只花在能让工单形成可证结论的观测上。
  const ranking = scored
    .filter(s => s.feasibility.feasible && s.value > 0)
    .sort((a, b) => {
      if (b.value !== a.value) return b.value - a.value;
      return Number(b.constraint === 'same-window') - Number(a.constraint === 'same-window');
    });

  const selected = [];
  let budget = available;
  for (const item of ranking) {
    if (budget <= 0) break;
    selected.push(item.option);
    budget -= 1;
  }

  return {
    available,
    ranking,
    selected,
    deferred: scored.filter(s => !selected.includes(s.option)).map(s => s.option),
    note:
      selected.length === 0
        ? '现有复测机会均无法让待证工单形成可证结论，不消耗复测次数'
        : `按可证工单数优先，使用 ${selected.length}/${available} 次复测`,
  };
}
