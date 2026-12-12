import { sql } from 'kysely';
import { toKysely, type TxScope } from '@prometheus/db';
import type { DualBuyerCell, FunnelCell, ObservatoryReadPort } from '../app/intelligence-ports.js';

const MAX_CELLS = 2_000;
const n = (v: number | string | null): number | null => (v === null ? null : Number(v));

/**
 * The observatory for every role below FULL: it names only the two `*_k5` views of the MVP. A window is a WHERE on the partition column of the view (the day, read WHOLE), never on a
 * column inside a partition, so the secondary suppression of `v_dual_buyer_live_k5` (a hidden cell can never be derived from an exposed total) holds.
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
}
