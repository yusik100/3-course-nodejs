/**
 * SQLite-реалізація порту Tickets (spec-02 §3, §8, §10; ADR-0003).
 *
 * - автори тикета — `JOIN users AS reporter` + `LEFT JOIN users AS assignee`, один запит на список;
 * - коментарі для списку — окремий запит: `WHERE ticket_id IN (...)` для малих списків і фіксований
 *   `GROUP BY ticket_id` по covering-індексу для великих, тобто рівно 2 запити (не N+1);
 * - ключ ідемпотентності й тикет пишуться однією транзакцією; replay перевіряється звичайним SELECT до
 *   `BEGIN IMMEDIATE`, щоб не брати ексклюзивний write-lock.
 */

import type {
  Author,
  CreateTicketIdempotentInput,
  IdempotentTicketResult,
  NewComment,
  NewTicket,
  Ticket,
  TicketComment,
  TicketFilter,
  TicketsRepository,
  TicketWithAuthors,
} from '@task-tracker/tickets';

import type { SqliteClient } from '../../db/client.js';
import { withRetry } from '../../db/retry.js';
import { empty, join, sql, type Sql } from '../../db/sql.js';

export type TicketRow = {
  readonly id: number;
  readonly title: string;
  readonly description: string | null;
  readonly status: Ticket['status'];
  readonly priority: Ticket['priority'];
  readonly reporter_id: number;
  readonly assignee_id: number | null;
  readonly created_at: string;
  readonly updated_at: string;
};

export type TicketWithAuthorsRow = TicketRow & {
  readonly reporter_display_name: string;
  readonly assignee_display_name: string | null;
};

export type CommentRow = {
  readonly id: number;
  readonly ticket_id: number;
  readonly author_id: number;
  readonly body: string;
  readonly created_at: string;
  readonly author_display_name: string;
};

export const mapTicketRow = (row: TicketRow): Ticket => ({
  id: row.id,
  title: row.title,
  description: row.description,
  status: row.status,
  priority: row.priority,
  reporterId: row.reporter_id,
  assigneeId: row.assignee_id,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const toAuthor = (id: number, displayName: string): Author => ({ id, displayName });

/** Одно-прохідний мапінг без проміжного `Ticket` і spread-копіювання (розвантажує GC у S1/S3). */
export const mapTicketWithAuthors = (row: TicketWithAuthorsRow): TicketWithAuthors => ({
  id: row.id,
  title: row.title,
  description: row.description,
  status: row.status,
  priority: row.priority,
  reporterId: row.reporter_id,
  assigneeId: row.assignee_id,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  reporter: toAuthor(row.reporter_id, row.reporter_display_name),
  assignee:
    row.assignee_id === null ? null : toAuthor(row.assignee_id, row.assignee_display_name ?? ''),
});

export const mapCommentRow = (row: CommentRow): TicketComment => ({
  id: row.id,
  ticketId: row.ticket_id,
  author: toAuthor(row.author_id, row.author_display_name),
  body: row.body,
  createdAt: row.created_at,
});

type IdempotencyRow = {
  readonly request_hash: string;
  readonly response_json: string;
};

type CountRow = {
  readonly ticket_id: number;
  readonly total: number;
};

/** До цієї межі біндимо `IN (...)`, вище — фіксований запит по covering-індексу (без 60 KB SQL і ліміту 32 766 змінних). */
const COUNT_COMMENTS_IN_LIST_LIMIT = 256;

const COUNT_COMMENTS_FIXED = sql`
  SELECT ticket_id, COUNT(*) AS total
  FROM ticket_comments
  GROUP BY ticket_id
`;

const TICKET_SELECT = sql`
  SELECT
    t.id, t.title, t.description, t.status, t.priority,
    t.reporter_id, t.assignee_id, t.created_at, t.updated_at,
    reporter.display_name AS reporter_display_name,
    assignee.display_name AS assignee_display_name
  FROM tickets t
  JOIN users reporter ON reporter.id = t.reporter_id
  LEFT JOIN users assignee ON assignee.id = t.assignee_id
`;

const COMMENT_SELECT = sql`
  SELECT c.id, c.ticket_id, c.author_id, c.body, c.created_at, u.display_name AS author_display_name
  FROM ticket_comments c
  JOIN users u ON u.id = c.author_id
`;

const readComment = (client: SqliteClient, id: number): CommentRow | undefined =>
  client.get<CommentRow>(sql`${COMMENT_SELECT} WHERE c.id = ${id}`);

const insertTicket = (client: SqliteClient, input: NewTicket): Ticket => {
  const now = new Date().toISOString();
  const row = client.get<TicketRow>(sql`
    INSERT INTO tickets (title, description, status, priority, reporter_id, assignee_id, created_at, updated_at)
    VALUES (${input.title}, ${input.description}, 'new', ${input.priority}, ${input.reporterId}, NULL, ${now}, ${now})
    RETURNING *
  `);

  if (row === undefined) throw new Error('Inserted ticket could not be read back');
  return mapTicketRow(row);
};

/** Спільна перевірка ключа ідемпотентності: `undefined` — ключа немає, можна створювати тикет. */
const readIdempotencyResult = (
  client: SqliteClient,
  input: CreateTicketIdempotentInput,
): IdempotentTicketResult | undefined => {
  const existing = client.get<IdempotencyRow>(sql`
    SELECT request_hash, response_json
    FROM idempotency_keys
    WHERE key = ${input.key} AND user_id = ${input.userId}
  `);

  if (existing === undefined) return undefined;
  if (existing.request_hash !== input.requestHash) return { kind: 'key-reused' } as const;

  const parsed: unknown = JSON.parse(existing.response_json);
  return { kind: 'replayed', ticket: parsed as Ticket } as const;
};

export const createSqliteTicketsRepository = (client: SqliteClient): TicketsRepository => ({
  create: (input: NewTicket): Ticket =>
    withRetry(() => client.transaction(() => insertTicket(client, input))),

  findById: (id: number): Ticket | undefined => {
    const row = client.get<TicketRow>(sql`SELECT * FROM tickets WHERE id = ${id}`);
    return row === undefined ? undefined : mapTicketRow(row);
  },

  findWithAuthors: (id: number): TicketWithAuthors | undefined => {
    const row = client.get<TicketWithAuthorsRow>(sql`${TICKET_SELECT} WHERE t.id = ${id}`);
    return row === undefined ? undefined : mapTicketWithAuthors(row);
  },

  listWithAuthors: (filter: TicketFilter): TicketWithAuthors[] => {
    const conditions: Sql[] = [];
    if (filter.status !== undefined) conditions.push(sql`t.status = ${filter.status}`);
    if (filter.assigneeId !== undefined) conditions.push(sql`t.assignee_id = ${filter.assigneeId}`);
    const where = conditions.length === 0 ? empty : sql`WHERE ${join(conditions, ' AND ')}`;

    return client
      .all<TicketWithAuthorsRow>(sql`${TICKET_SELECT} ${where} ORDER BY t.id`)
      .map(mapTicketWithAuthors);
  },

  countComments: (ticketIds: readonly number[]): ReadonlyMap<number, number> => {
    if (ticketIds.length === 0) return new Map<number, number>();

    if (ticketIds.length > COUNT_COMMENTS_IN_LIST_LIMIT) {
      const rows = client.all<CountRow>(COUNT_COMMENTS_FIXED);
      const requested = new Set(ticketIds);
      const counts = new Map<number, number>();
      for (const row of rows) {
        if (requested.has(row.ticket_id)) counts.set(row.ticket_id, row.total);
      }
      return counts;
    }

    const rows = client.all<CountRow>(sql`
      SELECT ticket_id, COUNT(*) AS total
      FROM ticket_comments
      WHERE ticket_id IN (${join(ticketIds)})
      GROUP BY ticket_id
    `);

    const counts = new Map<number, number>();
    for (const row of rows) counts.set(row.ticket_id, row.total);
    return counts;
  },

  listComments: (ticketId: number): TicketComment[] =>
    client
      .all<CommentRow>(sql`${COMMENT_SELECT} WHERE c.ticket_id = ${ticketId} ORDER BY c.id`)
      .map(mapCommentRow),

  updateStatus: (id: number, status: Ticket['status']): Ticket | undefined =>
    withRetry(() =>
      client.transaction(() => {
        const row = client.get<TicketRow>(sql`
          UPDATE tickets SET status = ${status}, updated_at = ${new Date().toISOString()}
          WHERE id = ${id}
          RETURNING *
        `);
        return row === undefined ? undefined : mapTicketRow(row);
      }),
    ),

  updateAssignee: (id: number, assigneeId: number | null): Ticket | undefined =>
    withRetry(() =>
      client.transaction(() => {
        const row = client.get<TicketRow>(sql`
          UPDATE tickets SET assignee_id = ${assigneeId}, updated_at = ${new Date().toISOString()}
          WHERE id = ${id}
          RETURNING *
        `);
        return row === undefined ? undefined : mapTicketRow(row);
      }),
    ),

  addComment: (input: NewComment): TicketComment =>
    withRetry(() =>
      client.transaction(() => {
        const inserted = client.run(sql`
          INSERT INTO ticket_comments (ticket_id, author_id, body, created_at)
          VALUES (${input.ticketId}, ${input.authorId}, ${input.body}, ${new Date().toISOString()})
        `);

        const row = readComment(client, inserted.lastInsertRowid);
        if (row === undefined) throw new Error('Inserted comment could not be read back');
        return mapCommentRow(row);
      }),
    ),

  createTicketIdempotent: (input: CreateTicketIdempotentInput): IdempotentTicketResult => {
    // Звичайний SELECT до BEGIN IMMEDIATE: replay і key-reused не беруть ексклюзивний write-lock.
    const existing = readIdempotencyResult(client, input);
    if (existing !== undefined) return existing;

    return withRetry(() =>
      client.transaction(() => {
        // Повторна перевірка вже під write-lock: між SELECT і транзакцією ключ міг з'явитися (гонка).
        const raced = readIdempotencyResult(client, input);
        if (raced !== undefined) return raced;

        const ticket = insertTicket(client, input.ticket);
        client.run(sql`
          INSERT INTO idempotency_keys (key, user_id, method, path, request_hash, status_code, response_json, created_at)
          VALUES (
            ${input.key}, ${input.userId}, 'POST', '/tickets',
            ${input.requestHash}, 201, ${JSON.stringify(ticket)}, ${new Date().toISOString()}
          )
        `);

        return { kind: 'created', ticket } as const;
      }),
    );
  },
});
