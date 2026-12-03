/**
 * Версійований SQL-раннер міграцій (spec-04, §7; ADR-0005).
 *
 * Три простори імен у таблиці `schema_migrations`: `schema` (файли `migrations/*.sql`), `index`
 * (`migrations/index/*.sql`) і `data` (`migrations/data/*.sql`). Кожна команда застосовує лише свій простір, тому
 * `entrypoint.sh` (`migrate:schema`) фізично не може накотити індекси чи backfill даних.
 *
 * Одна міграція = одна транзакція `BEGIN IMMEDIATE … COMMIT` (DDL у SQLite транзакційний), тому невдала міграція не
 * лишає напів-застосованої схеми. `PRAGMA` виконуються до транзакцій — усередині них `journal_mode` заборонений.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { loadConfig } from '../config/env.js';
import { sql, type Sql } from './sql.js';
import { withTransaction } from './transaction.js';

export type MigrationKind = 'schema' | 'index' | 'data';

type Migration = {
  readonly version: string;
  readonly sql: string;
};

/** Те саме, що приймає `StatementSync` (як у `db/client.ts`). */
type SqlInput = null | number | bigint | string | Uint8Array;

const MIGRATIONS_DIR = fileURLToPath(new URL('./migrations/', import.meta.url));

/** Тека простору всередині `migrations/`; для `schema` файли лежать у корені. */
const NAMESPACES: Record<MigrationKind, string> = { schema: '', index: 'index', data: 'data' };

/** Дисципліна іменування: чотири цифри, kebab-case, `.sql` (ADR-0005, Consequences). */
const FILE_NAME = /^(\d{4}-[a-z0-9-]+)\.sql$/;

const bind = (query: Sql): SqlInput[] => query.values as SqlInput[];

const ensureMigrationsTable = (db: DatabaseSync): void => {
  db.exec(
    'CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, applied_at TEXT NOT NULL)',
  );
};

const readAppliedVersions = (db: DatabaseSync): ReadonlySet<string> => {
  const query = sql`SELECT version FROM schema_migrations`;
  const rows = db.prepare(query.sql).all(...bind(query)) as unknown as { version: string }[];
  return new Set(rows.map((row) => row.version));
};

const isApplied = (db: DatabaseSync, version: string): boolean => {
  const query = sql`SELECT 1 AS ok FROM schema_migrations WHERE version = ${version}`;
  return db.prepare(query.sql).get(...bind(query)) !== undefined;
};

/** Читає файли простору в порядку номерів; відсутня тека = порожній простір (напр. `data/` ще немає). */
const readMigrations = (kind: MigrationKind): readonly Migration[] => {
  const namespace = NAMESPACES[kind];
  const dir = namespace === '' ? MIGRATIONS_DIR : join(MIGRATIONS_DIR, namespace);

  if (!existsSync(dir)) return [];

  return readdirSync(dir)
    .filter((file) => file.endsWith('.sql'))
    .sort()
    .map((file) => {
      const name = FILE_NAME.exec(file)?.[1];
      if (name === undefined) {
        throw new Error(`Invalid migration file "${file}": expected NNNN-kebab-case.sql`);
      }

      return {
        version: namespace === '' ? name : `${namespace}/${name}`,
        sql: readFileSync(join(dir, file), 'utf8'),
      };
    });
};

/**
 * Застосовує всі незастосовані міграції простору й повертає їхні версії (порожній масив — нічого не робили).
 * Повторний виклик на тій самій БД нічого не змінює: версії вже є в `schema_migrations`.
 */
export const migrate = (db: DatabaseSync, kind: MigrationKind): readonly string[] => {
  ensureMigrationsTable(db);

  const applied = readAppliedVersions(db);
  const executed: string[] = [];

  for (const migration of readMigrations(kind)) {
    if (applied.has(migration.version)) continue;

    withTransaction(db, () => {
      // Повторна перевірка вже всередині `BEGIN IMMEDIATE`: два інстанси, що стартують одночасно, не накочують
      // ту саму міграцію двічі — другий побачить запис і нічого не зробить.
      if (isApplied(db, migration.version)) return;

      db.exec(migration.sql);

      const insert = sql`
        INSERT INTO schema_migrations (version, applied_at)
        VALUES (${migration.version}, ${new Date().toISOString()})
      `;
      db.prepare(insert.sql).run(...bind(insert));

      executed.push(migration.version);
    });
  }

  return executed;
};

/**
 * CLI: `migrate <schema|index|data>`. Виконується зі скомпільованого `dist/db/migrate.js` у контейнері (без `tsx`).
 * Помилка міграції пробрасується — `entrypoint.sh` з `set -e` не дасть застосунку стартувати з поламаною схемою.
 */
const parseKind = (raw: string | undefined): MigrationKind => {
  if (raw === 'schema' || raw === 'index' || raw === 'data') return raw;
  throw new Error(`Unknown migration namespace "${raw ?? ''}": expected schema|index|data`);
};

const runMigration = (kind: MigrationKind): void => {
  const { dbPath } = loadConfig();
  const db = new DatabaseSync(dbPath, { enableForeignKeyConstraints: true, timeout: 5000 });

  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA busy_timeout = 5000');

  const executed = migrate(db, kind);
  db.close();

  const result = executed.length === 0 ? 'nothing to apply' : executed.join(', ');
  process.stdout.write(`migrate:${kind} (${dbPath}) → ${result}\n`);
};

/** `tsx src/db/migrate.ts …` і `node dist/db/migrate.js …`; імпорт із застосунку побічних ефектів не має. */
const isEntryPoint = (): boolean => {
  const entry = process.argv[1];
  return entry !== undefined && import.meta.url === pathToFileURL(entry).href;
};

if (isEntryPoint()) {
  runMigration(parseKind(process.argv[2]));
}
