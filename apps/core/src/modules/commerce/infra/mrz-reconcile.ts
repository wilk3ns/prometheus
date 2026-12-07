import type { DB } from '@prometheus/db';
import type { IdGen } from '@prometheus/kernel';
import { sql, type Transaction } from 'kysely';
import type { CommerceRunner } from './commerce-runner.js';
import { creditTransitionIn, scheduleCreditExpiryIn, transitionPayoutsIn } from './credit-ledger.js';
import { identityCollides, sharesCard, signalsIn } from './fraud-signals.js';
import { lockScope } from './lock-scope.js';

type Trx = Transaction<DB>;

/** What the retroactive 4-factor check (ENG-T5 5.2 step 3) did with one applicant's referral rewards. */
export interface MrzReconcileOutcome {
  /** The signal row now holds this passport. */
  readonly recorded: boolean;
  /** Another applicant already holds the same passport. */
  readonly duplicate: boolean;
  readonly available: number;
  readonly held: number;
  readonly clawedBack: number;
}

/**
 * Lock protocol `commerceTx`: L0 -> L1 {referee, referrers} ascending -> L2 the referee's orders (`lockScope`) -> L8 credit
 * transitions -> L9 payouts. Runs on the workflow lane (WF-04 is a durable workflow). Four factors: e-mail, phone, card
 * fingerprint, passport. The passport factor is the one this call adds; the first three were recorded at payment.
 *   - the passport is held by another applicant (the referrer included), or the e-mail / phone equal the referrer's: CLAWED_BACK
 *     (`DUP_PASSPORT_MRZ`), and the unpaid CAC payout of the order with it;
 *   - clean passport but the same card as the referrer: HELD_SIBLING_REVIEW + P1 (an Ops decision, never automatic);
 *   - all four distinct: AVAILABLE, with its expiry timer.
 */
export class KyselyMrzReferralReconciler {
  constructor(
    private readonly runner: CommerceRunner,
    private readonly ids: IdGen,
    private readonly log: (event: Record<string, unknown>) => void,
  ) {}

  reconcile(input: {
    readonly applicantId: string;
    readonly icaoMrzHmac: string;
    readonly pepperVersion: number;
  }): Promise<MrzReconcileOutcome> {
    return this.runner.workflow((trx) => this.reconcileIn(trx, input));
  }

  private async reconcileIn(
    trx: Trx,
    input: { readonly applicantId: string; readonly icaoMrzHmac: string; readonly pepperVersion: number },
  ): Promise<MrzReconcileOutcome> {
    const { applicantId } = input;
    // unlocked read seeds the lock scope: the paid orders of the referee
    const orders = await trx
      .selectFrom('commerce.order')
      .select('id')
      .where('applicant_id', '=', applicantId)
      .where('status', '=', 'PAID')
      .execute();
    const scope = await lockScope(
      trx,
      orders.map((o) => o.id),
      [applicantId],
      (owners) => this.log({ event: 'CREDIT_OWNER_MISSING', severity: 'P1', owners: owners.length }),
    );
    if (!scope.lockedOwners.has(applicantId))
      return { recorded: false, duplicate: false, available: 0, held: 0, clawedBack: 0 };
    await this.recordIn(trx, applicantId, input.icaoMrzHmac, input.pepperVersion);
    const holders = await trx
      .selectFrom('commerce.fraud_identity_signal')
      .select('applicant_id')
      .where('pepper_version', '=', input.pepperVersion)
      .where('icao_mrz_hmac', '=', input.icaoMrzHmac)
      .where('applicant_id', '<>', applicantId)
      .limit(1)
      .execute();
    const duplicate = holders.length > 0;
    // no paid order: no referral reward hangs off this applicant (and `IN ()` is not SQL)
    const heads =
      scope.orderIds.size === 0 || scope.lockedOwners.size === 0
        ? []
        : await trx
            .selectFrom('commerce.credit_head')
            .select(['id', 'applicant_id', 'root_id'])
            .where('order_id', 'in', [...scope.orderIds])
            .where('applicant_id', 'in', [...scope.lockedOwners])
            .where('reason_code', 'in', ['REFERRAL_EARNED', 'VEST_RESULT'])
            .where('status', '=', 'PENDING_PASSPORT_MRZ')
            .orderBy('id')
            .execute();
    const referee = await signalsIn(trx, applicantId);
    const out = { available: 0, held: 0, clawedBack: 0 };
    for (const head of heads) {
      if (head.id === null || head.applicant_id === null) continue;
      const referrer = await signalsIn(trx, head.applicant_id);
      if (duplicate || identityCollides(referee, referrer)) {
        await creditTransitionIn(trx, this.ids, head.id, 'CLAWED_BACK', 'VEST_RESULT', 'DUP_PASSPORT_MRZ');
        out.clawedBack += 1;
      } else if (sharesCard(referee, referrer)) {
        await creditTransitionIn(trx, this.ids, head.id, 'HELD_SIBLING_REVIEW', 'VEST_RESULT');
        this.log({
          event: 'REFERRAL_HELD_SIBLING_REVIEW',
          severity: 'P1',
          creditHeadId: head.id,
          refereeId: applicantId,
        });
        out.held += 1;
      } else {
        await creditTransitionIn(trx, this.ids, head.id, 'AVAILABLE', 'VEST_RESULT');
        await scheduleCreditExpiryIn(trx, this.ids, head.root_id ?? head.id);
        out.available += 1;
      }
    }
    if (duplicate) {
      for (const orderId of scope.orderIds)
        out.clawedBack += (
          await transitionPayoutsIn(trx, { refereeOrderId: orderId }, 'PENDING_VEST', 'CLAWED_BACK')
        ).length;
    }
    return { recorded: true, duplicate, ...out };
  }

  /** Upserts the passport signal of the referee (the e-mail signal is NOT NULL: it is read from the applicant). */
  private async recordIn(trx: Trx, applicantId: string, hmac: string, pepperVersion: number): Promise<void> {
    const a = await trx
      .selectFrom('identity.applicant')
      .select('email_canonical_hmac')
      .where('id', '=', applicantId)
      .executeTakeFirstOrThrow();
    await trx
      .insertInto('commerce.fraud_identity_signal')
      .values({
        applicant_id: applicantId,
        email_canonical_hmac: a.email_canonical_hmac,
        icao_mrz_hmac: hmac,
        pepper_version: pepperVersion,
      })
      .onConflict((oc) =>
        oc.column('applicant_id').doUpdateSet({
          icao_mrz_hmac: hmac,
          pepper_version: pepperVersion,
          updated_at: sql`now()`,
        }),
      )
      .execute();
  }
}
