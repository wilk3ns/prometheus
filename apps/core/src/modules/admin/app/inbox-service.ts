import { ApiError } from '@prometheus/contracts';
import { z } from 'zod';
import { auditState } from '../domain/audit.js';
import { hidesApplicantFromInbox, inboxScopeOf } from './inbox-scope.js';
import type { ActionOutcome } from './action-runner.js';
import {
  TICKET_PRIORITIES,
  TICKET_STATUSES,
  type InboxOverview,
  type TicketReadPort,
  type TicketRow,
  type TicketStatus,
  type TicketTransition,
  type TicketWorkPort,
} from './inbox-ports.js';
import type { AdminPrincipal, AdminReadTx, AdminTx } from './ports.js';

export const INBOX_MAX_PAGE = 100;
export const INBOX_DEFAULT_PAGE = 50;

const ListQuery = z.strictObject({
  status: z.enum(TICKET_STATUSES).optional(),
  priority: z.enum(TICKET_PRIORITIES).optional(),
  limit: z.coerce.number().int().min(1).max(INBOX_MAX_PAGE).default(INBOX_DEFAULT_PAGE),
});

const TicketId = z.uuid();

export interface TicketView {
  readonly id: string;
  readonly priority: string;
  readonly category: string;
  readonly status: string;
  readonly applicant_id: string | null;
  readonly application_id: string | null;
  readonly wiki_node_id: string | null;
  readonly official_deadline_at: string | null;
  readonly assignee_admin_id: string | null;
  readonly summary: Readonly<Record<string, unknown>>;
  readonly roll_count: number;
  readonly created_at: string;
  readonly updated_at: string;
  readonly resolved_at: string | null;
  readonly resolution_note: string | null;
}

/**
 * M1 (ENG-T6 section 6): `GET /overview`, `GET /discrepancies` and `POST /discrepancies/:ticketId/{claim,resolve,dismiss}`. The role decides the SCOPE (`app/inbox-scope.ts`),
 * never the handler: every port call carries the caller's `InboxScope`, so a ticket outside the caller's families is a 404 whatever the route. A transition is a
 * compare-and-swap in the port: a double claim is a 409, not a lost update.
 */
export class InboxService {
  constructor(
    private readonly reads: TicketReadPort,
    private readonly work: TicketWorkPort,
  ) {}

  async overview(
    tx: AdminReadTx,
    principal: AdminPrincipal,
  ): Promise<{ readonly result: InboxOverviewView }> {
    const o = await this.reads.overview(tx.scope, inboxScopeOf(principal.role));
    return { result: overviewView(o) };
  }

  async list(
    tx: AdminReadTx,
    principal: AdminPrincipal,
    query: Readonly<Record<string, string>>,
  ): Promise<{ readonly result: { readonly tickets: readonly TicketView[] } }> {
    const parsed = ListQuery.safeParse(query);
    if (!parsed.success) throw new ApiError('VALIDATION_FAILED');
    const statuses: readonly TicketStatus[] =
      parsed.data.status === undefined ? ['OPEN', 'IN_PROGRESS'] : [parsed.data.status];
    const rows = await this.reads.list(tx.scope, inboxScopeOf(principal.role), {
      statuses,
      priority: parsed.data.priority,
      limit: parsed.data.limit,
    });
    const hide = hidesApplicantFromInbox(principal.role);
    return { result: { tickets: rows.map((r) => ticketView(r, hide)) } };
  }

  async claim(
    tx: AdminTx,
    principal: AdminPrincipal,
    ticketIdParam: string,
  ): Promise<ActionOutcome<{ ticket_id: string; status: string }>> {
    const ticketId = idOf(ticketIdParam);
    const moved = await this.work.claim(tx.scope, inboxScopeOf(principal.role), {
      ticketId,
      adminId: principal.adminId,
    });
    return outcome(ticketId, moved, 'DISCREPANCY_CLAIM', 'ticket claimed');
  }

  async close(
    tx: AdminTx,
    principal: AdminPrincipal,
    ticketIdParam: string,
    to: 'RESOLVED' | 'DISMISSED',
    noteCode: string,
  ): Promise<ActionOutcome<{ ticket_id: string; status: string }>> {
    const ticketId = idOf(ticketIdParam);
    const moved = await this.work.close(tx.scope, inboxScopeOf(principal.role), {
      ticketId,
      adminId: principal.adminId,
      to,
      noteCode,
    });
    return outcome(
      ticketId,
      moved,
      to === 'RESOLVED' ? 'DISCREPANCY_RESOLVE' : 'DISCREPANCY_DISMISS',
      `ticket ${to === 'RESOLVED' ? 'resolved' : 'dismissed'}: ${noteCode}`,
    );
  }
}

/** A malformed id names no ticket: 404, the same answer as an unknown or out-of-scope one. */
function idOf(param: string): string {
  const parsed = TicketId.safeParse(param);
  if (!parsed.success) throw new ApiError('NOT_FOUND');
  return parsed.data;
}

function outcome(
  ticketId: string,
  moved: TicketTransition,
  action: string,
  reason: string,
): ActionOutcome<{ ticket_id: string; status: string }> {
  if (moved.kind === 'NOT_FOUND') throw new ApiError('NOT_FOUND');
  if (moved.kind === 'CONFLICT')
    throw new ApiError(
      'STATE_CONFLICT',
      moved.heldByOther ? 'TICKET_HELD_BY_ANOTHER_ADMIN' : `TICKET_${moved.status}`,
    );
  return {
    result: { ticket_id: ticketId, status: moved.after },
    audit: {
      action,
      targetType: 'DISCREPANCY_TICKET',
      targetId: ticketId,
      before: auditState({ ticket_status: moved.before }),
      after: auditState({ ticket_status: moved.after }),
      reason,
    },
  };
}

export interface InboxOverviewView {
  readonly open_by_priority: Readonly<Record<'P0' | 'P1' | 'P2', number>>;
  readonly in_progress: number;
  readonly past_deadline: number;
  readonly oldest_open_age_seconds: number | null;
}

const overviewView = (o: InboxOverview): InboxOverviewView => ({
  open_by_priority: o.openByPriority,
  in_progress: o.inProgress,
  past_deadline: o.pastDeadline,
  oldest_open_age_seconds: o.oldestOpenAgeSeconds,
});

const ticketView = (r: TicketRow, hideApplicant: boolean): TicketView => ({
  id: r.id,
  priority: r.priority,
  category: r.category,
  status: r.status,
  applicant_id: hideApplicant ? null : r.applicantId,
  application_id: hideApplicant ? null : r.applicationId,
  wiki_node_id: r.wikiNodeId,
  official_deadline_at: r.officialDeadlineAt,
  assignee_admin_id: r.assigneeAdminId,
  summary: r.summary,
  roll_count: r.rollCount,
  created_at: r.createdAt,
  updated_at: r.updatedAt,
  resolved_at: r.resolvedAt,
  resolution_note: r.resolutionNote,
});
