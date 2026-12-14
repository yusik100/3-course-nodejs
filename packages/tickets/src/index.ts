/**
 * Публічний контракт `@task-tracker/tickets` (spec-05, §6; ADR-0006).
 *
 * Єдина точка входу пакета (`exports` у `package.json` закриває глибокі імпорти): сервіс Tickets,
 * доменні типи, порти (`TicketsRepository`, `UsersDirectory`, `Logger`) і доменні помилки.
 * Пакет самодостатній: не імпортує `src/**` застосунку й не залежить від транспорту, драйвера БД чи
 * request-context-сховища.
 */

export {
  createTicketsService,
  type CreateTicketResult,
  type TicketsService,
  type TicketsServiceDeps,
} from './service.js';
export {
  TicketsConflictError,
  TicketsError,
  TicketsForbiddenError,
  TicketsNotFoundError,
  TicketsUnauthorizedError,
  TicketsValidationError,
  type ErrorDetails,
} from './errors.js';
export type {
  DirectoryUser,
  LogFields,
  Logger,
  TicketsRepository,
  UsersDirectory,
} from './ports.js';
export type {
  Author,
  CreateTicketCommand,
  CreateTicketIdempotentInput,
  IdempotentTicketResult,
  NewComment,
  NewTicket,
  Role,
  Ticket,
  TicketComment,
  TicketDetails,
  TicketFilter,
  TicketListItem,
  TicketPriority,
  TicketStatus,
  TicketWithAuthors,
} from './types.js';
