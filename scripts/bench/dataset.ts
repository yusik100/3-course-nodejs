/**
 * Детермінований набір даних bench-БД (spec-05, §1): 20 000 tickets, ~60 000 comments (3 на тикет),
 * 8 users і ~1 000 idempotency keys. Один і той самий набір використовують seed і load/profile,
 * тому id користувачів, агентів і діапазон id тикетів не «магічні числа» в харнесі.
 */

export const BENCH_COUNTS = {
  users: 8,
  tickets: 20_000,
  commentsPerTicket: 3,
  idempotencyKeys: 1_000,
} as const;

/** Фіксована база часу, щоб seed був передбачуваним між запусками. */
export const BENCH_BASE_TIME = '2026-01-01T00:00:00.000Z';
export const BENCH_PASSWORD = 'secret123';

export const BENCH_ROLES = ['client', 'agent', 'admin'] as const;
export type BenchRole = (typeof BENCH_ROLES)[number];

export type BenchUser = {
  readonly id: number;
  readonly email: string;
  readonly displayName: string;
  readonly role: BenchRole;
};

const ROLE_BY_USER_ID: readonly BenchRole[] = [
  'client',
  'client',
  'client',
  'agent',
  'agent',
  'agent',
  'admin',
  'admin',
];

export const BENCH_USERS: readonly BenchUser[] = ROLE_BY_USER_ID.map((role, index) => {
  const id = index + 1;
  return {
    id,
    email: `bench-user-${id}@example.com`,
    displayName: `Bench User ${id}`,
    role,
  };
});

export const BENCH_AGENT_IDS: readonly number[] = BENCH_USERS.filter(
  (user) => user.role === 'agent',
).map((user) => user.id);

export const BENCH_REPORTER_IDS: readonly number[] = BENCH_USERS.filter(
  (user) => user.role !== 'agent',
).map((user) => user.id);

/** Актор для POST /tickets і POST /tickets/:id/comments — звичайний клієнт (id 1). */
export const BENCH_WRITER_ID = 1;

/** Детермінований вибір зі скінченного масиву (не залежить від Math.random). */
export const pick = <T>(items: readonly T[], index: number): T => {
  if (items.length === 0) throw new Error('pick() from an empty array');
  const normalized = ((index % items.length) + items.length) % items.length;
  const value = items[normalized];
  if (value === undefined) throw new Error('pick() resolved to undefined');
  return value;
};

/** id тикета в межах засіяного діапазону 1..BENCH_COUNTS.tickets. */
export const benchTicketId = (seedValue: number): number =>
  (Math.abs(Math.trunc(seedValue)) % BENCH_COUNTS.tickets) + 1;
