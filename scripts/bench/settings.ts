/**
 * Налаштування харнесу зі змінних середовища (spec-05, §2–§3).
 *
 * Значення за замовчуванням — робочий baseline; для швидкої перевірки харнесу достатньо зменшити
 * `BENCH_DURATION_MS`/`BENCH_REPEATS`, не змінюючи розмір bench-БД.
 */

export type LoadSettings = {
  readonly repeats: number;
  readonly durationMs: number;
  readonly warmupMs: number;
  readonly concurrency: number;
  readonly healthIntervalMs: number;
  readonly requestTimeoutMs: number;
  readonly logLevel: string;
  readonly controlLogLevel: string;
};

export const readEnvNumber = (
  name: string,
  fallback: number,
  options: { readonly allowZero?: boolean } = {},
): number => {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  const valid = Number.isFinite(value) && (options.allowZero === true ? value >= 0 : value > 0);
  if (!valid) {
    const expectation = options.allowZero === true ? 'a non-negative number' : 'a positive number';
    throw new Error(`Invalid ${name}="${raw}": expected ${expectation}`);
  }
  return value;
};

export const loadBenchSettings = (): LoadSettings => {
  const repeats = Math.trunc(readEnvNumber('BENCH_REPEATS', 3));
  const concurrency = Math.trunc(readEnvNumber('BENCH_CONCURRENCY', 8));

  return {
    repeats: repeats < 1 ? 1 : repeats,
    durationMs: readEnvNumber('BENCH_DURATION_MS', 5_000),
    warmupMs: readEnvNumber('BENCH_WARMUP_MS', 1_000, { allowZero: true }),
    concurrency: concurrency < 1 ? 1 : concurrency,
    healthIntervalMs: readEnvNumber('BENCH_HEALTH_INTERVAL_MS', 50),
    requestTimeoutMs: readEnvNumber('BENCH_REQUEST_TIMEOUT_MS', 30_000),
    logLevel: process.env['BENCH_LOG_LEVEL'] ?? 'info',
    controlLogLevel: 'silent',
  };
};
