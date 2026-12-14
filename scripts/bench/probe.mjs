/**
 * Server-side probe для бенчмарк-харнесу (spec-05, §3).
 *
 * Завантажується через `node --import scripts/bench/probe.mjs … dist/index.js` у процес реального сервера,
 * тому міряє саме його: CPU (`process.cpuUsage`), утилізацію event loop (`eventLoopUtilization`), затримку
 * event loop (`monitorEventLoopDelay`) і RAM (`process.memoryUsage`, піки). Керується IPC-командами
 * `begin` / `end` / `stop` від `scripts/bench/server.ts`; на `stop` пише JSON-звіт і завершує процес, щоб
 * `--cpu-prof` встиг скинути профіль на диск.
 */

import { writeFileSync } from 'node:fs';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';

const probeFile = process.env.BENCH_PROBE_FILE;
const sampleIntervalMs = Number(process.env.BENCH_PROBE_INTERVAL_MS ?? '200');
const loopDelay = monitorEventLoopDelay({ resolution: 10 });
loopDelay.enable();

const round = (value, digits = 2) => {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
};

const megabytes = (bytes) => round(bytes / 1024 / 1024);
const nanosecondsToMs = (nanoseconds) => round(nanoseconds / 1e6);

const memorySnapshot = () => {
  const usage = process.memoryUsage();
  return {
    rssMb: megabytes(usage.rss),
    heapUsedMb: megabytes(usage.heapUsed),
    heapTotalMb: megabytes(usage.heapTotal),
    externalMb: megabytes(usage.external),
    arrayBuffersMb: megabytes(usage.arrayBuffers),
  };
};

const loopDelaySnapshot = () => {
  if (loopDelay.count === 0) return { samples: 0, mean: 0, p50: 0, p95: 0, p99: 0, max: 0 };
  return {
    samples: loopDelay.count,
    mean: nanosecondsToMs(loopDelay.mean),
    p50: nanosecondsToMs(loopDelay.percentile(50)),
    p95: nanosecondsToMs(loopDelay.percentile(95)),
    p99: nanosecondsToMs(loopDelay.percentile(99)),
    max: nanosecondsToMs(loopDelay.max),
  };
};

let activeSegment = null;
const completedSegments = [];

const beginSegment = (id) => {
  const memory = memorySnapshot();
  loopDelay.reset();
  activeSegment = {
    id,
    wallStart: performance.now(),
    cpuStart: process.cpuUsage(),
    eluStart: performance.eventLoopUtilization(),
    rssPeakMb: memory.rssMb,
    heapUsedPeakMb: memory.heapUsedMb,
  };
};

const sampler = setInterval(() => {
  if (activeSegment === null) return;
  const memory = memorySnapshot();
  activeSegment.rssPeakMb = Math.max(activeSegment.rssPeakMb, memory.rssMb);
  activeSegment.heapUsedPeakMb = Math.max(activeSegment.heapUsedPeakMb, memory.heapUsedMb);
}, sampleIntervalMs);
sampler.unref();

const endSegment = (id) => {
  if (activeSegment === null || activeSegment.id !== id) {
    throw new Error(`probe: end without matching begin for segment "${id}"`);
  }
  const segment = activeSegment;
  activeSegment = null;

  const wallMs = performance.now() - segment.wallStart;
  const cpu = process.cpuUsage(segment.cpuStart);
  const elu = performance.eventLoopUtilization(segment.eluStart);
  const memory = memorySnapshot();
  const cpuUserMs = cpu.user / 1000;
  const cpuSystemMs = cpu.system / 1000;
  const cpuTotalMs = cpuUserMs + cpuSystemMs;

  return {
    segment: id,
    wallMs: round(wallMs),
    cpuUserMs: round(cpuUserMs),
    cpuSystemMs: round(cpuSystemMs),
    cpuTotalMs: round(cpuTotalMs),
    cpuUtilizationPct: wallMs > 0 ? round((cpuTotalMs / wallMs) * 100) : 0,
    eluActiveMs: round(elu.active),
    eluIdleMs: round(elu.idle),
    eluUtilizationPct: round(elu.utilization * 100),
    eventLoopDelayMs: loopDelaySnapshot(),
    memory: {
      ...memory,
      rssPeakMb: round(segment.rssPeakMb),
      heapUsedPeakMb: round(segment.heapUsedPeakMb),
    },
  };
};

let summaryWritten = false;
const writeSummary = () => {
  if (summaryWritten || probeFile === undefined) return;
  summaryWritten = true;
  writeFileSync(
    probeFile,
    JSON.stringify(
      {
        pid: process.pid,
        finishedAt: new Date().toISOString(),
        segments: completedSegments,
        memory: memorySnapshot(),
        eventLoopDelayMs: loopDelaySnapshot(),
      },
      null,
      2,
    ),
    'utf8',
  );
};

process.on('exit', () => {
  try {
    writeSummary();
  } catch {
    // Сервер уже завершується — помилка запису probe-файлу не має маскувати вихідний код процесу.
  }
});

if (typeof process.send === 'function') {
  process.on('message', (message) => {
    if (typeof message !== 'object' || message === null) return;
    const { type, id } = message;

    if (type === 'begin' && typeof id === 'string') {
      beginSegment(id);
      process.send({ type: 'ack', id });
      return;
    }

    if (type === 'end' && typeof id === 'string') {
      try {
        const metrics = endSegment(id);
        completedSegments.push(metrics);
        process.send({ type: 'result', id, metrics });
      } catch (error) {
        process.send({
          type: 'result',
          id,
          error: error instanceof Error ? error.message : 'unknown probe error',
        });
      }
      return;
    }

    if (type === 'stop') {
      writeSummary();
      process.exit(0);
    }
  });
}
