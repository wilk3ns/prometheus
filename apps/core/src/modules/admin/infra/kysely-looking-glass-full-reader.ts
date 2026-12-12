import { sql } from 'kysely';
import { toKysely, type TxScope } from '@prometheus/db';
import type {
  FeedbackAggregatePort,
  FeedbackCell,
  FeedbackStreamPort,
  ReplayFacts,
  StreamEvent,
  StreamQuery,
} from '../app/intelligence-ports.js';

const MAX_CELLS = 2_000;
const ISO_US = `YYYY-MM-DD"T"HH24:MI:SS.US"Z"`;

interface EventRow {
  id: string;
  applicant_id: string;
  order_id: string | null;
  respondent_role: string;
  subject_type: string;
  target_id: string;
  surface_code: string;
  sentiment: string;
  reason_codes: string[];
  comment_redacted: string | null;
  route: string | null;
  prompt_version: string | null;
  loop_resolved_at: string | null;
  created_at: string;
}

const toEvent = (r: EventRow): StreamEvent => ({
  id: r.id,
  applicantId: r.applicant_id,
  orderId: r.order_id,
  respondentRole: r.respondent_role,
  subjectType: r.subject_type,
  targetId: r.target_id,
  surfaceCode: r.surface_code,
  sentiment: r.sentiment,
  reasonCodes: r.reason_codes,
  comment: r.comment_redacted,
  route: r.route,
  promptVersion: r.prompt_version,
  loopResolvedAt: r.loop_resolved_at,
  createdAt: r.created_at,
});

const EVENT_COLUMNS = sql`
  e.id, e.applicant_id, e.order_id, e.respondent_role, e.subject_type, e.target_id, e.surface_code, e.sentiment, e.reason_codes, e.comment_redacted,
  e.route, e.prompt_version,
  to_char(e.loop_resolved_at AT TIME ZONE 'UTC', ${sql.lit(ISO_US)}) AS loop_resolved_at,
  to_char(e.created_at AT TIME ZONE 'UTC', ${sql.lit(ISO_US)}) AS created_at`;

/**
 * The Looking Glass for SUPER_ADMIN and OPS_MANAGER: raw cells (k >= 1: the Beta rule for the two audited roles), the event stream and the replay of one event. These read
 * `fb.ai_feedback_event` itself (lock L8: no k5 view exists for them), so only the two roles whose capability ceiling is {S, O} (`LG_FULL_READ`) reach `stream` and `replay`.
 */
export class KyselyLookingGlassFullReader implements FeedbackAggregatePort, FeedbackStreamPort {
  async cells(
    tx: TxScope,
    scope: { readonly subjects: 'ALL' | readonly string[]; readonly days: number },
  ): Promise<readonly FeedbackCell[]> {
    const subjects =
      scope.subjects === 'ALL' ? sql`TRUE` : sql`e.subject_type = ANY(${[...scope.subjects]}::text[])`;
    const rows = (
      await sql<{
        day: string;
        subject_type: string;
        surface_code: string;
        respondents: number;
        up_count: number;
        down_count: number;
        neutral_count: number;
      }>`
        SELECT ((e.created_at AT TIME ZONE 'UTC'))::date::text AS day, e.subject_type, e.surface_code,
               (count(DISTINCT e.applicant_id))::int AS respondents,
               (count(*) FILTER (WHERE e.sentiment = 'UP'))::int AS up_count,
               (count(*) FILTER (WHERE e.sentiment = 'DOWN'))::int AS down_count,
               (count(*) FILTER (WHERE e.sentiment = 'NEUTRAL'))::int AS neutral_count
          FROM fb.ai_feedback_event e
         WHERE e.created_at >= (((pg_catalog.now() AT TIME ZONE 'UTC')::date - ${scope.days}::int)::timestamp AT TIME ZONE 'UTC') AND ${subjects}
         GROUP BY 1, 2, 3
         ORDER BY 1 DESC, 2, 3
         LIMIT ${MAX_CELLS}`.execute(toKysely(tx))
    ).rows;
    return rows.map((r) => ({
      day: r.day,
      subjectType: r.subject_type,
      surfaceCode: r.surface_code,
      suppressed: false,
      respondents: r.respondents,
      upCount: r.up_count,
      downCount: r.down_count,
      neutralCount: r.neutral_count,
    }));
  }

  async stream(tx: TxScope, query: StreamQuery): Promise<readonly StreamEvent[]> {
    const rows = (
      await sql<EventRow>`
        SELECT ${EVENT_COLUMNS}
          FROM fb.ai_feedback_event e
         WHERE ${query.sentiment === undefined ? sql`TRUE` : sql`e.sentiment = ${query.sentiment}`}
           AND ${query.subjectType === undefined ? sql`TRUE` : sql`e.subject_type = ${query.subjectType}`}
           AND ${query.unresolvedOnly ? sql`e.loop_resolved_at IS NULL` : sql`TRUE`}
           AND ${
             query.before === undefined
               ? sql`TRUE`
               : sql`(e.created_at, e.id) < (${query.before.createdAt}::timestamptz, ${query.before.id}::uuid)`
           }
         ORDER BY e.created_at DESC, e.id DESC
         LIMIT ${query.limit}`.execute(toKysely(tx))
    ).rows;
    return rows.map(toEvent);
  }

  async replay(tx: TxScope, eventId: string): Promise<ReplayFacts | undefined> {
    const db = toKysely(tx);
    const event = (
      await sql<EventRow>`SELECT ${EVENT_COLUMNS} FROM fb.ai_feedback_event e WHERE e.id = ${eventId}::uuid`.execute(
        db,
      )
    ).rows[0];
    if (event === undefined) return undefined;
    const signals = (
      await sql<{ signal_kind: string; value_num: number | null; occurred_at: string }>`
        SELECT signal_kind, value_num::float8 AS value_num, to_char(occurred_at AT TIME ZONE 'UTC', ${sql.lit(ISO_US)}) AS occurred_at
          FROM fb.ai_implicit_signal
         WHERE applicant_id = ${event.applicant_id}::uuid AND subject_type = ${event.subject_type} AND target_id = ${event.target_id}
         ORDER BY occurred_at, id`.execute(db)
    ).rows;
    return {
      event: toEvent(event),
      signals: signals.map((s) => ({ kind: s.signal_kind, value: s.value_num, occurredAt: s.occurred_at })),
    };
  }
}
