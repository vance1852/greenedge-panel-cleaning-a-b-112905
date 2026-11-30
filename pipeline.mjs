// 端到端流水线与可追溯报告：归一化 → 配对测证 → 复测规划 → 工单验收。
// 报告中每条结论都能回查到已清区域、可用参考组与原始配对数据。

import { normalize } from './ingest.mjs';
import { evaluateJob, eligibleReferences } from './analysis.mjs';
import { planRechecks } from './recheck.mjs';
import { acceptAll } from './workorder.mjs';
import { decodeSessions } from './wire-codec.mjs';

export function runPipeline(records, { wireSessions = null, recheckApplied = false, postWindow } = {}) {
  const wireMessages = wireSessions ? decodeSessions(wireSessions) : [];
  const dataset = normalize(records, wireMessages);
  // 接入复测结果时改用同窗口横截面归一化，原限额 post 点只保留为阻塞证据。
  const effectivePostWindow = postWindow ?? (recheckApplied ? 'recheck' : 'post');

  const evaluations = dataset.jobs.map(job => {
    const evaluation = evaluateJob(dataset, job, { postWindow: effectivePostWindow });
    return {
      ...evaluation,
      referenceGroup: eligibleReferences(dataset, job.panel, { postWindow: effectivePostWindow }),
    };
  });

  const plan = planRechecks(dataset, evaluations, {
    window: recheckApplied ? effectivePostWindow : 'recheck',
  });
  const decisions = acceptAll(evaluations, plan, { recheckApplied });

  return {
    generatedAt: new Date().toISOString(),
    inputs: {
      sources: wireSessions ? ['records.json', 'wire.json'] : ['records.json'],
      recheckApplied,
      postWindow: effectivePostWindow,
    },
    dataset: {
      panels: dataset.panels,
      readingCount: dataset.readings.length,
      cappedSamples: dataset.readings.filter(r => r.cap).map(r => ({
        panel: r.panel,
        window: r.window,
        stamp: r.stamp,
        source: r.source,
        key: r.key,
      })),
      replacements: dataset.replacements,
    },
    jobs: evaluations.map(evaluation => {
      const decision = decisions.find(d => d.job === evaluation.job);
      return {
        job: evaluation.job,
        panel: evaluation.panel,
        verdict: evaluation.verdict,
        votes: evaluation.votes,
        medianRelativeGain: evaluation.medianRelativeGain,
        coverage: {
          actualCoverage: evaluation.actualCoverage,
          scope: evaluation.scope,
        },
        referenceGroup: evaluation.referenceGroup,
        decision,
        evidence: evaluation.pairResults.map(pair => ({
          reference: pair.reference,
          eligible: pair.eligible,
          blockers: pair.blockers,
          sampleCounts: pair.sampleCounts,
          estimate: pair.estimate,
          rawPairs: pair.rawPairs,
        })),
        ineligibleEvidence: evaluation.ineligiblePairs.map(pair => ({
          reference: pair.reference,
          blockers: pair.blockers,
          sampleCounts: pair.sampleCounts,
          rawPairs: pair.rawPairs,
        })),
        blockedReasons: evaluation.blockedReasons,
      };
    }),
    recheckPlan: plan,
  };
}
