/**
 * Звіти бенчмарку: агрегація повторів (min/median/max) і markdown (spec-05, §2–§4).
 */

import { relative } from 'node:path';

import type { ClientScenarioMetrics, ScenarioName, ScenarioResult } from './client.js';
import { BENCH_COUNTS } from './dataset.js';
import { benchPaths } from './paths.js';
import type { ProbeSegmentMetrics } from './server.js';
import { minMedianMax, roundTo, type MetricRange } from './stats.js';

export type DatasetInfo = {
  readonly users: number;
  readonly tickets: number;
  readonly comments: number;
  readonly idempotencyKeys: number;
  readonly templateDb: string;
};

export const benchDatasetInfo = (): DatasetInfo => ({
  users: BENCH_COUNTS.users,
  tickets: BENCH_COUNTS.tickets,
  comments: BENCH_COUNTS.tickets * BENCH_COUNTS.commentsPerTicket,
  idempotencyKeys: BENCH_COUNTS.idempotencyKeys,
  templateDb: benchPaths.templateDb,
});

export type RepeatResult = {
  readonly repeat: number;
  readonly logLevel: string;
  readonly scenarios: Record<ScenarioName, ScenarioResult>;
};

export type LoadReportConfig = {
  readonly repeats: number;
  readonly durationMs: number;
  readonly warmupMs: number;
  readonly concurrency: number;
  readonly healthIntervalMs: number;
  readonly requestTimeoutMs: number;
  readonly logLevel: string;
  readonly controlLogLevel: string;
};

export type ScenarioSummary = {
  readonly rps: MetricRange;
  readonly p50: MetricRange;
  readonly p95: MetricRange;
  readonly p99: MetricRange;
  readonly errorRatePct: MetricRange;
  readonly healthP99: MetricRange | null;
  readonly serverCpuUtilizationPct: MetricRange;
  readonly serverEluUtilizationPct: MetricRange;
  readonly eventLoopDelayP99: MetricRange;
  readonly rssPeakMb: MetricRange;
};

export type LogCost = {
  readonly infoMedianRps: number;
  readonly silentRps: number;
  readonly rpsDropPct: number;
  readonly infoMedianP95: number;
  readonly silentP95: number;
  readonly p95IncreasePct: number;
};

export type LoadReport = {
  readonly generatedAt: string;
  readonly node: string;
  readonly platform: string;
  readonly config: LoadReportConfig;
  readonly dataset: DatasetInfo;
  readonly repeats: readonly RepeatResult[];
  readonly summary: Record<ScenarioName, ScenarioSummary>;
  readonly silentControl: RepeatResult;
  readonly logCost: Record<ScenarioName, LogCost>;
};

const rangeOf = (
  repeats: readonly RepeatResult[],
  scenario: ScenarioName,
  extract: (result: ScenarioResult) => number,
): MetricRange => minMedianMax(repeats.map((repeat) => extract(repeat.scenarios[scenario])));

const summarizeScenario = (
  repeats: readonly RepeatResult[],
  scenario: ScenarioName,
): ScenarioSummary => {
  const healthValues = repeats
    .map((repeat) => repeat.scenarios[scenario].client.health?.latencyMs.p99)
    .filter((value): value is number => value !== undefined);

  return {
    rps: rangeOf(repeats, scenario, (result) => result.client.rps),
    p50: rangeOf(repeats, scenario, (result) => result.client.latencyMs.p50),
    p95: rangeOf(repeats, scenario, (result) => result.client.latencyMs.p95),
    p99: rangeOf(repeats, scenario, (result) => result.client.latencyMs.p99),
    errorRatePct: rangeOf(repeats, scenario, (result) => result.client.errorRatePct),
    healthP99: healthValues.length === 0 ? null : minMedianMax(healthValues),
    serverCpuUtilizationPct: rangeOf(
      repeats,
      scenario,
      (result) => result.server.cpuUtilizationPct,
    ),
    serverEluUtilizationPct: rangeOf(
      repeats,
      scenario,
      (result) => result.server.eluUtilizationPct,
    ),
    eventLoopDelayP99: rangeOf(repeats, scenario, (result) => result.server.eventLoopDelayMs.p99),
    rssPeakMb: rangeOf(repeats, scenario, (result) => result.server.memory.rssPeakMb),
  };
};

const computeLogCost = (info: ScenarioSummary, silent: ScenarioResult): LogCost => {
  const infoMedianRps = info.rps.median;
  const silentRps = silent.client.rps;
  const infoMedianP95 = info.p95.median;
  const silentP95 = silent.client.latencyMs.p95;

  return {
    infoMedianRps,
    silentRps,
    rpsDropPct: silentRps > 0 ? roundTo(((silentRps - infoMedianRps) / silentRps) * 100) : 0,
    infoMedianP95,
    silentP95,
    p95IncreasePct: silentP95 > 0 ? roundTo(((infoMedianP95 - silentP95) / silentP95) * 100) : 0,
  };
};

export const buildLoadReport = (options: {
  readonly config: LoadReportConfig;
  readonly repeats: readonly RepeatResult[];
  readonly silentControl: RepeatResult;
}): LoadReport => {
  const summary: Record<ScenarioName, ScenarioSummary> = {
    S1: summarizeScenario(options.repeats, 'S1'),
    S2: summarizeScenario(options.repeats, 'S2'),
    S3: summarizeScenario(options.repeats, 'S3'),
  };

  const logCost: Record<ScenarioName, LogCost> = {
    S1: computeLogCost(summary.S1, options.silentControl.scenarios.S1),
    S2: computeLogCost(summary.S2, options.silentControl.scenarios.S2),
    S3: computeLogCost(summary.S3, options.silentControl.scenarios.S3),
  };

  return {
    generatedAt: new Date().toISOString(),
    node: process.version,
    platform: `${process.platform} ${process.arch}`,
    config: options.config,
    dataset: benchDatasetInfo(),
    repeats: options.repeats,
    summary,
    silentControl: options.silentControl,
    logCost,
  };
};

const formatRange = (range: MetricRange, digits = 2): string =>
  `${range.min.toFixed(digits)} / ${range.median.toFixed(digits)} / ${range.max.toFixed(digits)}`;

const formatRangeOrDash = (range: MetricRange | null, digits = 2): string =>
  range === null ? '—' : formatRange(range, digits);

const scenarioSummaryRows = (
  scenario: ScenarioName,
  summary: ScenarioSummary,
): readonly string[] => [
  `| ${scenario} | RPS | ${formatRange(summary.rps)} |`,
  `| ${scenario} | p50, ms | ${formatRange(summary.p50)} |`,
  `| ${scenario} | p95, ms | ${formatRange(summary.p95)} |`,
  `| ${scenario} | p99, ms | ${formatRange(summary.p99)} |`,
  `| ${scenario} | error, % | ${formatRange(summary.errorRatePct)} |`,
  `| ${scenario} | health p99, ms | ${formatRangeOrDash(summary.healthP99)} |`,
  `| ${scenario} | server CPU, % | ${formatRange(summary.serverCpuUtilizationPct)} |`,
  `| ${scenario} | server ELU, % | ${formatRange(summary.serverEluUtilizationPct)} |`,
  `| ${scenario} | event-loop delay p99, ms | ${formatRange(summary.eventLoopDelayP99)} |`,
  `| ${scenario} | RSS peak, MB | ${formatRange(summary.rssPeakMb)} |`,
];

export const renderLoadReportMarkdown = (report: LoadReport): string => {
  const { config } = report;
  const scenarios = ['S1', 'S2', 'S3'] as const;

  const silentRows = scenarios.flatMap((scenario) => {
    const result = report.silentControl.scenarios[scenario];
    const metrics = result.client;
    const healthP99 = metrics.health === undefined ? '—' : metrics.health.latencyMs.p99.toFixed(2);

    return [
      `| ${scenario} | RPS | ${metrics.rps.toFixed(2)} |`,
      `| ${scenario} | p50 / p95 / p99, ms | ${metrics.latencyMs.p50.toFixed(2)} / ${metrics.latencyMs.p95.toFixed(2)} / ${metrics.latencyMs.p99.toFixed(2)} |`,
      `| ${scenario} | error, % | ${metrics.errorRatePct.toFixed(2)} |`,
      `| ${scenario} | health p99, ms | ${healthP99} |`,
      `| ${scenario} | server CPU / ELU, % | ${result.server.cpuUtilizationPct.toFixed(2)} / ${result.server.eluUtilizationPct.toFixed(2)} |`,
      `| ${scenario} | event-loop delay p99, ms | ${result.server.eventLoopDelayMs.p99.toFixed(2)} |`,
      `| ${scenario} | RSS peak, MB | ${result.server.memory.rssPeakMb.toFixed(2)} |`,
    ];
  });

  const logCostRows = scenarios.map((scenario) => {
    const cost = report.logCost[scenario];
    return `| ${scenario} | ${cost.infoMedianRps.toFixed(2)} | ${cost.silentRps.toFixed(2)} | ${cost.rpsDropPct.toFixed(2)} | ${cost.infoMedianP95.toFixed(2)} | ${cost.silentP95.toFixed(2)} | ${cost.p95IncreasePct.toFixed(2)} |`;
  });

  return [
    '# Бенчмарк Task Tracker API (`make load`)',
    '',
    `- Згенеровано: ${report.generatedAt}`,
    `- Node: ${report.node} · ${report.platform}`,
    `- Прогін: repeats=${config.repeats}, duration=${config.durationMs}ms, warmup=${config.warmupMs}ms, concurrency=${config.concurrency}, healthInterval=${config.healthIntervalMs}ms`,
    `- Рівні логування: основний \`${config.logLevel}\`, контрольний \`${config.controlLogLevel}\``,
    `- Bench-БД: ${report.dataset.users} users / ${report.dataset.tickets} tickets / ${report.dataset.comments} comments / ${report.dataset.idempotencyKeys} idempotency keys (\`${report.dataset.templateDb}\`)`,
    '',
    `## Основний прогін (${config.logLevel}, ${config.repeats} повтори, min / median / max)`,
    '',
    '| Сценарій | Метрика | min / median / max |',
    '| --- | --- | --- |',
    ...scenarios.flatMap((scenario) => scenarioSummaryRows(scenario, report.summary[scenario])),
    '',
    `## Контрольний прогін (${config.controlLogLevel}, 1 повтор)`,
    '',
    '| Сценарій | Метрика | Значення |',
    '| --- | --- | ---: |',
    ...silentRows,
    '',
    '## Ціна логування (info median vs silent)',
    '',
    '| Сценарій | RPS info | RPS silent | RPS drop, % | p95 info, ms | p95 silent, ms | p95 increase, % |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...logCostRows,
    '',
    '> `S3` health p99 — латентність паралельного `GET /health` як клієнтський проксі затримки Event Loop; серверний `event-loop delay p99` — гістограма `monitorEventLoopDelay` у процесі `node dist/index.js`.',
    '> Сирі метрики кожного повтору (`opCounts`, `statusCounts`, `bytesRead`, CPU/RAM/ELU) — у `load-report.json`.',
    '',
  ].join('\n');
};

export type ProfileScenarioReport = {
  readonly scenario: ScenarioName;
  readonly profileFile: string;
  readonly profileSizeBytes: number;
  readonly client: ClientScenarioMetrics;
  readonly server: ProbeSegmentMetrics;
};

export type ProfileReportConfig = {
  readonly durationMs: number;
  readonly warmupMs: number;
  readonly concurrency: number;
  readonly requestTimeoutMs: number;
  readonly healthIntervalMs: number;
  readonly logLevel: string;
};

export type ProfileReport = {
  readonly generatedAt: string;
  readonly node: string;
  readonly platform: string;
  readonly config: ProfileReportConfig;
  readonly dataset: DatasetInfo;
  readonly scenarios: readonly ProfileScenarioReport[];
};

export const buildProfileReport = (options: {
  readonly config: ProfileReportConfig;
  readonly scenarios: readonly ProfileScenarioReport[];
}): ProfileReport => ({
  generatedAt: new Date().toISOString(),
  node: process.version,
  platform: `${process.platform} ${process.arch}`,
  config: options.config,
  dataset: benchDatasetInfo(),
  scenarios: options.scenarios,
});

export const renderProfileReportMarkdown = (report: ProfileReport): string => {
  const rows = report.scenarios.map((entry) => {
    const profilePath = relative(benchPaths.rootDir, entry.profileFile).split('\\').join('/');
    const sizeKb = (entry.profileSizeBytes / 1024).toFixed(1);

    return `| ${entry.scenario} | ${entry.client.rps.toFixed(2)} | ${entry.client.latencyMs.p50.toFixed(2)} / ${entry.client.latencyMs.p95.toFixed(2)} / ${entry.client.latencyMs.p99.toFixed(2)} | ${entry.client.errors} | ${entry.server.cpuUtilizationPct.toFixed(2)} | ${entry.server.eventLoopDelayMs.p99.toFixed(2)} | ${entry.server.memory.rssPeakMb.toFixed(2)} | \`${profilePath}\` (${sizeKb} KB) |`;
  });

  return [
    '# CPU-профіль під навантаженням (`make profile`)',
    '',
    `- Згенеровано: ${report.generatedAt}`,
    `- Node: ${report.node} · ${report.platform}`,
    `- Прогін: duration=${report.config.durationMs}ms, warmup=${report.config.warmupMs}ms, concurrency=${report.config.concurrency}, LOG_LEVEL=${report.config.logLevel}`,
    `- Bench-БД: ${report.dataset.tickets} tickets / ${report.dataset.comments} comments / ${report.dataset.users} users`,
    '',
    '| Сценарій | RPS | p50 / p95 / p99, ms | Помилки | CPU, % | EL delay p99, ms | RSS peak, MB | Профіль |',
    '| --- | ---: | --- | ---: | ---: | ---: | ---: | --- |',
    ...rows,
    '',
    '> Відкрити `.cpuprofile`: Chrome DevTools → Performance → Load profile (або `node --prof-process`, якщо використано `--prof`).',
    '',
  ].join('\n');
};
