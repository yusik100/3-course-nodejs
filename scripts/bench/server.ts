/**
 * Запуск реального сервера для бенчмарку і канал до probe (spec-05, §2–§4).
 *
 * Сервер — саме `node dist/index.js` (з probe через `--import`, опційно з `--cpu-prof`), на вільному
 * тимчасовому порту й робочій копії bench-БД. Спілкування з probe — через IPC: `begin`/`end` дають
 * метрики конкретного сценарію, `stop` завершує процес, щоб CPU-профіль встиг записатися.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { performance } from 'node:perf_hooks';
import type { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';

import { benchPaths } from './paths.js';

export type ProbeEventLoopDelay = {
  readonly samples: number;
  readonly mean: number;
  readonly p50: number;
  readonly p95: number;
  readonly p99: number;
  readonly max: number;
};

export type ProbeMemory = {
  readonly rssMb: number;
  readonly heapUsedMb: number;
  readonly heapTotalMb: number;
  readonly externalMb: number;
  readonly arrayBuffersMb: number;
  readonly rssPeakMb: number;
  readonly heapUsedPeakMb: number;
};

export type ProbeSegmentMetrics = {
  readonly segment: string;
  readonly wallMs: number;
  readonly cpuUserMs: number;
  readonly cpuSystemMs: number;
  readonly cpuTotalMs: number;
  readonly cpuUtilizationPct: number;
  readonly eluActiveMs: number;
  readonly eluIdleMs: number;
  readonly eluUtilizationPct: number;
  readonly eventLoopDelayMs: ProbeEventLoopDelay;
  readonly memory: ProbeMemory;
};

export type StartServerOptions = {
  readonly dbPath: string;
  readonly logLevel: string;
  readonly probeFile: string;
  readonly profile?: { readonly directory: string; readonly name: string };
};

export type BenchServerHandle = {
  readonly baseUrl: string;
  readonly port: number;
  readonly beginSegment: (id: string) => Promise<void>;
  readonly endSegment: (id: string) => Promise<ProbeSegmentMetrics>;
  readonly stop: () => Promise<void>;
  readonly logsTail: () => string;
};

type ProbeCommand =
  { readonly type: 'begin' | 'end'; readonly id: string } | { readonly type: 'stop' };

type ProbeReply =
  | { readonly type: 'ack'; readonly id: string }
  | {
      readonly type: 'result';
      readonly id: string;
      readonly metrics?: ProbeSegmentMetrics;
      readonly error?: string;
    };

const LOG_TAIL_LIMIT = 16_384;

export const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

const withTimeout = async <T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`));
    }, timeoutMs);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

const parseProbeReply = (value: unknown): ProbeReply | undefined => {
  if (!isRecord(value)) return undefined;
  if (value['type'] === 'ack' && typeof value['id'] === 'string')
    return { type: 'ack', id: value['id'] };

  if (value['type'] === 'result' && typeof value['id'] === 'string') {
    if (typeof value['error'] === 'string') {
      return { type: 'result', id: value['id'], error: value['error'] };
    }
    if (isRecord(value['metrics'])) {
      return {
        type: 'result',
        id: value['id'],
        metrics: value['metrics'] as unknown as ProbeSegmentMetrics,
      };
    }
  }

  return undefined;
};

const findFreePort = (host: string): Promise<number> =>
  new Promise((resolvePort, reject) => {
    const server = createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, host, () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        server.close();
        reject(new Error('Could not allocate a TCP port for the bench server'));
        return;
      }
      server.close((error) => {
        if (error !== undefined) reject(error);
        else resolvePort(address.port);
      });
    });
  });

const attachTail = (stream: Readable | null, limit: number): (() => string) => {
  if (stream === null) return () => '';
  let text = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk: string) => {
    text += chunk;
    if (text.length > limit) text = text.slice(text.length - limit);
  });
  return () => text;
};

export const startBenchServer = async (options: StartServerOptions): Promise<BenchServerHandle> => {
  const host = '127.0.0.1';
  const port = await findFreePort(host);
  const baseUrl = `http://${host}:${port}`;
  const probeUrl = pathToFileURL(benchPaths.probeModule).href;

  const nodeArgs = ['--import', probeUrl];
  if (options.profile !== undefined) {
    nodeArgs.push(
      '--cpu-prof',
      `--cpu-prof-dir=${options.profile.directory}`,
      `--cpu-prof-name=${options.profile.name}`,
    );
  }
  nodeArgs.push(benchPaths.distEntry);

  const child: ChildProcess = spawn(process.execPath, nodeArgs, {
    cwd: benchPaths.rootDir,
    env: {
      ...process.env,
      DB_DRIVER: 'sqlite',
      DB_PATH: options.dbPath,
      HOST: host,
      PORT: String(port),
      LOG_LEVEL: options.logLevel,
      BENCH_PROBE_FILE: options.probeFile,
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });

  let spawnError: Error | undefined;
  child.once('error', (error) => {
    spawnError = error;
  });

  let exitInfo:
    { readonly code: number | null; readonly signal: NodeJS.Signals | null } | undefined;
  const exitPromise = new Promise<{
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
  }>((resolveExit) => {
    child.once('exit', (code, signal) => {
      const info = { code, signal };
      exitInfo = info;
      resolveExit(info);
    });
  });

  const stdoutTail = attachTail(child.stdout, LOG_TAIL_LIMIT);
  const stderrTail = attachTail(child.stderr, LOG_TAIL_LIMIT);
  const logsTail = (): string => `${stdoutTail()}\n${stderrTail()}`.trim();

  const pendingAcks = new Map<string, () => void>();
  const pendingResults = new Map<
    string,
    {
      readonly resolve: (metrics: ProbeSegmentMetrics) => void;
      readonly reject: (error: Error) => void;
    }
  >();

  child.on('message', (message: unknown) => {
    const reply = parseProbeReply(message);
    if (reply === undefined) return;

    if (reply.type === 'ack') {
      const resolveAck = pendingAcks.get(reply.id);
      if (resolveAck !== undefined) {
        pendingAcks.delete(reply.id);
        resolveAck();
      }
      return;
    }

    const pending = pendingResults.get(reply.id);
    if (pending === undefined) return;
    pendingResults.delete(reply.id);
    if (reply.error !== undefined) pending.reject(new Error(reply.error));
    else if (reply.metrics !== undefined) pending.resolve(reply.metrics);
    else pending.reject(new Error(`Probe returned no metrics for segment "${reply.id}"`));
  });

  const sendCommand = (command: ProbeCommand): Promise<void> =>
    new Promise((resolveSend, rejectSend) => {
      if (!child.connected) {
        rejectSend(new Error(`Bench server IPC is closed; logs:\n${logsTail()}`));
        return;
      }
      child.send(command, (error) => {
        if (error !== null) rejectSend(error);
        else resolveSend();
      });
    });

  const waitForHealth = async (): Promise<void> => {
    const deadline = performance.now() + 15_000;
    while (performance.now() < deadline) {
      if (spawnError !== undefined) throw spawnError;
      if (exitInfo !== undefined) {
        throw new Error(
          `Bench server exited early (code=${exitInfo.code ?? 'null'}, signal=${exitInfo.signal ?? 'none'}):\n${logsTail()}`,
        );
      }
      try {
        const response = await fetch(`${baseUrl}/health`);
        await response.arrayBuffer();
        if (response.ok) return;
      } catch {
        // Сервер ще піднімається — повторюємо до дедлайну.
      }
      await delay(100);
    }
    throw new Error(`Bench server did not become healthy in 15s:\n${logsTail()}`);
  };

  try {
    await waitForHealth();
  } catch (error) {
    child.kill('SIGKILL');
    throw error;
  }

  const beginSegment = async (id: string): Promise<void> => {
    const ack = new Promise<void>((resolveAck) => {
      pendingAcks.set(id, resolveAck);
    });
    await sendCommand({ type: 'begin', id });
    await withTimeout(ack, 5_000, `probe begin "${id}"`);
  };

  const endSegment = async (id: string): Promise<ProbeSegmentMetrics> => {
    const result = new Promise<ProbeSegmentMetrics>((resolveResult, rejectResult) => {
      pendingResults.set(id, { resolve: resolveResult, reject: rejectResult });
    });
    await sendCommand({ type: 'end', id });
    return withTimeout(result, 10_000, `probe end "${id}"`);
  };

  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;

    if (exitInfo === undefined && child.connected) {
      try {
        await sendCommand({ type: 'stop' });
      } catch {
        // IPC уже закрився — нижче добиваємо процес, якщо він ще живий.
      }
    }

    const finished = await Promise.race([
      exitPromise.then(() => true),
      delay(5_000).then(() => false),
    ]);
    if (!finished) {
      child.kill('SIGKILL');
      await Promise.race([exitPromise, delay(2_000)]);
    }
  };

  return { baseUrl, port, beginSegment, endSegment, stop, logsTail };
};
