// 资料归一化：把 records.json 形态的工位记录与网关报文统一为内部数据集。
// 所有函数纯计算，不触网、不控设备；wire 报文只读取本地回环重放的字节。

// kind 预/post 映射到窗口名；带 stamp 的合成读数可直接使用。
function windowOf(record, index) {
  if (record.window) return record.window;
  if (record.kind === 'pre') return 'pre';
  if (record.kind === 'post') return 'post';
  throw new Error(`读数 ${index} 缺少窗口标识`);
}

// 手工 fixture 没有时间戳：同窗口给相同的本地序号伪时间戳，
// 使不同组件的同序读数落在同一时间点可按窗口对齐；全局序号不参与，避免跨组件撞键。
function stampOf(record, window) {
  if (Number.isFinite(record.stamp)) return record.stamp;
  const slot = record.slot ?? 0;
  return { pre: 1000, post: 2000, recheck: 3000 }[window] + slot * 0.001;
}

function normalizeReading(record, index) {
  const window = windowOf(record, index);
  return {
    panel: record.panel,
    window,
    kind: record.kind ?? (window === 'pre' ? 'pre' : 'post'),
    stamp: stampOf(record, window),
    output: record.output,
    irradiance: record.irradiance,
    cap: record.cap === true,
    source: record.source ?? 'records',
    key: record.key ?? null,
  };
}

// 网关信封（channel/session/record）转为同结构读数；record 内可带 window 或 kind。
export function fromWireMessages(messages) {
  return messages
    .filter(m => m.channel === 'reading' && m.record)
    .map((m, i) => ({
      ...normalizeReading({ ...m.record, source: 'wire', key: `${m.session}#${i}` }, i),
      session: m.session,
    }));
}

// 维护员记录的窗口别名统一到内部窗口名（post-recheck 即限额解除后的 recheck）。
function canonicalWindow(window) {
  return window === 'post-recheck' ? 'recheck' : window;
}

// records.late：复测点带 matchedWith，配对组件的同窗口点一并入库并标记来源。
// 同一批复测共用时间戳，保证同窗口横截面能按时间对齐（维护员同时刻读数）。
function expandLate(late) {
  const out = [];
  for (const [i, record] of (late ?? []).entries()) {
    const window = canonicalWindow(record.window ?? 'recheck');
    const stamp = record.stamp ?? 3000 + i;
    out.push({
      panel: record.panel,
      window,
      kind: 'recheck',
      stamp,
      output: record.output,
      irradiance: record.irradiance,
      cap: record.cap === true,
      source: 'late',
      key: `late-${i}`,
    });
    const mate = record.matchedWith;
    if (mate) {
      out.push({
        panel: mate.panel,
        window: canonicalWindow(mate.window ?? window),
        kind: 'recheck',
        stamp: mate.stamp ?? stamp,
        output: mate.output,
        irradiance: mate.irradiance,
        cap: mate.cap === true,
        source: 'late-matched',
        key: `late-${i}-mate`,
      });
    }
  }
  return out;
}

function normalizeClean(clean, treatment) {
  const jobs = new Map();
  for (const entry of clean ?? []) {
    if (!jobs.has(entry.job)) {
      jobs.set(entry.job, {
        job: entry.job,
        panel: entry.panel,
        states: [],
        actualCoverage: null,
        regions: [],
      });
    }
    const job = jobs.get(entry.job);
    job.states.push(entry.state);
    if (Number.isFinite(entry.actualCoverage)) job.actualCoverage = entry.actualCoverage;
  }
  for (const job of jobs.values()) {
    const regions = treatment?.actual ?? [];
    job.regions = [...regions];
    job.plannedCoverage = treatment?.plannedCoverage ?? 1;
    job.splitRegions = treatment?.splitRegions ?? regions;
  }
  return [...jobs.values()];
}

// 组装规范数据集。wireMessages 存在时其读数优先（同一 panel/window 去重保留 wire）。
export function normalize(records, wireMessages = []) {
  const wireReadings = fromWireMessages(wireMessages);
  const base = withLocalSlots(records.reading ?? []).map(normalizeReading);
  const readings = dedupeReadings([...base, ...expandLate(records.late), ...wireReadings]);

  return {
    panels: records.panels ?? [],
    readings,
    jobs: normalizeClean(records.clean, records.treatment),
    visits: {
      available: records.visits?.available ?? 0,
      options: records.options ?? records.visits?.options ?? [],
    },
    replacements: records.replacements ?? [],
    caps: records.caps ?? [], // [{panel, window, from, to, reason}]
  };
}

// 无时间戳的手工记录按「组件+窗口」出现顺序补本地序号，作为同窗口对齐依据。
function withLocalSlots(rawReadings) {
  const counters = new Map();
  return rawReadings.map(record => {
    if (Number.isFinite(record.stamp)) return record;
    const window = record.window ?? (record.kind === 'pre' ? 'pre' : 'post');
    const key = `${record.panel}|${window}`;
    const slot = counters.get(key) ?? 0;
    counters.set(key, slot + 1);
    return { ...record, slot };
  });
}

function dedupeReadings(readings) {
  const seen = new Map();
  for (const r of readings) {
    const key = `${r.panel}|${r.window}|${r.stamp}`;
    const prev = seen.get(key);
    if (!prev || r.source === 'wire') seen.set(key, r);
  }
  return [...seen.values()].sort((a, b) =>
    a.stamp - b.stamp || a.panel.localeCompare(b.panel)
  );
}
