import type { PricingCatalog } from '@prometheus/contracts';
import type { Database } from '@prometheus/db';
import { loadActivePriceList } from './commerce-reads.js';

/**
 * What the matching module asks of commerce for a programme card's fee (ENG-T7 M-0.G2): the three tier LIST prices (EUR cents) of the catalogue in force, from the active price set. The shape is
 * matching's `ListPricePort`, satisfied structurally. A bundle or campaign discount is not here: it belongs to the cart quote's line.
 */
export class KyselyTierListPrices {
  constructor(
    private readonly db: Database,
    private readonly catalog: PricingCatalog,
  ) {}

  async tierPrices(): Promise<Readonly<Record<string, number>>> {
    const { prices } = await loadActivePriceList(this.db, this.catalog);
    return { T1: Number(prices.T1), T2: Number(prices.T2), T3: Number(prices.T3) };
  }
}
