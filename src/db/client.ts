/**
 * Клієнт SQLite: відкриття, PRAGMA, міграції схеми, health-check і виконання запитів (spec-02, §3–§4;
 * spec-04, §7).
 *
 * Це єдина точка входу в `node:sqlite`. Репозиторії бачать лише `SqliteClient` (all/get/run/transaction),
 * тому `prepare` і сирі statement'и не розповзаються по модулях. `queryCount` існує для доказу відсутності N+1.
 *
 * Схему застосовує версійований раннер (`migrate(db, 'schema')`, ADR-0005): `openSqliteClient` і далі створює
 * таблиці сам, тому integration- та e2e-тести не змінюють контрактів. Індекси й дані — окремі команди
 * (`migrate:indexes`, `migrate:data`), вони в startup-шлях не входять.
 */

import { DatabaseSync } from 'node:sqlite';

import { getLogger } from '../core/context.js';
import { migrate } from './migrate.js';
import type { Sql } from './sql.js';
import { withTransaction } from './transaction.js';

export type SqliteClient = {
  readonly all: <T>(query: Sql) => T[];
  readonly get: <T>(query: Sql) => T | undefined;
  readonly run: (query: Sql) => { readonly changes: number; readonly lastInsertRowid: number };
  readonly exec: (sqlText: string) => void;
  readonly transaction: <T>(operation: () => T) => T;
  readonly queryCount: () => number;
  readonly close: () => void;
};

/** Те, що приймає `StatementSync`: без boolean та ArrayBuffer (у Node 24.13 їх ще не додано). */
type SqlInput = null | number | bigint | string | Uint8Array;

type PreparedStatement = ReturnType<DatabaseSync['prepare']>;

type CachedStatement = {
  readonly statement: PreparedStatement;
  readonly description: string;
};

/** Обмежений LRU-кеш statements: не парсимо однаковий SQL щоразу і не тримаємо необмежений Map. */
const STATEMENT_CACHE_LIMIT = 64;

const toNumber = (value: number | bigint): number =>
  typeof value === 'bigint' ? Number(value) : value;

/** SQL у логах нормалізований (без переносів), значення параметрів не логуються — лише `?`-плейсхолдери. */
const describe = (query: Sql): string => query.sql.replace(/\s+/g, ' ').trim();

export const openSqliteClient = (path: string): SqliteClient => {
  const db = new DatabaseSync(path, { enableForeignKeyConstraints: true, timeout: 5000 });

  db.exec('PRAGMA journal_mode = WAL');
  // Стандарт для WAL: fsync на checkpoint, а не на кожен COMMIT (прибирає основний боттлнек S2).
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec('PRAGMA busy_timeout = 5000');
  migrate(db, 'schema');

  const probe = db.prepare('SELECT 1 AS ok').get() as { ok?: number | bigint } | undefined;
  if (probe?.ok === undefined || toNumber(probe.ok) !== 1) {
    db.close();
    throw new Error('Database health check failed: SELECT 1 did not return 1');
  }

  let queries = 0;
  const bind = (query: Sql): SqlInput[] => query.values as SqlInput[];
  const statementCache = new Map<string, CachedStatement>();

  const getStatement = (query: Sql): CachedStatement => {
    const cached = statementCache.get(query.sql);
    if (cached !== undefined) {
      statementCache.delete(query.sql);
      statementCache.set(query.sql, cached);
      return cached;
    }

    const entry: CachedStatement = {
      statement: db.prepare(query.sql),
      description: describe(query),
    };
    statementCache.set(query.sql, entry);
    if (statementCache.size > STATEMENT_CACHE_LIMIT) {
      const oldest = statementCache.keys().next().value;
      if (oldest !== undefined) statementCache.delete(oldest);
    }
    return entry;
  };

  return {
    all: <T>(query: Sql): T[] => {
      queries += 1;
      const { statement, description } = getStatement(query);
      const rows = statement.all(...bind(query)) as unknown as T[];
      getLogger().debug({ op: 'all', rows: rows.length, sql: description }, 'db rows read');
      return rows;
    },
    get: <T>(query: Sql): T | undefined => {
      queries += 1;
      const { statement, description } = getStatement(query);
      const row = statement.get(...bind(query)) as unknown as T | undefined;
      getLogger().debug({ op: 'get', found: row !== undefined, sql: description }, 'db row read');
      return row;
    },
    run: (query: Sql) => {
      queries += 1;
      const { statement, description } = getStatement(query);
      const result = statement.run(...bind(query));
      const row = {
        changes: toNumber(result.changes),
        lastInsertRowid: toNumber(result.lastInsertRowid),
      };
      getLogger().info(
        {
          op: 'run',
          changes: row.changes,
          lastInsertRowid: row.lastInsertRowid,
          sql: description,
        },
        'db statement executed',
      );
      return row;
    },
    exec: (sqlText: string): void => {
      db.exec(sqlText);
    },
    transaction: <T>(operation: () => T): T => {
      const logger = getLogger();
      logger.debug({ op: 'transaction', event: 'begin' }, 'db transaction started');

      return withTransaction(db, operation, {
        onCommit: () =>
          logger.info({ op: 'transaction', event: 'commit' }, 'db transaction committed'),
        onRollback: (error) =>
          logger.warn(
            { op: 'transaction', event: 'rollback', err: error },
            'db transaction rolled back',
          ),
      });
    },
    queryCount: (): number => queries,
    close: (): void => {
      statementCache.clear();
      db.close();
    },
  };
};
