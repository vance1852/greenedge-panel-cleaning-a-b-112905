import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runPipeline } from './pipeline.mjs';
import { readInput } from './input.mjs';
import { decodeSessions } from './wire-codec.mjs';

test('端到端：现有 fixture 初判待复测，接入复测后支持收益但因半覆盖扩大待检', async () => {
  const { records } = await readInput('fixtures');
  const wire = JSON.parse(await readFile('fixtures/wire.json', 'utf8'));

  const before = runPipeline(records, { wireSessions: wire });
  const c7before = before.jobs.find(j => j.job === 'C7');
  assert.equal(c7before.verdict, 'inconclusive');
  assert.equal(c7before.decision.decision, 'pending-recheck');
  // 限额串 B 保留在拒绝参考里并写明 cap 阻塞
  assert.ok(c7before.ineligibleEvidence.some(e => e.reference === 'B'
    && e.blockers.some(b => b.code.startsWith('cap'))));
  assert.deepEqual(before.recheckPlan.selected, ['pair-B-uncapped']);

  const after = runPipeline(records, { wireSessions: wire, recheckApplied: true });
  const c7after = after.jobs.find(j => j.job === 'C7');
  assert.equal(c7after.verdict, 'supported-benefit');
  assert.equal(c7after.decision.decision, 'expand-inspection');
  assert.deepEqual(c7after.coverage.scope.applicableTo, ['upper']);
  assert.deepEqual(c7after.coverage.scope.uncoveredRegions, ['lower']);
  // 原始配对数据可追溯到来源记录
  const pair = c7after.evidence[0];
  assert.equal(pair.rawPairs.post[0].treated.source, 'late-matched');
  assert.equal(pair.rawPairs.post[0].reference.source, 'late');
});

test('端到端：第二批组件 C8 确认、C9 重试，F 因限额与更换被拒绝', async () => {
  const { records } = await readInput('fixtures-batch2');
  const wire = JSON.parse(await readFile('fixtures-batch2/wire.json', 'utf8'));
  const report = runPipeline(records, { wireSessions: wire });

  const c8 = report.jobs.find(j => j.job === 'C8');
  assert.equal(c8.verdict, 'supported-benefit');
  assert.equal(c8.decision.decision, 'confirm');
  assert.ok(c8.referenceGroup.some(r => r.panel === 'E'));

  const c9 = report.jobs.find(j => j.job === 'C9');
  assert.equal(c9.decision.decision, 'arrange-retry');
  assert.equal(c9.coverage.scope.code, 'no-coverage-read');

  // F 在两个工单的证据里都因 cap-interval / replaced 被排除
  const rejected = [...c8.ineligibleEvidence, ...c9.ineligibleEvidence]
    .filter(e => e.reference === 'F');
  assert.ok(rejected.some(e => e.blockers.some(b => b.code === 'cap-interval')));
  assert.ok(rejected.some(e => e.blockers.some(b => b.code === 'replaced-before')));

  // 没有待证工单需要复测，唯一一次机会保留
  assert.deepEqual(report.recheckPlan.selected, []);
});

test('网关报文读数与 records 同键时 wire 优先，且全部读数可解码', async () => {
  const { records } = await readInput('fixtures-batch2');
  const wire = JSON.parse(await readFile('fixtures-batch2/wire.json', 'utf8'));
  const messages = decodeSessions(wire);
  assert.equal(messages.length, 43);
  const report = runPipeline(records, { wireSessions: wire });
  assert.equal(report.dataset.readingCount, messages.length);
  assert.ok(report.dataset.cappedSamples.every(s => s.source === 'wire'));
});

test('重跑确定性：同一资料两次报告除时间戳外逐字段一致', async () => {
  const { records } = await readInput('fixtures-batch2');
  const wire = JSON.parse(await readFile('fixtures-batch2/wire.json', 'utf8'));
  const a = runPipeline(records, { wireSessions: wire });
  const b = runPipeline(records, { wireSessions: wire });
  delete a.generatedAt;
  delete b.generatedAt;
  assert.deepEqual(a, b);
});

test('追溯信息含已清区域、可用参考组与原始配对数据', async () => {
  const { records } = await readInput('fixtures-batch2');
  const wire = JSON.parse(await readFile('fixtures-batch2/wire.json', 'utf8'));
  const report = runPipeline(records, { wireSessions: wire });
  const c8 = report.jobs.find(j => j.job === 'C8');
  assert.deepEqual(c8.coverage.scope.applicableTo, ['upper', 'lower']);
  assert.ok(c8.referenceGroup.length >= 1);
  assert.ok(c8.evidence[0].rawPairs.pre.length >= 2);
  assert.ok(c8.evidence[0].rawPairs.post.length >= 2);
});
