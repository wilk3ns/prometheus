import { toKysely, type TxScope } from '@prometheus/db';
import { sql, type RawBuilder } from 'kysely';
import type {
  InboxOverview,
  TicketFilter,
  TicketPriority,
  TicketReadPort,
  TicketRow,
  TicketStatus,
  TicketTransition,
  TicketWorkPort,
} from '../app/inbox-ports.js';
import type { OpenTicketProbe } from '../app/intelligence-ports.js';
import type { InboxScope } from '../app/inbox-scope.js';

const iso = (d: Date | null): string | null => (d === null ? null : d.toISOString());

interface RawTicket {
  id: string;
  priority: TicketPriority;
  category: string;
  status: TicketStatus;
  applicant_id: string | null;
  application_id: string | null;
  wiki_node_id: string | null;
  official_deadline_at: Date | null;
  assignee_admin_id: string | null;
  summary_struct: Record<string, unknown>;
  tg_digest_roll_count: number;
  created_at: Date;
  updated_at: Date;
  resolved_at: Date | null;
  resolution_note: string | null;
}

const COLUMNS = sql.raw(
  `t.id, t.priority, t.category, t.status, t.applicant_id, t.application_id, t.wiki_node_id, t.official_deadline_at, t.assignee_admin_id,
   t.summary_struct, t.tg_digest_roll_count, t.created_at, t.updated_at, t.resolved_at, t.resolution_note`,
);

const toRow = (r: RawTicket): TicketRow => ({
  id: r.id,
  priority: r.priority,
  category: r.category,
  status: r.status,
  applicantId: r.applicant_id,
  applicationId: r.application_id,
  wikiNodeId: r.wiki_node_id,
  officialDeadlineAt: iso(r.official_deadline_at),
  assigneeAdminId: r.assignee_admin_id,
  summary: r.summary_struct,
  rollCount: r.tg_digest_roll_count,
  createdAt: r.created_at.toISOString(),
  updatedAt: r.updated_at.toISOString(),
  resolvedAt: iso(r.resolved_at),
  resolutionNote: r.resolution_note,
});

/**
 * The scope as a SQL predicate on `t.category`: no predicate for `ALL`, `category = ANY(...)` otherwise (an empty list is `false`: the role sees nothing). The names are
 * bound as ONE array parameter, never concatenated.
 */
const scopePredicate = (scope: InboxScope): RawBuilder<boolean> =>
  scope.kind === 'ALL'
    ? sql<boolean>`true`
    : sql<boolean>`t.category = ANY (${[...scope.categories]}::text[])`;

/**
 * `ops.discrepancy_ticket` for the M1 Command Center (ENG-T6 section 6 M1), on the `ops_api_server` pool: SELECT through `app_core`, and the column-level UPDATE
 * `ops_api` holds (status, assignee, resolution note, resolver, resolved_at, updated_at) and nothing else, so a transition can touch no summary and no category.
 * Every transition is ONE statement (a compare-and-swap on status and assignee): two admins claiming the same ticket cannot both win.
 */
/** `OpenTicketProbe`: one existence read in the caller's transaction. */
export class KyselyOpenTicketProbe implements OpenTicketProbe {
  async isOpenIn(tx: TxScope, dedupeKey: string): Promise<boolean> {
    const r = await sql<{ open: boolean }>`
      SELECT EXISTS (SELECT 1 FROM ops.discrepancy_ticket WHERE dedupe_key = ${dedupeKey} AND status IN ('OPEN', 'IN_PROGRESS')) AS open`.execute(
      toKysely(tx),
    );
    return r.rows[0]?.open === true;
  }
}

export class KyselyTicketStore implements TicketReadPort, TicketWorkPort {
  async overview(tx: TxScope, scope: InboxScope): Promise<InboxOverview> {
    const r = await sql<{
      p0: number;
      p1: number;
      p2: number;
      in_progress: number;
      past_deadline: number;
      oldest_s: number | null;
    }>`
      SELECT count(*) FILTER (WHERE t.status = 'OPEN' AND t.priority = 'P0')::int AS p0,
             count(*) FILTER (WHERE t.status = 'OPEN' AND t.priority = 'P1')::int AS p1,
             count(*) FILTER (WHERE t.status = 'OPEN' AND t.priority = 'P2')::int AS p2,
             count(*) FILTER (WHERE t.status = 'IN_PROGRESS')::int AS in_progress,
             count(*) FILTER (WHERE t.official_deadline_at < now())::int AS past_deadline,
             extract(epoch FROM now() - min(t.created_at) FILTER (WHERE t.status = 'OPEN'))::bigint::float8 AS oldest_s
        FROM ops.discrepancy_ticket t
       WHERE t.status IN ('OPEN', 'IN_PROGRESS') AND ${scopePredicate(scope)}`.execute(toKysely(tx));
    const row = r.rows[0];
    return {
      openByPriority: { P0: row?.p0 ?? 0, P1: row?.p1 ?? 0, P2: row?.p2 ?? 0 },
      inProgress: row?.in_progress ?? 0,
      pastDeadline: row?.past_deadline ?? 0,
      oldestOpenAgeSeconds: row?.oldest_s ?? null,
    };
  }

  async list(tx: TxScope, scope: InboxScope, filter: TicketFilter): Promise<readonly TicketRow[]> {
    const priority =
      filter.priority === undefined ? sql<boolean>`true` : sql<boolean>`t.priority = ${filter.priority}`;
    const r = await sql<RawTicket>`
      SELECT ${COLUMNS} FROM ops.discrepancy_ticket t
       WHERE t.status = ANY (${[...filter.statuses]}::text[]) AND ${priority} AND ${scopePredicate(scope)}
       ORDER BY CASE t.priority WHEN 'P0' THEN 0 WHEN 'P1' THEN 1 ELSE 2 END, t.official_deadline_at NULLS LAST, t.created_at, t.id
       LIMIT ${filter.limit}`.execute(toKysely(tx));
    return r.rows.map(toRow);
  }

  async claim(
    tx: TxScope,
    scope: InboxScope,
    input: { readonly ticketId: string; readonly adminId: string },
  ): Promise<TicketTransition> {
    const db = toKysely(tx);
    const moved = await sql<{ id: string }>`
      UPDATE ops.discrepancy_ticket AS t
         SET status = 'IN_PROGRESS', assignee_admin_id = ${input.adminId}::uuid, updated_at = now()
       WHERE t.id = ${input.ticketId}::uuid AND t.status = 'OPEN' AND ${scopePredicate(scope)}
       RETURNING t.id`.execute(db);
    if (moved.rows.length === 1) return { kind: 'DONE', before: 'OPEN', after: 'IN_PROGRESS' };
    return this.whyNot(tx, scope, input.ticketId, input.adminId);
  }

  async close(
    tx: TxScope,
    scope: InboxScope,
    input: {
      readonly ticketId: string;
      readonly adminId: string;
      readonly to: 'RESOLVED' | 'DISMISSED';
      readonly noteCode: string;
    },
  ): Promise<TicketTransition> {
    const db = toKysely(tx);
    // the previous status comes from the CAS statement itself (a subquery sees the row before the update), never from a second read
    const moved = await sql<{ prev: TicketStatus }>`
      WITH old AS (
        SELECT t.id, t.status FROM ops.discrepancy_ticket t
         WHERE t.id = ${input.ticketId}::uuid AND ${scopePredicate(scope)} FOR UPDATE
      )
      UPDATE ops.discrepancy_ticket AS t
         SET status = ${input.to}, resolution_note = ${input.noteCode}, resolved_by_admin_id = ${input.adminId}::uuid,
             resolved_at = now(), updated_at = now()
        FROM old
       WHERE t.id = old.id AND t.status IN ('OPEN', 'IN_PROGRESS')
         AND (t.assignee_admin_id IS NULL OR t.assignee_admin_id = ${input.adminId}::uuid)
       RETURNING old.status AS prev`.execute(db);
    const before = moved.rows[0]?.prev;
    if (before !== undefined) return { kind: 'DONE', before, after: input.to };
    return this.whyNot(tx, scope, input.ticketId, input.adminId);
  }

  /** After a lost CAS: absent (or outside the scope) is 404, anything else is the state that refused the transition. */
  private async whyNot(
    tx: TxScope,
    scope: InboxScope,
    ticketId: string,
    adminId: string,
  ): Promise<TicketTransition> {
    const r = await sql<{ status: TicketStatus; assignee_admin_id: string | null }>`
      SELECT t.status, t.assignee_admin_id FROM ops.discrepancy_ticket t
       WHERE t.id = ${ticketId}::uuid AND ${scopePredicate(scope)}`.execute(toKysely(tx));
    const row = r.rows[0];
    if (row === undefined) return { kind: 'NOT_FOUND' };
    return {
      kind: 'CONFLICT',
      status: row.status,
      heldByOther: row.assignee_admin_id !== null && row.assignee_admin_id !== adminId,
    };
  }
}
