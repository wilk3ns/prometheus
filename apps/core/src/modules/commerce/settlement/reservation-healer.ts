import type { Database } from '@prometheus/db';
import type { IdGen } from '@prometheus/kernel';
import { sql } from 'kysely';
import type { CommerceRunner } from '../infra/commerce-runner.js';
import { releaseForOrderIn } from '../infra/credit-ledger.js';
import { lockScope } from '../infra/lock-scope.js';
import { releaseCreditsAfterRefundIn } from '../infra/settlement-store.js';

export interface HealReport {
  readonly healed: number;
  readonly unexplained: number;
}

/**
 * Orphan credit-reservation auto-heal (ENG-T5 section 3.1 item 3, WF-21 `settlementAudit`): a credit head that is still
 * `RESERVED` for an order that can never be paid any more is a leftover of a crash. Two cases are healed
 * deterministically, each in its own `commerceTx` under the H6 lock set, re-checking under the locks:
 *   (a) the order is `CANCELLED`: `credit_release_for_order`;
 *   (b) the order is `FAILED` and a `FULL_REFUND` of ITS PaymentIntent `SUCCEEDED`: `credit_release_after_refund` and the
 *       `CREDIT_EXPIRY` timers of the heads that became available again.
 * Anything else stays RESERVED and pages P1 `CREDIT_RESERVATION_UNEXPLAINED` (once per head per process): a human decides.
 */
const PRIORITY = 9;

export class ReservationHealer {
  private readonly paged = new Set<string>();

  constructor(
    private readonly d: {
      readonly db: Database;
      readonly runner: Pick<CommerceRunner, 'driver'>;
      readonly ids: IdGen;
      readonly log: (event: Record<string, unknown>) => void;
    },
  ) {}

  async run(): Promise<HealReport> {
    const { db, runner, ids, log } = this.d;
    const candidates = await sql<{ order_id: string }>`
      SELECT DISTINCT h.order_id FROM commerce.credit_head h JOIN commerce."order" o ON o.id = h.order_id
       WHERE h.status = 'RESERVED' AND o.status IN ('CANCELLED', 'FAILED') LIMIT 100`.execute(db);
    let healed = 0;
    let unexplained = 0;
    for (const { order_id: orderId } of candidates.rows) {
      const outcome = await runner.driver(PRIORITY, async (trx) => {
        await lockScope(trx, [orderId], [], (owners) =>
          log({ event: 'CREDIT_OWNER_MISSING', severity: 'P1', orderId, owners: owners.length }),
        );
        const o = await trx
          .selectFrom('commerce.order')
          .select(['status', 'provider_payment_intent_id'])
          .where('id', '=', orderId)
          .executeTakeFirst();
        if (o === undefined) return 'GONE' as const;
        if (o.status === 'CANCELLED') {
          await releaseForOrderIn(trx, orderId);
          return 'HEALED' as const;
        }
        if (o.status === 'FAILED' && o.provider_payment_intent_id !== null) {
          const refunded = await trx
            .selectFrom('commerce.settlement_obligation')
            .select('id')
            .where('kind', '=', 'FULL_REFUND')
            .where('status', '=', 'SUCCEEDED')
            .where('payment_intent_id', '=', o.provider_payment_intent_id)
            .limit(1)
            .executeTakeFirst();
          if (refunded !== undefined) {
            await releaseCreditsAfterRefundIn(trx, ids, orderId);
            return 'HEALED' as const;
          }
        }
        return 'UNEXPLAINED' as const;
      });
      if (outcome === 'HEALED') {
        healed += 1;
        log({ event: 'CREDIT_RESERVATION_HEALED', severity: 'P2', orderId });
      } else if (outcome === 'UNEXPLAINED') {
        unexplained += 1;
        if (!this.paged.has(orderId)) {
          this.paged.add(orderId);
          log({ event: 'CREDIT_RESERVATION_UNEXPLAINED', severity: 'P1', orderId });
        }
      }
    }
    return { healed, unexplained };
  }
}
