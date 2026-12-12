import type { DB } from '@prometheus/db';
import type { IdGen } from '@prometheus/kernel';
import { sql, type Transaction } from 'kysely';
import { planPromoRestoration, type PromoOrigin } from '../domain/promo-restore.js';
import { scheduleCreditExpiryIn } from './credit-ledger.js';

type Trx = Transaction<DB>;

/**
 * Restores the promo credit `item` consumed, as `SCENARIO_A` roots bound to their origin (TC-19 F-06 / TC-20 1.R6). Runs INSIDE the caller's
 * Scenario A transaction (L0, L1, L2 and the item row lock held): the item must already be CREDITED_INELIGIBLE / REFUND_PENDING / REFUNDED,
 * which is what the ledger trigger demands. Each restored root arms its `CREDIT_EXPIRY` timer; a root whose cap (`origin expiry + 45 d`) is
 * already in the past is inserted expired (the human decision of 2026-12-08), and its timer fires at once. Returns the amount restored.
 */
export async function restorePromoIn(
  trx: Trx,
  ids: IdGen,
  item: { readonly id: string; readonly promoCreditBackedCents: bigint },
  applicantId: string,
  lineageOrderIds: readonly string[],
): Promise<bigint> {
  if (item.promoCreditBackedCents <= 0n) return 0n;
  const { rows } = await sql<{ root_id: string; consumed: string; restored: string; expires_at: Date }>`
    SELECT r.id AS root_id, sum(c.amount_eur_cents)::text AS consumed, r.expires_at,
           coalesce((SELECT sum(x.amount_eur_cents) FROM commerce.credit_ledger x
                      WHERE x.origin_root_id = r.id AND x.root_id = x.id AND x.order_id = ANY(${[...lineageOrderIds]}::uuid[])), 0)::text AS restored
      FROM commerce.credit_ledger c
      JOIN commerce.credit_ledger r ON r.id = c.root_id AND r.root_id = r.id AND r.origin_root_id IS NULL
     WHERE c.credit_type = 'PROMO_CREDIT' AND c.status = 'CONSUMED' AND c.applicant_id = ${applicantId}::uuid
       AND c.order_id = ANY(${[...lineageOrderIds]}::uuid[]) AND r.reason_code NOT IN ('SCENARIO_A', 'SCENARIO_D')
     GROUP BY r.id, r.expires_at`.execute(trx);
  const origins: PromoOrigin[] = rows.map((r) => ({
    rootId: r.root_id,
    consumedCents: BigInt(r.consumed),
    restoredCents: BigInt(r.restored),
    expiresAt: r.expires_at,
  }));
  let restored = 0n;
  for (const step of planPromoRestoration(item.promoCreditBackedCents, origins)) {
    const id = ids.next();
    await sql`SELECT commerce.credit_restore_promo(${id}::uuid, ${item.id}::uuid, ${step.originRootId}::uuid,
                ${step.amountCents.toString()}::bigint, 'SCENARIO_A')`.execute(trx);
    await scheduleCreditExpiryIn(trx, ids, id);
    restored += step.amountCents;
  }
  return restored;
}
