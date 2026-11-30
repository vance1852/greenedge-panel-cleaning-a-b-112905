#!/usr/bin/env node
// 命令行入口：只读本地资料并输出验收报告，不连接、不控制任何实体设备。
//
// 用法：
//   node cli.mjs analyze [资料目录]                跑完整流水线（记录 + 网关报文）
//   node cli.mjs analyze [目录] --recheck          接入复测结果后重跑验收
//   node cli.mjs analyze [目录] --post-window 名称 指定后测窗口
//   node cli.mjs trace [目录] --job 工单号         追溯已清区域、参考组与原始配对
//   node cli.mjs summary [目录]                    只打印输入摘要

import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readInput } from './input.mjs';
import { runPipeline } from './pipeline.mjs';

async function loadBundle(folder) {
  const { records } = await readInput(folder);
  let wireSessions = null;
  try {
    wireSessions = JSON.parse(await readFile(join(folder, 'wire.json'), 'utf8'));
  } catch {
    wireSessions = null; // 没有网关报文的资料目录仍可只基于 records 运行
  }
  return { records, wireSessions };
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const flags = { recheck: false, job: null, postWindow: null };
  const positionals = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--recheck') flags.recheck = true;
    else if (arg === '--job') flags.job = rest[++i];
    else if (arg === '--post-window') flags.postWindow = rest[++i];
    else positionals.push(arg);
  }
  return { command, folder: resolve(positionals[0] ?? 'fixtures'), flags };
}

function printTrace(report, jobId) {
  const job = report.jobs.find(j => j.job === jobId);
  if (!job) throw new Error(`报告中没有工单 ${jobId}`);
  const trace = {
    job: job.job,
    panel: job.panel,
    cleanedRegions: job.coverage.scope.applicableTo,
    uncoveredRegions: job.coverage.scope.uncoveredRegions ?? [],
    actualCoverage: job.coverage.actualCoverage,
    verdict: job.verdict,
    decision: job.decision,
    referenceGroup: job.referenceGroup,
    rawPairedData: job.evidence.map(pair => ({
      reference: pair.reference,
      eligible: pair.eligible,
      blockers: pair.blockers,
      estimate: pair.estimate,
      pre: pair.rawPairs.pre,
      post: pair.rawPairs.post,
    })),
    rejectedReferences: job.ineligibleEvidence.map(pair => ({
      reference: pair.reference,
      blockers: pair.blockers,
      sampleCounts: pair.sampleCounts,
      rawPairs: pair.rawPairs,
    })),
  };
  console.log(JSON.stringify(trace, null, 2));
}

async function main() {
  const { command, folder, flags } = parseArgs(process.argv.slice(2));
  const { records, wireSessions } = await loadBundle(folder);

  if (command === 'summary') {
    console.log(JSON.stringify({
      folder,
      panels: records.panels?.map(p => p.id),
      readings: records.reading?.length ?? 0,
      jobs: [...new Set((records.clean ?? []).map(c => c.job))],
      hasWire: wireSessions !== null,
    }, null, 2));
    return;
  }

  const report = runPipeline(records, {
    wireSessions,
    recheckApplied: flags.recheck,
    postWindow: flags.postWindow,
  });

  if (command === 'trace') {
    printTrace(report, flags.job ?? report.jobs[0]?.job);
    return;
  }

  console.log(JSON.stringify(report, null, 2));
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
