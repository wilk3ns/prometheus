import { sql } from 'kysely';
import { toKysely, type TxScope } from '@prometheus/db';
import type { FeedbackAggregatePort, FeedbackCell } from '../app/intelligence-ports.js';

const MAX_CELLS = 2_000;
const n = (v: number | string | null): number | null => (v === null ? null : Number(v));

/**
 * The Looking Glass overview for every role below FULL: it reads `fb.v_feedback_daily_k5` and nothing else, so a (day, subject, surface) cell with fewer than 5 respondents reaches
 * this process already suppressed, with NULL measures (the rule lives in reviewed SQL, 0020/0021). The subject filter is a WHERE on a column of the view's own grouping, so it never
 * re-aggregates a suppressed cell.
 */
export class KyselyLookingGlassK5Reader implements FeedbackAggregatePort {
  async cells(
    tx: TxScope,
    scope: { readonly subjects: 'ALL' | readonly string[]; readonly days: number },
  ): Promise<readonly FeedbackCell[]> {
    const subjects =
      scope.subjects === 'ALL' ? sql`TRUE` : sql`subject_type = ANY(${[...scope.subjects]}::text[])`;
    const rows = (
      await sql<{
        day: string;
        subject_type: string;
        surface_code: string;
        suppressed: boolean;
        respondents: number | null;
        up_count: number | null;
        down_count: number | null;
        neutral_count: number | null;
      }>`
        SELECT day_utc::text AS day, subject_type, surface_code, suppressed, respondents, up_count, down_count, neutral_count
          FROM fb.v_feedback_daily_k5
         WHERE day_utc >= (pg_catalog.now() AT TIME ZONE 'UTC')::date - ${scope.days}::int AND ${subjects}
         ORDER BY day_utc DESC, subject_type, surface_code
         LIMIT ${MAX_CELLS}`.execute(toKysely(tx))
    ).rows;
    return rows.map((r) => ({
      day: r.day,
      subjectType: r.subject_type,
      surfaceCode: r.surface_code,
      suppressed: r.suppressed,
      respondents: n(r.respondents),
      upCount: n(r.up_count),
      downCount: n(r.down_count),
      neutralCount: n(r.neutral_count),
    }));
  }
}
