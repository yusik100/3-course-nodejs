/**
 * Бізнес-правила Tickets (spec-05, §6; ADR-0006): переходи статусів, роль виконавця, ідемпотентність,
 * 404/403/409. Бібліотека не знає про HTTP-фреймворк, драйвер БД і request-context-сховище: усі залежності
 * (`tickets`, `users`, `logger`) приходять явно через фабрику, а помилки — власні доменні класи без
 * HTTP-статусів. `node:crypto` лишається тут свідомо (вбудований модуль Node, без залежностей).
 */

import { createHash } from 'node:crypto';

import {
  TicketsConflictError,
  TicketsForbiddenError,
  TicketsNotFoundError,
  TicketsUnauthorizedError,
  TicketsValidationError,
} from './errors.js';
import type { DirectoryUser, Logger, TicketsRepository, UsersDirectory } from './ports.js';
import type {
  CreateTicketCommand,
  Ticket,
  TicketComment,
  TicketDetails,
  TicketFilter,
  TicketListItem,
  TicketStatus,
} from './types.js';

/** spec-01: `new → in_progress → resolved`, reopen `resolved → in_progress`; інші переходи → 409. */
const ALLOWED_TRANSITIONS: Record<TicketStatus, readonly TicketStatus[]> = {
  new: ['in_progress'],
  in_progress: ['resolved'],
  resolved: ['in_progress'],
};

export type TicketsServiceDeps = {
  readonly tickets: TicketsRepository;
  readonly users: UsersDirectory;
  readonly logger: Logger;
};

export type CreateTicketResult = {
  readonly ticket: Ticket;
  readonly replayed: boolean;
};

export type TicketsService = {
  readonly create: (
    actorId: number,
    command: CreateTicketCommand,
    idempotencyKey: string,
  ) => CreateTicketResult;
  readonly get: (id: number) => TicketDetails;
  readonly list: (filter: TicketFilter) => TicketListItem[];
  readonly listComments: (ticketId: number) => readonly TicketComment[];
  readonly addComment: (actorId: number, ticketId: number, body: string) => TicketComment;
  readonly changeStatus: (id: number, status: TicketStatus) => Ticket;
  readonly assign: (actorId: number, id: number, assigneeId: number | null) => Ticket;
};

const hashRequest = (title: string, description: string | null, priority: string): string =>
  createHash('sha256').update(JSON.stringify({ title, description, priority })).digest('hex');

export const createTicketsService = ({
  tickets,
  users,
  logger,
}: TicketsServiceDeps): TicketsService => {
  const requireActor = (actorId: number): DirectoryUser => {
    const actor = users.findById(actorId);
    if (actor === undefined) {
      throw new TicketsUnauthorizedError(`Actor ${actorId} not found`, { id: actorId });
    }
    return actor;
  };

  const requireTicket = (id: number): Ticket => {
    const ticket = tickets.findById(id);
    if (ticket === undefined) throw new TicketsNotFoundError(`Ticket ${id} not found`, { id });
    return ticket;
  };

  return {
    create: (
      actorId: number,
      command: CreateTicketCommand,
      idempotencyKey: string,
    ): CreateTicketResult => {
      requireActor(actorId);

      const title = command.title.trim();
      const description = command.description?.trim() ?? '';
      const priority = command.priority ?? 'normal';
      const normalizedDescription = description === '' ? null : description;

      logger.debug({ actorId, title, priority }, 'ticket creation requested');

      const result = tickets.createTicketIdempotent({
        key: idempotencyKey,
        userId: actorId,
        requestHash: hashRequest(title, normalizedDescription, priority),
        ticket: { title, description: normalizedDescription, priority, reporterId: actorId },
      });

      if (result.kind === 'key-reused') {
        logger.warn(
          { actorId, idempotencyKey },
          'ticket creation rejected: idempotency key reused with another body',
        );
        throw new TicketsConflictError(
          'IDEMPOTENCY_KEY_REUSED',
          'Idempotency-Key was already used with a different request body',
          { key: idempotencyKey },
        );
      }

      logger.info(
        {
          ticketId: result.ticket.id,
          actorId,
          status: result.ticket.status,
          priority: result.ticket.priority,
          replayed: result.kind === 'replayed',
        },
        result.kind === 'replayed' ? 'ticket replayed' : 'ticket created',
      );

      return { ticket: result.ticket, replayed: result.kind === 'replayed' };
    },

    get: (id: number): TicketDetails => {
      const ticket = tickets.findWithAuthors(id);
      if (ticket === undefined) {
        logger.warn({ ticketId: id }, 'ticket lookup failed: not found');
        throw new TicketsNotFoundError(`Ticket ${id} not found`, { id });
      }

      const comments = tickets.listComments(id);
      logger.debug({ ticketId: id, comments: comments.length }, 'ticket loaded');
      return { ...ticket, comments };
    },

    list: (filter: TicketFilter): TicketListItem[] => {
      const items = tickets.listWithAuthors(filter);
      const counts = tickets.countComments(items.map((item) => item.id));
      logger.debug(
        { count: items.length, status: filter.status, assigneeId: filter.assigneeId },
        'tickets listed',
      );
      return items.map((item) => ({
        id: item.id,
        title: item.title,
        description: item.description,
        status: item.status,
        priority: item.priority,
        reporterId: item.reporterId,
        assigneeId: item.assigneeId,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
        reporter: item.reporter,
        assignee: item.assignee,
        commentsCount: counts.get(item.id) ?? 0,
      }));
    },

    listComments: (ticketId: number): readonly TicketComment[] => {
      requireTicket(ticketId);
      const comments = tickets.listComments(ticketId);
      logger.debug({ ticketId, count: comments.length }, 'ticket comments listed');
      return comments;
    },

    addComment: (actorId: number, ticketId: number, body: string): TicketComment => {
      requireActor(actorId);
      requireTicket(ticketId);

      const text = body.trim();
      if (text.length === 0) {
        logger.warn({ actorId, ticketId }, 'comment creation rejected: empty body');
        throw new TicketsValidationError('Comment body must not be empty');
      }

      const comment = tickets.addComment({ ticketId, authorId: actorId, body: text });
      logger.info({ commentId: comment.id, ticketId, authorId: actorId }, 'comment added');
      return comment;
    },

    changeStatus: (id: number, status: TicketStatus): Ticket => {
      const current = requireTicket(id);
      if (!ALLOWED_TRANSITIONS[current.status].includes(status)) {
        logger.warn(
          { ticketId: id, from: current.status, to: status },
          'ticket status change rejected: invalid transition',
        );
        throw new TicketsConflictError(
          'INVALID_STATUS_TRANSITION',
          `Cannot change status from "${current.status}" to "${status}"`,
          { from: current.status, to: status },
        );
      }

      const updated = tickets.updateStatus(id, status);
      if (updated === undefined) {
        logger.warn({ ticketId: id, to: status }, 'ticket status change failed: ticket not found');
        throw new TicketsNotFoundError(`Ticket ${id} not found`, { id });
      }

      logger.info({ ticketId: id, from: current.status, to: status }, 'ticket status changed');
      return updated;
    },

    assign: (actorId: number, id: number, assigneeId: number | null): Ticket => {
      const actor = requireActor(actorId);
      if (actor.role !== 'agent') {
        logger.warn(
          { actorId, role: actor.role, ticketId: id },
          'ticket assignment rejected: actor is not an agent',
        );
        throw new TicketsForbiddenError('Only agents can assign tickets', {
          actorId,
          role: actor.role,
        });
      }
      requireTicket(id);

      if (assigneeId !== null) {
        const assignee = users.findById(assigneeId);
        if (assignee === undefined) {
          logger.warn(
            { actorId, ticketId: id, assigneeId },
            'ticket assignment rejected: assignee not found',
          );
          throw new TicketsNotFoundError(`User ${assigneeId} not found`, { id: assigneeId });
        }
        if (assignee.role !== 'agent') {
          logger.warn(
            { actorId, ticketId: id, assigneeId },
            'ticket assignment rejected: assignee is not an agent',
          );
          throw new TicketsConflictError(
            'ASSIGNEE_NOT_AGENT',
            `User ${assigneeId} is not an agent`,
            {
              id: assigneeId,
            },
          );
        }
      }

      const updated = tickets.updateAssignee(id, assigneeId);
      if (updated === undefined) {
        logger.warn({ ticketId: id, assigneeId }, 'ticket assignment failed: ticket not found');
        throw new TicketsNotFoundError(`Ticket ${id} not found`, { id });
      }

      logger.info({ ticketId: id, assigneeId, actorId }, 'ticket assignee changed');
      return updated;
    },
  };
};
