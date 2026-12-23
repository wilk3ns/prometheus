import { sql } from 'kysely';
import type { Executor } from './commerce-reads.js';

/**
 * ENG-T8 A1 H-7: the ONE decision lock of what a student pays, the same advisory lock every `commerce.price_set_*` and `commerce.campaign_*` definer takes. The margin proof is the domain's (SQL
 * cannot run it), so the ops-api takes this lock FIRST, then reads, proves and calls the definer in one transaction: a price list and a campaign that are each legal alone and not together can
 * never both be approved. Its own module so a test can observe (and a control can remove) it.
 */
export async function lockPriceSetIn(ex: Executor): Promise<void> {
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('commerce.price_set', 0))`.execute(
    ex,
  );
}
