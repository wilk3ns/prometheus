import type { DB } from '@prometheus/db';
import type { Transaction } from 'kysely';
import type { CatalogEntry } from '../domain/cart-pricing.js';
import { annualBudgetOfIn } from '../../intake/index.js';
import { baselineOf, type BaselineColumns } from '../domain/material-baseline.js';

type Trx = Transaction<DB>;
type Baselined = Pick<CatalogEntry, 'baselineFacts'>;

/**
 * The `baseline_*` columns a NEW order item is inserted with (checkout, swap, paid upgrade): the verified Wiki facts of the entry and the buyer's
 * budget at this moment, frozen for the life of the item (migration 0017 trigger). A swap freezes the facts of the NEW programme.
 * The budget is one read for the whole order: the returned function is pure, so writing many items costs no further statement.
 */
export async function baselineReaderIn(
  trx: Trx,
  applicantId: string,
): Promise<(entry: Baselined) => Partial<BaselineColumns>> {
  const budget = await annualBudgetOfIn(trx, applicantId);
  return (entry) => baselineOf(entry.baselineFacts, budget) ?? {};
}
