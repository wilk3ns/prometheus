import { toKysely, type TxScope } from '@prometheus/db';

/**
 * `POST /admin/promos` on the commerce side (ENG-T6 L175; docs/08 L56 vs ENG-T6 L175 is U-6: the discount cannot move, so OPS_MANAGER may mint): one
 * `IELTS_PARTNER` or `AMBASSADOR` code. The discount is NOT an argument: the column's DEFAULT and its CHECK pin EUR 20, so no path of this class can write another
 * figure. A code that exists is never overwritten (`ON CONFLICT DO NOTHING`): the answer is `CODE_TAKEN`.
 */
export class KyselyPromoMint {
  async mint(
    tx: TxScope,
    input: {
      readonly code: string;
      readonly kind: 'IELTS_PARTNER' | 'AMBASSADOR';
      readonly beneficiaryRef: string;
      readonly partnerBountyCents: number | undefined;
    },
  ): Promise<{ readonly kind: 'MINTED' } | { readonly kind: 'CODE_TAKEN' }> {
    const inserted = await toKysely(tx)
      .insertInto('commerce.promo_code')
      .values({
        code: input.code,
        kind: input.kind,
        beneficiary_ref: input.beneficiaryRef,
        partner_bounty_cents:
          input.partnerBountyCents === undefined ? null : input.partnerBountyCents.toString(),
      })
      .onConflict((oc) => oc.column('code').doNothing())
      .returning('code')
      .executeTakeFirst();
    return inserted === undefined ? { kind: 'CODE_TAKEN' } : { kind: 'MINTED' };
  }
}
