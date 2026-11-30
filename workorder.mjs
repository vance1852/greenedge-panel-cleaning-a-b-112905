// 工单验收：路线完成（route-complete）不等于有效覆盖。
// 验收依据真实处理面积（coverage-read）与限额有效期内的复测结果做三选一：
// 确认工单 / 扩大待检 / 安排重试；未取得复测前保持待复测，不提前下结论。

import { THRESHOLDS } from './analysis.mjs';

export const DECISIONS = {
  CONFIRM: 'confirm',
  EXPAND: 'expand-inspection',
  RETRY: 'arrange-retry',
  PENDING: 'pending-recheck',
};

function hasRouteOnly(job) {
  return job.states.includes('route-complete') && !job.states.includes('coverage-read');
}

export function acceptJob(jobEvaluation, plan, options = {}) {
  const coverage = jobEvaluation.actualCoverage;
  const scope = jobEvaluation.scope;
  const recheckApplied = options.recheckApplied === true;
  const recheckOption = plan.selected.find(id => {
    const candidate = plan.ranking.find(r => r.option === id);
    return candidate?.fixtures.includes(jobEvaluation.panel);
  });

  // 1. 没有真实覆盖读数：机器人路线完成不算证据，直接重试，不消耗复测。
  if (coverage === null || hasRouteOnly(jobEvaluation) || scope.code === 'negligible') {
    return {
      job: jobEvaluation.job,
      decision: DECISIONS.RETRY,
      reason: 'route-complete-without-effective-coverage',
      detail: '只有路线完成记录或有效处理面积过低，按未有效覆盖安排重试',
      recheckUsed: null,
    };
  }

  // 2. 收益结论尚不可证：若还有可用复测机会则等待，否则扩大待检。
  if (jobEvaluation.verdict === 'inconclusive') {
    if (!recheckApplied && recheckOption) {
      return {
        job: jobEvaluation.job,
        decision: DECISIONS.PENDING,
        reason: 'awaiting-recheck-pair',
        detail: `等待复测 ${recheckOption} 补齐配对观测后再验收`,
        recheckUsed: recheckOption,
      };
    }
    return {
      job: jobEvaluation.job,
      decision: DECISIONS.EXPAND,
      reason: 'inconclusive-after-recheck',
      detail: '复测后仍无法形成可证结论，扩大待检范围并保留原配对数据',
      recheckUsed: recheckOption ?? null,
    };
  }

  // 3. 可判断无收益：不因覆盖面积而确认，扩大待检排查组件本体或方案。
  if (jobEvaluation.verdict === 'no-benefit') {
    return {
      job: jobEvaluation.job,
      decision: DECISIONS.EXPAND,
      reason: 'no-benefit-verified',
      detail: `参考差分显示无清洁收益（中位相对增益 ${jobEvaluation.medianRelativeGain}），扩大待检`,
      recheckUsed: recheckOption ?? null,
    };
  }

  // 4. 支持有收益 + 全面积覆盖：确认工单。
  if (scope.code === 'full') {
    return {
      job: jobEvaluation.job,
      decision: DECISIONS.CONFIRM,
      reason: 'benefit-with-full-coverage',
      detail: `全面积覆盖且参考差分支持收益（中位相对增益 ${jobEvaluation.medianRelativeGain}）`,
      recheckUsed: recheckOption ?? null,
    };
  }

  // 5. 支持有收益但仅部分覆盖：只确认已清区域，未清区域扩大待检。
  return {
    job: jobEvaluation.job,
    decision: DECISIONS.EXPAND,
    reason: 'benefit-partial-coverage',
    detail: `${scope.note}；已清区域收益成立，未清区域 ${scope.uncoveredRegions.join('、')} 需补做`,
    applicableTo: scope.applicableTo,
    recheckUsed: recheckOption ?? null,
  };
}

export function acceptAll(jobEvaluations, plan, options = {}) {
  return jobEvaluations.map(evaluation => acceptJob(evaluation, plan, options));
}

export { THRESHOLDS };
