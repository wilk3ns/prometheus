import { sql } from 'kysely';
import type { Trx } from './commerce-runner.js';

/**
 * ADR-S-T7-23b section 2.2: the campaign lock, a LEAF advisory lock for the rest of the transaction. It is taken after every L1 and L2 lock the transaction needs and no L1 / L2 is acquired while it is held,
 * so it cannot take part in a cycle with the credit-head locks (a head is only reached under its owner's L1). A SWAP_DELTA order never takes it. Its own module so a test can observe (and a control can remove) it.
 */
export async function lockCampaignIn(trx: Trx, campaignId: string): Promise<void> {
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`commerce.price_campaign:${campaignId}`}, 0))`.execute(
    trx,
  );
}
