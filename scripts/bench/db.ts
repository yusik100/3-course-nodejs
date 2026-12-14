/**
 * Робота з bench-БД поза застосунком: лічильники рядків та окреме застосування index-міграції
 * (spec-05, §1, §4). Схему завжди накочує той самий раннер `src/db/migrate.ts`, що й у проді.
 */

import { DatabaseSync } from 'node:sqlite';

import { migrate } from '../../src/db/migrate.js';

const COUNTED_TABLES = ['users', 'tickets', 'ticket_comments', 'idempotency_keys'] as const;

export type CountedTable = (typeof COUNTED_TABLES)[number];
export type RowCounts = Record<CountedTable, number>;

export const readRowCounts = (db: DatabaseSync): RowCounts => {
  const counts: RowCounts = { users: 0, tickets: 0, ticket_comments: 0, idempotency_keys: 0 };

  for (const table of COUNTED_TABLES) {
    const row = db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get() as unknown as
      { total?: number | bigint } | undefined;
    counts[table] = Number(row?.total ?? 0);
  }

  return counts;
};

/** Застосовує лише index-простір (`migrate:indexes`) до файлу БД і оновлює статистику планувальника. */
export const applyIndexMigrationAndAnalyze = (dbPath: string): readonly string[] => {
  const db = new DatabaseSync(dbPath, { enableForeignKeyConstraints: true });
  try {
    const applied = migrate(db, 'index');
    db.exec('ANALYZE');
    return applied;
  } finally {
    db.close();
  }
};
