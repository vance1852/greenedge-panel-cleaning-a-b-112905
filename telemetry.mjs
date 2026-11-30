// 合成组件遥测：生成同一时窗下的辐照、出力、积灰状态、限额标记与缺口。
// 物理模型为无单位线性模型 output = irradiance * fit * (1 - soiling) + 噪声，
// 清洁通过降低 soiling 体现收益；cap=true 的点表示逆变器限额，实际响应被压低。
import { mulberry32, between, round2 } from './prng.mjs';

// 窗口：pre（清洁前）、post（清洁后）、recheck（复测，复用 post 时窗的辐照曲线）。
export function buildScenario(scenario) {
  const rng = mulberry32(scenario.seed);
  const noise = scenario.noise ?? 0.5;
  const windows = scenario.windows.map(window => ({
    ...window,
    stamps: stampsOf(window),
  }));
  const baseIrradiance = new Map(
    windows.map(window => [
      window.name,
      window.stamps.map((stamp, i) =>
        round2(
          window.irradiance?.[i] ??
            Math.max(0, window.peak * Math.sin(Math.PI * (i + 1) / (window.stamps.length + 1)))
        )
      ),
    ])
  );

  const readings = [];
  for (const panel of scenario.panels) {
    for (const window of windows) {
      const series = baseIrradiance.get(window.name);
      const state = soilingAt(scenario, panel.id, window.name);
      const capRule = findRule(scenario.caps, panel.id, window.name);
      const gapRule = findRule(scenario.gaps, panel.id, window.name);
      series.forEach((irradiance, i) => {
        if (gapRule && gapRule.indexes.includes(i)) return; // 成对资料缺口：直接缺报
        const ideal = irradiance * panel.fit * (1 - state.soiling);
        let output = round2(ideal + between(rng, -noise, noise));
        let cap = false;
        // 限额只在出力高于限额值时生效；低辐照常点不受影响。
        if (capRule && capRule.indexes.includes(i) && output > capRule.level) {
          output = round2(capRule.level + between(rng, -noise, 0));
          cap = true;
        }
        readings.push({
          panel: panel.id,
          window: window.name,
          stamp: window.stamps[i],
          output: Math.max(0, output),
          irradiance,
          cap,
        });
      });
    }
  }

  return {
    scenario: scenario.name,
    seed: scenario.seed,
    windows: windows.map(w => ({ name: w.name, stamps: w.stamps })),
    panels: scenario.panels,
    replacements: scenario.replacements ?? [],
    readings,
    truth: scenarioTruth(scenario), // 仅供测试对照，分析端不得读取
  };
}

function stampsOf(window) {
  if (window.stamps) return window.stamps;
  const out = [];
  for (let i = 0; i < window.samples; i++) out.push(window.base + i * window.step);
  return out;
}

function soilingAt(scenario, panelId, windowName) {
  const initial = scenario.soiling?.[panelId] ?? 0.12;
  const job = scenario.cleaning?.find(c => c.panel === panelId);
  if (!job || !job.afterWindows.includes(windowName)) return { soiling: initial };
  // 清洁后的积灰 = 原积灰 * (1 - lift)，lift 即清洁可恢复的比例。
  return { soiling: round2(initial * (1 - job.lift)), lift: job.lift };
}

function findRule(rules, panelId, windowName) {
  return (rules ?? []).find(r => r.panel === panelId && r.window === windowName);
}

function scenarioTruth(scenario) {
  return (scenario.cleaning ?? []).map(job => ({
    panel: job.panel,
    lift: job.lift,
    expectedCoverage: job.coverage,
  }));
}

// 把合成读数包装成网关信封，并按 session（组件）聚合为连接流。
export function toEnvelopes(built, channel = 'reading') {
  return built.readings.map(record => ({
    channel,
    session: record.panel,
    record,
  }));
}
