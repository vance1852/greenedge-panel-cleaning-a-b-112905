// 配对测证：用处理组件与参考组件的同窗口前后差做差分中的差分（DiD）。
// 关键纪律：限额点(cap)不是未限真实响应，进入限额的串不能在该窗口做参考或处理基准，
// 否则辐照整体抬升会被误记为清洁收益，甚至把结论算反。

export const THRESHOLDS = {
  minCommonSamples: 2, // 常规 DiD 每窗口共同未限样本下限
  minRecheckSamples: 1, // 同窗口复测：一次同时刻未限配对即为有效观测
  benefitRelative: 0.05, // 相对增益 ≥5% 才支持有收益
  noBenefitRelative: -0.02, // 相对增益 ≤-2% 支持无收益；之间为方向不明
  fullCoverage: 0.95, // ≥95% 视为全面积覆盖
  retryCoverage: 0.2, // <20% 视为没有形成有效处理面积
};

const VERDICT = {
  SUPPORTED: 'supported-benefit',
  NO_BENEFIT: 'no-benefit',
  INCONCLUSIVE: 'inconclusive',
};

export function panelReadings(dataset, panelId) {
  return dataset.readings.filter(r => r.panel === panelId);
}

// 组件在某窗口是否被替换：更换后的组件历史配对失效，只能做更换后窗口的参考。
export function isReplacedAt(dataset, panelId, window) {
  return dataset.replacements.some(
    r => r.panel === panelId && r.windowsBefore.includes(window)
  );
}

// 限额有效期：窗口内任一点落在 [from,to] 即视为受限额影响。
export function cappedIntervalAt(dataset, panelId, window) {
  const cap = dataset.caps.find(c => c.panel === panelId && c.window === window);
  if (!cap) return null;
  return cap;
}

function usableSamples(dataset, panelId, window) {
  if (isReplacedAt(dataset, panelId, window)) return [];
  const interval = cappedIntervalAt(dataset, panelId, window);
  return panelReadings(dataset, panelId)
    .filter(r => r.window === window)
    .filter(r => !r.cap)
    .filter(r => r.irradiance > 0)
    .filter(r => !interval || r.stamp < interval.from || r.stamp > interval.to)
    .map(stripInternal);
}

function stripInternal(r) {
  return {
    panel: r.panel,
    window: r.window,
    stamp: r.stamp,
    output: r.output,
    irradiance: r.irradiance,
    cap: r.cap,
    source: r.source,
    key: r.key,
  };
}

// 同一时间戳（或伪时间戳）对齐两侧未限样本。
function joinSamples(treated, reference) {
  const refByStamp = new Map(reference.map(r => [r.stamp, r]));
  const pairs = [];
  for (const t of treated) {
    const mate = refByStamp.get(t.stamp);
    if (mate) pairs.push({ treated: t, reference: mate });
  }
  return pairs;
}

function performanceRatio(samples) {
  // 聚合性能比 = 总出力 / 总辐照，避免逐点比值在低辐照下失真。
  const output = samples.reduce((sum, r) => sum + r.output, 0);
  const irradiance = samples.reduce((sum, r) => sum + r.irradiance, 0);
  return irradiance > 0 ? output / irradiance : null;
}

// 单对（处理组件 t × 参考组件 r）的完整测证，附带原始配对数据以便追溯。
// 常规模式用 pre/post 两窗口做 DiD；postWindow='recheck' 时改走同窗口横截面归一化，
// 适用于限额解除后维护员在同一时窗补测的配对点。
export function evaluatePair(dataset, treatedId, referenceId, options = {}) {
  const preWindow = options.preWindow ?? 'pre';
  const postWindow = options.postWindow ?? 'post';
  const sameWindowRecheck = postWindow === 'recheck';
  const blockers = [];
  const windowsToCheck = sameWindowRecheck ? [postWindow] : [preWindow, postWindow];

  for (const role of [
    { id: treatedId, label: 'treated' },
    { id: referenceId, label: 'reference' },
  ]) {
    // 任一评估窗口前发生更换：该窗口的配对只能代表新组件，历史对齐失效。
    for (const window of windowsToCheck) {
      if (isReplacedAt(dataset, role.id, window)) {
        blockers.push({ code: 'replaced-before', panel: role.id, role: role.label, window });
      }
    }
    for (const window of windowsToCheck) {
      const interval = cappedIntervalAt(dataset, role.id, window);
      const hasCapPoint = panelReadings(dataset, role.id).some(
        r => r.window === window && r.cap
      );
      if (interval || hasCapPoint) {
        blockers.push({
          code: interval ? 'cap-interval' : 'cap-point',
          panel: role.id,
          role: role.label,
          window,
        });
      }
    }
  }

  const tPre = usableSamples(dataset, treatedId, preWindow);
  const tPost = usableSamples(dataset, treatedId, postWindow);
  const rPre = usableSamples(dataset, referenceId, preWindow);
  const rPost = usableSamples(dataset, referenceId, postWindow);

  const prePairs = joinSamples(tPre, rPre);
  const postPairs = joinSamples(tPost, rPost);

  if (sameWindowRecheck) {
    if (postPairs.length < THRESHOLDS.minRecheckSamples) {
      blockers.push({ code: 'insufficient-recheck-pairs', count: postPairs.length });
    }
    const estimate =
      postPairs.length >= THRESHOLDS.minRecheckSamples
        ? crossSectionalEstimate(prePairs, postPairs)
        : null;
    return {
      treated: treatedId,
      reference: referenceId,
      windows: { pre: preWindow, post: postWindow },
      mode: 'same-window-recheck',
      eligible: blockers.length === 0,
      blockers,
      sampleCounts: { pre: prePairs.length, post: postPairs.length },
      estimate,
      verdict: estimate ? classify(estimate.relativeGain) : VERDICT.INCONCLUSIVE,
      rawPairs: { pre: prePairs, post: postPairs },
    };
  }

  if (prePairs.length < THRESHOLDS.minCommonSamples) {
    blockers.push({ code: 'insufficient-pre-pairs', count: prePairs.length });
  }
  if (postPairs.length < THRESHOLDS.minCommonSamples) {
    blockers.push({ code: 'insufficient-post-pairs', count: postPairs.length });
  }

  const estimate =
    prePairs.length >= THRESHOLDS.minCommonSamples &&
    postPairs.length >= THRESHOLDS.minCommonSamples
      ? didEstimate(prePairs, postPairs)
      : null;

  return {
    treated: treatedId,
    reference: referenceId,
    windows: { pre: preWindow, post: postWindow },
    mode: 'difference-in-differences',
    eligible: blockers.length === 0,
    blockers,
    sampleCounts: { pre: prePairs.length, post: postPairs.length },
    estimate,
    verdict: estimate ? classify(estimate.relativeGain) : VERDICT.INCONCLUSIVE,
    rawPairs: { pre: prePairs, post: postPairs },
  };
}

// 同窗口横截面归一化：用 pre 窗口两侧性能比之差修正固有差异，
// 再比较 recheck 窗口同时间点的性能比之差，隔离清洁贡献。
function crossSectionalEstimate(prePairs, postPairs) {
  const tPost = performanceRatio(postPairs.map(p => p.treated));
  const rPost = performanceRatio(postPairs.map(p => p.reference));
  const tPre = prePairs.length ? performanceRatio(prePairs.map(p => p.treated)) : null;
  const rPre = prePairs.length ? performanceRatio(prePairs.map(p => p.reference)) : null;
  const baselineGap = tPre !== null ? tPre - rPre : 0;
  const observedGap = tPost - rPost;
  const did = observedGap - baselineGap;
  const basis = tPre ?? rPre ?? tPost;
  return {
    treatedPr: round4(tPre ?? tPost),
    referencePr: round4(rPre ?? rPost),
    treatedPostPr: round4(tPost),
    referencePostPr: round4(rPost),
    baselineGap: round4(baselineGap),
    observedGap: round4(observedGap),
    did: round4(did),
    relativeGain: basis > 0 ? did / basis : null,
  };
}

function didEstimate(prePairs, postPairs) {
  const tPre = performanceRatio(prePairs.map(p => p.treated));
  const tPost = performanceRatio(postPairs.map(p => p.treated));
  const rPre = performanceRatio(prePairs.map(p => p.reference));
  const rPost = performanceRatio(postPairs.map(p => p.reference));
  const treatedChange = tPost - tPre;
  const referenceChange = rPost - rPre;
  const did = treatedChange - referenceChange; // 差分中的差分（绝对量）
  return {
    treatedPr: round4(tPre),
    referencePr: round4(rPre),
    treatedPostPr: round4(tPost),
    referencePostPr: round4(rPost),
    treatedChange: round4(treatedChange),
    referenceChange: round4(referenceChange),
    did: round4(did),
    relativeGain: tPre > 0 ? did / tPre : null,
  };
}

function classify(relativeGain) {
  if (relativeGain === null) return VERDICT.INCONCLUSIVE;
  if (relativeGain >= THRESHOLDS.benefitRelative) return VERDICT.SUPPORTED;
  if (relativeGain <= THRESHOLDS.noBenefitRelative) return VERDICT.NO_BENEFIT;
  return VERDICT.INCONCLUSIVE;
}

// 候选参考筛选：同窗口未限额、未在窗口前更换、且两侧窗口都有足够共同样本。
export function eligibleReferences(dataset, treatedId, options = {}) {
  const out = [];
  for (const panel of dataset.panels) {
    if (panel.id === treatedId) continue;
    const result = evaluatePair(dataset, treatedId, panel.id, options);
    if (result.eligible) {
      out.push({
        panel: panel.id,
        family: panel.family,
        fit: panel.fit,
        sampleCounts: result.sampleCounts,
      });
    }
  }
  // 同族、同 fit 的参考优先：响应特性更接近，差分假设更稳。
  const treated = dataset.panels.find(p => p.id === treatedId);
  return out.sort((a, b) => {
    const score = c =>
      (c.family === treated?.family ? 2 : 0) + (c.fit === treated?.fit ? 1 : 0);
    return score(b) - score(a);
  });
}

// 一张工单的测证汇总：跨所有候选参考投票，保留每对的原始配对数据，
// 不合格参考（限额、更换、缺口）同样保留并写明阻塞原因，保证结论可追溯。
export function evaluateJob(dataset, job, options = {}) {
  const allPairResults = dataset.panels
    .filter(panel => panel.id !== job.panel)
    .map(panel => evaluatePair(dataset, job.panel, panel.id, options));
  const pairResults = allPairResults.filter(pair => pair.eligible);
  const references = eligibleReferences(dataset, job.panel, options);
  const votes = {
    [VERDICT.SUPPORTED]: 0,
    [VERDICT.NO_BENEFIT]: 0,
    [VERDICT.INCONCLUSIVE]: 0,
  };
  const gains = [];
  for (const pair of pairResults) {
    votes[pair.verdict] += 1;
    if (pair.estimate?.relativeGain !== null && pair.estimate?.relativeGain !== undefined) {
      gains.push(pair.estimate.relativeGain);
    }
  }
  let verdict = VERDICT.INCONCLUSIVE;
  if (pairResults.length > 0) {
    if (votes[VERDICT.SUPPORTED] >= Math.ceil(pairResults.length / 2) && votes[VERDICT.NO_BENEFIT] === 0) {
      verdict = VERDICT.SUPPORTED;
    } else if (votes[VERDICT.NO_BENEFIT] >= Math.ceil(pairResults.length / 2) && votes[VERDICT.SUPPORTED] === 0) {
      verdict = VERDICT.NO_BENEFIT;
    }
  }
  const scope = coverageScope(job);
  return {
    job: job.job,
    panel: job.panel,
    states: job.states,
    actualCoverage: job.actualCoverage,
    scope,
    verdict,
    votes,
    medianRelativeGain: gains.length ? round4(median(gains)) : null,
    references: references.map(r => r.panel),
    pairResults,
    ineligiblePairs: allPairResults.filter(pair => !pair.eligible),
    blockedReasons: allPairResults.flatMap(p =>
      p.blockers.map(b => ({ ...b, reference: p.reference }))
    ),
  };
}

// 部分覆盖时结论可外推范围：只对已清区域成立，未清区域不得套用。
export function coverageScope(job) {
  const coverage = job.actualCoverage;
  if (coverage === null) {
    return { code: 'no-coverage-read', applicableTo: [], note: '无真实覆盖读数，结论无外推对象' };
  }
  if (coverage >= THRESHOLDS.fullCoverage) {
    return { code: 'full', applicableTo: job.splitRegions, note: '全面积覆盖，结论适用于整张组件' };
  }
  if (coverage < THRESHOLDS.retryCoverage) {
    return {
      code: 'negligible',
      applicableTo: [],
      note: '有效处理面积过低，任何收益结论都不成立',
    };
  }
  return {
    code: 'partial',
    applicableTo: job.regions,
    uncoveredRegions: job.splitRegions.filter(region => !job.regions.includes(region)),
    note: `结论仅适用于已清区域 ${job.regions.join('、') || '（部分面积）'}，未清区域需另行复测`,
  };
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function round4(value) {
  return Math.round(value * 10000) / 10000;
}

export const VERDICTS = VERDICT;
