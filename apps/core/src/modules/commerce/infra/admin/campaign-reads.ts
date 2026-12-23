import { toKysely, type TxScope } from '@prometheus/db';
import { sql } from 'kysely';
import type { OccupiedPeriod, ScheduledPriceList } from '../../domain/campaign-policy.js';
import type { PriceTable } from '../../domain/pricing.js';

/**
 * The rows both price-change paths read before they prove (campaigns: `campaign-admin.ts`; price lists: `pricing-admin.ts`). Read AFTER `lockPriceSetIn`, so what is proven is what is decided.
 */
export type CampaignStatusRow = 'PROPOSED' | 'SCHEDULED' | 'WITHDRAWN' | 'REJECTED' | 'CANCELLED' | 'ENDED';

export interface CampaignRow {
  readonly id: string;
  readonly code: string;
  readonly label_key: string;
  readonly catalog: string;
  readonly pct: number;
  readonly starts_at: Date;
  readonly ends_at: Date | null;
  readonly seat_cap: number | null;
  readonly status: CampaignStatusRow;
  readonly source: 'SEED' | 'BACKOFFICE';
  readonly reason_code: string;
  readonly proposed_by_admin_id: string | null;
  readonly proposed_at: Date;
  readonly decided_by_admin_id: string | null;
  readonly decided_at: Date | null;
  readonly closed_by_admin_id: string | null;
  readonly closed_at: Date | null;
  readonly ended_at: Date | null;
  readonly seats_taken: number;
}

export async function campaignRows(
  tx: TxScope,
  filter: { readonly id?: string; readonly limit?: number } = {},
): Promise<readonly CampaignRow[]> {
  const { rows } = await sql<CampaignRow>`
    SELECT c.id, c.code, c.label_key, c.catalog, c.pct, c.starts_at, c.ends_at, c.seat_cap, c.status, c.source, c.reason_code, c.proposed_by_admin_id, c.proposed_at,
           c.decided_by_admin_id, c.decided_at, c.closed_by_admin_id, c.closed_at, c.ended_at, commerce.campaign_seats_taken(c.id) AS seats_taken
      FROM commerce.price_campaign c
     WHERE ${filter.id === undefined ? sql`true` : sql`c.id = ${filter.id}::uuid`}
     ORDER BY c.starts_at DESC, c.proposed_at DESC LIMIT ${filter.limit ?? 200}::integer`.execute(
    toKysely(tx),
  );
  return rows;
}

/** The periods SCHEDULED and ENDED campaigns occupy (the rows `ex_pc_one_at_a_time` counts), without `excludeId`. */
export async function occupiedPeriods(tx: TxScope, excludeId?: string): Promise<readonly OccupiedPeriod[]> {
  const { rows } = await sql<{ id: string; starts_at: Date; ends_at: Date | null; ended_at: Date | null }>`
    SELECT c.id, c.starts_at, c.ends_at, c.ended_at FROM commerce.price_campaign c WHERE c.status IN ('SCHEDULED', 'ENDED')`.execute(
    toKysely(tx),
  );
  return rows
    .filter((r) => r.id !== excludeId)
    .map((r) => ({ startsAt: r.starts_at, endsAt: r.ends_at, endedAt: r.ended_at }));
}

interface TierRow {
  readonly t1: string;
  readonly t2: string;
  readonly t3: string;
}
const table = (r: TierRow): PriceTable => ({ T1: BigInt(r.t1), T2: BigInt(r.t2), T3: BigInt(r.t3) });

/** The Option C list in force now: what a campaign (and a proposed list's 25 % step) is measured against. */
export async function activeOptionCPrices(tx: TxScope): Promise<PriceTable> {
  const { rows } = await sql<TierRow>`
    SELECT t1_eur_cents::text AS t1, t2_eur_cents::text AS t2, t3_eur_cents::text AS t3 FROM commerce.active_price_set('OPTION_C_VAT_INCLUSIVE')`.execute(
    toKysely(tx),
  );
  const active = rows[0];
  if (active === undefined) throw new Error('no OPTION_C price set in force');
  return table(active);
}

export async function scheduledOptionCLists(tx: TxScope): Promise<readonly ScheduledPriceList[]> {
  const { rows } = await sql<TierRow & { effective_from: Date }>`
    SELECT t1_eur_cents::text AS t1, t2_eur_cents::text AS t2, t3_eur_cents::text AS t3, effective_from FROM commerce.price_set
     WHERE catalog = 'OPTION_C_VAT_INCLUSIVE' AND status = 'SCHEDULED'`.execute(toKysely(tx));
  return rows.map((r) => ({ prices: table(r), effectiveFrom: r.effective_from }));
}
