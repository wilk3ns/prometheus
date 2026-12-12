import type { DB } from '@prometheus/db';
import type { Transaction } from 'kysely';
import type { CatalogEntry } from '../domain/cart-pricing.js';
import { annualBudgetOfIn } from '../../intake/index.js';
import { baselineOf, type BaselineColumns } from '../domain/material-baseline.js';

type Trx = Transaction<DB>;

/**
 * The `baseline_*` columns a NEW order item is inserted with (checkout, swap, paid upgrade): the verified Wiki facts of the entry and the buyer's
 * budget at this moment, frozen for the life of the item (migration 0017 trigger). A swap freezes the facts of the NEW programme.
 */
export async function baselineColumnsIn(
  trx: Trx,
  entry: Pick<CatalogEntry, 'baselineFacts'>,
  applicantId: string,
): Promise<Partial<BaselineColumns>> {
  return baselineOf(entry.baselineFacts, await annualBudgetOfIn(trx, applicantId)) ?? {};
}
