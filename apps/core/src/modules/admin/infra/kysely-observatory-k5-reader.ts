import { sql } from 'kysely';
import { toKysely, type TxScope } from '@prometheus/db';
import type {
  CohortCell,
  DualBuyerCell,
  FunnelCell,
  HookToRevenueCell,
  ObservatoryReadPort,
} from '../app/intelligence-ports.js';

const MAX_CELLS = 2_000;
const n = (v: number | string | null): number | null => (v === null ? null : Number(v));

/**
 * The observatory for every role below FULL: it names only the four `*_k5` views. A window is a WHERE on the partition column of the view (the day or the week, read WHOLE), never
 * on a column inside a partition, so the secondary suppression of `v_dual_buyer_live_k5` and `v_hook_to_revenue_k5` (a hidden cell can never be derived from an exposed total) holds.
 */
export class KyselyObservatoryK5Reader implements ObservatoryReadPort {
  async funnel(tx: TxScope, days: number): Promise<readonly FunnelCell[]> {
    const rows = (
      await sql<{
        day: string;
        step_key: string;
        suppressed: boolean;
        distinct_actors: number | null;
        events: string | null;
      }>`
        SELECT day::text AS day, step_key, suppressed, distinct_actors, events::text AS events
          FROM tel.v_funnel_step_daily_k5
         WHERE day >= (pg_catalog.now() AT TIME ZONE 'UTC')::date - ${days}::int
         ORDER BY day DESC, step_key LIMIT ${MAX_CELLS}`.execute(toKysely(tx))
    ).rows;
    return rows.map((r) => ({
      day: r.day,
      stepKey: r.step_key,
      suppressed: r.suppressed,
      distinctActors: n(r.distinct_actors),
      events: n(r.events),
    }));
  }

  async cohorts(tx: TxScope, days: number): Promise<readonly CohortCell[]> {
    const rows = (
      await sql<{
        cohort_week: string;
        week_offset: number;
        suppressed: boolean;
        active_applicants: number | null;
      }>`
        SELECT cohort_week::text AS cohort_week, week_offset, suppressed, active_applicants
          FROM tel.v_weekly_cohorts_k5
         WHERE cohort_week >= (pg_catalog.now() AT TIME ZONE 'UTC')::date - ${days}::int
         ORDER BY cohort_week DESC, week_offset LIMIT ${MAX_CELLS}`.execute(toKysely(tx))
    ).rows;
    return rows.map((r) => ({
      cohortWeek: r.cohort_week,
      weekOffset: r.week_offset,
      suppressed: r.suppressed,
      activeApplicants: n(r.active_applicants),
    }));
  }

  async dualBuyer(tx: TxScope, days: number): Promise<readonly DualBuyerCell[]> {
    const rows = (
      await sql<{
        day: string;
        paid_by_role: string;
        suppressed: boolean;
        paid_orders: number | null;
        gross_eur_cents: string | null;
      }>`
        SELECT day::text AS day, paid_by_role, suppressed, paid_orders, gross_eur_cents::text AS gross_eur_cents
          FROM tel.v_dual_buyer_live_k5
         WHERE day >= (pg_catalog.now() AT TIME ZONE 'UTC')::date - ${days}::int
         ORDER BY day DESC, paid_by_role LIMIT ${MAX_CELLS}`.execute(toKysely(tx))
    ).rows;
    return rows.map((r) => ({
      day: r.day,
      paidByRole: r.paid_by_role,
      suppressed: r.suppressed,
      paidOrders: n(r.paid_orders),
      grossEurCents: n(r.gross_eur_cents),
    }));
  }

  async hookToRevenue(tx: TxScope, days: number): Promise<readonly HookToRevenueCell[]> {
    const rows = (
      await sql<{
        week: string;
        utm_source: string;
        utm_campaign: string;
        suppressed: boolean;
        buyers: number | null;
        paid_orders: number | null;
        gross_eur_cents: string | null;
      }>`
        SELECT week::text AS week, utm_source, utm_campaign, suppressed, buyers, paid_orders, gross_eur_cents::text AS gross_eur_cents
          FROM tel.v_hook_to_revenue_k5
         WHERE week >= (pg_catalog.now() AT TIME ZONE 'UTC')::date - ${days}::int
         ORDER BY week DESC, utm_source, utm_campaign LIMIT ${MAX_CELLS}`.execute(toKysely(tx))
    ).rows;
    return rows.map((r) => ({
      week: r.week,
      utmSource: r.utm_source,
      utmCampaign: r.utm_campaign,
      suppressed: r.suppressed,
      buyers: n(r.buyers),
      paidOrders: n(r.paid_orders),
      grossEurCents: n(r.gross_eur_cents),
    }));
  }
}
