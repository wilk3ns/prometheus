import type { CloseReason, CreditType, Locale } from '@prometheus/contracts';
import type { Database, DB } from '@prometheus/db';
import type { ClockPort, IdGen } from '@prometheus/kernel';
import { sql, type Transaction } from 'kysely';
import {
  cancelTimersIn,
  insertApplicationsIn,
  scheduleTimerIn,
  setApplicationStatusIn,
} from '../../apps/index.js';
import {
  acceptedCheckoutIpCountryIn,
  appendAttestationIn,
  type FieldDigester,
} from '../../compliance/index.js';
import { markActiveApplicantIn } from '../../identity/index.js';
import { grantPaidVoiceBonusIn } from '../../intake/index.js';
import {
  DISPUTE_REVIEW_MS,
  OPEN_ORDER_STATUSES,
  PROCESSING_REARM_MS,
  PROMO_SEASON_CAP_CENTS,
  REWARD_VEST_MS,
  referralRewardCents,
} from '../domain/rules.js';
import type { CreditAllocation } from '../domain/pricing.js';
import type { CloseCommit, PaidCommit, PaidFacts, PaymentStore } from '../app/ports.js';
import { commerceTx, loadPromo, loadUsableHeads } from './commerce-reads.js';
import {
  consumeForOrderIn,
  creditEarnIn,
  creditTransitionIn,
  releaseForOrderIn,
  reserveAllocationsIn,
  seasonPromoRootsIn,
} from './credit-ledger.js';
import { loadOrder } from './order-views.js';
import { checkSwapDeltaIn } from './swap-delta-guard.js';

/**
 * Payment lifecycle units of work (ENG-T4 §4.3). Race safety of `closeUnpaidOrder` vs `WF-01 OrderPaid` rests on:
 *  - Stripe as the source of truth: an order is only released after its PaymentIntent is CANCELED at Stripe (or never
 *    existed), and a canceled intent can never succeed;
 *  - both commits being SERIALIZABLE transactions that lock the order row and re-check its status: the close only
 *    acts on PENDING_PAYMENT / PENDING_PARENT, the paid commit consumes the reservation of an open order or, for a
 *    CANCELLED one (late success), re-reserves the same amounts from AVAILABLE heads or reports it unfunded.
 * `closeCommit` is the ONLY caller of `credit_release_for_order` on a close (the other is `/pay/checkout` re-pricing,
 * which re-reserves in the same transaction).
 */
type Trx = Transaction<DB>;

/** Keyed hash of fraud-dedupe signals (card fingerprint, phone): composed with a commerce pepper. */
export type SignalHasher = (kind: 'card' | 'phone', value: string) => string;

const PAID_LIKE = new Set(['PAID', 'PARTIALLY_REFUNDED', 'REFUNDED', 'DISPUTED']);

/** FIFO re-allocation of `amount` cents of one credit type (late success). */
function reallocate(
  heads: ReadonlyArray<{ id: string; type: CreditType; amount: bigint; expiresAtMs: number }>,
  type: CreditType,
  amount: bigint,
): CreditAllocation[] | undefined {
  const sorted = heads
    .filter((h) => h.type === type)
    .sort((a, b) =>
      a.expiresAtMs === b.expiresAtMs ? (a.id < b.id ? -1 : 1) : a.expiresAtMs - b.expiresAtMs,
    );
  const out: CreditAllocation[] = [];
  let left = amount;
  for (const h of sorted) {
    if (left <= 0n) break;
    const take = h.amount < left ? h.amount : left;
    out.push({ headId: h.id, type, amount: take });
    left -= take;
  }
  return left === 0n ? out : undefined;
}

export class KyselyPaymentStore implements PaymentStore {
  constructor(
    private readonly db: Database,
    private readonly ids: IdGen,
    private readonly clock: ClockPort,
    private readonly digester: FieldDigester,
    private readonly hashSignal: SignalHasher,
  ) {}

  async recordStripeEvent(event: {
    readonly id: string;
    readonly type: string;
    readonly allowlisted: Readonly<Record<string, unknown>>;
  }): Promise<boolean> {
    const r = await this.db
      .insertInto('commerce.stripe_event')
      .values({
        id: event.id,
        event_type: event.type,
        payload_allowlisted: JSON.stringify(event.allowlisted),
      })
      .onConflict((oc) => oc.column('id').doNothing())
      .returning('id')
      .executeTakeFirst();
    return r !== undefined;
  }

  closeCommit(orderId: string, reason: CloseReason): Promise<CloseCommit> {
    return commerceTx(this.db, async (trx): Promise<CloseCommit> => {
      const order = await trx
        .selectFrom('commerce.order')
        .select(['status'])
        .where('id', '=', orderId)
        .forUpdate()
        .executeTakeFirst();
      if (order === undefined || !OPEN_ORDER_STATUSES.some((s) => s === order.status)) return 'NOT_OPEN';
      await releaseForOrderIn(trx, orderId);
      await trx
        .updateTable('commerce.order')
        .set({ status: 'CANCELLED', close_reason: reason })
        .where('id', '=', orderId)
        .execute();
      const links = await trx
        .updateTable('commerce.parent_pay_link')
        .set({ status: reason === 'LINK_EXPIRED' || reason === 'WINDOW_EXPIRED' ? 'EXPIRED' : 'REVOKED' })
        .where('order_id', '=', orderId)
        .where('status', '=', 'ACTIVE')
        .returning('id')
        .execute();
      await cancelTimersIn(trx, orderId, ['ORDER_PAYMENT_WINDOW']);
      for (const l of links) await cancelTimersIn(trx, l.id, ['PARENT_LINK_EXPIRY']);
      return 'CLOSED';
    });
  }

  async rearmProcessing(orderId: string): Promise<number> {
    return this.db.transaction().execute(async (trx) => {
      const runAt = new Date(this.clock.now().getTime() + PROCESSING_REARM_MS);
      const r = await trx
        .updateTable('commerce.order')
        .set({ processing_rearm_count: sql`processing_rearm_count + 1`, payment_window_expires_at: runAt })
        .where('id', '=', orderId)
        .where('status', 'in', [...OPEN_ORDER_STATUSES])
        .returning('processing_rearm_count')
        .executeTakeFirst();
      if (r === undefined) return -1;
      await scheduleTimerIn(trx, this.ids, {
        kind: 'ORDER_PAYMENT_WINDOW',
        dedupeKey: `order-window:${orderId}:${r.processing_rearm_count}`,
        targetId: orderId,
        runAt,
      });
      return r.processing_rearm_count;
    });
  }

  paidCommit(orderId: string, facts: PaidFacts): Promise<PaidCommit> {
    return commerceTx(this.db, async (trx): Promise<PaidCommit> => {
      const order = await loadOrder(trx, orderId, true);
      if (order === undefined) return { kind: 'NOT_PAYABLE', status: 'FAILED' };
      if (PAID_LIKE.has(order.status)) return { kind: 'ALREADY_PAID' };
      if (order.status === 'FAILED') return { kind: 'NOT_PAYABLE', status: order.status };
      const swap = order.inputs.swap;
      if (order.inputs.kind === 'SWAP_DELTA' && swap !== undefined) {
        // review H-1: the swap is performed only if it still holds exactly as quoted (nothing written otherwise)
        if ((await checkSwapDeltaIn(trx, order.applicantId, swap, order.id)) !== 'OK')
          return { kind: 'SWAP_STALE' };
      }
      const lateSuccess = order.status === 'CANCELLED';
      if (lateSuccess) {
        // the window closed before the payment landed: re-reserve the SAME amounts from AVAILABLE heads
        const used = order.swapCreditUsed + order.promoCreditUsed;
        if (used > 0n) {
          if (order.applicantId === null) return { kind: 'LATE_SUCCESS_UNFUNDED' };
          const heads = await loadUsableHeads(trx, order.applicantId, []);
          const swap = reallocate(heads, 'SWAP_CREDIT', order.swapCreditUsed);
          const promo = reallocate(heads, 'PROMO_CREDIT', order.promoCreditUsed);
          if (swap === undefined || promo === undefined) return { kind: 'LATE_SUCCESS_UNFUNDED' };
          await reserveAllocationsIn(trx, this.ids, order.id, [...swap, ...promo]);
        }
      }
      await consumeForOrderIn(trx, order.id);
      await trx
        .updateTable('commerce.order')
        .set({ status: 'PAID', paid_at: sql`now()` })
        .where('id', '=', order.id)
        .execute();
      await trx
        .updateTable('commerce.parent_pay_link')
        .set({ status: 'CONSUMED', consumed_at: sql`now()` })
        .where('order_id', '=', order.id)
        .where('status', '=', 'ACTIVE')
        .execute();
      await cancelTimersIn(trx, order.id, ['ORDER_PAYMENT_WINDOW']);
      let applicationIds: string[] = [];
      if (order.applicantId !== null) {
        const applicantId = order.applicantId;
        await markActiveApplicantIn(trx, applicantId);
        await grantPaidVoiceBonusIn(trx, applicantId);
        await this.upsertFraudSignalIn(trx, applicantId, facts);
        if (order.inputs.kind === 'SWAP_DELTA' && order.inputs.swap !== undefined) {
          await setApplicationStatusIn(trx, order.inputs.swap.applicationId, 'SWAPPED_CLOSED');
          await trx
            .updateTable('commerce.order_item')
            .set({ item_status: 'SWAPPED_PRE_PREFILL' })
            .where('id', '=', order.inputs.swap.oldItemId)
            .execute();
        }
        applicationIds = await insertApplicationsIn(
          trx,
          this.ids,
          order.items
            .filter((i) => i.itemStatus === 'ACTIVE')
            .map((i) => ({
              applicantId,
              orderId: order.id,
              orderItemId: i.id,
              programId: i.programId,
              programSeasonSpecId: i.programSeasonSpecId,
              admissionSeason: i.admissionSeason,
            })),
        );
        if (order.promoCode !== null && !order.foundingBetaApplied) {
          await this.rewardIn(
            trx,
            order.id,
            order.promoCode,
            applicantId,
            order.seasonCode,
            order.items.length,
          );
        }
      }
      return { kind: 'PAID', lateSuccess, applicationIds };
    });
  }

  private async upsertFraudSignalIn(trx: Trx, applicantId: string, facts: PaidFacts): Promise<void> {
    const a = await trx
      .selectFrom('identity.applicant')
      .select(['email_canonical_hmac', 'phone_e164'])
      .where('id', '=', applicantId)
      .executeTakeFirst();
    if (a === undefined) return;
    const values = {
      email_canonical_hmac: a.email_canonical_hmac,
      phone_hmac: a.phone_e164 === null ? null : this.hashSignal('phone', a.phone_e164),
      card_fingerprint_hmac:
        facts.cardFingerprint === null ? null : this.hashSignal('card', facts.cardFingerprint),
    };
    await trx
      .insertInto('commerce.fraud_identity_signal')
      .values({ applicant_id: applicantId, ...values })
      .onConflict((oc) =>
        oc.column('applicant_id').doUpdateSet({
          email_canonical_hmac: values.email_canonical_hmac,
          phone_hmac: sql`coalesce(${values.phone_hmac}::char(64), commerce.fraud_identity_signal.phone_hmac)`,
          card_fingerprint_hmac: sql`coalesce(${values.card_fingerprint_hmac}::char(64), commerce.fraud_identity_signal.card_fingerprint_hmac)`,
          updated_at: sql`now()`,
        }),
      )
      .execute();
  }

  /** At most ONE reward per paid order with a Tier-2 code (never with Founding Beta), then the 72 h vesting timer. */
  private async rewardIn(
    trx: Trx,
    orderId: string,
    code: string,
    refereeId: string,
    seasonCode: string,
    itemCount: number,
  ): Promise<void> {
    const promo = await loadPromo(trx, code);
    if (promo === undefined) return;
    const vestAt = new Date(this.clock.now().getTime() + REWARD_VEST_MS);
    if (promo.kind === 'PEER_REFERRAL') {
      const referrer = promo.ownerApplicantId;
      if (referrer === null || referrer === refereeId) return;
      const amount = referralRewardCents(itemCount);
      // GR-TAX-008 150 EUR / season cap: checked here (SERIALIZABLE) so the trigger backstop never aborts the payment
      if ((await seasonPromoRootsIn(trx, referrer, seasonCode)) + amount > PROMO_SEASON_CAP_CENTS) return;
      const rootId = await creditEarnIn(trx, this.ids, {
        applicantId: referrer,
        creditType: 'PROMO_CREDIT',
        initialStatus: 'PENDING_VEST',
        amountCents: amount,
        seasonCode,
        reasonCode: 'REFERRAL_EARNED',
        orderId,
      });
      await scheduleTimerIn(trx, this.ids, {
        kind: 'REWARD_VEST_72H',
        dedupeKey: `vest:${rootId}`,
        targetId: rootId,
        payload: { target: 'CREDIT' },
        runAt: vestAt,
      });
      return;
    }
    if (promo.partnerBountyCents === null || promo.beneficiaryRef === null) return;
    const payoutId = this.ids.next();
    const inserted = await trx
      .insertInto('commerce.cac_payout')
      .values({
        id: payoutId,
        referee_order_id: orderId,
        beneficiary_kind: promo.kind,
        beneficiary_ref: promo.beneficiaryRef,
        amount_eur_cents: promo.partnerBountyCents.toString(),
      })
      .onConflict((oc) => oc.column('referee_order_id').doNothing())
      .returning('id')
      .executeTakeFirst();
    if (inserted === undefined) return;
    await scheduleTimerIn(trx, this.ids, {
      kind: 'REWARD_VEST_72H',
      dedupeKey: `vest:${payoutId}`,
      targetId: payoutId,
      payload: { target: 'CAC_PAYOUT' },
      runAt: vestAt,
    });
  }

  async markFailed(orderId: string): Promise<void> {
    await this.db
      .updateTable('commerce.order')
      .set({ status: 'FAILED' })
      .where('id', '=', orderId)
      .where('status', 'not in', ['PAID', 'PARTIALLY_REFUNDED', 'REFUNDED', 'DISPUTED'])
      .execute();
  }

  /**
   * Review H-2 / architect ruling item 4: AFTER the vendor confirmed the full refund, the order becomes FAILED and
   * its credit reservations are released, in ONE SERIALIZABLE transaction (a refunded payment must never keep the
   * applicant's credits locked). Never called when the refund failed (credits then stay reserved for ops).
   */
  failAndRelease(orderId: string): Promise<number> {
    return commerceTx(this.db, async (trx) => {
      const order = await trx
        .selectFrom('commerce.order')
        .select('status')
        .where('id', '=', orderId)
        .forUpdate()
        .executeTakeFirst();
      if (order === undefined || PAID_LIKE.has(order.status)) return 0;
      await trx.updateTable('commerce.order').set({ status: 'FAILED' }).where('id', '=', orderId).execute();
      await cancelTimersIn(trx, orderId, ['ORDER_PAYMENT_WINDOW']);
      return releaseForOrderIn(trx, orderId);
    });
  }

  checkoutIpCountry(orderId: string): Promise<string | null> {
    return acceptedCheckoutIpCountryIn(this.db, orderId);
  }

  recordDelivery(
    orderId: string,
    proof: {
      readonly deliveredAt: Date;
      readonly locale: Locale;
      readonly payerEmail: string | null;
      readonly receipt: Readonly<Record<string, unknown>>;
    },
  ): Promise<boolean> {
    return commerceTx(this.db, async (trx) => {
      const order = await trx
        .selectFrom('commerce.order')
        .select(['vos_55_email_delivered_at', 'guardian_name', 'guardian_email', 'applicant_id'])
        .where('id', '=', orderId)
        .forUpdate()
        .executeTakeFirst();
      if (order === undefined || order.vos_55_email_delivered_at !== null) return false;
      await trx
        .updateTable('commerce.order')
        .set({ vos_55_email_delivered_at: proof.deliveredAt })
        .where('id', '=', orderId)
        .execute();
      await appendAttestationIn(trx, this.digester, {
        id: this.ids.next(),
        orderId,
        kind: 'DELIVERY_PROOF',
        items: [proof.receipt],
        locale: proof.locale,
        signedAtUtc: proof.deliveredAt,
        clientIp: null,
        userAgent: null,
        // the receipt workflow is asynchronous: if the account was erased (U-2) meanwhile, the legally required proof
        // is still chained but carries NO personal data (the order row lock serialises this with the cascade)
        cardholderEmail: order.applicant_id === null ? null : proof.payerEmail,
        guardianName: order.applicant_id === null ? null : order.guardian_name,
        guardianEmail: order.applicant_id === null ? null : order.guardian_email,
        vos55EmailDeliveredAt: proof.deliveredAt,
      });
      return true;
    });
  }

  disputeCommit(orderId: string, disputeId: string): Promise<{ readonly clawedBack: number }> {
    return commerceTx(this.db, async (trx) => {
      await trx
        .updateTable('commerce.order')
        .set({ status: 'DISPUTED' })
        .where('id', '=', orderId)
        .where('status', 'in', ['PAID', 'PARTIALLY_REFUNDED'])
        .execute();
      let clawedBack = 0;
      const rewards = await trx
        .selectFrom('commerce.credit_head')
        .select(['id'])
        .where('order_id', '=', orderId)
        .where('reason_code', 'in', ['REFERRAL_EARNED', 'VEST_RESULT'])
        .where('status', 'in', ['PENDING_VEST', 'PENDING_PASSPORT_MRZ', 'HELD_SIBLING_REVIEW'])
        .execute();
      for (const r of rewards) {
        if (r.id === null) continue;
        await creditTransitionIn(trx, this.ids, r.id, 'CLAWED_BACK', 'VEST_RESULT');
        clawedBack += 1;
      }
      const payouts = await trx
        .updateTable('commerce.cac_payout')
        .set({ status: 'CLAWED_BACK' })
        .where('referee_order_id', '=', orderId)
        .where('status', '=', 'PENDING_VEST')
        .returning('id')
        .execute();
      clawedBack += payouts.length;
      await scheduleTimerIn(trx, this.ids, {
        kind: 'DISPUTE_REVIEW_20H',
        dedupeKey: `dispute-review:${disputeId}`,
        targetId: orderId,
        payload: { dispute_id: disputeId },
        runAt: new Date(this.clock.now().getTime() + DISPUTE_REVIEW_MS),
      });
      return { clawedBack };
    });
  }

  expireLink(linkId: string): Promise<string | null> {
    return commerceTx(this.db, async (trx) => {
      const link = await trx
        .updateTable('commerce.parent_pay_link')
        .set({ status: 'EXPIRED' })
        .where('id', '=', linkId)
        .where('status', '=', 'ACTIVE')
        .returning('order_id')
        .executeTakeFirst();
      if (link === undefined) return null;
      const order = await trx
        .selectFrom('commerce.order')
        .select('status')
        .where('id', '=', link.order_id)
        .executeTakeFirst();
      return order !== undefined && OPEN_ORDER_STATUSES.some((s) => s === order.status)
        ? link.order_id
        : null;
    });
  }
}
