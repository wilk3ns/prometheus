import type { ClockPort, IdGen } from '@prometheus/kernel';
import type { Transaction } from 'kysely';
import type { DB } from '@prometheus/db';
import { asTxScope } from '@prometheus/db';
import {
  FRESH_VEST,
  VEST_HOLD_MARKER,
  type PostPaymentStore,
  type VestOutcome,
  type VestState,
} from '../app/ports.js';
import { scheduleTimerIn } from '../../apps/index.js';
import { incidentKey, type IncidentSinkPort } from '../../ops/index.js';
import type { CommerceRunner } from './commerce-runner.js';
import {
  guard1Violated,
  guard2Violated,
  guardBasisOfPayout,
  isUnresolved,
  vestStallStep,
  type GuardBasis,
} from '../domain/cfo-guards.js';
import {
  creditTransitionIn,
  headsOfRootIn,
  scheduleCreditExpiryIn,
  transitionPayoutsIn,
} from './credit-ledger.js';
import { lineageHeadsIn } from './cfo-guards.js';
import { lockScope } from './lock-scope.js';
import { collides, signalsIn } from './fraud-signals.js';
import { lockOrder } from './locks.js';

/**
 * Post-payment units of work that remain in M-A (ENG-T4 §4.4 `WF-09`, §4.3 credit expiry): reward vesting and the
 * expiry of credit heads. Both are idempotent single commits under L0 (`runner.driver`, the lowest priority); they
 * are invoked by WF-21 timer handlers, never by a request. Every credit movement goes through the SECURITY DEFINER
 * ledger functions. H6 (TECH_CONSULT-9): both take the full lock set (buyer + referrers L1, scope orders L2), because a
 * vest transitions a head owned by the REFERRER while the order belongs to the referee. ENG-T5 section 3.3 adds the CFO's
 * two guards: guard 1 claws the reward back when card refunds took the order below 2 applications / EUR 115; guard 2
 * re-arms the 72 h timer (+24 h) instead of vesting while unresolved lineages would push it below that minimum.
 */
type Trx = Transaction<DB>;

const PRIORITY = 8;

export class KyselyPostPaymentStore implements PostPaymentStore {
  constructor(
    private readonly runner: CommerceRunner,
    private readonly ids: IdGen,
    private readonly clock: ClockPort,
    private readonly incidents: IncidentSinkPort,
    private readonly log: (event: Record<string, unknown>) => void,
  ) {}

  /** The order a vest target hangs off (UNLOCKED read: it seeds the lock scope). */
  private async vestOrderIdIn(
    trx: Trx,
    targetId: string,
    target: 'CREDIT' | 'CAC_PAYOUT',
  ): Promise<string | undefined> {
    if (target === 'CAC_PAYOUT') {
      const row = await trx
        .selectFrom('commerce.cac_payout')
        .select('referee_order_id')
        .where('id', '=', targetId)
        .executeTakeFirst();
      return row?.referee_order_id;
    }
    const head = (await headsOfRootIn(trx, targetId)).find((h) => h.status === 'PENDING_VEST');
    return head?.orderId ?? undefined;
  }

  /** U-6: a partner payout of at most EUR 15 vests on the single-item rule; any larger one (and every credit) keeps CFO Guard 1. The amount never changes after the insert. */
  private async payoutBasisIn(trx: Trx, payoutId: string): Promise<GuardBasis> {
    const row = await trx
      .selectFrom('commerce.cac_payout')
      .select('amount_eur_cents')
      .where('id', '=', payoutId)
      .executeTakeFirst();
    return row === undefined ? 'GUARD_1' : guardBasisOfPayout(Number(row.amount_eur_cents));
  }

  vest(
    targetId: string,
    target: 'CREDIT' | 'CAC_PAYOUT',
    state: VestState = FRESH_VEST,
  ): Promise<VestOutcome> {
    return this.runner.driver(PRIORITY, async (trx): Promise<VestOutcome> => {
      const orderId = await this.vestOrderIdIn(trx, targetId, target);
      if (orderId === undefined) return 'NOT_PENDING';
      const scope = await lockScope(trx, [orderId], [], (owners) =>
        this.log({ event: 'CREDIT_OWNER_MISSING', severity: 'P1', orderId, owners: owners.length }),
      );
      const heads = await lineageHeadsIn(trx, orderId);
      const basis = target === 'CAC_PAYOUT' ? await this.payoutBasisIn(trx, targetId) : 'GUARD_1';
      if (heads.length > 0 && guard2Violated(heads, basis) && !guard1Violated(heads, basis)) {
        // CFO guard 2: unresolved lineages (WF-02 not done, Scenario A pending) must not be counted away: look again later. Time only decides
        // who is told and how often: it never vests or claws back (architect ruling 4); a head-resolution event pulls the timer forward.
        const atMs = Math.max(state.atMs ?? 0, this.clock.now().getTime());
        const stalledSinceMs = state.stalledSinceS === null ? atMs : state.stalledSinceS * 1000;
        const step = vestStallStep(stalledSinceMs, atMs, state.alerted);
        const unresolved = heads.filter(isUnresolved).map((h) => h.itemId);
        await scheduleTimerIn(trx, this.ids, {
          kind: 'REWARD_VEST_72H',
          dedupeKey: `vest:${targetId}:rearm:${state.rearm + 1}`,
          targetId,
          payload: {
            target,
            rearm: state.rearm + 1,
            [VEST_HOLD_MARKER]: Math.floor(stalledSinceMs / 1000),
            a14: state.alerted.d14 || step.raise !== null,
            a30: state.alerted.d30 || step.raise === 'REWARD_VEST_STALLED_30D',
            origin_order_id: orderId,
          },
          runAt: new Date(atMs + step.nextRunInMs),
        });
        if (step.raise !== null)
          await this.incidents.raiseIn(asTxScope(trx), {
            priority: 'P1',
            category: step.raise,
            dedupeKey: incidentKey(
              step.raise === 'REWARD_VEST_STALLED_30D' ? 'vest-stalled-30d' : 'vest-stalled-14d',
              targetId,
            ),
            summary: { orderId, targetId, unresolvedHeads: unresolved.length },
          });
        this.alertRearm(orderId, targetId, state.rearm + 1);
        return 'REARMED';
      }
      const belowMinimum = heads.length > 0 && guard1Violated(heads, basis);
      if (target === 'CAC_PAYOUT') {
        // L2 (the referee order) is held; L9 (the payout row) next
        const order = await lockOrder(trx, orderId);
        const payout = await trx
          .selectFrom('commerce.cac_payout')
          .select('status')
          .where('id', '=', targetId)
          .forUpdate()
          .executeTakeFirst();
        if (payout === undefined || payout.status !== 'PENDING_VEST' || order === undefined)
          return 'NOT_PENDING';
        const bad = belowMinimum || ['REFUNDED', 'CANCELLED', 'DISPUTED', 'FAILED'].includes(order.status);
        const moved = await transitionPayoutsIn(
          trx,
          { payoutId: targetId },
          'PENDING_VEST',
          bad ? 'CLAWED_BACK' : 'APPROVED',
        );
        // L9 CAS: the decision is reported only if THIS statement made it (a competing writer left the row elsewhere)
        if (moved.length !== 1) return 'NOT_PENDING';
        return bad ? 'CLAWED_BACK' : 'APPROVED';
      }
      const head = (await headsOfRootIn(trx, targetId)).find((h) => h.status === 'PENDING_VEST');
      if (head === undefined || head.orderId === null) return 'NOT_PENDING';
      // M-1: the owner of the head has no applicant row (never locked): the lock-scope P1 reported it; nothing moves
      if (!scope.lockedOwners.has(head.applicantId)) return 'NOT_PENDING';
      const order = await trx
        .selectFrom('commerce.order')
        .select(['status', 'applicant_id'])
        .where('id', '=', head.orderId)
        .executeTakeFirst();
      const referee = await signalsIn(trx, order?.applicant_id ?? null);
      const referrer = await signalsIn(trx, head.applicantId);
      const clawBack =
        order === undefined ||
        belowMinimum ||
        ['REFUNDED', 'CANCELLED', 'DISPUTED', 'FAILED'].includes(order.status) ||
        collides(referee, referrer);
      if (clawBack) {
        await creditTransitionIn(trx, this.ids, head.id, 'CLAWED_BACK', 'VEST_RESULT');
        return 'CLAWED_BACK';
      }
      if (referee.mrz === null) {
        // passport not vetted yet (T5 Stage 5): the referral waits for a distinct ICAO MRZ
        await creditTransitionIn(trx, this.ids, head.id, 'PENDING_PASSPORT_MRZ', 'VEST_RESULT');
        return 'PENDING_PASSPORT_MRZ';
      }
      await creditTransitionIn(trx, this.ids, head.id, 'AVAILABLE', 'VEST_RESULT');
      await scheduleCreditExpiryIn(trx, this.ids, targetId);
      return 'AVAILABLE';
    });
  }

  /**
   * The re-arm log: a P2 on the first re-arm, information after (the pages at 14 and 30 days are tickets, raised by `vestStallStep`'s
   * decision above). There is no automatic vest or clawback: the money decision stays with WF-02 / Ops.
   */
  private alertRearm(orderId: string, targetId: string, rearm: number): void {
    this.log({
      event: 'REWARD_VEST_REARMED_UNRESOLVED',
      severity: rearm === 1 ? 'P2' : 'INFO',
      orderId,
      targetId,
      rearm,
    });
  }

  /** Expires the AVAILABLE heads of a root whose own expiry has passed; a future head (a +45 d refund extension) is left alone (R-4). */
  expireCreditRoot(rootId: string): Promise<number> {
    return this.runner.driver(PRIORITY, async (trx) => {
      const root = await trx
        .selectFrom('commerce.credit_ledger')
        .select('applicant_id')
        .where('id', '=', rootId)
        .executeTakeFirst();
      if (root === undefined) return 0;
      const scope = await lockScope(trx, [], [root.applicant_id], () => undefined);
      if (!scope.lockedOwners.has(root.applicant_id)) return 0;
      let n = 0;
      for (const h of await headsOfRootIn(trx, rootId)) {
        if (h.status !== 'AVAILABLE' || h.expiresAt.getTime() > this.clock.now().getTime()) continue;
        await creditTransitionIn(trx, this.ids, h.id, 'EXPIRED', 'EXPIRY');
        n += 1;
      }
      return n;
    });
  }
}
