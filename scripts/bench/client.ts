/**
 * HTTP-харнес сценаріїв S1/S2/S3 (spec-05, §2–§3).
 *
 * Клієнт на `node:http` з keep-alive (без нових залежностей, ADR-0001): S1 — читання, S2 — конкурентний
 * запис з `Idempotency-Key` (новий ключ + replay) і коментарями, S3 — змішаний трафік + паралельний
 * `GET /health`. Латентність міряється до повного прочитання тіла відповіді; warm-up виконується тим самим
 * кодом, але не потрапляє в метрики.
 */

import http from 'node:http';
import { performance } from 'node:perf_hooks';

import { TICKET_STATUSES } from '../../src/core/domain.js';
import { BENCH_AGENT_IDS, BENCH_WRITER_ID, benchTicketId, pick } from './dataset.js';
import { delay, type ProbeSegmentMetrics } from './server.js';
import { roundTo, summarizeLatency, type LatencySummary } from './stats.js';

export type ScenarioName = 'S1' | 'S2' | 'S3';
export const SCENARIOS: readonly ScenarioName[] = ['S1', 'S2', 'S3'];

export type ScenarioClientConfig = {
  readonly scenario: ScenarioName;
  readonly concurrency: number;
  readonly warmupMs: number;
  readonly durationMs: number;
  readonly requestTimeoutMs: number;
  readonly healthIntervalMs: number;
};

export type ScenarioHooks = {
  readonly measureStart: () => Promise<void>;
  readonly measureEnd: () => Promise<ProbeSegmentMetrics>;
};

export type HealthMetrics = {
  readonly requests: number;
  readonly errors: number;
  readonly latencyMs: LatencySummary;
};

export type ClientScenarioMetrics = {
  readonly scenario: ScenarioName;
  readonly wallMs: number;
  readonly concurrency: number;
  readonly requests: number;
  readonly errors: number;
  readonly errorRatePct: number;
  readonly rps: number;
  readonly bytesRead: number;
  readonly latencyMs: LatencySummary;
  readonly opCounts: Record<string, number>;
  readonly statusCounts: Record<string, number>;
  readonly replays: number;
  readonly health: HealthMetrics | undefined;
};

export type ScenarioResult = {
  readonly client: ClientScenarioMetrics;
  readonly server: ProbeSegmentMetrics;
};

type HttpResponse = {
  readonly statusCode: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly bytes: number;
};

type RequestOptions = {
  readonly method?: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
};

type ScenarioOpKind =
  'list' | 'list-status' | 'list-assignee' | 'get' | 'create' | 'replay' | 'comment';

type BenchOperation =
  | { readonly kind: 'list' }
  | { readonly kind: 'list-status'; readonly status: string }
  | { readonly kind: 'list-assignee'; readonly assigneeId: number }
  | { readonly kind: 'get'; readonly ticketId: number }
  | { readonly kind: 'create'; readonly key: string; readonly payload: string }
  | { readonly kind: 'replay'; readonly key: string; readonly payload: string }
  | { readonly kind: 'comment'; readonly ticketId: number; readonly payload: string };

type WorkerState = {
  readonly worker: number;
  readonly scenario: ScenarioName;
  seq: number;
  lastCreated: { readonly key: string; readonly payload: string } | undefined;
};

type Sink = {
  readonly latencies: number[];
  requests: number;
  errors: number;
  bytesRead: number;
  replays: number;
  readonly opCounts: Record<string, number>;
  readonly statusCounts: Record<string, number>;
};

/** Цикли операцій фіксовані, щоб розподіл запитів між ендпоінтами був однаковим між повторами. */
const SCENARIO_CYCLES: Record<ScenarioName, readonly ScenarioOpKind[]> = {
  S1: [
    'list',
    'list',
    'list',
    'list',
    'list',
    'list',
    'list-status',
    'list-status',
    'list-status',
    'list-status',
    'list-status',
    'list-assignee',
    'list-assignee',
    'list-assignee',
    'list-assignee',
    'list-assignee',
    'get',
    'get',
    'get',
    'get',
  ],
  S2: ['create', 'create', 'replay', 'replay', 'comment', 'comment'],
  S3: [
    'list',
    'list',
    'list',
    'list-status',
    'list-status',
    'list-status',
    'list-assignee',
    'list-assignee',
    'list-assignee',
    'get',
    'get',
    'get',
    'create',
    'create',
    'replay',
    'replay',
    'comment',
    'comment',
    'comment',
    'comment',
  ],
};

const createAgent = (maxSockets: number): http.Agent =>
  new http.Agent({ keepAlive: true, maxSockets, maxFreeSockets: maxSockets });

const performRequest = (
  agent: http.Agent,
  port: number,
  path: string,
  options: RequestOptions,
  timeoutMs: number,
): Promise<HttpResponse> =>
  new Promise((resolve, reject) => {
    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    if (options.body !== undefined) {
      headers['content-type'] = headers['content-type'] ?? 'application/json';
      headers['content-length'] = String(Buffer.byteLength(options.body));
    }

    const request = http.request(
      { host: '127.0.0.1', port, path, method: options.method ?? 'GET', agent, headers },
      (response) => {
        let bytes = 0;
        response.on('data', (chunk: Buffer) => {
          bytes += chunk.length;
        });
        response.on('end', () => {
          resolve({ statusCode: response.statusCode ?? 0, headers: response.headers, bytes });
        });
        response.on('error', reject);
      },
    );

    request.on('error', reject);
    request.setTimeout(timeoutMs, () => {
      request.destroy(new Error(`request timeout after ${timeoutMs}ms`));
    });
    if (options.body !== undefined) request.write(options.body);
    request.end();
  });

const buildCreateOperation = (state: WorkerState, seq: number): BenchOperation => ({
  kind: 'create',
  key: `bench-${state.scenario}-w${state.worker}-${seq}`,
  payload: JSON.stringify({
    title: `Bench load ticket w${state.worker}-${seq}`,
    description: 'Generated by bench load harness',
    priority: 'normal',
  }),
});

const nextOperation = (state: WorkerState): BenchOperation => {
  const seq = state.seq;
  state.seq += 1;
  const kind = pick(SCENARIO_CYCLES[state.scenario], seq + state.worker);

  switch (kind) {
    case 'list':
      return { kind: 'list' };
    case 'list-status':
      return { kind: 'list-status', status: pick(TICKET_STATUSES, seq + state.worker) };
    case 'list-assignee':
      return { kind: 'list-assignee', assigneeId: pick(BENCH_AGENT_IDS, seq + state.worker) };
    case 'get':
      return { kind: 'get', ticketId: benchTicketId(seq * 7919 + state.worker * 104729) };
    case 'create':
      return buildCreateOperation(state, seq);
    case 'replay':
      return state.lastCreated === undefined
        ? buildCreateOperation(state, seq)
        : { kind: 'replay', ...state.lastCreated };
    case 'comment':
      return {
        kind: 'comment',
        ticketId: benchTicketId(seq * 6151 + state.worker * 90001),
        payload: JSON.stringify({ body: `Bench comment w${state.worker}-${seq}` }),
      };
  }
};

type ExecutedOperation = {
  readonly statusCode: number;
  readonly bytes: number;
  readonly replayed: boolean;
};

const toExecuted = (response: HttpResponse): ExecutedOperation => ({
  statusCode: response.statusCode,
  bytes: response.bytes,
  replayed: response.headers['idempotency-replayed'] === 'true',
});

const executeOperation = async (
  agent: http.Agent,
  port: number,
  timeoutMs: number,
  state: WorkerState,
  operation: BenchOperation,
): Promise<ExecutedOperation> => {
  switch (operation.kind) {
    case 'list':
      return toExecuted(await performRequest(agent, port, '/tickets', {}, timeoutMs));
    case 'list-status':
      return toExecuted(
        await performRequest(
          agent,
          port,
          `/tickets?status=${encodeURIComponent(operation.status)}`,
          {},
          timeoutMs,
        ),
      );
    case 'list-assignee':
      return toExecuted(
        await performRequest(
          agent,
          port,
          `/tickets?assigneeId=${operation.assigneeId}`,
          {},
          timeoutMs,
        ),
      );
    case 'get':
      return toExecuted(
        await performRequest(agent, port, `/tickets/${operation.ticketId}`, {}, timeoutMs),
      );
    case 'create': {
      const response = await performRequest(
        agent,
        port,
        '/tickets',
        {
          method: 'POST',
          headers: {
            'x-user-id': String(BENCH_WRITER_ID),
            'idempotency-key': operation.key,
          },
          body: operation.payload,
        },
        timeoutMs,
      );
      if (response.statusCode === 201) {
        state.lastCreated = { key: operation.key, payload: operation.payload };
      }
      return toExecuted(response);
    }
    case 'replay':
      return toExecuted(
        await performRequest(
          agent,
          port,
          '/tickets',
          {
            method: 'POST',
            headers: {
              'x-user-id': String(BENCH_WRITER_ID),
              'idempotency-key': operation.key,
            },
            body: operation.payload,
          },
          timeoutMs,
        ),
      );
    case 'comment':
      return toExecuted(
        await performRequest(
          agent,
          port,
          `/tickets/${operation.ticketId}/comments`,
          {
            method: 'POST',
            headers: { 'x-user-id': String(BENCH_WRITER_ID) },
            body: operation.payload,
          },
          timeoutMs,
        ),
      );
  }
};

const createSink = (): Sink => ({
  latencies: [],
  requests: 0,
  errors: 0,
  bytesRead: 0,
  replays: 0,
  opCounts: {},
  statusCounts: {},
});

const increment = (record: Record<string, number>, key: string): void => {
  record[key] = (record[key] ?? 0) + 1;
};

const runWorkers = async (
  agent: http.Agent,
  port: number,
  config: ScenarioClientConfig,
  states: readonly WorkerState[],
  deadline: number,
  sink: Sink | undefined,
): Promise<void> => {
  const loop = async (state: WorkerState): Promise<void> => {
    while (performance.now() < deadline) {
      const operation = nextOperation(state);
      const started = performance.now();
      try {
        const result = await executeOperation(
          agent,
          port,
          config.requestTimeoutMs,
          state,
          operation,
        );
        if (sink !== undefined) {
          sink.latencies.push(performance.now() - started);
          sink.requests += 1;
          sink.bytesRead += result.bytes;
          if (result.replayed) sink.replays += 1;
          increment(sink.opCounts, operation.kind);
          increment(sink.statusCounts, String(result.statusCode));
          if (result.statusCode < 200 || result.statusCode >= 300) sink.errors += 1;
        }
      } catch {
        if (sink !== undefined) {
          sink.requests += 1;
          sink.errors += 1;
          increment(sink.opCounts, operation.kind);
          increment(sink.statusCounts, 'error');
        }
      }
    }
  };

  await Promise.all(states.map((state) => loop(state)));
};

type HealthSink = {
  readonly latencies: number[];
  requests: number;
  errors: number;
};

const runHealthProbe = async (
  agent: http.Agent,
  port: number,
  deadline: number,
  intervalMs: number,
  timeoutMs: number,
  sink: HealthSink,
): Promise<void> => {
  while (performance.now() < deadline) {
    const started = performance.now();
    try {
      const response = await performRequest(agent, port, '/health', {}, timeoutMs);
      sink.latencies.push(performance.now() - started);
      sink.requests += 1;
      if (response.statusCode !== 200) sink.errors += 1;
    } catch {
      sink.requests += 1;
      sink.errors += 1;
    }
    await delay(Math.max(0, intervalMs - (performance.now() - started)));
  }
};

export const runScenario = async (
  port: number,
  config: ScenarioClientConfig,
  hooks: ScenarioHooks,
): Promise<ScenarioResult> => {
  const agent = createAgent(config.concurrency + 4);
  const states: readonly WorkerState[] = Array.from(
    { length: config.concurrency },
    (_unused, worker) => ({
      worker,
      scenario: config.scenario,
      seq: 0,
      lastCreated: undefined,
    }),
  );

  try {
    if (config.warmupMs > 0) {
      await runWorkers(agent, port, config, states, performance.now() + config.warmupMs, undefined);
    }

    await hooks.measureStart();

    const sink = createSink();
    const healthSink: HealthSink = { latencies: [], requests: 0, errors: 0 };
    const measuredStart = performance.now();
    const deadline = measuredStart + config.durationMs;

    const mainPromise = runWorkers(agent, port, config, states, deadline, sink);
    const healthPromise =
      config.scenario === 'S3'
        ? runHealthProbe(
            agent,
            port,
            deadline,
            config.healthIntervalMs,
            config.requestTimeoutMs,
            healthSink,
          )
        : Promise.resolve();

    await Promise.all([mainPromise, healthPromise]);
    const wallMs = performance.now() - measuredStart;
    const server = await hooks.measureEnd();

    const health: HealthMetrics | undefined =
      config.scenario === 'S3'
        ? {
            requests: healthSink.requests,
            errors: healthSink.errors,
            latencyMs: summarizeLatency(healthSink.latencies),
          }
        : undefined;

    return {
      client: {
        scenario: config.scenario,
        wallMs: roundTo(wallMs),
        concurrency: config.concurrency,
        requests: sink.requests,
        errors: sink.errors,
        errorRatePct: sink.requests === 0 ? 0 : roundTo((sink.errors / sink.requests) * 100),
        rps: wallMs > 0 ? roundTo(sink.requests / (wallMs / 1000)) : 0,
        bytesRead: sink.bytesRead,
        latencyMs: summarizeLatency(sink.latencies),
        opCounts: sink.opCounts,
        statusCounts: sink.statusCounts,
        replays: sink.replays,
        health,
      },
      server,
    };
  } finally {
    agent.destroy();
  }
};
