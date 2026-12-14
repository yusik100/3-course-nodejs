/**
 * Спільні кроки `load` і `profile` (spec-05, §2–§4): підготувати робочу копію bench-БД (шаблон → копія →
 * `migrate:indexes` + `ANALYZE`), запустити сценарій із probe-хуками, прибрати за собою.
 */

import { join } from 'node:path';

import {
  runScenario,
  type ScenarioClientConfig,
  type ScenarioHooks,
  type ScenarioName,
  type ScenarioResult,
} from './client.js';
import { applyIndexMigrationAndAnalyze } from './db.js';
import { benchPaths, copyTemplateDatabase, removeDatabaseFiles } from './paths.js';
import type { BenchServerHandle } from './server.js';

export type ScenarioSettings = {
  readonly durationMs: number;
  readonly warmupMs: number;
  readonly concurrency: number;
  readonly requestTimeoutMs: number;
  readonly healthIntervalMs: number;
};

export const prepareWorkingDatabase = (fileName: string): string => {
  const dbPath = join(benchPaths.benchDir, fileName);
  copyTemplateDatabase(benchPaths.templateDb, dbPath);
  applyIndexMigrationAndAnalyze(dbPath);
  return dbPath;
};

export const cleanupWorkingDatabase = (dbPath: string): void => {
  removeDatabaseFiles(dbPath);
};

export const createScenarioHooks = (
  server: BenchServerHandle,
  scenario: ScenarioName,
): ScenarioHooks => ({
  measureStart: () => server.beginSegment(scenario),
  measureEnd: () => server.endSegment(scenario),
});

export const runScenarioWithServer = async (
  server: BenchServerHandle,
  scenario: ScenarioName,
  settings: ScenarioSettings,
): Promise<ScenarioResult> => {
  const config: ScenarioClientConfig = {
    scenario,
    concurrency: settings.concurrency,
    warmupMs: settings.warmupMs,
    durationMs: settings.durationMs,
    requestTimeoutMs: settings.requestTimeoutMs,
    healthIntervalMs: settings.healthIntervalMs,
  };
  return runScenario(server.port, config, createScenarioHooks(server, scenario));
};

export const stopServerQuietly = async (server: BenchServerHandle): Promise<void> => {
  try {
    await server.stop();
  } catch {
    // Помилка зупинки не має маскувати результат сценарію; хвіст логів лишається в handle.logsTail().
  }
};
