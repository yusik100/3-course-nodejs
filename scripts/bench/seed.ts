/**
 * Детермінований seed окремої bench-БД (spec-05, §1).
 *
 * Не викликається ні зі `db:seed`, ні зі старту застосунку: це самостійний скрипт для бенчмарку.
 * Створює файл під `reports/perf/bench/` (gitignored), накочує лише schema-міграції (без індексів —
 * їх окремо застосовують `explain`/`load`/`profile` на робочій копії) і вставляє дані однією транзакцією.
 */

import { createHash } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { TICKET_PRIORITIES, TICKET_STATUSES } from '../../src/core/domain.js';
import { isEntryPoint } from '../../src/db/cli-entry.js';
import { migrate } from '../../src/db/migrate.js';
import { readRowCounts, type RowCounts } from './db.js';
import {
  BENCH_AGENT_IDS,
  BENCH_BASE_TIME,
  BENCH_COUNTS,
  BENCH_PASSWORD,
  BENCH_REPORTER_IDS,
  BENCH_USERS,
  pick,
} from './dataset.js';
import { benchPaths, ensureDirectory, removeDatabaseFiles } from './paths.js';

export type BenchSeedSummary = {
  readonly dbPath: string;
  readonly sizeBytes: number;
  readonly counts: RowCounts;
};

const BASE_MS = Date.parse(BENCH_BASE_TIME);

const insertUsers = (db: DatabaseSync): void => {
  const insert = db.prepare(`
    INSERT INTO users (email, password_hash, display_name, role, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `);

  for (const user of BENCH_USERS) {
    insert.run(
      user.email,
      BENCH_PASSWORD,
      user.displayName,
      user.role,
      BENCH_BASE_TIME,
      BENCH_BASE_TIME,
    );
  }
};

const insertTickets = (db: DatabaseSync): void => {
  const insert = db.prepare(`
    INSERT INTO tickets (title, description, status, priority, reporter_id, assignee_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  for (let index = 0; index < BENCH_COUNTS.tickets; index += 1) {
    const ticketId = index + 1;
    const status = pick(TICKET_STATUSES, index);
    const priority = pick(TICKET_PRIORITIES, index);
    const reporterId = pick(BENCH_REPORTER_IDS, index);
    const assigneeId = status !== 'new' || index % 5 === 0 ? pick(BENCH_AGENT_IDS, index) : null;
    const timestamp = new Date(BASE_MS + index * 1000).toISOString();
    const description = index % 7 === 0 ? null : `Bench description for ticket ${ticketId}`;

    insert.run(
      `Bench ticket ${ticketId}`,
      description,
      status,
      priority,
      reporterId,
      assigneeId,
      timestamp,
      timestamp,
    );
  }
};

const insertComments = (db: DatabaseSync): void => {
  const insert = db.prepare(`
    INSERT INTO ticket_comments (ticket_id, author_id, body, created_at)
    VALUES (?, ?, ?, ?)
  `);

  for (let index = 0; index < BENCH_COUNTS.tickets; index += 1) {
    const ticketId = index + 1;
    for (let slot = 0; slot < BENCH_COUNTS.commentsPerTicket; slot += 1) {
      const author = pick(BENCH_USERS, index * BENCH_COUNTS.commentsPerTicket + slot);
      const createdAt = new Date(BASE_MS + index * 1000 + slot).toISOString();
      insert.run(
        ticketId,
        author.id,
        `Bench comment for ticket ${ticketId} #${slot + 1}`,
        createdAt,
      );
    }
  }
};

const insertIdempotencyKeys = (db: DatabaseSync): void => {
  const insert = db.prepare(`
    INSERT INTO idempotency_keys (key, user_id, method, path, request_hash, status_code, response_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  for (let index = 0; index < BENCH_COUNTS.idempotencyKeys; index += 1) {
    const key = `bench-seed-key-${index}`;
    const user = pick(BENCH_USERS, index);
    const ticketId = index + 1;
    const response = JSON.stringify({
      id: ticketId,
      title: `Bench ticket ${ticketId}`,
      status: 'new',
    });
    const createdAt = new Date(BASE_MS + index * 1000).toISOString();
    const requestHash = createHash('sha256').update(key).digest('hex');
    insert.run(key, user.id, 'POST', '/tickets', requestHash, 201, response, createdAt);
  }
};

export const seedBenchDatabase = (dbPath: string = benchPaths.templateDb): BenchSeedSummary => {
  ensureDirectory(dirname(dbPath));
  removeDatabaseFiles(dbPath);

  const db = new DatabaseSync(dbPath, { enableForeignKeyConstraints: true });
  try {
    migrate(db, 'schema');
    db.exec('BEGIN IMMEDIATE');
    try {
      insertUsers(db);
      insertTickets(db);
      insertComments(db);
      insertIdempotencyKeys(db);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }

    return { dbPath, sizeBytes: statSync(dbPath).size, counts: readRowCounts(db) };
  } finally {
    db.close();
  }
};

/** Створює шаблон bench-БД лише якщо його ще немає; `undefined` означає «шаблон уже готовий». */
export const ensureBenchTemplate = (): BenchSeedSummary | undefined => {
  if (existsSync(benchPaths.templateDb)) return undefined;
  return seedBenchDatabase();
};

export const formatSeedSummary = (summary: BenchSeedSummary): string =>
  `bench:seed (${summary.dbPath}) → users=${summary.counts.users}, tickets=${summary.counts.tickets}, ` +
  `comments=${summary.counts.ticket_comments}, ` +
  `idempotency_keys=${summary.counts.idempotency_keys}, size=${(summary.sizeBytes / 1024 / 1024).toFixed(1)}MB`;

const runCli = (): void => {
  const summary = seedBenchDatabase();
  process.stdout.write(`${formatSeedSummary(summary)}\n`);
};

if (isEntryPoint(import.meta.url)) {
  runCli();
}
