/**
 * `make profile` / `npm run bench:profile`: CPU-профіль сервера під навантаженням (spec-05, §4).
 *
 * Для кожного сценарію (або лише `BENCH_SCENARIO=S1|S2|S3`) піднімає окремий
 * `node --cpu-prof --cpu-prof-dir=reports/perf/profiles --cpu-prof-name=<scenario>.cpuprofile dist/index.js`
 * на свіжій копії bench-БД, проганяє warm-up + вимірюваний інтервал і зупиняє процес через probe
 * (`stop` → `process.exit(0)`), щоб профіль гарантовано записався.
 */

import { existsSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { SCENARIOS, type ScenarioName, type ScenarioResult } from './client.js';
import { benchPaths, ensureBenchDirectories, ensureDirectory, requireBuiltDist } from './paths.js';
import {
  buildProfileReport,
  renderProfileReportMarkdown,
  type ProfileReportConfig,
  type ProfileScenarioReport,
} from './report.js';
import {
  cleanupWorkingDatabase,
  prepareWorkingDatabase,
  runScenarioWithServer,
  stopServerQuietly,
} from './runner.js';
import { ensureBenchTemplate, formatSeedSummary } from './seed.js';
import { startBenchServer } from './server.js';
import { readEnvNumber } from './settings.js';

const write = (line: string): void => {
  process.stdout.write(`${line}\n`);
};

const parseScenarioSelection = (): readonly ScenarioName[] => {
  const raw = process.env['BENCH_SCENARIO']?.trim().toUpperCase();
  if (raw === undefined || raw === '') return SCENARIOS;

  const selected = SCENARIOS.find((scenario) => scenario === raw);
  if (selected === undefined) {
    throw new Error(`Invalid BENCH_SCENARIO="${raw}": expected S1, S2 or S3`);
  }
  return [selected];
};

const main = async (): Promise<void> => {
  ensureBenchDirectories();
  requireBuiltDist();
  const seeded = ensureBenchTemplate();
  if (seeded !== undefined) write(formatSeedSummary(seeded));

  const concurrency = Math.trunc(readEnvNumber('BENCH_CONCURRENCY', 8));
  const settings = {
    durationMs: readEnvNumber('BENCH_PROFILE_DURATION_MS', 5_000),
    warmupMs: readEnvNumber('BENCH_WARMUP_MS', 1_000, { allowZero: true }),
    concurrency: concurrency < 1 ? 1 : concurrency,
    requestTimeoutMs: readEnvNumber('BENCH_REQUEST_TIMEOUT_MS', 30_000),
    healthIntervalMs: readEnvNumber('BENCH_HEALTH_INTERVAL_MS', 50),
    logLevel: process.env['BENCH_LOG_LEVEL'] ?? 'info',
  };

  const scenarioSettings = {
    durationMs: settings.durationMs,
    warmupMs: settings.warmupMs,
    concurrency: settings.concurrency,
    requestTimeoutMs: settings.requestTimeoutMs,
    healthIntervalMs: settings.healthIntervalMs,
  };

  ensureDirectory(benchPaths.profilesDir);
  ensureDirectory(benchPaths.runDir);

  const reports: ProfileScenarioReport[] = [];

  for (const scenario of parseScenarioSelection()) {
    const dbPath = prepareWorkingDatabase(`bench-profile-${scenario}.db`);
    const profileName = `${scenario}.cpuprofile`;
    const profileFile = join(benchPaths.profilesDir, profileName);
    const probeFile = join(benchPaths.runDir, `probe-profile-${scenario}.json`);
    rmSync(profileFile, { force: true });

    write(
      `[profile] ${scenario}: duration=${settings.durationMs}ms, warmup=${settings.warmupMs}ms, ` +
        `concurrency=${settings.concurrency}...`,
    );

    let result: ScenarioResult | undefined;
    try {
      const server = await startBenchServer({
        dbPath,
        logLevel: settings.logLevel,
        probeFile,
        profile: { directory: benchPaths.profilesDir, name: profileName },
      });
      try {
        result = await runScenarioWithServer(server, scenario, scenarioSettings);
      } finally {
        await stopServerQuietly(server);
      }
    } finally {
      cleanupWorkingDatabase(dbPath);
    }

    if (result === undefined) {
      throw new Error(`Profile run for ${scenario} produced no result`);
    }
    if (!existsSync(profileFile)) {
      throw new Error(`CPU profile was not written: ${profileFile}`);
    }

    reports.push({
      scenario,
      profileFile,
      profileSizeBytes: statSync(profileFile).size,
      client: result.client,
      server: result.server,
    });
    write(
      `[profile] ${scenario}: rps=${result.client.rps} p95=${result.client.latencyMs.p95}ms ` +
        `cpu=${result.server.cpuUtilizationPct}% profile=${profileFile}`,
    );
  }

  const config: ProfileReportConfig = {
    durationMs: settings.durationMs,
    warmupMs: settings.warmupMs,
    concurrency: settings.concurrency,
    requestTimeoutMs: settings.requestTimeoutMs,
    healthIntervalMs: settings.healthIntervalMs,
    logLevel: settings.logLevel,
  };
  const report = buildProfileReport({ config, scenarios: reports });
  const markdown = renderProfileReportMarkdown(report);

  writeFileSync(benchPaths.profileReportJson, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  writeFileSync(benchPaths.profileReportMd, markdown, 'utf8');

  write('');
  write(markdown);
  write(`Звіт: ${benchPaths.profileReportMd}`);
  write(`JSON: ${benchPaths.profileReportJson}`);
};

await main();
