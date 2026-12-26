import { toKysely, type TxScope } from '@prometheus/db';
import { sql } from 'kysely';

/**
 * `POST /admin/promos` on the commerce side (ENG-T6 L175; docs/08 L56 vs ENG-T6 L175 is U-6: the discount cannot move, so OPS_MANAGER may mint): one `IELTS_PARTNER` or `AMBASSADOR`
 * code through `commerce.api_mint_promo` (0024), which proves the step-up IN the transaction. The table's own guard refuses an INSERT of those kinds from any other writer, so a
 * compromised ops-api cannot mint around the definer. The discount is NOT an argument: the column's DEFAULT and its CHECK pin EUR 20. A code that exists is never overwritten:
 * the answer is `CODE_TAKEN`.
 */
export class KyselyPromoMint {
  async mint(
    tx: TxScope,
    input: {
      readonly adminId: string;
      readonly challengeSha256: string;
      readonly code: string;
      readonly kind: 'IELTS_PARTNER' | 'AMBASSADOR';
      readonly beneficiaryRef: string;
      readonly partnerBountyCents: number | undefined;
      /** The signed reason: the definer recomputes the step-up payload hash from its arguments (0041). */
      readonly reason: string;
    },
  ): Promise<{ readonly kind: 'MINTED' } | { readonly kind: 'CODE_TAKEN' }> {
    const bounty = input.partnerBountyCents === undefined ? null : input.partnerBountyCents.toString();
    const { rows } = await sql<{ outcome: string }>`
      SELECT commerce.api_mint_promo(${input.adminId}::uuid, ${input.challengeSha256}::bpchar, ${input.code}, ${input.kind}, ${input.beneficiaryRef}, ${bounty}::bigint, ${input.reason}) AS outcome`.execute(
      toKysely(tx),
    );
    return rows[0]?.outcome === 'MINTED' ? { kind: 'MINTED' } : { kind: 'CODE_TAKEN' };
  }
}
