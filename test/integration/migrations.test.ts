/**
 * Версійовані міграції (spec-04, §7; ADR-0005): ідемпотентність, простір імен `index`, базлайн.
 */

import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import type { SqliteClient } from '../../src/db/client.js';
import { migrate } from '../../src/db/migrate.js';
import { sql } from '../../src/db/sql.js';
import { createTempDb, createTempDbPath } from '../support/temp-db.js';

const EXPECTED_TABLES = [
  'users',
  'tickets',
  'ticket_comments',
  'idempotency_keys',
  'schema_migrations',
];

const tableNames = (client: SqliteClient): readonly string[] =>
  client
    .all<{ name: string }>(sql`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`)
    .map((row) => row.name);

const indexNames = (client: SqliteClient): readonly string[] =>
  client
    .all<{ name: string }>(
      sql`SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%' ORDER BY name`,
    )
    .map((row) => row.name);

const versions = (client: SqliteClient): readonly string[] =>
  client
    .all<{ version: string }>(sql`SELECT version FROM schema_migrations ORDER BY version`)
    .map((row) => row.version);

/** Прямий доступ до файлу БД — для команд `migrate:*`, які працюють із `DatabaseSync`, а не зі `SqliteClient`. */
const openRaw = (path: string): DatabaseSync =>
  new DatabaseSync(path, { enableForeignKeyConstraints: true, timeout: 5000 });

const rawVersions = (db: DatabaseSync): readonly string[] =>
  (
    db.prepare('SELECT version FROM schema_migrations ORDER BY version').all() as unknown as {
      version: string;
    }[]
  ).map((row) => row.version);

const rawIndexCount = (db: DatabaseSync): number => {
  const row = db
    .prepare(
      "SELECT COUNT(*) AS total FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%'",
    )
    .get() as { total: number };
  return row.total;
};

describe('версійовані міграції (file)', () => {
  it('openSqliteClient застосовує базлайн схеми й не створює індексів', () => {
    const temp = createTempDb();

    try {
      const tables = tableNames(temp.client);
      for (const expected of EXPECTED_TABLES) {
        assert.ok(tables.includes(expected), `немає таблиці ${expected}`);
      }

      assert.deepEqual(versions(temp.client), ['0001-init']);
      assert.deepEqual(indexNames(temp.client), []);
    } finally {
      temp.cleanup();
    }
  });

  it('повторний запуск нічого не застосовує й не втрачає даних', () => {
    const temp = createTempDbPath();
    const db = openRaw(temp.path);

    try {
      assert.deepEqual(migrate(db, 'schema'), ['0001-init']);

      db.exec(`
        INSERT INTO users (email, password_hash, display_name, role, created_at, updated_at)
        VALUES ('keep@example.com', 'hash', 'Keep', 'client', 'now', 'now')
      `);

      assert.deepEqual(migrate(db, 'schema'), []);
      assert.deepEqual(rawVersions(db), ['0001-init']);

      const total = (db.prepare('SELECT COUNT(*) AS total FROM users').get() as { total: number })
        .total;
      assert.equal(total, 1);
    } finally {
      db.close();
      temp.cleanup();
    }
  });

  it('простори імен розділені: schema без індексів, index — окремий крок', () => {
    const temp = createTempDbPath();
    const db = openRaw(temp.path);

    try {
      assert.deepEqual(migrate(db, 'schema'), ['0001-init']);
      assert.equal(rawIndexCount(db), 0);

      assert.deepEqual(migrate(db, 'index'), ['index/0001-core-indexes']);
      assert.equal(rawIndexCount(db), 3);
      assert.deepEqual(migrate(db, 'index'), []);
    } finally {
      db.close();
      temp.cleanup();
    }
  });

  it('порожній простір data нічого не застосовує й не кидає', () => {
    const temp = createTempDbPath();
    const db = openRaw(temp.path);

    try {
      assert.deepEqual(migrate(db, 'schema'), ['0001-init']);
      assert.deepEqual(migrate(db, 'data'), []);
    } finally {
      db.close();
      temp.cleanup();
    }
  });

  it('накочує базлайн на БД, де таблиці вже є, а історії версій немає', () => {
    const temp = createTempDbPath();
    const db = openRaw(temp.path);

    try {
      assert.deepEqual(migrate(db, 'schema'), ['0001-init']);

      // Імітація БД, яка жила до переходу на міграції: таблиці є, `schema_migrations` порожня.
      db.exec('DELETE FROM schema_migrations');

      assert.deepEqual(migrate(db, 'schema'), ['0001-init']);
      assert.deepEqual(rawVersions(db), ['0001-init']);
    } finally {
      db.close();
      temp.cleanup();
    }
  });
});
