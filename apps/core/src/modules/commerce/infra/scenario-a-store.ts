import type { ScenarioAChoice } from '@prometheus/contracts';
import type { DB } from '@prometheus/db';
import type { IdGen } from '@prometheus/kernel';
import type { Transaction } from 'kysely';
import { cancelTimersIn, scheduleTimerIn, setApplicationStatusIn } from '../../apps/index.js';
import type { ScenarioAOutcome, ScenarioAStore } from '../app/ports.js';
import { requestGroupKey } from '../domain/refund-approval.js';
import { parseLegs } from '../domain/swap-legs.js';
import { enforceCfoGuard1In } from './cfo-guards.js';
import type { CommerceRunner } from './commerce-runner.js';
import { creditEarnIn, scheduleCreditExpiryIn } from './credit-ledger.js';
import { lineageDisputedIn, lineageRefsOf } from './lineage.js';
import { lockScope } from './lock-scope.js';
import { restorePromoIn } from './promo-restore.js';
import type { ObligationWriter } from './obligation-store.js';
import type { RefundApprovalStore } from './refund-approval-store.js';

type Trx = Transaction<DB>;

/**
 * `T-SCEN` (ENG-T5 section 3.3, `S-4`): the student's Scenario A choice for a `CREDITED_INELIGIBLE` item. One `commerceTx`:
 * L0, the H6 lock set (L1 buyer + referrers, L2 the item's order, every leg order and the origin order), L4 application,
 * L5 item, then the L6 / L8 / L9 writes. No vendor I/O: a card refund is only ENQUEUED (one `PARTIAL_REFUND` per leg), the
 * obligation machine sends it, and `finalizeItem` settles the item when the legs succeed.
 *
 *  - `SWAP_CREDIT`: the item's cash `A = E - Pb` stays on the platform as SWAP_CREDIT (`refunded_eur_cents = 0`);
 *  - `CARD_REFUND`: `K = sum(legs.card_cents)` goes back to the card, the rest of the cash `M = (E - Pb) - K` (value that
 *    was paid with credit) comes back as SWAP_CREDIT. CFO guard 1 runs HERE (not only at settlement): unvested referral
 *    rewards of an order that fell below 2 applications / EUR 115 are clawed back immediately.
 */
export class KyselyScenarioAStore implements ScenarioAStore {
  constructor(
    private readonly runner: CommerceRunner,
    private readonly ids: IdGen,
    private readonly writer: ObligationWriter,
    private readonly approvals: RefundApprovalStore,
    private readonly log: (event: Record<string, unknown>) => void,
  ) {}

  choose(
    applicantId: string,
    orderId: string,
    itemId: string,
    choice: ScenarioAChoice,
    origin: 'BUYER' | 'AUTO_14D',
  ): Promise<ScenarioAOutcome> {
    return this.runner.http(applicantId, (trx) =>
      this.chooseIn(trx, applicantId, orderId, itemId, choice, origin),
    );
  }

  /**
   * `SCENARIO_A_AUTO_RESOLVE_14D` (TC-20 2.10 t10): the choice the buyer did not make in 14 days. A card leg exists: `CARD_REFUND`, which only
   * OPENS a PENDING_APPROVAL request (founder override FO-T6-1: the system never releases cash); no card leg: `SWAP_CREDIT`, no request.
   * A lineage dispute re-arms the timer +24 h and creates nothing (finance 1(d)); the refund machine stays the owner of disputes.
   * `NOOP`: the buyer already chose, or the item is gone.
   */
  async autoResolve(itemId: string, rearm: number): Promise<'RESOLVED' | 'REARMED' | 'NOOP'> {
    const head = await this.runner.workflow((trx) =>
      trx
        .selectFrom('commerce.order_item as i')
        .innerJoin('commerce.order as o', 'o.id', 'i.order_id')
        .select(['i.order_id', 'i.source_payment_legs_json', 'o.applicant_id'])
        .where('i.id', '=', itemId)
        .executeTakeFirst(),
    );
    if (head === undefined || head.applicant_id === null) return 'NOOP';
    const legs = parseLegs(head.source_payment_legs_json);
    if (legs === undefined) return 'NOOP';
    const choice: ScenarioAChoice = legs.some((l) => l.cardCents > 0n) ? 'CARD_REFUND' : 'SWAP_CREDIT';
    const out = await this.choose(head.applicant_id, head.order_id, itemId, choice, 'AUTO_14D');
    if (out.kind === 'CHOSEN') return 'RESOLVED';
    if (out.kind !== 'SWAP_LOCKED') return 'NOOP';
    await this.runner.workflow((trx) =>
      scheduleTimerIn(trx, this.ids, {
        kind: 'SCENARIO_A_AUTO_RESOLVE_14D',
        dedupeKey: `scenario-a-auto:${itemId}:r${rearm + 1}`,
        targetId: itemId,
        payload: { rearm: rearm + 1 },
        runAt: new Date(Date.now() + 24 * 3_600_000),
      }),
    );
    return 'REARMED';
  }

  private async chooseIn(
    trx: Trx,
    applicantId: string,
    orderId: string,
    itemId: string,
    choice: ScenarioAChoice,
    origin: 'BUYER' | 'AUTO_14D',
  ): Promise<ScenarioAOutcome> {
    // unlocked reads seed the lock scope: ownership first (a foreign order or item is a 404 and nothing is locked)
    const head = await trx
      .selectFrom('commerce.order_item as i')
      .innerJoin('commerce.order as o', 'o.id', 'i.order_id')
      .select(['i.order_id', 'i.source_payment_legs_json', 'o.applicant_id', 'o.provider_payment_intent_id'])
      .where('i.id', '=', itemId)
      .executeTakeFirst();
    if (head === undefined || head.order_id !== orderId || head.applicant_id !== applicantId)
      return { kind: 'NOT_FOUND' };
    const legs0 = parseLegs(head.source_payment_legs_json);
    if (legs0 === undefined)
      return { kind: 'STATE_CONFLICT', detail: 'the payment lineage of the item is unreadable' };
    const seed = [...new Set([head.order_id, ...legs0.map((l) => l.orderId)])].sort();
    const scope = await lockScope(trx, seed, [applicantId], (owners) =>
      this.log({ event: 'CREDIT_OWNER_MISSING', severity: 'P1', orderId, owners: owners.length }),
    );
    const applicant = await trx
      .selectFrom('identity.applicant')
      .select('deletion_requested_at')
      .where('id', '=', applicantId)
      .executeTakeFirst();
    if (applicant === undefined || applicant.deletion_requested_at !== null)
      return { kind: 'STATE_CONFLICT', detail: 'the account is being deleted' };
    // L4 application, L5 item
    const app = await trx
      .selectFrom('apps.application')
      .select(['id', 'applicant_id'])
      .where('order_item_id', '=', itemId)
      .forUpdate()
      .executeTakeFirst();
    const item = await trx
      .selectFrom('commerce.order_item')
      .selectAll()
      .where('id', '=', itemId)
      .forUpdate()
      .executeTakeFirstOrThrow();
    if (item.item_status !== 'CREDITED_INELIGIBLE' || !item.scenario_a_choice_pending)
      return { kind: 'STATE_CONFLICT', detail: 'no Scenario A choice is pending for this item' };
    const legs = parseLegs(item.source_payment_legs_json);
    const refs = lineageRefsOf(item, head.provider_payment_intent_id);
    if (legs === undefined || refs === undefined)
      return { kind: 'STATE_CONFLICT', detail: 'the payment lineage of the item is unreadable' };
    if (await lineageDisputedIn(trx, refs)) return { kind: 'SWAP_LOCKED' };

    const cash = BigInt(item.entitled_value_eur_cents) - BigInt(item.promo_credit_backed_eur_cents);
    const card = legs.reduce((a, l) => a + l.cardCents, 0n);
    if (choice === 'SWAP_CREDIT' ? cash <= 0n : card <= 0n) return { kind: 'REFUND_NOT_ALLOWED' };
    await cancelTimersIn(trx, itemId, ['SCENARIO_A_REMINDER_48H', 'SCENARIO_A_AUTO_RESOLVE_14D']);
    const order = await trx
      .selectFrom('commerce.order')
      .select(['season_code'])
      .where('id', '=', item.order_id)
      .executeTakeFirstOrThrow();

    let refundApprovalRequestId: string | null = null;
    const swapCredit = choice === 'SWAP_CREDIT' ? cash : cash - card;
    if (choice === 'SWAP_CREDIT') {
      await trx
        .updateTable('commerce.order_item')
        .set({ item_status: 'REFUNDED', scenario_a_choice_pending: false })
        .where('id', '=', itemId)
        .execute();
    } else {
      await trx
        .updateTable('commerce.order_item')
        .set({ item_status: 'REFUND_PENDING', scenario_a_choice_pending: false })
        .where('id', '=', itemId)
        .execute();
      // FO-T6-1: the card refund is ONE approval request (group key = the item) whose legs start AWAITING_APPROVAL
      const request = await this.approvals.openIn(trx, {
        category: origin === 'BUYER' ? 'SCENARIO_A_BUYER' : 'SCENARIO_A_AUTO_14D',
        orderId: item.order_id,
        orderItemId: itemId,
        groupKey: requestGroupKey.item(itemId),
        amountCents: card,
      });
      refundApprovalRequestId = request.id;
      for (const [idx, leg] of legs.entries()) {
        if (leg.cardCents <= 0n) continue;
        await this.writer.enqueueIn(trx, {
          kind: 'PARTIAL_REFUND',
          refundApprovalRequestId: request.id,
          dedupeKey: `refund:item:${itemId}:${idx}`,
          orderId: leg.orderId,
          orderItemId: itemId,
          paymentIntentId: leg.paymentIntentId,
          amountCents: leg.cardCents,
          reasonCode: 'SCENARIO_A',
        });
      }
    }
    // the promo credit the item consumed comes back as SCENARIO_A roots (automatic: only CASH waits for staff approval)
    await restorePromoIn(
      trx,
      this.ids,
      { id: itemId, promoCreditBackedCents: BigInt(item.promo_credit_backed_eur_cents) },
      applicantId,
      [...new Set([item.order_id, ...legs.map((l) => l.orderId)])],
    );
    if (app !== undefined) await setApplicationStatusIn(trx, app.id, 'CANCELLED_INELIGIBLE');
    if (swapCredit > 0n) {
      const rootId = await creditEarnIn(trx, this.ids, {
        applicantId,
        creditType: 'SWAP_CREDIT',
        initialStatus: 'AVAILABLE',
        amountCents: swapCredit,
        seasonCode: order.season_code,
        reasonCode: 'SCENARIO_A',
        orderId: item.order_id,
        orderItemId: itemId,
      });
      await scheduleCreditExpiryIn(trx, this.ids, rootId);
      await this.writer.enqueueIn(trx, {
        kind: 'SEND_RECEIPT',
        dedupeKey: `mail:credit:${itemId}`,
        orderId: item.order_id,
        orderItemId: itemId,
        paymentIntentId: null,
        reasonCode: 'OUTCOME_SWAP_CREDIT',
      });
    }
    if (choice === 'CARD_REFUND') {
      const origin = legs[0]?.orderId;
      if (origin !== undefined) await enforceCfoGuard1In(trx, this.ids, origin, scope.lockedOwners);
    }
    return {
      kind: 'CHOSEN',
      choice,
      itemStatus: choice === 'SWAP_CREDIT' ? 'REFUNDED' : 'REFUND_PENDING',
      swapCreditCents: swapCredit,
      cardRefundCents: choice === 'CARD_REFUND' ? card : 0n,
      applicationId: app?.id ?? null,
      refundApprovalRequestId,
    };
  }
}
