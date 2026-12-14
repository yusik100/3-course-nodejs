/**
 * Composition root (spec-02, §2): тут і лише тут обирається драйвер БД і збирається об'єктний граф
 * (репозиторій → сервіс → модуль). Сервіси не знають, пам'ять це чи SQLite.
 */

import { randomUUID } from 'node:crypto';

import { createTicketsService, type Logger } from '@task-tracker/tickets';
import Fastify, { LogController, type FastifyInstance, type FastifyServerOptions } from 'fastify';

import { loadConfig, type AppConfig } from './config/env.js';
import { getLogger, getRequestId } from './core/context.js';
import { openSqliteClient, type SqliteClient } from './db/client.js';
import { ticketsModule } from './modules/tickets/index.js';
import { withMappedTicketsErrors } from './modules/tickets/tickets.error-mapper.js';
import { createMemoryTicketsRepository } from './modules/tickets/tickets.memory.repository.js';
import { createSqliteTicketsRepository } from './modules/tickets/tickets.sqlite.repository.js';
import { usersModule } from './modules/users/index.js';
import { createMemoryUsersRepository } from './modules/users/users.memory.repository.js';
import { createSqliteUsersRepository } from './modules/users/users.sqlite.repository.js';
import { createUsersService } from './modules/users/users.service.js';
import { registerDatabase } from './plugins/db.js';
import { registerErrorHandler } from './plugins/error-handler.js';
import { registerRequestContext } from './plugins/request-context.js';

/** Те саме, що `FastifyLoggerStreamDestination`: дозволяє тестам перехоплювати реальні JSON-рядки pino. */
export type LogStream = {
  write(message: string): void;
};

export type BuildAppOptions = {
  readonly logger?: boolean;
  readonly logStream?: LogStream;
  readonly config?: Partial<AppConfig>;
};

const readHeader = (value: string | string[] | undefined): string | undefined => {
  const raw = Array.isArray(value) ? value[0] : value;
  const trimmed = raw?.trim();
  return trimmed === undefined || trimmed === '' ? undefined : trimmed;
};

/**
 * Logger-адаптер бібліотеки поверх request-scoped `getLogger()` (spec-05, §6; ADR-0006).
 * Бібліотека отримує порт явно, а ALS лишається механізмом застосунку: методи делегують у контекст запиту.
 */
const createRequestLogger = (): Logger => ({
  debug: (fields, message) => getLogger().debug(fields, message),
  info: (fields, message) => getLogger().info(fields, message),
  warn: (fields, message) => getLogger().warn(fields, message),
  error: (fields, message) => getLogger().error(fields, message),
});

/**
 * Створює Fastify-інстанс без запуску сервера — щоб його можна було тестувати через `app.inject()`.
 * Якщо БД недоступна, `openSqliteClient` кидає помилку тут, до `listen` (fail-fast).
 */
export const buildApp = ({
  logger = true,
  logStream,
  config: overrides = {},
}: BuildAppOptions = {}): FastifyInstance => {
  const config: AppConfig = { ...loadConfig(), ...overrides };

  const fastifyLogger: FastifyServerOptions['logger'] = logger
    ? {
        level: config.logLevel,
        mixin: () => ({ requestId: getRequestId() ?? '-' }),
        ...(logStream === undefined ? {} : { stream: logStream }),
      }
    : false;

  const app = Fastify({
    logger: fastifyLogger,
    genReqId: (request) => readHeader(request.headers['x-request-id']) ?? randomUUID(),
    // Стандартні request-логи вимкнені: Fastify пише `incoming request` до `onRequest`, тому там ще немає
    // контексту ALS. Обидва рядки («incoming request», «request completed») пише `registerRequestContext`
    // усередині `als.run(...)`, щоб `requestId` був у кожному рядку запиту (AC-5).
    logController: new LogController({ disableRequestLogging: true }),
  });

  const client: SqliteClient | undefined =
    config.dbDriver === 'sqlite' ? openSqliteClient(config.dbPath) : undefined;

  const usersRepository =
    client === undefined ? createMemoryUsersRepository() : createSqliteUsersRepository(client);
  const ticketsRepository =
    client === undefined
      ? createMemoryTicketsRepository(usersRepository)
      : createSqliteTicketsRepository(client);

  const usersService = createUsersService(usersRepository);
  const ticketsService = withMappedTicketsErrors(
    createTicketsService({
      tickets: ticketsRepository,
      users: usersRepository,
      logger: createRequestLogger(),
    }),
  );

  registerRequestContext(app);
  registerErrorHandler(app);
  if (client !== undefined) registerDatabase(app, client);

  app.get('/health', () => ({
    status: 'ok',
    driver: config.dbDriver,
    uptime: process.uptime(),
  }));

  // SHA задеплоєного коміта (spec-04, §8): Render прокидає `RENDER_GIT_COMMIT`, локально — `GIT_SHA` або `dev`.
  // Без автори й без `X-User-Id` — щоб `/version` можна було перевірити ззовні й у CD-пайплайні.
  app.get('/version', () => ({ sha: config.gitSha }));

  app.register(usersModule, { service: usersService });
  app.register(ticketsModule, { service: ticketsService });

  return app;
};
