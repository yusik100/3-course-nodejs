/**
 * Доменні помилки бібліотеки Tickets (spec-05, §6; ADR-0006).
 *
 * Без HTTP-статусів: бібліотека не знає про транспорт. Застосунок мапить ці класи у власні транспортні
 * помилки в `src/modules/tickets/tickets.error-mapper.ts`, зберігаючи коди й деталі відповіді API.
 */

export type ErrorDetails = Record<string, unknown>;

export class TicketsError extends Error {
  readonly code: string;
  readonly details: ErrorDetails | undefined;

  constructor(code: string, message: string, details?: ErrorDetails) {
    super(message);
    this.name = 'TicketsError';
    this.code = code;
    this.details = details;
  }
}

export class TicketsValidationError extends TicketsError {
  constructor(message: string, details?: ErrorDetails) {
    super('VALIDATION_FAILED', message, details);
    this.name = 'TicketsValidationError';
  }
}

export class TicketsUnauthorizedError extends TicketsError {
  constructor(message: string, details?: ErrorDetails) {
    super('UNAUTHORIZED', message, details);
    this.name = 'TicketsUnauthorizedError';
  }
}

export class TicketsForbiddenError extends TicketsError {
  constructor(message: string, details?: ErrorDetails) {
    super('FORBIDDEN', message, details);
    this.name = 'TicketsForbiddenError';
  }
}

export class TicketsNotFoundError extends TicketsError {
  constructor(message: string, details?: ErrorDetails) {
    super('NOT_FOUND', message, details);
    this.name = 'TicketsNotFoundError';
  }
}

export class TicketsConflictError extends TicketsError {
  constructor(code: string, message: string, details?: ErrorDetails) {
    super(code, message, details);
    this.name = 'TicketsConflictError';
  }
}
