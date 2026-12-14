/**
 * Шляхи та FS-хелпери бенчмарк-харнесу (spec-05, §1–§4).
 *
 * Усі артефакти живуть під `reports/perf/` (gitignored), тому бенчмарк ніколи не чіпає `task-tracker.db`,
 * `db:seed` чи старт застосунку. Шаблон bench-БД створює `scripts/bench/seed.ts`, а кожен прогін працює з
 * власною копією, щоб повтори починалися з однакового стану.
 */

import { copyFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = resolve(fileURLToPath(new URL('../../', import.meta.url)));

export const benchPaths = {
  rootDir,
  perfDir: join(rootDir, 'reports', 'perf'),
  benchDir: join(rootDir, 'reports', 'perf', 'bench'),
  runDir: join(rootDir, 'reports', 'perf', 'run'),
  profilesDir: join(rootDir, 'reports', 'perf', 'profiles'),
  templateDb: join(rootDir, 'reports', 'perf', 'bench', 'bench-data.db'),
  loadReportJson: join(rootDir, 'reports', 'perf', 'load-report.json'),
  loadReportMd: join(rootDir, 'reports', 'perf', 'load-report.md'),
  explainReportJson: join(rootDir, 'reports', 'perf', 'explain.json'),
  explainReportMd: join(rootDir, 'reports', 'perf', 'explain.md'),
  profileReportJson: join(rootDir, 'reports', 'perf', 'profile-report.json'),
  profileReportMd: join(rootDir, 'reports', 'perf', 'profile-report.md'),
  distEntry: join(rootDir, 'dist', 'index.js'),
  probeModule: join(rootDir, 'scripts', 'bench', 'probe.mjs'),
} as const;

export const ensureDirectory = (directory: string): void => {
  mkdirSync(directory, { recursive: true });
};

export const removeDatabaseFiles = (dbPath: string): void => {
  for (const suffix of ['', '-wal', '-shm']) {
    rmSync(`${dbPath}${suffix}`, { force: true });
  }
};

/** Копіює шаблон bench-БД у робочий файл; `-wal`/`-shm` від старого запуску прибирає. */
export const copyTemplateDatabase = (source: string, target: string): void => {
  if (!existsSync(source)) {
    throw new Error(`Bench template DB not found at ${source}; run "npm run bench:seed" first`);
  }
  ensureDirectory(dirname(target));
  removeDatabaseFiles(target);
  copyFileSync(source, target);
};

export const ensureBenchDirectories = (): void => {
  ensureDirectory(benchPaths.perfDir);
  ensureDirectory(benchPaths.benchDir);
  ensureDirectory(benchPaths.runDir);
  ensureDirectory(benchPaths.profilesDir);
};

/** Перевірка, що перед бенчмарком зібрано `dist/index.js` (сервер запускається саме з нього). */
export const requireBuiltDist = (): void => {
  if (!existsSync(benchPaths.distEntry)) {
    throw new Error(`"${benchPaths.distEntry}" not found; run "npm run build" first`);
  }
};
