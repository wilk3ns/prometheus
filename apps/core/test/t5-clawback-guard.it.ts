import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openHarness, type Harness } from './support/core-it.js';
import { commerceIt } from './support/commerce-it.js';

/**
 * [T5-G2][GUARD-SWAP-CREDIT-ONLY][Annex H M-14] `commerce.credit_clawback_up_to` acts on SWAP_CREDIT heads ONLY: a dispute
 * clawback must never reach a PROMO_CREDIT head (migration 0011, migrator-owned SECURITY DEFINER).
 */
describe('[T5-G2][GUARD-SWAP-CREDIT-ONLY] credit_clawback_up_to is SWAP_CREDIT-only', () => {
  let h: Harness;
  let c: ReturnType<typeof commerceIt>;
  beforeAll(async () => {
    h = await openHarness({ PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE' });
    c = commerceIt(() => h);
  });
  afterAll(async () => {
    await h?.close();
  });
  const claw = (headId: string, cap: number) =>
    sql`SELECT commerce.credit_clawback_up_to(${headId}::uuid, ${randomUUID()}::uuid, ${randomUUID()}::uuid, ${cap}::bigint, 'GUARD-SWAP-CREDIT-ONLY')`.execute(
      h.runtime.db,
    );
  const headOf = async (applicantId: string, root: string): Promise<string> => {
    const head = (await c.heads(applicantId)).find((x) => x.root_id === root);
    if (head === undefined || head.id === null) throw new Error('no head');
    return head.id;
  };

  it('a SWAP_CREDIT head is clawed back (split above the cap); a PROMO_CREDIT head is refused with CLAWBACK_CAP_SWAP_CREDIT_ONLY and stays AVAILABLE', async () => {
    const s = await c.buyer('guard-swap-only');
    const swapRoot = await c.earn(s.applicantId, 'SWAP_CREDIT', 3000);
    const promoRoot = await c.earn(s.applicantId, 'PROMO_CREDIT', 2000);
    await expect(claw(await headOf(s.applicantId, promoRoot), 1000)).rejects.toThrow(
      /CLAWBACK_CAP_SWAP_CREDIT_ONLY/,
    );
    expect((await c.heads(s.applicantId)).find((x) => x.root_id === promoRoot)).toMatchObject({
      status: 'AVAILABLE',
      amount_eur_cents: '2000',
    });
    await claw(await headOf(s.applicantId, swapRoot), 1000);
    const swap = (await c.heads(s.applicantId)).filter((x) => x.root_id === swapRoot);
    expect(swap.map((x) => [x.status, x.amount_eur_cents]).sort()).toEqual([
      ['AVAILABLE', '2000'],
      ['CLAWED_BACK', '1000'],
    ]);
  });
});
