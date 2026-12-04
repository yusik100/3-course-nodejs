/**
 * Демо-дані для стейджу й ручних перевірок (spec-04, §7; ADR-0005).
 *
 * Скрипт навмисно відокремлений від міграцій і старту: ні `entrypoint.sh`, ні `openSqliteClient` його не викликають —
 * лише явна команда `npm run db:seed`. Повторний запуск нічого не дублює: користувачі — за UNIQUE `email`,
 * тикети — за парою (title + reporter), коментарі — за (ticket + author + body).
 */

import { loadConfig } from '../config/env.js';
import type { Role, TicketPriority, TicketStatus } from '../core/domain.js';
import { openSqliteClient, type SqliteClient } from './client.js';
import { isEntryPoint } from './cli-entry.js';
import { sql } from './sql.js';

export type SeedSummary = {
  readonly users: number;
  readonly tickets: number;
  readonly comments: number;
};

type SeedUser = {
  readonly email: string;
  readonly displayName: string;
  readonly role: Role;
};

type SeedTicket = {
  readonly title: string;
  readonly description: string | null;
  readonly status: TicketStatus;
  readonly priority: TicketPriority;
  readonly reporterEmail: string;
  readonly assigneeEmail?: string;
};

type SeedComment = {
  readonly ticketTitle: string;
  readonly authorEmail: string;
  readonly body: string;
};

/** Як і в `users.service` (spec-02), «хеш» поки що дорівнює введеному паролю — хешування в наступних ітераціях. */
const PASSWORD = 'secret123';

const USERS: readonly SeedUser[] = [
  { email: 'client@example.com', displayName: 'Client Ivan', role: 'client' },
  { email: 'agent@example.com', displayName: 'Agent Olena', role: 'agent' },
  { email: 'admin@example.com', displayName: 'Admin Petro', role: 'admin' },
];

const TICKETS: readonly SeedTicket[] = [
  {
    title: 'Printer is jammed again',
    description: 'Paper stuck in the tray, nobody can print.',
    status: 'new',
    priority: 'high',
    reporterEmail: 'client@example.com',
  },
  {
    title: 'VPN drops every 10 minutes',
    description: 'Connection resets, ssh sessions die.',
    status: 'in_progress',
    priority: 'normal',
    reporterEmail: 'client@example.com',
    assigneeEmail: 'agent@example.com',
  },
  {
    title: 'Old laptop will not boot',
    description: null,
    status: 'resolved',
    priority: 'low',
    reporterEmail: 'admin@example.com',
    assigneeEmail: 'agent@example.com',
  },
];

const COMMENTS: readonly SeedComment[] = [
  {
    ticketTitle: 'Printer is jammed again',
    authorEmail: 'agent@example.com',
    body: 'Picked it up, checking the tray.',
  },
  {
    ticketTitle: 'VPN drops every 10 minutes',
    authorEmail: 'client@example.com',
    body: 'Mostly happens in the evening.',
  },
  {
    ticketTitle: 'Old laptop will not boot',
    authorEmail: 'agent@example.com',
    body: 'Replaced the SSD, boots now.',
  },
];

type Inserted = {
  readonly id: number;
  readonly inserted: boolean;
};

const requireId = (ids: ReadonlyMap<string, number>, email: string): number => {
  const id = ids.get(email);
  if (id === undefined) throw new Error(`Seed: unknown user "${email}" — додай його в USERS`);
  return id;
};

const upsertUser = (client: SqliteClient, user: SeedUser, now: string): Inserted => {
  const result = client.run(sql`
    INSERT INTO users (email, password_hash, display_name, role, created_at, updated_at)
    VALUES (${user.email}, ${PASSWORD}, ${user.displayName}, ${user.role}, ${now}, ${now})
    ON CONFLICT (email) DO NOTHING
  `);

  const row = client.get<{ id: number }>(sql`SELECT id FROM users WHERE email = ${user.email}`);
  if (row === undefined) throw new Error(`Seed: user "${user.email}" не знайдено після вставки`);

  return { id: row.id, inserted: result.changes > 0 };
};

const upsertTicket = (
  client: SqliteClient,
  ticket: SeedTicket,
  reporterId: number,
  assigneeId: number | null,
  now: string,
): Inserted => {
  const existing = client.get<{ id: number }>(sql`
    SELECT id FROM tickets WHERE title = ${ticket.title} AND reporter_id = ${reporterId}
  `);
  if (existing !== undefined) return { id: existing.id, inserted: false };

  const result = client.run(sql`
    INSERT INTO tickets (title, description, status, priority, reporter_id, assignee_id, created_at, updated_at)
    VALUES (
      ${ticket.title}, ${ticket.description}, ${ticket.status}, ${ticket.priority},
      ${reporterId}, ${assigneeId}, ${now}, ${now}
    )
  `);

  return { id: result.lastInsertRowid, inserted: true };
};

const upsertComment = (
  client: SqliteClient,
  comment: SeedComment,
  ticketId: number,
  authorId: number,
  now: string,
): boolean => {
  const existing = client.get<{ id: number }>(sql`
    SELECT id FROM ticket_comments
    WHERE ticket_id = ${ticketId} AND author_id = ${authorId} AND body = ${comment.body}
  `);
  if (existing !== undefined) return false;

  client.run(sql`
    INSERT INTO ticket_comments (ticket_id, author_id, body, created_at)
    VALUES (${ticketId}, ${authorId}, ${comment.body}, ${now})
  `);

  return true;
};

/** Ідемпотентно наповнює БД демо-даними; повертає, скільки рядків реально додано. */
export const seed = (client: SqliteClient): SeedSummary => {
  const now = new Date().toISOString();

  const userIds = new Map<string, number>();
  let users = 0;
  for (const user of USERS) {
    const result = upsertUser(client, user, now);
    userIds.set(user.email, result.id);
    if (result.inserted) users += 1;
  }

  const ticketIds = new Map<string, number>();
  let tickets = 0;
  for (const ticket of TICKETS) {
    const assigneeId =
      ticket.assigneeEmail === undefined ? null : requireId(userIds, ticket.assigneeEmail);
    const result = upsertTicket(
      client,
      ticket,
      requireId(userIds, ticket.reporterEmail),
      assigneeId,
      now,
    );
    ticketIds.set(ticket.title, result.id);
    if (result.inserted) tickets += 1;
  }

  let comments = 0;
  for (const comment of COMMENTS) {
    const ticketId = ticketIds.get(comment.ticketTitle);
    if (ticketId === undefined) {
      throw new Error(`Seed: невідомий тикет "${comment.ticketTitle}" — додай його в TICKETS`);
    }
    if (upsertComment(client, comment, ticketId, requireId(userIds, comment.authorEmail), now)) {
      comments += 1;
    }
  }

  return { users, tickets, comments };
};

const runSeed = (): void => {
  const { dbPath } = loadConfig();
  const client = openSqliteClient(dbPath);

  const summary = seed(client);
  client.close();

  process.stdout.write(
    `db:seed (${dbPath}) → users +${summary.users}, tickets +${summary.tickets}, comments +${summary.comments}\n`,
  );
};

if (isEntryPoint(import.meta.url)) {
  runSeed();
}
