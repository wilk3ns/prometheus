import type { Database } from '@prometheus/db';
import type { PricingCatalog } from '@prometheus/contracts';
import { sql } from 'kysely';
import type { PublicPricingPort } from '../app/public-quote-service.js';
import { countPaidFoundingBeta, loadActivePriceList } from './commerce-reads.js';

/** The aggregate reads of the anonymous price card, on the `app_core` pool (the list in force, when the next one starts, a count of paid Founding Beta orders; no row names a person). */
export class KyselyPublicPricing implements PublicPricingPort {
  constructor(private readonly db: Database) {}

  async priceList(catalog: PricingCatalog) {
    const list = await loadActivePriceList(this.db, catalog);
    const next = await sql<{ seconds: number | null }>`
      SELECT extract(epoch FROM (min(effective_from) - now()))::float8 AS seconds
        FROM commerce.price_set WHERE catalog = ${catalog} AND status = 'SCHEDULED' AND effective_from > now()`.execute(
      this.db,
    );
    const seconds = next.rows[0]?.seconds ?? null;
    return { ...list, secondsToNextChange: seconds === null ? null : Math.ceil(seconds) };
  }

  paidFoundingBetaOrders(): Promise<number> {
    return countPaidFoundingBeta(this.db);
  }
}
