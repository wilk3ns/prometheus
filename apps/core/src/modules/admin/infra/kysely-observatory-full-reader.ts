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

/**
 * The observatory for SUPER_ADMIN and OPS_MANAGER (audited; k >= 1 for Beta operability, ENG-T6 L183): the materialised views themselves, no suppression. The same four aggregates, in
 * the same shape as the K5 reader, so the two roles' answers differ only by `suppressed` and by the cells they may see.
 */
export class KyselyObservatoryFullReader implements ObservatoryReadPort {
  async funnel(tx: TxScope, days: number): Promise<readonly FunnelCell[]> {
    const rows = (
      await sql<{ day: string; step_key: string; distinct_actors: number; events: string }>`
        SELECT day::text AS day, step_key, distinct_actors, events::text AS events
          FROM tel.mv_funnel_step_daily
         WHERE day >= (pg_catalog.now() AT TIME ZONE 'UTC')::date - ${days}::int
         ORDER BY day DESC, step_key LIMIT ${MAX_CELLS}`.execute(toKysely(tx))
    ).rows;
    return rows.map((r) => ({
      day: r.day,
      stepKey: r.step_key,
      suppressed: false,
      distinctActors: r.distinct_actors,
      events: Number(r.events),
    }));
  }

  async cohorts(tx: TxScope, days: number): Promise<readonly CohortCell[]> {
    const rows = (
      await sql<{ cohort_week: string; week_offset: number; active_applicants: number }>`
        SELECT cohort_week::text AS cohort_week, week_offset, active_applicants
          FROM tel.mv_weekly_cohorts
         WHERE cohort_week >= (pg_catalog.now() AT TIME ZONE 'UTC')::date - ${days}::int
         ORDER BY cohort_week DESC, week_offset LIMIT ${MAX_CELLS}`.execute(toKysely(tx))
    ).rows;
    return rows.map((r) => ({
      cohortWeek: r.cohort_week,
      weekOffset: r.week_offset,
      suppressed: false,
      activeApplicants: r.active_applicants,
    }));
  }

  async dualBuyer(tx: TxScope, days: number): Promise<readonly DualBuyerCell[]> {
    const rows = (
      await sql<{ day: string; paid_by_role: string; paid_orders: number; gross_eur_cents: string }>`
        SELECT day::text AS day, paid_by_role, paid_orders, gross_eur_cents::text AS gross_eur_cents
          FROM tel.mv_dual_buyer_live
         WHERE day >= (pg_catalog.now() AT TIME ZONE 'UTC')::date - ${days}::int
         ORDER BY day DESC, paid_by_role LIMIT ${MAX_CELLS}`.execute(toKysely(tx))
    ).rows;
    return rows.map((r) => ({
      day: r.day,
      paidByRole: r.paid_by_role,
      suppressed: false,
      paidOrders: r.paid_orders,
      grossEurCents: Number(r.gross_eur_cents),
    }));
  }

  async hookToRevenue(tx: TxScope, days: number): Promise<readonly HookToRevenueCell[]> {
    const rows = (
      await sql<{
        week: string;
        utm_source: string;
        utm_campaign: string;
        buyers: number;
        paid_orders: number;
        gross_eur_cents: string;
      }>`
        SELECT week::text AS week, utm_source, utm_campaign, buyers, paid_orders, gross_eur_cents::text AS gross_eur_cents
          FROM tel.mv_hook_to_revenue
         WHERE week >= (pg_catalog.now() AT TIME ZONE 'UTC')::date - ${days}::int
         ORDER BY week DESC, utm_source, utm_campaign LIMIT ${MAX_CELLS}`.execute(toKysely(tx))
    ).rows;
    return rows.map((r) => ({
      week: r.week,
      utmSource: r.utm_source,
      utmCampaign: r.utm_campaign,
      suppressed: false,
      buyers: r.buyers,
      paidOrders: r.paid_orders,
      grossEurCents: Number(r.gross_eur_cents),
    }));
  }
}
