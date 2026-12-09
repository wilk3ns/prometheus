import type { RouteId } from '@prometheus/contracts';
import type { Database } from '@prometheus/db';
import type { IdGen } from '@prometheus/kernel';
import { CATALOG } from '../catalog.js';
import type { EconomicsPort, LegPrice, UsageRecord } from './economics.js';
import { EconLedger } from './kysely-econ-ledger.js';

/**
 * EconomicsPort over Postgres for the ModelRouter: the transaction-scoped `EconLedger` (A4) bound to a pool. Works
 * for both runtime roles that make model calls (`wiki_writer` and `app_core` hold SELECT/INSERT/UPDATE on
 * `econ.call_budget` and SELECT/INSERT on the ledger).
 */
export class KyselyEconomics implements EconomicsPort {
  readonly ledger: EconLedger;

  constructor(
    private readonly db: Database,
    ids: IdGen,
  ) {
    this.ledger = new EconLedger(ids);
  }

  reserve(callKey: string, route: RouteId, capUsd: number, amountUsd: number): Promise<boolean> {
    return this.ledger.reserveIn(this.db, callKey, route, capUsd, amountUsd);
  }

  settle(callKey: string, reservedUsd: number, actualUsd: number): Promise<{ readonly overCapUsd: number }> {
    return this.ledger.settleIn(this.db, callKey, reservedUsd, actualUsd);
  }

  record(u: UsageRecord): Promise<void> {
    return this.ledger.meterIn(this.db, [u]);
  }

  /**
   * The price of one SKU of one endpoint from `econ.rate_card` (the latest row not after today), e.g. `('azure-openai-eu', 'gpt-4.1-mini')`.
   * Fails closed: a missing rate throws, so a hedged leg is never reserved or metered at 0.
   */
  async legPrice(provider: string, modelOrSku: string): Promise<LegPrice> {
    const [inputUsdPer1M, outputUsdPer1M] = await Promise.all([
      this.ledger.rateIn(this.db, { provider, modelOrSku, unit: 'INPUT_1M_TOKENS' }),
      this.ledger.rateIn(this.db, { provider, modelOrSku, unit: 'OUTPUT_1M_TOKENS' }),
    ]);
    return { inputUsdPer1M, outputUsdPer1M };
  }

  /**
   * Mirrors the catalog prices into `econ.rate_card` (wiki_writer only: app_core has SELECT on it).
   * Idempotent upsert keyed by (provider, model, unit, valid_from).
   */
  async syncRateCard(validFrom: string): Promise<number> {
    let rows = 0;
    for (const spec of Object.values(CATALOG)) {
      const units =
        spec.kind === 'EMBED'
          ? [['EMBED_1M_TOKENS', spec.inputUsdPer1M] as const]
          : ([
              ['INPUT_1M_TOKENS', spec.inputUsdPer1M],
              ['OUTPUT_1M_TOKENS', spec.outputUsdPer1M],
            ] as const);
      for (const [unit, price] of units) {
        await this.db
          .insertInto('econ.rate_card')
          .values({
            provider: spec.family,
            model_or_sku: spec.model,
            unit,
            usd_per_unit: price.toFixed(6),
            valid_from: validFrom,
          })
          .onConflict((oc) =>
            oc
              .columns(['provider', 'model_or_sku', 'unit', 'valid_from'])
              .doUpdateSet({ usd_per_unit: price.toFixed(6) }),
          )
          .execute();
        rows += 1;
      }
    }
    return rows;
  }
}
