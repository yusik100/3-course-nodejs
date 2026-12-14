/**
 * Перцентилі та агрегати для звітів бенчмарку (spec-05, §2–§3).
 */

export type LatencySummary = {
  readonly min: number;
  readonly p50: number;
  readonly p95: number;
  readonly p99: number;
  readonly max: number;
};

export type MetricRange = {
  readonly min: number;
  readonly median: number;
  readonly max: number;
};

export const roundTo = (value: number, digits = 2): number => {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
};

const at = (values: readonly number[], index: number): number => values[index] ?? 0;

const percentileOfSorted = (sorted: readonly number[], percentile: number): number => {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil((percentile / 100) * sorted.length) - 1;
  return at(sorted, Math.min(sorted.length - 1, Math.max(0, rank)));
};

export const summarizeLatency = (samples: readonly number[]): LatencySummary => {
  if (samples.length === 0) return { min: 0, p50: 0, p95: 0, p99: 0, max: 0 };
  const sorted = [...samples].sort((left, right) => left - right);
  return {
    min: roundTo(at(sorted, 0)),
    p50: roundTo(percentileOfSorted(sorted, 50)),
    p95: roundTo(percentileOfSorted(sorted, 95)),
    p99: roundTo(percentileOfSorted(sorted, 99)),
    max: roundTo(at(sorted, sorted.length - 1)),
  };
};

export const minMedianMax = (values: readonly number[]): MetricRange => {
  if (values.length === 0) return { min: 0, median: 0, max: 0 };
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  const median =
    sorted.length % 2 === 0
      ? (at(sorted, middle - 1) + at(sorted, middle)) / 2
      : at(sorted, middle);

  return {
    min: roundTo(at(sorted, 0)),
    median: roundTo(median),
    max: roundTo(at(sorted, sorted.length - 1)),
  };
};
