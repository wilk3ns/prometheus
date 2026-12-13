import type { Database } from '@prometheus/db';
import type { PricingCatalog } from '@prometheus/contracts';
import type { PublicPricingPort } from '../app/public-quote-service.js';
import type { PriceTable } from '../domain/pricing.js';
import { countPaidFoundingBeta, loadPrices } from './commerce-reads.js';

/** The two aggregate reads of the anonymous price card, on the `app_core` pool (the catalog table and a count of paid Founding Beta orders; no row names a person). */
export class KyselyPublicPricing implements PublicPricingPort {
  constructor(private readonly db: Database) {}

  priceTable(catalog: PricingCatalog): Promise<PriceTable> {
    return loadPrices(this.db, catalog);
  }

  paidFoundingBetaOrders(): Promise<number> {
    return countPaidFoundingBeta(this.db);
  }
}
