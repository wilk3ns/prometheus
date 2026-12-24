import { partnerPayoutCents, type CloseReason, type CreditType, type Locale } from '@prometheus/contracts';
import { COPY_SOURCE, copyText, isLocale, renderCopy } from '@prometheus/copy';
import type { PaymentFacts } from '@prometheus/infra-ports';
import type { ClockPort, IdGen } from '@prometheus/kernel';
import { randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import {
  cancelTimersIn,
  closeApplicationForSwapIn,
  insertApplicationsIn,
  readProfileSnapshotIn,
  scheduleTimerIn,
} from '../../apps/index.js';
import { markActiveApplicantIn } from '../../identity/index.js';
import { clearShortlistedIn } from '../../matching/index.js';
import { grantPaidVoiceBonusIn } from '../../intake/index.js';
import type { CommerceConfig, OrderView } from '../app/ports.js';
import {
  applySwapStaleness,
  decidePayment,
  type DecideFacts,
  type Decision,
  type FailReason,
  type PaymentEvidence,
  type StaleZeroReason,
} from '../domain/decide-payment.js';
import { PRM_MINT_ATTEMPTS, peerCodeFromBytes } from '../domain/prm-code.js';
import { legsJson } from '../domain/swap-legs.js';
import {
  eurAmount,
  isPricingTier,
  OPEN_ORDER_STATUSES,
  PROMO_SEASON_CAP_CENTS,
  REWARD_VEST_MS,
  referralRewardCents,
} from '../domain/rules.js';
import { largestRemainderSplit, type CreditAllocation } from '../domain/pricing.js';
import type { Trx } from './commerce-runner.js';
import { catalogKey, type CatalogEntry } from '../domain/cart-pricing.js';
import { lateSeatPossibleIn } from './campaign-seats.js';
import { loadCatalogEntries, loadPromo, loadUsableHeads } from './commerce-reads.js';
import {
  consumeForOrderIn,
  creditEarnIn,
  reserveAllocationsIn,
  seasonPromoRootsIn,
} from './credit-ledger.js';
import { lockScope } from './lock-scope.js';
import { buyerIsMinorIn } from './minor-reack.js';
import { cancelOpenOrderIn } from './order-cancel.js';
import { insertHoldsIn, readHoldsIn } from './order-holds.js';
import { baselineReaderIn } from './material-baseline.js';
import { lineageRefsOf } from './lineage.js';
import { loadOrder, pricedFacts } from './order-views.js';
import { closeItemForSwapIn } from './swap-guards.js';
import { isRefusal, loadSwapSubjectIn, swapRefusalIn, type SwapSubject } from './swap-origin.js';
import type { Claimed, ObligationWriter } from './obligation-store.js';
import type { RefundApprovalStore } from './refund-approval-store.js';
import { paymentIntegrityAmount, requestGroupKey } from '../domain/refund-approval.js';

/**
 * T-PAID (ENG-T4 §4.4, `decidePayment` rules 0..13): everything a succeeded charge does to the database, in the
 * caller's `COMMERCE` transaction (L0 held). The vendor facts were read BEFORE the transaction; here the order is
 * locked (L1 then L2), the obligation's `attempts` fence re-read (L6), the pure decision taken, and exactly one
 * outcome committed together with the obligation's own settlement. Nothing in here calls a vendor.
 */
export type PaidOutcome =
  | { readonly kind: 'FENCE_LOST' }
  | { readonly kind: 'TRANSIENT'; readonly reason: string }
  | {
      readonly kind: 'SETTLED';
      readonly reason: string;
      /** Applications created by this commit: the caller starts their Blueprint resolution AFTER the commit. */
      readonly startedApplications: readonly string[];
      /** The applicant whose payment this commit settled as PAID (funnel step 7); `null` for every other settlement. */
      readonly paidApplicantId: string | null;
    };

/** One named P0 alert per FAIL reason (M-3): a refunded payment is never silent. */
const FAIL_ALERT = {
  MISMATCH: 'PAYMENT_MISMATCH',
  EXTERNALLY_REFUNDED: 'PAYMENT_EXTERNALLY_REFUNDED',
  PAYMENT_METHOD_NOT_ALLOWED: 'PAYMENT_METHOD_NOT_ALLOWED',
  APPLICANT_ERASED: 'PAYMENT_APPLICANT_ERASED',
  BETA_CAP_EXCEEDED: 'PAYMENT_BETA_CAP_EXCEEDED',
  LATE_UNFUNDED: 'PAYMENT_LATE_UNFUNDED',
  HELD_ELSEWHERE: 'PAYMENT_HELD_ELSEWHERE',
  SWAP_STALE: 'PAYMENT_SWAP_STALE',
  MINOR_REATTEST: 'PAYMENT_MINOR_REATTEST',
} as const satisfies Record<FailReason, string>;

/** What a cancelled zero-gross order says about itself: a stale swap closes like any ops close, a minor's order names its reason. */
const STALE_ZERO_CLOSE = {
  SWAP_STALE: 'OPS',
  MINOR_REATTEST: 'MINOR_REATTEST',
} as const satisfies Record<StaleZeroReason, CloseReason>;

/** What a SWAP_DELTA order swaps, both read under the locks: the old application's item and the catalog entry it moves to. */
interface SwapWork {
  readonly subject: SwapSubject;
  readonly target: CatalogEntry;
}

export type SignalHasher = (kind: 'card' | 'phone', value: string) => string;

export interface PaidCommitDeps {
  readonly ids: IdGen;
  readonly clock: ClockPort;
  readonly writer: ObligationWriter;
  /** R4 / R5: a payment-integrity refund is an approval request first (FO-T6-1). */
  readonly approvals: RefundApprovalStore;
  readonly hashSignal: SignalHasher;
  readonly isMinor: (dob: string, nowUtc: Date) => boolean;
  readonly config: CommerceConfig;
  readonly log: (event: Record<string, unknown>) => void;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

export class PaidCommitter {
  constructor(private readonly deps: PaidCommitDeps) {}

  async paidIn(trx: Trx, claimed: Claimed, facts: PaymentFacts | undefined): Promise<PaidOutcome> {
    const { ob } = claimed;
    const pi = ob.paymentIntentId;
    const orderId = await this.resolveOrderId(trx, claimed, facts);
    // H6: buyer + referrers (L1), then the order and its swap lineage (L2), ascending; L4 / L5 for a SWAP_DELTA below
    if (orderId !== undefined) await this.lockPaidScope(trx, orderId);
    if (!(await this.deps.writer.holdsFenceIn(trx, claimed))) return { kind: 'FENCE_LOST' };
    const order = orderId === undefined ? undefined : await loadOrder(trx, orderId);
    const fullRefundExists =
      pi !== null &&
      (await trx
        .selectFrom('commerce.settlement_obligation')
        .select('id')
        .where('kind', '=', 'FULL_REFUND')
        .where('payment_intent_id', '=', pi)
        .limit(1)
        .executeTakeFirst()) !== undefined;
    const late = order?.status === 'CANCELLED';
    const plan = late && order !== undefined ? await this.fundingPlan(trx, order) : undefined;
    const decided = decidePayment({
      paymentIntentId: pi ?? '',
      facts: facts === undefined ? undefined : toDecideFacts(facts),
      order:
        order === undefined
          ? undefined
          : {
              id: order.id,
              status: order.status,
              providerPaymentIntentId: order.providerPaymentIntentId,
              applicantId: order.applicantId,
              grossCents: order.gross,
              pricedSha256: order.pricedSha256,
            },
      fullRefundExists,
      lateFundingPossible: plan !== undefined,
      lateHoldsPossible: !late || order === undefined || (await this.holdsFreeIn(trx, order)),
      // ADR-S-T7-23b rule 12: a late payment re-acquires the campaign seat its expiry released, under the campaign lock (a leaf: after L1 / L2 above, before any later write)
      lateSeatPossible:
        !late ||
        order === undefined ||
        (await lateSeatPossibleIn(trx, {
          id: order.id,
          applicantId: order.applicantId,
          campaignId: order.campaign?.id ?? null,
        })),
      minorWithoutGuardian:
        order !== undefined &&
        !order.requiresGuardian &&
        order.applicantId !== null &&
        (await buyerIsMinorIn(trx, order.applicantId, (dob) =>
          this.deps.isMinor(dob, this.deps.clock.now()),
        )),
    });
    let swap: SwapWork | undefined;
    let decision = decided;
    if (decided.kind === 'PAY' && order?.orderKind === 'SWAP_DELTA') {
      // rule 10: re-verify the old application under L4 / L5 (swap_locked_at is read only AFTER L4: M2)
      swap = await this.swapWorkIn(trx, order);
      decision = applySwapStaleness(decided, { grossCents: order.gross }, swap === undefined);
    }
    return this.apply(trx, claimed, decision, order, facts, plan, swap);
  }

  /** L1 + L2 of a paid order: the order itself, and for a SWAP_DELTA the whole lineage of the item it upgrades. */
  private async lockPaidScope(trx: Trx, orderId: string): Promise<void> {
    const head = await trx
      .selectFrom('commerce.order')
      .select(['applicant_id', 'order_kind', 'swap_from_order_item_id'])
      .where('id', '=', orderId)
      .executeTakeFirst();
    const seed = new Set<string>([orderId]);
    if (head?.order_kind === 'SWAP_DELTA' && head.swap_from_order_item_id !== null) {
      const item = await trx
        .selectFrom('commerce.order_item')
        .select(['order_id', 'source_payment_legs_json'])
        .where('id', '=', head.swap_from_order_item_id)
        .executeTakeFirst();
      const refs = item === undefined ? undefined : lineageRefsOf(item, null);
      for (const id of refs?.orderIds ?? []) seed.add(id);
    }
    await lockScope(trx, [...seed], head?.applicant_id == null ? [] : [head.applicant_id], (owners) =>
      this.deps.log({ event: 'CREDIT_OWNER_MISSING', severity: 'P1', orderId, owners: owners.length }),
    );
  }

  /**
   * The locked work of a SWAP_DELTA order, or `undefined` when the swap is stale: its old application is no longer swappable, or the programme it moves to left
   * the priced catalog while the order was open. Both are decided HERE, before any write: a throw later would retry forever and keep the order open.
   */
  private async swapWorkIn(trx: Trx, order: OrderView): Promise<SwapWork | undefined> {
    if (order.applicantId === null || order.swapTargetApplicationId === null) return undefined;
    const subject = await loadSwapSubjectIn(trx, order.applicantId, order.swapTargetApplicationId, true);
    if (isRefusal(subject) || subject.item.id !== order.swapFromOrderItemId) return undefined;
    if ((await swapRefusalIn(trx, subject)) !== undefined) return undefined;
    const item = order.inputs.items[0];
    if (item === undefined) throw new Error('a SWAP_DELTA order without its target item');
    const target = (await loadCatalogEntries(trx, [item])).get(
      catalogKey(item.program_id, item.admission_season),
    );
    return target === undefined || !isPricingTier(target.pricingTier) ? undefined : { subject, target };
  }

  private async resolveOrderId(
    trx: Trx,
    claimed: Claimed,
    facts: PaymentFacts | undefined,
  ): Promise<string | undefined> {
    const { ob } = claimed;
    if (ob.paymentIntentId !== null) {
      const byPi = await trx
        .selectFrom('commerce.order')
        .select('id')
        .where('provider_payment_intent_id', '=', ob.paymentIntentId)
        .executeTakeFirst();
      if (byPi !== undefined) return byPi.id;
    }
    const candidate = ob.orderId ?? facts?.metadataOrderId;
    if (candidate === undefined || !UUID.test(candidate)) return undefined;
    const r = await trx
      .selectFrom('commerce.order')
      .select('id')
      .where('id', '=', candidate)
      .executeTakeFirst();
    return r?.id;
  }

  /** True when no OTHER order of the applicant holds a programme this CANCELLED order wants back (its own holds were released when it closed). */
  private async holdsFreeIn(trx: Trx, order: OrderView): Promise<boolean> {
    if (order.applicantId === null) return true;
    const held = await readHoldsIn(trx, order.applicantId);
    return !order.inputs.items.some((i) =>
      held.some(
        (h) =>
          h.orderId !== order.id && h.programId === i.program_id && h.admissionSeason === i.admission_season,
      ),
    );
  }

  /** The re-reservation of a CANCELLED order's credits (rule 12), or `undefined` when it can no longer be funded. */
  private async fundingPlan(trx: Trx, order: OrderView): Promise<CreditAllocation[] | undefined> {
    const used = order.swapCreditUsed + order.promoCreditUsed;
    if (used === 0n) return [];
    if (order.applicantId === null) return undefined;
    const heads = await loadUsableHeads(trx, order.applicantId, []);
    const swap = reallocate(heads, 'SWAP_CREDIT', order.swapCreditUsed);
    const promo = reallocate(heads, 'PROMO_CREDIT', order.promoCreditUsed);
    return swap === undefined || promo === undefined ? undefined : [...swap, ...promo];
  }

  /** R4 / R5 (TC-20 2.5): the PAYMENT_INTEGRITY request of an intent; its amount caps non-SUPER_ADMIN approvers, or is unknown (NULL). */
  private openIntegrityRequestIn(
    trx: Trx,
    orderId: string,
    pi: string,
    order: OrderView | undefined,
    facts: PaymentFacts | undefined,
  ): Promise<string> {
    return this.deps.approvals
      .openIn(trx, {
        category: 'PAYMENT_INTEGRITY',
        orderId,
        orderItemId: null,
        groupKey: requestGroupKey.paymentIntent(pi),
        amountCents: paymentIntegrityAmount({
          factsAmountCents: facts?.amountCents,
          orderGrossCents: order?.gross,
          orderOwnsIntent: order?.providerPaymentIntentId === pi,
        }),
      })
      .then((r) => r.id);
  }

  private async apply(
    trx: Trx,
    claimed: Claimed,
    d: Decision,
    order: OrderView | undefined,
    facts: PaymentFacts | undefined,
    plan: CreditAllocation[] | undefined,
    swap: SwapWork | undefined,
  ): Promise<PaidOutcome> {
    const { writer, log } = this.deps;
    const { ob } = claimed;
    const pi = ob.paymentIntentId;
    const settle = async (
      status: 'SUCCEEDED' | 'MANUAL_PAYOUT_REQUIRED',
      reason: string,
    ): Promise<PaidOutcome> => {
      if (!(await writer.settleIn(trx, claimed, status, reason))) return { kind: 'FENCE_LOST' };
      return { kind: 'SETTLED', reason, startedApplications: [], paidApplicantId: null };
    };
    switch (d.kind) {
      case 'TRANSIENT':
        return { kind: 'TRANSIENT', reason: d.reason };
      case 'DONE':
        if (d.severity !== undefined)
          log({ event: 'PAYMENT_DONE_UNEXPECTED', severity: d.severity, intentId: pi, reason: d.reason });
        return settle('SUCCEEDED', d.reason);
      case 'CANCEL_STALE_ZERO': {
        if (order === undefined) throw new Error('CANCEL_STALE_ZERO decision without an order');
        // decideZero: no charge exists, so nothing is refunded; the reserved credits return to the buyer. Directly, never through a CLOSE_ORDER: that one waits for THIS obligation to settle
        if (OPEN_ORDER_STATUSES.some((s) => s === order.status))
          await cancelOpenOrderIn(trx, order.id, STALE_ZERO_CLOSE[d.reason]);
        log({ event: FAIL_ALERT[d.reason], severity: 'P0', orderId: order.id, reason: d.reason });
        return settle('SUCCEEDED', d.reason);
      }
      case 'UNKNOWN_ORDER':
        log({ event: 'PAYMENT_UNKNOWN_ORDER', severity: 'P0', intentId: pi });
        return settle('MANUAL_PAYOUT_REQUIRED', 'UNKNOWN_ORDER');
      case 'REFUND_ONLY': {
        if (pi === null) return settle('SUCCEEDED', d.refundReason);
        await writer.enqueueIn(trx, {
          kind: 'FULL_REFUND',
          dedupeKey: `refund:full:${pi}`,
          orderId: d.orderId,
          paymentIntentId: pi,
          reasonCode: d.refundReason,
          refundApprovalRequestId: await this.openIntegrityRequestIn(trx, d.orderId, pi, order, facts),
        });
        log({
          event:
            d.refundReason === 'FOREIGN_INTENT'
              ? 'PAYMENT_FOREIGN_INTENT_REFUNDED'
              : 'PAYMENT_REFUNDED_UNATTACHED',
          severity: 'P0',
          intentId: pi,
          orderId: d.orderId,
        });
        return settle('SUCCEEDED', d.refundReason);
      }
      case 'FAIL': {
        if (order === undefined) throw new Error('FAIL decision without an order');
        await this.recordEvidence(trx, order, pi, d.evidence);
        await trx
          .updateTable('commerce.order')
          .set({ status: 'FAILED', closed_at: sql`coalesce(closed_at, now())` })
          .where('id', '=', order.id)
          .where('status', 'in', ['PENDING_PAYMENT', 'PENDING_PARENT', 'CANCELLED'])
          .execute();
        await this.revokeLinks(trx, order.id);
        await cancelTimersIn(trx, order.id, ['ORDER_PAYMENT_WINDOW']);
        if (pi === null) {
          // a zero-gross order has nothing to refund: its credits stay RESERVED for an audited ops action
          log({
            event: 'ZERO_ORDER_FAILED_CREDITS_HELD',
            severity: 'P0',
            orderId: order.id,
            reason: d.reason,
          });
        } else {
          await writer.enqueueIn(trx, {
            kind: 'FULL_REFUND',
            dedupeKey: `refund:full:${pi}`,
            orderId: order.id,
            paymentIntentId: pi,
            reasonCode: d.reason,
            refundApprovalRequestId: await this.openIntegrityRequestIn(trx, order.id, pi, order, facts),
          });
          log({ event: FAIL_ALERT[d.reason], severity: 'P0', orderId: order.id, reason: d.reason });
        }
        return settle('SUCCEEDED', d.reason);
      }
      case 'PAY': {
        if (order === undefined) throw new Error('PAY decision without an order');
        await this.recordEvidence(trx, order, pi, d.evidence);
        if (d.late) {
          if (plan === undefined) throw new Error('late payment without a funding plan');
          await reserveAllocationsIn(trx, this.deps.ids, order.id, plan);
          // the close released this order's programme holds (trigger): a PAID order keeps them again (the decision checked they are free)
          if (order.applicantId !== null)
            await insertHoldsIn(trx, order.id, order.applicantId, order.inputs.items);
          log({ event: 'PAYMENT_LATE_SUCCESS', severity: 'P1', orderId: order.id });
        }
        const started = await this.commitPaid(trx, order, facts, swap);
        if (!(await writer.settleIn(trx, claimed, 'SUCCEEDED', d.late ? 'PAID_LATE' : 'PAID')))
          return { kind: 'FENCE_LOST' };
        return {
          kind: 'SETTLED',
          reason: d.late ? 'PAID_LATE' : 'PAID',
          startedApplications: started,
          paidApplicantId: order.applicantId,
        };
      }
    }
  }

  /** Persists `card_bin_country` atomically and hands the WORM row to RECORD_VAT_EVIDENCE (never written here: A4). */
  private async recordEvidence(
    trx: Trx,
    order: OrderView,
    pi: string | null,
    evidence: PaymentEvidence | undefined,
  ): Promise<void> {
    if (evidence === undefined || pi === null) return;
    await trx
      .updateTable('commerce.order')
      .set({ card_bin_country: evidence.cardCountry })
      .where('id', '=', order.id)
      .execute();
    await this.deps.writer.enqueueIn(trx, {
      kind: 'RECORD_VAT_EVIDENCE',
      dedupeKey: `vat-ev:paid:${pi}`,
      orderId: order.id,
      paymentIntentId: pi,
      reasonCode: 'ACCEPTED',
    });
  }

  private async revokeLinks(trx: Trx, orderId: string): Promise<void> {
    const links = await trx
      .updateTable('commerce.parent_pay_link')
      .set({ status: 'REVOKED' })
      .where('order_id', '=', orderId)
      .where('status', '=', 'ACTIVE')
      .returning('id')
      .execute();
    for (const l of links) await cancelTimersIn(trx, l.id, ['PARENT_LINK_EXPIRY']);
  }

  /** Commits a PAID order; returns the applications it created (their Blueprint resolution starts after the commit). */
  private async commitPaid(
    trx: Trx,
    order: OrderView,
    facts: PaymentFacts | undefined,
    swap: SwapWork | undefined,
  ): Promise<string[]> {
    const { ids, writer } = this.deps;
    const applicantId = order.applicantId;
    if (applicantId === null) throw new Error('PAY decision on an erased applicant');
    const swapDelta = order.orderKind === 'SWAP_DELTA';
    await consumeForOrderIn(trx, order.id);
    await trx
      .updateTable('commerce.order')
      .set({
        status: 'PAID',
        paid_at: sql`now()`,
        closed_at: sql`coalesce(closed_at, now())`,
        payer_email: sql`coalesce(${facts?.payerEmail ?? null}::text, payer_email, guardian_email)`,
      })
      .where('id', '=', order.id)
      .execute();
    const links = await trx
      .updateTable('commerce.parent_pay_link')
      .set({ status: 'CONSUMED', consumed_at: sql`now()` })
      .where('order_id', '=', order.id)
      .where('status', '=', 'ACTIVE')
      .returning('id')
      .execute();
    await cancelTimersIn(trx, order.id, ['ORDER_PAYMENT_WINDOW']);
    for (const l of links) await cancelTimersIn(trx, l.id, ['PARENT_LINK_EXPIRY']);
    await markActiveApplicantIn(trx, applicantId);
    // ENG-T7 M-Q: the programmes just paid for leave the applicant's shortlist, in this same transaction
    await clearShortlistedIn(
      trx,
      applicantId,
      (swapDelta ? order.inputs.items.slice(0, 1) : order.items).map((i) =>
        'program_id' in i
          ? { programId: i.program_id, admissionSeason: i.admission_season }
          : { programId: i.programId, admissionSeason: i.admissionSeason },
      ),
    );
    if (!swapDelta) await grantPaidVoiceBonusIn(trx, applicantId);
    await this.upsertFraudSignalIn(trx, applicantId, facts?.cardFingerprint ?? null);
    let started: string[];
    if (swapDelta) {
      if (swap === undefined) throw new Error('SWAP_DELTA paid without its locked subject');
      started = await this.applySwapDeltaIn(
        trx,
        order,
        swap,
        facts?.intentId ?? order.providerPaymentIntentId,
      );
    } else {
      const active = order.items.filter((i) => i.itemStatus === 'ACTIVE');
      await this.splitLegsIn(trx, order, active, facts?.intentId ?? null);
      // M4: the PII-free profile snapshot is frozen at payment; WF-02 evaluates against it, never against later edits
      const snapshot = await readProfileSnapshotIn(trx, applicantId, this.deps.clock.now());
      started = await insertApplicationsIn(
        trx,
        ids,
        active.map((i) => ({
          applicantId,
          orderId: order.id,
          orderItemId: i.id,
          programId: i.programId,
          programSeasonSpecId: i.programSeasonSpecId,
          admissionSeason: i.admissionSeason,
          ...pricedFacts(order),
          ...(snapshot === undefined ? {} : { matchedProfileSnapshot: snapshot }),
        })),
      );
      if (order.promoCode !== null && order.campaign === null) {
        await this.rewardIn(
          trx,
          order.id,
          order.promoCode,
          applicantId,
          order.seasonCode,
          active.length,
          order.listSubtotal,
        );
      }
      await this.mintPeerCodeIn(trx, applicantId);
    }
    const paid = await loadOrder(trx, order.id);
    if (paid === undefined || paid.paidAt === null)
      throw new Error('paid order vanished inside its transaction');
    await trx
      .updateTable('commerce.order')
      .set({ receipt_snapshot_json: JSON.stringify(await this.receiptSnapshot(trx, paid, paid.paidAt)) })
      .where('id', '=', order.id)
      .execute();
    await writer.enqueueIn(trx, {
      kind: 'SEND_RECEIPT',
      dedupeKey: `mail:vos55:${order.id}`,
      orderId: order.id,
      paymentIntentId: facts?.intentId ?? null,
      reasonCode: 'VOS55',
    });
    return started;
  }

  /**
   * T-PAID rule 10 (ENG-T5 section 3.2): the old item becomes SWAPPED_PRE_PREFILL and its application SWAPPED_CLOSED
   * (both CAS), a new item of the DELTA order carries `E' = E + delta`, `Pb' = Pb + promo credit used` and the legs of
   * the lineage plus this order's card leg, and a new application is created with the frozen profile snapshot. A
   * SWAP_DELTA never mints a referral reward or a partner bounty. Returns the new application id.
   */
  private async applySwapDeltaIn(
    trx: Trx,
    order: OrderView,
    { subject, target: entry }: SwapWork,
    pi: string | null,
  ): Promise<string[]> {
    const { ids, clock } = this.deps;
    const { app, item: old } = subject;
    const frozen = order.inputs.swap;
    if (frozen?.deltaCents === undefined || order.applicantId === null)
      throw new Error('a SWAP_DELTA order without its frozen swap facts');
    const delta = BigInt(frozen.deltaCents);
    if (!(await closeItemForSwapIn(trx, old.id)) || !(await closeApplicationForSwapIn(trx, app.id)))
      throw new Error('SWAP_DELTA rule 10: the old application moved under its locks');
    const legs = [
      ...subject.legs,
      ...(order.gross > 0n ? [{ orderId: order.id, paymentIntentId: pi, cardCents: order.gross }] : []),
    ];
    const newItemId = ids.next();
    const list = order.listSubtotal;
    const baselineColumnsOf = await baselineReaderIn(trx, order.applicantId);
    await trx
      .insertInto('commerce.order_item')
      .values({
        id: newItemId,
        order_id: order.id,
        program_id: entry.programId,
        program_season_spec_id: entry.programSeasonSpecId,
        admission_season: entry.admissionSeason,
        pricing_tier_code: entry.pricingTier,
        unit_price_eur_cents: list.toString(),
        discount_eur_cents: (list - delta).toString(),
        effective_cash_eur_cents: delta.toString(),
        entitled_value_eur_cents: (BigInt(old.entitled_value_eur_cents) + delta).toString(),
        promo_credit_backed_eur_cents: (
          BigInt(old.promo_credit_backed_eur_cents) + order.promoCreditUsed
        ).toString(),
        source_payment_legs_json: legsJson(legs),
        refunded_eur_cents: '0',
        item_status: 'ACTIVE',
        // ruling 1: the upgrade freezes the target programme's facts and the buyer's budget at this moment
        ...baselineColumnsOf(entry),
      })
      .execute();
    const snapshot = await readProfileSnapshotIn(trx, order.applicantId, clock.now());
    return insertApplicationsIn(trx, ids, [
      {
        applicantId: order.applicantId,
        orderId: order.id,
        orderItemId: newItemId,
        programId: entry.programId,
        programSeasonSpecId: entry.programSeasonSpecId,
        admissionSeason: entry.admissionSeason,
        ...pricedFacts(order),
        ...(snapshot === undefined ? {} : { matchedProfileSnapshot: snapshot }),
      },
    ]);
  }

  /**
   * L3: the applicant's peer-referral code on a first paid CART order. `ON CONFLICT DO NOTHING RETURNING code`: no row
   * means either the owner already has a code (done) or the random code collided (retry, at most 5 draws, never
   * catching a 23505 inside the transaction); exhaustion pages P1 and skips: a payment never fails because of a code.
   */
  private async mintPeerCodeIn(trx: Trx, applicantId: string): Promise<void> {
    for (let attempt = 0; attempt < PRM_MINT_ATTEMPTS; attempt += 1) {
      const inserted = await trx
        .insertInto('commerce.promo_code')
        .values({
          code: peerCodeFromBytes(randomBytes(8)),
          kind: 'PEER_REFERRAL',
          owner_applicant_id: applicantId,
        })
        .onConflict((oc) => oc.doNothing())
        .returning('code')
        .executeTakeFirst();
      if (inserted !== undefined) return;
      const mine = await trx
        .selectFrom('commerce.promo_code')
        .select('code')
        .where('kind', '=', 'PEER_REFERRAL')
        .where('owner_applicant_id', '=', applicantId)
        .executeTakeFirst();
      if (mine !== undefined) return;
    }
    this.deps.log({ event: 'PRM_MINT_EXHAUSTED', severity: 'P1', applicantId });
  }

  /**
   * Sequential split (M-15): `promo = LR(promoUsed, w)`, then `card = LR(gross, w - promo)` over the items' effective
   * cash `w`, written as `promo_credit_backed` and `source_payment_legs_json` (always `legs[0]`, even at `card = 0`).
   */
  private async splitLegsIn(
    trx: Trx,
    order: OrderView,
    items: readonly OrderView['items'][number][],
    pi: string | null,
  ): Promise<void> {
    if (items.length === 0) return;
    const w = items.map((i) => i.effectiveCash);
    const promo =
      order.promoCreditUsed > 0n ? largestRemainderSplit(order.promoCreditUsed, w) : w.map(() => 0n);
    const rest = w.map((x, i) => x - (promo[i] ?? 0n));
    const restTotal = rest.reduce((a, x) => a + x, 0n);
    const card =
      order.gross > 0n && restTotal > 0n ? largestRemainderSplit(order.gross, rest) : w.map(() => 0n);
    for (const [i, item] of items.entries()) {
      const legs = [
        {
          order_id: order.id,
          payment_intent_id: order.gross > 0n ? pi : null,
          card_cents: Number(card[i] ?? 0n),
        },
      ];
      await trx
        .updateTable('commerce.order_item')
        .set({
          promo_credit_backed_eur_cents: (promo[i] ?? 0n).toString(),
          source_payment_legs_json: JSON.stringify(legs),
        })
        .where('id', '=', item.id)
        .execute();
    }
  }

  private async upsertFraudSignalIn(
    trx: Trx,
    applicantId: string,
    cardFingerprint: string | null,
  ): Promise<void> {
    const a = await trx
      .selectFrom('identity.applicant')
      .select(['email_canonical_hmac', 'phone_e164'])
      .where('id', '=', applicantId)
      .executeTakeFirst();
    if (a === undefined) return;
    const values = {
      email_canonical_hmac: a.email_canonical_hmac,
      phone_hmac: a.phone_e164 === null ? null : this.deps.hashSignal('phone', a.phone_e164),
      card_fingerprint_hmac: cardFingerprint === null ? null : this.deps.hashSignal('card', cardFingerprint),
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
    listSubtotal: bigint,
  ): Promise<void> {
    const { ids } = this.deps;
    const promo = await loadPromo(trx, code);
    if (promo === undefined) return;
    const vestAt = new Date(this.deps.clock.now().getTime() + REWARD_VEST_MS);
    if (promo.kind === 'PEER_REFERRAL') {
      const referrer = promo.ownerApplicantId;
      if (referrer === null || referrer === refereeId) return;
      const amount = referralRewardCents(itemCount);
      if ((await seasonPromoRootsIn(trx, referrer, seasonCode)) + amount > PROMO_SEASON_CAP_CENTS) return;
      const rootId = await creditEarnIn(trx, ids, {
        applicantId: referrer,
        creditType: 'PROMO_CREDIT',
        initialStatus: 'PENDING_VEST',
        amountCents: amount,
        seasonCode,
        reasonCode: 'REFERRAL_EARNED',
        orderId,
      });
      await scheduleTimerIn(trx, ids, {
        kind: 'REWARD_VEST_72H',
        dedupeKey: `vest:${rootId}`,
        targetId: rootId,
        payload: { target: 'CREDIT', origin_order_id: orderId },
        runAt: vestAt,
      });
      return;
    }
    if (promo.partnerBountyCents === null || promo.beneficiaryRef === null) return;
    // U-6: min(bounty, EUR 15) unless the order meets CFO Guard 1 (the 0025 insert trigger refuses anything else)
    const payoutCents = partnerPayoutCents({
      bountyCents: Number(promo.partnerBountyCents),
      activeItems: itemCount,
      listSubtotalCents: Number(listSubtotal),
    });
    const payoutId = ids.next();
    const inserted = await trx
      .insertInto('commerce.cac_payout')
      .values({
        id: payoutId,
        referee_order_id: orderId,
        beneficiary_kind: promo.kind,
        beneficiary_ref: promo.beneficiaryRef,
        amount_eur_cents: payoutCents.toString(),
      })
      .onConflict((oc) => oc.column('referee_order_id').doNothing())
      .returning('id')
      .executeTakeFirst();
    if (inserted === undefined) return;
    await scheduleTimerIn(trx, ids, {
      kind: 'REWARD_VEST_72H',
      dedupeKey: `vest:${payoutId}`,
      targetId: payoutId,
      payload: { target: 'CAC_PAYOUT', origin_order_id: orderId },
      runAt: vestAt,
    });
  }

  /**
   * The strictly PII-free, immutable receipt snapshot (M-m, M-7): order reference, paid instant, frozen titles, tiers
   * and amounts, the tax facts, the waiver hashes and COPY-U1 version, and the rendered verbatim tax footer. No name,
   * guardian or payer email ever enters it.
   */
  private async receiptSnapshot(trx: Trx, order: OrderView, paidAt: Date): Promise<Record<string, unknown>> {
    const names = await trx
      .selectFrom('commerce.order_item as i')
      .innerJoin('wiki.program as p', 'p.id', 'i.program_id')
      .innerJoin('wiki.university as u', 'u.id', 'p.university_id')
      .select(['i.id', 'p.name_en as program', 'u.name_en as university'])
      .where('i.order_id', '=', order.id)
      .execute();
    const title = new Map(names.map((r) => [r.id, { university: r.university, program: r.program }]));
    const attest = await trx
      .selectFrom('compliance.checkout_attestation_log')
      .select(['items_json', 'locale'])
      .where('order_id', '=', order.id)
      .where('kind', '=', 'ATTESTATION')
      .orderBy('signed_at_utc', 'desc')
      .limit(1)
      .executeTakeFirst();
    const locale: Locale = attest !== undefined && isLocale(attest.locale) ? attest.locale : 'en';
    const waivers = Array.isArray(attest?.items_json)
      ? (attest.items_json as Array<Record<string, unknown>>).map((i) => ({
          copy_key: String(i['copy_key']),
          copy_sha256: String(i['copy_sha256']),
        }))
      : [];
    const vatTin = this.vatTinUsed(order);
    if (order.vat > 0n && vatTin === null) {
      this.deps.log({
        event: 'VAT_TIN_MISSING_AT_PAID',
        severity: 'P0',
        orderId: order.id,
        jurisdiction: order.taxJurisdiction,
      });
    }
    return {
      order_ref: order.orderRef,
      paid_at: paidAt.toISOString(),
      lines: order.items
        .filter((i) => i.itemStatus === 'ACTIVE')
        .map((i) => ({
          program_id: i.programId,
          university_title: title.get(i.id)?.university ?? null,
          program_title: title.get(i.id)?.program ?? null,
          pricing_tier: i.pricingTier,
          unit_price_eur_cents: Number(i.unitPrice),
          effective_cash_eur_cents: Number(i.effectiveCash),
        })),
      gross_eur_cents: Number(order.gross),
      vat_eur_cents: Number(order.vat),
      net_eur_cents: Number(order.net),
      tax_jurisdiction: order.taxJurisdiction,
      az_vat_regime: order.azVatRegime,
      vat_tin_used: vatTin,
      waivers,
      copy_version: COPY_SOURCE.docId,
      locale,
      tax_footer: this.taxFooter(order, locale),
    };
  }

  /** The registration number printed on / stored with the receipt: only for orders that actually carry VAT. */
  private vatTinUsed(order: OrderView): string | null {
    if (order.vat <= 0n) return null;
    return (
      (this.deps.config.vatTin as Readonly<Record<string, string | undefined>>)[order.taxJurisdiction] ?? null
    );
  }

  /** The verbatim `email.receipt.tax_footer_*` of the order's tax situation (rendered text; no PII placeholders). */
  private taxFooter(order: OrderView, locale: Locale): string | null {
    if (order.gross === 0n) {
      return renderCopy(
        locale,
        'email.receipt.tax_footer_credit_only',
        { credit_eur: eurAmount(order.swapCreditUsed + order.promoCreditUsed) },
        { escape: 'none' },
      );
    }
    if (order.taxJurisdiction === 'AZ') {
      if (order.azVatRegime === 'PRE_STS_BETA') return copyText(locale, 'email.receipt.tax_footer_az_beta');
      const tin = this.vatTinUsed(order);
      // the boot guard makes a missing AZ TIN unreachable unless config changed between quote and PAY: the money is
      // taken, so the commit goes on with a null footer and ops is paged
      if (tin === null) return null;
      return renderCopy(
        locale,
        'email.receipt.tax_footer_az_inclusive',
        { vat_eur: eurAmount(order.vat), vat_tin: tin },
        { escape: 'none' },
      );
    }
    return renderCopy(
      locale,
      'email.receipt.tax_footer_non_eu',
      { vat_eur: eurAmount(order.vat), tax_jurisdiction: order.taxJurisdiction },
      { escape: 'none' },
    );
  }
}

function toDecideFacts(f: PaymentFacts): DecideFacts {
  return {
    status: f.status,
    amountCents: f.amountCents,
    currency: f.currency,
    metadataOrderId: f.metadataOrderId,
    metadataPricedSha256: f.metadataPricedSha256,
    paymentMethodType: f.paymentMethodType,
    cardCountry: f.cardBinCountry,
    amountRefundedCents: f.amountRefundedCents,
  };
}
