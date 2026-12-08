import type { DB } from '@prometheus/db';
import type { Transaction } from 'kysely';
import type { CatalogEntry } from '../domain/cart-pricing.js';
import { baselineOf, type BaselineColumns } from '../domain/material-baseline.js';

type Trx = Transaction<DB>;

/**
 * The buyer's own stated maximum annual tuition (HUMAN-2: `intake.academic_profile.annual_budget_eur`), read at pricing time. `null`: no
 * profile row (the item then freezes no baseline, which WF-02 reports instead of guessing).
 */
export async function annualBudgetOfIn(trx: Trx, applicantId: string): Promise<number | null> {
  const row = await trx
    .selectFrom('intake.academic_profile')
    .select('annual_budget_eur')
    .where('applicant_id', '=', applicantId)
    .executeTakeFirst();
  return row?.annual_budget_eur ?? null;
}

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
