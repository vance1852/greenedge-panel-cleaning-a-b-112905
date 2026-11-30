import test from 'node:test';
import assert from 'node:assert/strict';
import { hashSeed, mulberry32, between } from './prng.mjs';
import { buildScenario, toEnvelopes } from './telemetry.mjs';
import { encodeSessions, decodeSessions, createStreamDecoder } from './wire-codec.mjs';

const baseScenario = {
  name: 'unit',
  seed: 'fixed-seed',
  windows: [
    { name: 'pre', base: 100, step: 10, samples: 3, peak: 60 },
    { name: 'post', base: 200, step: 10, samples: 3, peak: 60 },
  ],
  panels: [
    { id: 'T', family: 'X', fit: 2 },
    { id: 'R', family: 'X', fit: 2 },
  ],
  soiling: { T: 0.2, R: 0.1 },
  cleaning: [{ panel: 'T', lift: 0.75, coverage: 1, afterWindows: ['post'] }],
};

test('同一种子逐字节复算，不同种子产生不同噪声', () => {
  const a = buildScenario(baseScenario);
  const b = buildScenario({ ...baseScenario });
  assert.deepEqual(a.readings, b.readings);
  const c = buildScenario({ ...baseScenario, seed: 'other-seed' });
  assert.notDeepEqual(a.readings, c.readings);
});

test('清洁组件 post 窗口性能比相对 pre 抬升，参考组件基本不变', () => {
  const built = buildScenario(baseScenario);
  const pr = (panel, window) => {
    const rows = built.readings.filter(r => r.panel === panel && r.window === window && !r.cap);
    return rows.reduce((s, r) => s + r.output, 0) / rows.reduce((s, r) => s + r.irradiance, 0);
  };
  assert.ok(pr('T', 'post') > pr('T', 'pre'));
  assert.ok(Math.abs(pr('R', 'post') - pr('R', 'pre')) < 0.03);
});

test('限额点被压低并标记 cap，低辐照点不触发限额', () => {
  const built = buildScenario({
    ...baseScenario,
    caps: [{ panel: 'R', window: 'post', indexes: [1, 2], level: 50 }],
  });
  const post = built.readings.filter(r => r.panel === 'R' && r.window === 'post');
  assert.equal(post[1].cap, true);
  assert.equal(post[2].cap, true);
  assert.equal(post[0].cap, false);
  assert.ok(post[1].output <= 50.5);
});

test('缺口窗口直接缺报对应序号', () => {
  const built = buildScenario({
    ...baseScenario,
    gaps: [{ panel: 'T', window: 'pre', indexes: [0] }],
  });
  const pre = built.readings.filter(r => r.panel === 'T' && r.window === 'pre');
  assert.equal(pre.length, 2);
});

test('辐照为零的夜间点出力非负', () => {
  const built = buildScenario({
    ...baseScenario,
    windows: [
      { name: 'pre', base: 100, step: 10, samples: 2, irradiance: [0, 60] },
      { name: 'post', base: 200, step: 10, samples: 2, irradiance: [0, 60] },
    ],
  });
  for (const reading of built.readings) assert.ok(reading.output >= 0);
});

test('编解码往返一致，且任意分片边界流式解码结果相同', () => {
  const built = buildScenario(baseScenario);
  const rng = mulberry32(hashSeed('split'));
  const sessions = encodeSessions(toEnvelopes(built), { rng });
  const decoded = decodeSessions(sessions);
  assert.equal(decoded.length, built.readings.length);
  assert.deepEqual(decoded.map(m => m.record), built.readings);

  const streamed = [];
  const decoder = createStreamDecoder(m => streamed.push(m));
  const rng2 = mulberry32(hashSeed('split-other'));
  for (const chunks of sessions) {
    const stream = Buffer.concat(chunks.map(c => Buffer.from(c, 'hex')));
    let cursor = 0;
    while (cursor < stream.length) {
      const step = 1 + Math.floor(rng2() * 7);
      decoder.push(stream.subarray(cursor, cursor + step));
      cursor += step;
    }
  }
  decoder.end();
  assert.deepEqual(streamed, decoded);
});

test('截断的报文流报错而不是静默丢弃', () => {
  const sessions = encodeSessions(toEnvelopes(buildScenario(baseScenario)));
  const broken = sessions.map(chunks => {
    const copy = [...chunks];
    const last = copy[copy.length - 1];
    copy[copy.length - 1] = last.slice(0, Math.max(2, last.length - 4));
    return copy;
  });
  assert.throws(() => decodeSessions(broken), /截断/);
});

test('between 与 mulberry32 在固定种子下确定', () => {
  const r1 = mulberry32(7);
  const r2 = mulberry32(7);
  assert.equal(between(r1, 1, 5), between(r2, 1, 5));
});
