import { TicketClaimInput, TicketCloseInput } from '@prometheus/contracts';
import type { InboxService } from '../app/inbox-service.js';
import type { AdminHandlerPart } from './handler-kit.js';
import type { AdminRouteHandler } from './admin-route-table.js';

export interface InboxHandlerDeps {
  readonly inbox: InboxService;
}

type InboxId =
  'OVERVIEW' | 'DISCREPANCIES_LIST' | 'DISCREPANCY_CLAIM' | 'DISCREPANCY_RESOLVE' | 'DISCREPANCY_DISMISS';

/**
 * M1 (ENG-T6 section 6): the Command Center's reads and the three ticket transitions. A transition declares its own input (it has no step-up): a claim takes no body, a
 * resolve or a dismissal takes a note CODE. The role gate is the table's; the SCOPE (which families the caller sees) is the service's, from the principal's role.
 */
export function inboxHandlers(d: InboxHandlerDeps): AdminHandlerPart<InboxId> {
  const ticketId = (pathParams: Readonly<Record<string, string>>): string => pathParams['ticketId'] ?? '';
  const handlers: Record<InboxId, AdminRouteHandler> = {
    OVERVIEW: { kind: 'READ', query: (tx, ctx) => d.inbox.overview(tx, ctx.principal) },
    DISCREPANCIES_LIST: { kind: 'READ', query: (tx, ctx) => d.inbox.list(tx, ctx.principal, ctx.query) },
    DISCREPANCY_CLAIM: {
      kind: 'MUTATION',
      input: TicketClaimInput,
      work: (tx, _input, ctx) => d.inbox.claim(tx, ctx.principal, ticketId(ctx.pathParams)),
    },
    DISCREPANCY_RESOLVE: {
      kind: 'MUTATION',
      input: TicketCloseInput,
      work: (tx, input, ctx) =>
        d.inbox.close(
          tx,
          ctx.principal,
          ticketId(ctx.pathParams),
          'RESOLVED',
          (input as { note_code: string }).note_code,
        ),
    },
    DISCREPANCY_DISMISS: {
      kind: 'MUTATION',
      input: TicketCloseInput,
      work: (tx, input, ctx) =>
        d.inbox.close(
          tx,
          ctx.principal,
          ticketId(ctx.pathParams),
          'DISMISSED',
          (input as { note_code: string }).note_code,
        ),
    },
  };
  return handlers;
}
