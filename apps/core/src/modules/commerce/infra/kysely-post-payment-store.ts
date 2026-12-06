import type { ClockPort, IdGen } from '@prometheus/kernel';
import type { Transaction } from 'kysely';
import type { DB } from '@prometheus/db';
import { scheduleTimerIn } from '../../apps/index.js';
import type { PostPaymentStore, VestOutcome } from '../app/ports.js';
import type { CommerceRunner } from './commerce-runner.js';
import { creditTransitionIn, headsOfRootIn } from './credit-ledger.js';
import { lockOrder } from './locks.js';

/**
 * Post-payment units of work that remain in M-A (ENG-T4 §4.4 `WF-09`, §4.3 credit expiry): reward vesting and the
 * expiry of credit heads. Both are idempotent single commits under L0 (`runner.driver`, the lowest priority); they
 * are invoked by WF-21 timer handlers, never by a request. Every credit movement goes through the SECURITY DEFINER
 * ledger functions. Swaps, the Scenario A choice and the U-2 cleanup are deferred (M-B / T5 / M-C) and answer 503.
 */
type Trx = Transaction<DB>;

const PRIORITY = 8;

interface Signals {
  readonly email: string | null;
  readonly phone: string | null;
  readonly card: string | null;
  readonly mrz: string | null;
}

async function signalsIn(trx: Trx, applicantId: string | null): Promise<Signals> {
  if (applicantId === null) return { email: null, phone: null, card: null, mrz: null };
  const s = await trx
    .selectFrom('commerce.fraud_identity_signal')
    .selectAll()
    .where('applicant_id', '=', applicantId)
    .executeTakeFirst();
  if (s !== undefined) {
    return {
      email: s.email_canonical_hmac,
      phone: s.phone_hmac,
      card: s.card_fingerprint_hmac,
      mrz: s.icao_mrz_hmac,
    };
  }
  const a = await trx
    .selectFrom('identity.applicant')
    .select('email_canonical_hmac')
    .where('id', '=', applicantId)
    .executeTakeFirst();
  return { email: a?.email_canonical_hmac ?? null, phone: null, card: null, mrz: null };
}

/** Two applicants collide when ANY non-null dedupe signal is equal (NULL never collides). */
function collides(a: Signals, b: Signals): boolean {
  const eq = (x: string | null, y: string | null) => x !== null && y !== null && x === y;
  return eq(a.email, b.email) || eq(a.phone, b.phone) || eq(a.card, b.card) || eq(a.mrz, b.mrz);
}

export class KyselyPostPaymentStore implements PostPaymentStore {
  constructor(
    private readonly runner: CommerceRunner,
    private readonly ids: IdGen,
    private readonly clock: ClockPort,
  ) {}

  private async scheduleExpiryIn(trx: Trx, rootId: string): Promise<void> {
    const root = await trx
      .selectFrom('commerce.credit_ledger')
      .select('expires_at')
      .where('id', '=', rootId)
      .executeTakeFirstOrThrow();
    await scheduleTimerIn(trx, this.ids, {
      kind: 'CREDIT_EXPIRY',
      dedupeKey: `credit-expiry:${rootId}`,
      targetId: rootId,
      runAt: root.expires_at,
    });
  }

  vest(targetId: string, target: 'CREDIT' | 'CAC_PAYOUT'): Promise<VestOutcome> {
    return this.runner.driver(PRIORITY, async (trx): Promise<VestOutcome> => {
      if (target === 'CAC_PAYOUT') {
        const row = await trx
          .selectFrom('commerce.cac_payout')
          .select('referee_order_id')
          .where('id', '=', targetId)
          .executeTakeFirst();
        if (row === undefined) return 'NOT_PENDING';
        // L2 (the referee order) before L9 (the payout row)
        const order = await lockOrder(trx, row.referee_order_id);
        const payout = await trx
          .selectFrom('commerce.cac_payout')
          .select('status')
          .where('id', '=', targetId)
          .forUpdate()
          .executeTakeFirst();
        if (payout === undefined || payout.status !== 'PENDING_VEST' || order === undefined)
          return 'NOT_PENDING';
        const bad = ['REFUNDED', 'CANCELLED', 'DISPUTED', 'FAILED'].includes(order.status);
        const moved = await trx
          .updateTable('commerce.cac_payout')
          .set({ status: bad ? 'CLAWED_BACK' : 'APPROVED' })
          .where('id', '=', targetId)
          .where('status', '=', 'PENDING_VEST')
          .executeTakeFirst();
        // L9 CAS: the decision is reported only if THIS statement made it (a competing writer left the row elsewhere)
        if (moved.numUpdatedRows !== 1n) return 'NOT_PENDING';
        return bad ? 'CLAWED_BACK' : 'APPROVED';
      }
      const head = (await headsOfRootIn(trx, targetId)).find((h) => h.status === 'PENDING_VEST');
      if (head === undefined || head.orderId === null) return 'NOT_PENDING';
      const order = await trx
        .selectFrom('commerce.order')
        .select(['status', 'applicant_id'])
        .where('id', '=', head.orderId)
        .executeTakeFirst();
      const referee = await signalsIn(trx, order?.applicant_id ?? null);
      const referrer = await signalsIn(trx, head.applicantId);
      const clawBack =
        order === undefined ||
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
      await this.scheduleExpiryIn(trx, targetId);
      return 'AVAILABLE';
    });
  }

  /** Expires the AVAILABLE heads of a root whose own expiry has passed; a future head (a +45 d refund extension) is left alone (R-4). */
  expireCreditRoot(rootId: string): Promise<number> {
    return this.runner.driver(PRIORITY, async (trx) => {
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
