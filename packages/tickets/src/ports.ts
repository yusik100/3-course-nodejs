/**
 * Порти бібліотеки Tickets (spec-05, §6; ADR-0006): усе, що сервіс отримує ззовні.
 *
 * Це чисті інтерфейси — без HTTP-фреймворку, драйвера БД і request-context-сховища. Конкретні реалізації
 * (`tickets.memory.repository`, `tickets.sqlite.repository`, logger-адаптер) живуть у застосунку.
 */

import type {
  CreateTicketIdempotentInput,
  IdempotentTicketResult,
  NewComment,
  NewTicket,
  Role,
  Ticket,
  TicketComment,
  TicketFilter,
  TicketStatus,
  TicketWithAuthors,
} from './types.js';

export type LogFields = Record<string, unknown>;

/** Мінімальний порт логера; `AppLogger` застосунку структурно сумісний із ним. */
export interface Logger {
  debug(fields: LogFields, message: string): void;
  info(fields: LogFields, message: string): void;
  warn(fields: LogFields, message: string): void;
  error(fields: LogFields, message: string): void;
}

export type DirectoryUser = {
  readonly id: number;
  readonly role: Role;
  readonly displayName: string;
};

export type UsersDirectory = {
  readonly findById: (id: number) => DirectoryUser | undefined;
};

export type TicketsRepository = {
  readonly create: (input: NewTicket) => Ticket;
  readonly findById: (id: number) => Ticket | undefined;
  readonly findWithAuthors: (id: number) => TicketWithAuthors | undefined;
  readonly listWithAuthors: (filter: TicketFilter) => TicketWithAuthors[];
  readonly countComments: (ticketIds: readonly number[]) => ReadonlyMap<number, number>;
  readonly listComments: (ticketId: number) => TicketComment[];
  readonly updateStatus: (id: number, status: TicketStatus) => Ticket | undefined;
  readonly updateAssignee: (id: number, assigneeId: number | null) => Ticket | undefined;
  readonly addComment: (input: NewComment) => TicketComment;
  readonly createTicketIdempotent: (input: CreateTicketIdempotentInput) => IdempotentTicketResult;
};
