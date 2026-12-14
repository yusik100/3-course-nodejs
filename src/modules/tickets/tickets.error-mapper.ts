/**
 * Мапер доменних помилок бібліотеки `@task-tracker/tickets` у `AppError` застосунку (spec-05, §6; ADR-0006).
 *
 * Бібліотека не знає про HTTP-статуси: тут її доменні класи перетворюються на класи `src/core/errors.ts`
 * з тими самими `code`, `message`, `details`, тому формат відповідей API не змінюється. Обгортка
 * `withMappedTicketsErrors` застосовує мапер до кожного методу сервісу в composition root.
 */

import {
  TicketsConflictError,
  TicketsForbiddenError,
  TicketsNotFoundError,
  TicketsUnauthorizedError,
  TicketsValidationError,
  type TicketsService,
} from '@task-tracker/tickets';

import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
  ValidationError,
} from '../../core/errors.js';

export const mapTicketsError = (error: unknown): Error => {
  if (error instanceof TicketsValidationError)
    return new ValidationError(error.message, error.details);
  if (error instanceof TicketsUnauthorizedError) {
    return new UnauthorizedError(error.message, error.details);
  }
  if (error instanceof TicketsForbiddenError)
    return new ForbiddenError(error.message, error.details);
  if (error instanceof TicketsNotFoundError) return new NotFoundError(error.message, error.details);
  if (error instanceof TicketsConflictError) {
    return new ConflictError(error.code, error.message, error.details);
  }
  return error instanceof Error ? error : new Error('Unknown error');
};

export const withMappedTicketsErrors = (service: TicketsService): TicketsService => {
  const guard = <T>(operation: () => T): T => {
    try {
      return operation();
    } catch (error) {
      throw mapTicketsError(error);
    }
  };

  return {
    create: (actorId, command, idempotencyKey) =>
      guard(() => service.create(actorId, command, idempotencyKey)),
    get: (id) => guard(() => service.get(id)),
    list: (filter) => guard(() => service.list(filter)),
    listComments: (ticketId) => guard(() => service.listComments(ticketId)),
    addComment: (actorId, ticketId, body) =>
      guard(() => service.addComment(actorId, ticketId, body)),
    changeStatus: (id, status) => guard(() => service.changeStatus(id, status)),
    assign: (actorId, id, assigneeId) => guard(() => service.assign(actorId, id, assigneeId)),
  };
};
