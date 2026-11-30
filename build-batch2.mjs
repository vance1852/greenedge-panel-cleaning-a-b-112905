// 第二批组件资料生成器：纯合成数据，确定性种子保证可逐字节复算。
// 运行 node build-batch2.mjs 生成 fixtures-batch2/，不触碰任何实体设备。
import { mkdir, writeFile, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { mulberry32 } from './prng.mjs';
import { buildScenario, toEnvelopes } from './telemetry.mjs';
import { encodeSessions } from './wire-codec.mjs';

const OUT = 'fixtures-batch2';

// 场景设计：
// D 是 C8 清洁组件（同组 E 做参考，全程未限额）；F 在 post 进入限额且在 pre 后被更换；
// G 的 C9 只有路线完成、没有 coverage-read，用于验证“路线完成≠有效覆盖”。
const scenario = {
  name: 'batch2',
  seed: 'park-pv-2026-11',
  windows: [
    { name: 'pre', base: 5000, step: 60, samples: 4, peak: 80 },
    { name: 'post', base: 6440, step: 60, samples: 4, peak: 80 },
    { name: 'recheck', base: 6920, step: 60, samples: 3, peak: 78 },
  ],
  panels: [
    { id: 'D', family: 'X', fit: 2 },
    { id: 'E', family: 'X', fit: 2 },
    { id: 'F', family: 'X', fit: 2 },
    { id: 'G', family: 'Y', fit: 1 },
  ],
  soiling: { D: 0.18, E: 0.12, F: 0.12, G: 0.15 },
  cleaning: [
    { panel: 'D', lift: 0.8, coverage: 1, afterWindows: ['post', 'recheck'] },
    { panel: 'G', lift: 0.5, coverage: 0, afterWindows: ['post', 'recheck'] },
  ],
  // F 在 post 第 2、3 点进入逆变器限额。
  caps: [{ panel: 'F', window: 'post', indexes: [1, 2], level: 118 }],
  // F 缺一个 pre 点，模拟成对资料缺口。
  gaps: [{ panel: 'F', window: 'pre', indexes: [3] }],
  replacements: [{ panel: 'F', windowsBefore: ['post', 'recheck'], reason: 'hotspot-module-swap' }],
};

const built = buildScenario(scenario);
const envelopes = toEnvelopes(built);
const rng = mulberry32('wire-split-batch2');
const wire = encodeSessions(envelopes, { rng });

const records = {
  panels: built.panels,
  reading: [], // 遥测全部经网关报文进入，验证 wire 优先路径
  clean: [
    { job: 'C8', panel: 'D', state: 'route-complete' },
    {
      job: 'C8',
      panel: 'D',
      state: 'coverage-read',
      actualCoverage: 1,
    },
    { job: 'C9', panel: 'G', state: 'route-complete' },
  ],
  treatment: {
    plannedCoverage: 1,
    splitRegions: ['upper', 'lower'],
    actual: ['upper', 'lower'],
  },
  // 限额有效期覆盖 post 窗口中段；recheck 窗口在有效期之后。
  caps: [
    {
      panel: 'F',
      window: 'post',
      from: built.windows.find(w => w.name === 'post').stamps[1],
      to: built.windows.find(w => w.name === 'post').stamps[2],
      reason: 'inverter-limit-window',
    },
  ],
  replacements: built.replacements,
  visits: { available: 1 },
  options: [
    { id: 'pair-D-E-recheck', fixtures: ['D', 'E'], constraint: 'same-window' },
    { id: 'pair-D-F-recheck', fixtures: ['D', 'F'], constraint: 'same-window' },
  ],
  scenarioTruth: built.truth,
};

const program = `第二批合成组件：D/C8 全面积清洁，E 为同组参考；F 限额且更换；G/C9 仅路线完成。\n`;

async function main() {
  await rm(OUT, { recursive: true, force: true });
  await mkdir(OUT, { recursive: true });
  const files = {
    'program.txt': Buffer.from(program, 'utf8'),
    'records.json': Buffer.from(JSON.stringify(records, null, 2) + '\n', 'utf8'),
    'wire.json': Buffer.from(JSON.stringify(wire, null, 2) + '\n', 'utf8'),
  };
  // 清单只登记 readInput 强制核对的两份原件；wire.json 由 CLI 单独读取。
  const manifest = {};
  for (const [name, bytes] of Object.entries(files)) {
    await writeFile(join(OUT, name), bytes);
    if (name === 'program.txt' || name === 'records.json') {
      manifest[name] = createHash('sha256').update(bytes).digest('hex');
    }
  }
  await writeFile(join(OUT, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  console.log(JSON.stringify({ out: OUT, readings: built.readings.length, wireSessions: wire.length }, null, 2));
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
