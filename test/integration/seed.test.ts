/**
 * Демо-дані (spec-04, §7; ADR-0005): наповнення, ідемпотентність і відокремленість від старту.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { SqliteClient } from '../../src/db/client.js';
import { seed } from '../../src/db/seed.js';
import { sql } from '../../src/db/sql.js';
import { createTempDb } from '../support/temp-db.js';

const totals = (client: SqliteClient): { users: number; tickets: number; comments: number } => ({
  users: client.get<{ total: number }>(sql`SELECT COUNT(*) AS total FROM users`)?.total ?? 0,
  tickets: client.get<{ total: number }>(sql`SELECT COUNT(*) AS total FROM tickets`)?.total ?? 0,
  comments:
    client.get<{ total: number }>(sql`SELECT COUNT(*) AS total FROM ticket_comments`)?.total ?? 0,
});

const distinct = (client: SqliteClient, query: ReturnType<typeof sql>): readonly string[] =>
  client.all<{ value: string }>(query).map((row) => row.value);

describe('демо-дані (db:seed)', () => {
  it('старт застосунку БД не наповнює', () => {
    const temp = createTempDb();

    try {
      assert.deepEqual(totals(temp.client), { users: 0, tickets: 0, comments: 0 });
    } finally {
      temp.cleanup();
    }
  });

  it('перший запуск додає користувачів усіх ролей, тикети й коментарі', () => {
    const temp = createTempDb();

    try {
      assert.deepEqual(seed(temp.client), { users: 3, tickets: 3, comments: 3 });
      assert.deepEqual(totals(temp.client), { users: 3, tickets: 3, comments: 3 });

      assert.deepEqual(
        distinct(temp.client, sql`SELECT DISTINCT role AS value FROM users ORDER BY role`),
        ['admin', 'agent', 'client'],
      );
      assert.deepEqual(
        distinct(temp.client, sql`SELECT DISTINCT status AS value FROM tickets ORDER BY status`),
        ['in_progress', 'new', 'resolved'],
      );
    } finally {
      temp.cleanup();
    }
  });

  it('повторний запуск нічого не дублює', () => {
    const temp = createTempDb();

    try {
      seed(temp.client);

      assert.deepEqual(seed(temp.client), { users: 0, tickets: 0, comments: 0 });
      assert.deepEqual(totals(temp.client), { users: 3, tickets: 3, comments: 3 });
    } finally {
      temp.cleanup();
    }
  });
});
