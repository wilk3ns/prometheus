import type { DB } from '@prometheus/db';
import type { IdGen } from '@prometheus/kernel';
import { sql, type Transaction } from 'kysely';
import { scheduleTimerIn } from '../../apps/index.js';

type Trx = Transaction<DB>;

export const SCENARIO_A_REMINDER_MS = 48 * 3_600_000;

export type ScenarioAEntry =
  | { readonly kind: 'CHOICE_PENDING'; readonly itemId: string }
  /** M11: nothing to refund or credit (`E - Pb <= 0`): the item stays `CREDITED_INELIGIBLE`, no choice, no timer. */
  | { readonly kind: 'ZERO_CASH'; readonly itemId: string }
  | { readonly kind: 'NOT_FOUND' };

/**
 * `enterScenarioAIn` (ENG-T5 section 4.1 / TECH_CONSULT-9 M4, M11): the state transition WF-02 makes when the compiled
 * blueprint turns an application INELIGIBLE, landed in M-A so the Scenario A flows can be tested end to end. The caller
 * runs in a `commerceTx` and holds L0, L1, L2 of the item's lineage, L4 (application) and L5 (item).
 *
 *   - application -> `CANCELLED_INELIGIBLE`, `eligibility_verdict = 'INELIGIBLE'`;
 *   - item -> `CREDITED_INELIGIBLE`; with cash (`E - Pb > 0`): `scenario_a_choice_pending = true` and a
 *     `SCENARIO_A_REMINDER_48H` timer (target = the item, read by WF-07); without cash (M11): no choice, no timer, a P2.
 */
export async function enterScenarioAIn(
  trx: Trx,
  ids: IdGen,
  applicationId: string,
  nowUtc: Date,
  log: (event: Record<string, unknown>) => void,
): Promise<ScenarioAEntry> {
  const app = await trx
    .selectFrom('apps.application')
    .select(['id', 'order_item_id'])
    .where('id', '=', applicationId)
    .executeTakeFirst();
  if (app === undefined) return { kind: 'NOT_FOUND' };
  const item = await trx
    .selectFrom('commerce.order_item')
    .select(['id', 'entitled_value_eur_cents', 'promo_credit_backed_eur_cents'])
    .where('id', '=', app.order_item_id)
    .executeTakeFirst();
  if (item === undefined) return { kind: 'NOT_FOUND' };
  const cash = BigInt(item.entitled_value_eur_cents) - BigInt(item.promo_credit_backed_eur_cents);
  await trx
    .updateTable('apps.application')
    .set({ status: 'CANCELLED_INELIGIBLE', eligibility_verdict: 'INELIGIBLE', updated_at: sql`now()` })
    .where('id', '=', applicationId)
    .execute();
  if (cash <= 0n) {
    await trx
      .updateTable('commerce.order_item')
      .set({ item_status: 'CREDITED_INELIGIBLE', scenario_a_choice_pending: false })
      .where('id', '=', item.id)
      .execute();
    log({ event: 'SCENARIO_A_ZERO_CASH', severity: 'P2', applicationId, itemId: item.id });
    return { kind: 'ZERO_CASH', itemId: item.id };
  }
  await trx
    .updateTable('commerce.order_item')
    .set({ item_status: 'CREDITED_INELIGIBLE', scenario_a_choice_pending: true })
    .where('id', '=', item.id)
    .execute();
  await scheduleTimerIn(trx, ids, {
    kind: 'SCENARIO_A_REMINDER_48H',
    dedupeKey: `scenario-a-reminder:${item.id}`,
    targetId: item.id,
    runAt: new Date(nowUtc.getTime() + SCENARIO_A_REMINDER_MS),
  });
  return { kind: 'CHOICE_PENDING', itemId: item.id };
}
