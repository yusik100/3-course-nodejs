/**
 * `make load` / `npm run bench:load`: baseline-прогін S1/S2/S3 на реальному `node dist/index.js`
 * (spec-05, §1–§3).
 *
 * Кожен повтор починається з копії шаблону bench-БД + `migrate:indexes` + `ANALYZE` і нового процесу
 * сервера, тому S2 не змінює стан наступних повторів. Основний прогін — `LOG_LEVEL=info` (як прод),
 * після нього один контрольний повтор на `silent`, щоб відокремити ціну логування.
 */

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { SCENARIOS, type ScenarioName, type ScenarioResult } from './client.js';
import { benchPaths, ensureBenchDirectories, ensureDirectory, requireBuiltDist } from './paths.js';
import {
  buildLoadReport,
  renderLoadReportMarkdown,
  type LoadReportConfig,
  type RepeatResult,
} from './report.js';
import {
  cleanupWorkingDatabase,
  prepareWorkingDatabase,
  runScenarioWithServer,
  stopServerQuietly,
  type ScenarioSettings,
} from './runner.js';
import { ensureBenchTemplate, formatSeedSummary } from './seed.js';
import { startBenchServer } from './server.js';
import { loadBenchSettings, type LoadSettings } from './settings.js';

const write = (line: string): void => {
  process.stdout.write(`${line}\n`);
};

const formatScenarioLine = (scenario: ScenarioName, result: ScenarioResult): string => {
  const { client, server } = result;
  const health = client.health === undefined ? '' : ` healthP99=${client.health.latencyMs.p99}ms`;

  return (
    `  ${scenario}: rps=${client.rps} p50=${client.latencyMs.p50}ms p95=${client.latencyMs.p95}ms ` +
    `p99=${client.latencyMs.p99}ms errors=${client.errors} cpu=${server.cpuUtilizationPct}% ` +
    `elu=${server.eluUtilizationPct}% elP99=${server.eventLoopDelayMs.p99}ms ` +
    `rssPeak=${server.memory.rssPeakMb}MB${health}`
  );
};

const runRepeat = async (options: {
  readonly label: string;
  readonly repeat: number;
  readonly logLevel: string;
  readonly settings: LoadSettings;
}): Promise<RepeatResult> => {
  const { settings } = options;
  const scenarioSettings: ScenarioSettings = {
    durationMs: settings.durationMs,
    warmupMs: settings.warmupMs,
    concurrency: settings.concurrency,
    requestTimeoutMs: settings.requestTimeoutMs,
    healthIntervalMs: settings.healthIntervalMs,
  };

  const dbPath = prepareWorkingDatabase(`bench-${options.label}-r${options.repeat}.db`);
  const probeFile = join(benchPaths.runDir, `probe-${options.label}-r${options.repeat}.json`);
  ensureDirectory(benchPaths.runDir);

  try {
    const server = await startBenchServer({
      dbPath,
      logLevel: options.logLevel,
      probeFile,
    });
    try {
      const s1 = await runScenarioWithServer(server, 'S1', scenarioSettings);
      const s2 = await runScenarioWithServer(server, 'S2', scenarioSettings);
      const s3 = await runScenarioWithServer(server, 'S3', scenarioSettings);
      return {
        repeat: options.repeat,
        logLevel: options.logLevel,
        scenarios: { S1: s1, S2: s2, S3: s3 },
      };
    } finally {
      await stopServerQuietly(server);
    }
  } finally {
    cleanupWorkingDatabase(dbPath);
  }
};

const main = async (): Promise<void> => {
  ensureBenchDirectories();
  requireBuiltDist();
  const seeded = ensureBenchTemplate();
  if (seeded !== undefined) write(formatSeedSummary(seeded));

  const settings = loadBenchSettings();
  const reportConfig: LoadReportConfig = {
    repeats: settings.repeats,
    durationMs: settings.durationMs,
    warmupMs: settings.warmupMs,
    concurrency: settings.concurrency,
    healthIntervalMs: settings.healthIntervalMs,
    requestTimeoutMs: settings.requestTimeoutMs,
    logLevel: settings.logLevel,
    controlLogLevel: settings.controlLogLevel,
  };

  write(
    `[load] S1/S2/S3 на node dist/index.js: repeats=${settings.repeats}, ` +
      `duration=${settings.durationMs}ms, warmup=${settings.warmupMs}ms, ` +
      `concurrency=${settings.concurrency}`,
  );

  const repeats: RepeatResult[] = [];
  for (let repeat = 1; repeat <= settings.repeats; repeat += 1) {
    write(`[load] info repeat ${repeat}/${settings.repeats} (LOG_LEVEL=${settings.logLevel})...`);
    const result = await runRepeat({
      label: 'info',
      repeat,
      logLevel: settings.logLevel,
      settings,
    });
    repeats.push(result);
    for (const scenario of SCENARIOS)
      write(formatScenarioLine(scenario, result.scenarios[scenario]));
  }

  write(`[load] silent control (LOG_LEVEL=${settings.controlLogLevel})...`);
  const silentControl = await runRepeat({
    label: 'silent',
    repeat: 1,
    logLevel: settings.controlLogLevel,
    settings,
  });
  for (const scenario of SCENARIOS) {
    write(formatScenarioLine(scenario, silentControl.scenarios[scenario]));
  }

  const report = buildLoadReport({ config: reportConfig, repeats, silentControl });
  const markdown = renderLoadReportMarkdown(report);

  writeFileSync(benchPaths.loadReportJson, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  writeFileSync(benchPaths.loadReportMd, markdown, 'utf8');

  write('');
  write(markdown);
  write(`Звіт: ${benchPaths.loadReportMd}`);
  write(`JSON: ${benchPaths.loadReportJson}`);
};

await main();
