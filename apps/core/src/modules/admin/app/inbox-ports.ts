import type { TxScope } from '@prometheus/db';
import type { InboxScope } from './inbox-scope.js';

/**
 * The M1 Command Center's ports (ENG-T6 section 6 M1): the read side and the work side of `ops.discrepancy_ticket` as the admin plane sees them. Implemented in
 * `admin/infra/kysely-ticket-store.ts`; every method takes the caller's `InboxScope` (`app/inbox-scope.ts`), so a ticket outside the caller's families is not
 * there at all: not listed, not counted, not claimable.
 */
export const TICKET_STATUSES = ['OPEN', 'IN_PROGRESS', 'RESOLVED', 'DISMISSED'] as const;
export type TicketStatus = (typeof TICKET_STATUSES)[number];
export const TICKET_PRIORITIES = ['P0', 'P1', 'P2'] as const;
export type TicketPriority = (typeof TICKET_PRIORITIES)[number];

export interface TicketRow {
  readonly id: string;
  readonly priority: TicketPriority;
  readonly category: string;
  readonly status: TicketStatus;
  readonly applicantId: string | null;
  readonly applicationId: string | null;
  readonly wikiNodeId: string | null;
  readonly officialDeadlineAt: string | null;
  readonly assigneeAdminId: string | null;
  /** PII-free by type (`IncidentSinkPort`): ids, counts, reason codes. */
  readonly summary: Readonly<Record<string, unknown>>;
  readonly rollCount: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly resolvedAt: string | null;
  readonly resolutionNote: string | null;
}

export interface InboxOverview {
  readonly openByPriority: Readonly<Record<TicketPriority, number>>;
  readonly inProgress: number;
  /** Open or in-progress tickets whose official deadline has passed. */
  readonly pastDeadline: number;
  /** Age of the oldest ticket still OPEN, in seconds of the database clock; `null` when none is open. */
  readonly oldestOpenAgeSeconds: number | null;
}

export interface TicketFilter {
  readonly statuses: readonly TicketStatus[];
  readonly priority: TicketPriority | undefined;
  readonly limit: number;
}

export interface TicketReadPort {
  overview(tx: TxScope, scope: InboxScope): Promise<InboxOverview>;
  /** Deadline-sorted: priority, then the nearest official deadline (none last), then age. */
  list(tx: TxScope, scope: InboxScope, filter: TicketFilter): Promise<readonly TicketRow[]>;
}

/** A transition is a compare-and-swap in one statement: an answer, never a read-then-write. */
export type TicketTransition =
  | { readonly kind: 'DONE'; readonly before: TicketStatus; readonly after: TicketStatus }
  /** No such ticket, or one outside the caller's families (the same answer, so the inbox never confirms another team's ticket). */
  | { readonly kind: 'NOT_FOUND' }
  /** The ticket is in a state the transition does not leave (already claimed, already closed, or held by someone else). */
  | { readonly kind: 'CONFLICT'; readonly status: TicketStatus; readonly heldByOther: boolean };

export interface TicketWorkPort {
  claim(
    tx: TxScope,
    scope: InboxScope,
    input: { readonly ticketId: string; readonly adminId: string },
  ): Promise<TicketTransition>;
  /** Closes with a CODE, never a sentence. Only an unassigned ticket or the caller's own can be closed. */
  close(
    tx: TxScope,
    scope: InboxScope,
    input: {
      readonly ticketId: string;
      readonly adminId: string;
      readonly to: 'RESOLVED' | 'DISMISSED';
      readonly noteCode: string;
    },
  ): Promise<TicketTransition>;
}
