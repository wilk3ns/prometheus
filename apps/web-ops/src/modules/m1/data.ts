import { apiPath, type ApiPath } from '@prometheus/api-client';
import { queryOptions } from '@tanstack/preact-query';
import { api } from '../../api';

/**
 * Module 1 reads and writes as the ops-api serves them (apps/core/src/modules/admin `inbox-service.ts`, `inbox-ports.ts`): the overview
 * counts and the deadline-sorted ticket list, both narrowed to the caller's families ON THE SERVER (`inbox-scope.ts`: a Wiki editor sees
 * Wiki tickets only, Student Support student and document tickets, Finance none). Shapes mirror the service field for field.
 */
export const TICKET_STATUSES = ['OPEN', 'IN_PROGRESS', 'RESOLVED', 'DISMISSED'] as const;
export type TicketStatus = (typeof TICKET_STATUSES)[number];
export const TICKET_PRIORITIES = ['P0', 'P1', 'P2'] as const;
export type TicketPriority = (typeof TICKET_PRIORITIES)[number];

export interface InboxOverview {
  readonly open_by_priority: Readonly<Record<TicketPriority, number>>;
  readonly in_progress: number;
  readonly past_deadline: number;
  readonly oldest_open_age_seconds: number | null;
}

export interface Ticket {
  readonly id: string;
  readonly priority: TicketPriority;
  readonly category: string;
  readonly status: TicketStatus;
  /** `null` for a Wiki editor (projected away) or a ticket about no applicant. */
  readonly applicant_id: string | null;
  readonly application_id: string | null;
  readonly wiki_node_id: string | null;
  readonly official_deadline_at: string | null;
  readonly assignee_admin_id: string | null;
  /** PII-free by type on the server (ids, counts, reason codes). */
  readonly summary: Readonly<Record<string, unknown>>;
  readonly roll_count: number;
  readonly created_at: string;
  readonly updated_at: string;
  readonly resolved_at: string | null;
  readonly resolution_note: string | null;
}

export interface TicketMoved {
  readonly ticket_id: string;
  readonly status: TicketStatus;
}

/** `ACTIVE` is the server's default list (OPEN + IN_PROGRESS); every other value is one `status`. */
export type StatusFilter = 'ACTIVE' | TicketStatus;
export type PriorityFilter = 'ALL' | TicketPriority;

/** The server's page ceiling (`INBOX_MAX_PAGE`). */
export const INBOX_PAGE = 100;

export function ticketsPath(status: StatusFilter, priority: PriorityFilter): ApiPath {
  const n = INBOX_PAGE;
  if (status === 'ACTIVE')
    return priority === 'ALL'
      ? apiPath`/api/v1/admin/discrepancies?limit=${n}`
      : apiPath`/api/v1/admin/discrepancies?limit=${n}&priority=${priority}`;
  return priority === 'ALL'
    ? apiPath`/api/v1/admin/discrepancies?limit=${n}&status=${status}`
    : apiPath`/api/v1/admin/discrepancies?limit=${n}&status=${status}&priority=${priority}`;
}

export const overviewQuery = queryOptions({
  queryKey: ['inbox', 'overview'] as const,
  queryFn: ({ signal }) => api.get<InboxOverview>(apiPath`/api/v1/admin/overview`, { signal }),
});

export const ticketsQuery = (status: StatusFilter, priority: PriorityFilter) =>
  queryOptions({
    queryKey: ['inbox', 'tickets', status, priority] as const,
    queryFn: ({ signal }) =>
      api.get<{ readonly tickets: readonly Ticket[] }>(ticketsPath(status, priority), { signal }),
  });

/** A ticket is closed with a CODE, never a sentence (`TicketNoteCode`, SEC-05.3): the same rule the server applies. */
export const NOTE_CODE = /^[A-Z][A-Z0-9_]{2,63}$/;

export type TicketMove = 'claim' | 'resolve' | 'dismiss';

export function moveTicket(
  ticketId: string,
  move: TicketMove,
  noteCode: string | null,
  key: string,
): Promise<TicketMoved> {
  const opts = { idempotencyKey: key };
  if (move === 'claim')
    return api.post<TicketMoved>(apiPath`/api/v1/admin/discrepancies/${ticketId}/claim`, {}, opts);
  const body = { note_code: noteCode };
  return move === 'resolve'
    ? api.post<TicketMoved>(apiPath`/api/v1/admin/discrepancies/${ticketId}/resolve`, body, opts)
    : api.post<TicketMoved>(apiPath`/api/v1/admin/discrepancies/${ticketId}/dismiss`, body, opts);
}

/** What the operator may do with a ticket, from its state and the caller (the server re-checks every transition as a compare-and-swap). */
export function ticketMoves(t: Ticket, me: string, canWork: boolean): readonly TicketMove[] {
  if (!canWork) return [];
  if (t.status === 'RESOLVED' || t.status === 'DISMISSED') return [];
  const mineOrFree = t.assignee_admin_id === null || t.assignee_admin_id === me;
  // R6 N-6: the server closes only a claimed ticket (TICKET_OPEN otherwise): an OPEN ticket offers the claim alone
  if (t.status === 'OPEN') return ['claim'];
  return mineOrFree ? ['resolve', 'dismiss'] : [];
}

/** What the newer categories ask of the operator, in words (the rest speak through their code and summary). */
export const CATEGORY_TEXT: Readonly<Record<string, string>> = {
  EXPERIMENT_HALTED:
    'A safety rule stopped a running experiment and everyone sees the control. The figures are below and in Module 8; a halt is final.',
  MINOR_CORRECTION_PAID_ORDER:
    'A profile correction made this student a minor, and this paid order was bought without a guardian. The order was kept; decide on it in Module 6.',
};

/** The deadline column's words and tone: days left to the official university deadline (docs/08 M1: "prominently"). */
export function deadlineCell(daysLeft: number | null): {
  readonly text: string;
  readonly tone: 'crimson' | 'amber' | 'neutral';
} {
  if (daysLeft === null) return { text: '—', tone: 'neutral' };
  if (daysLeft < 0) return { text: `${String(-daysLeft)}d PAST`, tone: 'crimson' };
  // docs/08 P0 rule: a deadline under 72 hours is critical
  if (daysLeft < 3) return { text: `${String(daysLeft)}d LEFT`, tone: 'crimson' };
  if (daysLeft < 14) return { text: `${String(daysLeft)}d LEFT`, tone: 'amber' };
  return { text: `${String(daysLeft)}d LEFT`, tone: 'neutral' };
}
