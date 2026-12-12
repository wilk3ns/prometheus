import { L0_ACQUIRE_SQL, pgErrorCode, toKysely, type TxScope } from '@prometheus/db';
import type { IdGen } from '@prometheus/kernel';
import { sql } from 'kysely';
import { creditTransitionIn, scheduleCreditExpiryIn } from '../credit-ledger.js';
import { signalsIn } from '../fraud-signals.js';
import { applicantOfOrder } from '../locks.js';
import { lockScope } from '../lock-scope.js';

/** The ledger is append-only and outlives an erasure: its justification is a fixed phrase (the OPS_CORRECTION CHECK wants 20 characters), never the staff's own words. */
const RELEASE_JUSTIFICATION = 'SIBLING_OVERRIDE: released by an Ops decision';

export type SiblingHoldOutcome =
  | { readonly kind: 'RELEASED'; readonly heads: number }
  | { readonly kind: 'ORDER_NOT_FOUND' }
  | { readonly kind: 'NOT_HELD' }
  | { readonly kind: 'CAP_REACHED' }
  | { readonly kind: 'ALREADY_OVERRIDDEN' };

/**
 * `POST /admin/orders/:orderId/resolve-sibling-hold` on the commerce side (ENG-T6 section 6 M2/M6, docs/08 L105): a referral reward held because buyer and referrer share a
 * card (`HELD_SIBLING_REVIEW`, set by the MRZ reconcile) is released by an Ops decision. Inside the admin transaction (step-up consumed in it): L0 -> the H6 lock set of the
 * order (buyer and referrers L1 ascending, the order L2) -> one `ops.sibling_card_override` row for (card, season, the buyer's passport) -> every held head of the order
 * becomes AVAILABLE with its expiry timer, exactly as the reconcile does for a clean pair.
 *
 * The override table is the database's own gate: its trigger proves the step-up in this transaction and refuses the THIRD distinct passport on one card in a season
 * (`SIBLING_OVERRIDE_CAP_REACHED`), serialised by an advisory lock on (card, season), so two concurrent overrides cannot both be the second.
 */
export class KyselySiblingHold {
  constructor(
    private readonly ids: IdGen,
    private readonly log: (event: Record<string, unknown>) => void,
  ) {}

  async release(
    tx: TxScope,
    input: {
      readonly orderId: string;
      readonly adminId: string;
      readonly challengeSha256: string;
      readonly reason: string;
    },
  ): Promise<SiblingHoldOutcome> {
    const trx = toKysely(tx);
    await sql.raw(L0_ACQUIRE_SQL).execute(trx);
    const buyer = await applicantOfOrder(trx, input.orderId);
    if (buyer === undefined) return { kind: 'ORDER_NOT_FOUND' };
    await lockScope(trx, [input.orderId], buyer === null ? [] : [buyer], (owners) =>
      this.log({ event: 'CREDIT_OWNER_MISSING', severity: 'P1', owners: owners.length }),
    );
    const heads = await trx
      .selectFrom('commerce.credit_head')
      .select(['id', 'root_id'])
      .where('order_id', '=', input.orderId)
      .where('status', '=', 'HELD_SIBLING_REVIEW')
      .orderBy('id')
      .execute();
    if (heads.length === 0 || buyer === null) return { kind: 'NOT_HELD' };
    const signals = await signalsIn(trx, buyer);
    const order = await trx
      .selectFrom('commerce.order')
      .select('season_code')
      .where('id', '=', input.orderId)
      .executeTakeFirstOrThrow();
    // the hold exists only because the reconcile saw the same card on both sides and had recorded the passport first: either missing is a corrupted hold
    if (signals.card === null || signals.mrz === null) return { kind: 'NOT_HELD' };
    await sql`SAVEPOINT sibling_override`.execute(trx);
    try {
      await sql`
        INSERT INTO ops.sibling_card_override
          (id, stripe_card_fingerprint_hmac, admission_season, distinct_passport_hmac, order_id, admin_user_id, reason, step_up_challenge_sha256)
        VALUES (${this.ids.next()}::uuid, ${signals.card}, ${order.season_code}, ${signals.mrz}, ${input.orderId}::uuid,
                ${input.adminId}::uuid, ${input.reason}, ${input.challengeSha256})`.execute(trx);
      await sql`RELEASE SAVEPOINT sibling_override`.execute(trx);
    } catch (error) {
      const code = pgErrorCode(error);
      const message = error instanceof Error ? error.message : '';
      if (code === '23514' && /SIBLING_OVERRIDE_CAP_REACHED/.test(message)) {
        await sql`ROLLBACK TO SAVEPOINT sibling_override`.execute(trx);
        return { kind: 'CAP_REACHED' };
      }
      if (code === '23505') {
        await sql`ROLLBACK TO SAVEPOINT sibling_override`.execute(trx);
        return { kind: 'ALREADY_OVERRIDDEN' };
      }
      throw error;
    }
    for (const head of heads) {
      if (head.id === null) continue;
      await creditTransitionIn(trx, this.ids, head.id, 'AVAILABLE', 'OPS_CORRECTION', RELEASE_JUSTIFICATION);
      await scheduleCreditExpiryIn(trx, this.ids, head.root_id ?? head.id);
    }
    return { kind: 'RELEASED', heads: heads.length };
  }
}
