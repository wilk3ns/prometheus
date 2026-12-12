import type { Database } from '@prometheus/db';
import { sql } from 'kysely';
import type { OrphanCandidateQuery, OrphanIntentStore } from '../../settlement/ports.js';

/** The order left the open state at `closed_at`; older rows fall back to the payment or the window end. */
const LEFT_OPEN = sql`coalesce(o.closed_at, o.paid_at, o.payment_window_expires_at)`;

/** `OrphanIntentStore` over the application pool (`commerce.intent_sweep`, `intent_sweep_claim`, `orphan_intent_alert`). */
export class KyselyOrphanIntentStore implements OrphanIntentStore {
  constructor(private readonly db: Database) {}

  async candidates(
    q: OrphanCandidateQuery,
  ): Promise<ReadonlyArray<{ readonly id: string; readonly pi: string | null }>> {
    const orders = await sql<{ id: string; pi: string | null }>`
      SELECT o.id, o.provider_payment_intent_id AS pi
        FROM commerce."order" o
        LEFT JOIN commerce.intent_sweep s ON s.order_id = o.id
        LEFT JOIN commerce.intent_sweep_claim c ON c.order_id = o.id
       WHERE o.gross_eur_cents > 0
         AND o.status NOT IN ('PENDING_PAYMENT', 'PENDING_PARENT')
         AND ${LEFT_OPEN} > ${q.firstCutoff}::timestamptz - ${q.lookbackDays} * interval '1 day'
         AND (c.order_id IS NULL OR c.next_try_at <= ${q.now})
         AND ((s.order_id IS NULL AND ${LEFT_OPEN} < ${q.firstCutoff})
           OR (s.passes = 1 AND ${LEFT_OPEN} < ${q.confirmCutoff}
               AND s.examined_at <= ${q.now}::timestamptz - ${q.confirmAfterMs - q.minAgeMs} * interval '1 millisecond'))
       ORDER BY ${LEFT_OPEN}
       LIMIT ${q.batch}`.execute(this.db);
    return orders.rows;
  }

  async claim(orderId: string, now: Date, leaseUntil: Date): Promise<number | undefined> {
    const r = await sql<{ attempts: number }>`
      INSERT INTO commerce.intent_sweep_claim (order_id, attempts, next_try_at)
      VALUES (${orderId}::uuid, 0, ${leaseUntil})
      ON CONFLICT (order_id) DO UPDATE SET next_try_at = EXCLUDED.next_try_at
        WHERE commerce.intent_sweep_claim.next_try_at <= ${now}
      RETURNING attempts`.execute(this.db);
    return r.rows[0]?.attempts;
  }

  async backoff(orderId: string, attempts: number, nextTryAt: Date): Promise<void> {
    await sql`UPDATE commerce.intent_sweep_claim
                 SET attempts = ${attempts}, next_try_at = ${nextTryAt}
               WHERE order_id = ${orderId}::uuid`.execute(this.db);
  }

  async recordExamined(args: {
    readonly orderId: string;
    readonly now: Date;
    readonly intentsFound: number;
    readonly intentsCancelled: number;
    readonly confirmAfterMs: number;
    readonly minAgeMs: number;
  }): Promise<void> {
    const { orderId, now, intentsFound, intentsCancelled, confirmAfterMs, minAgeMs } = args;
    await sql`INSERT INTO commerce.intent_sweep (order_id, passes, intents_found, intents_cancelled)
                  VALUES (${orderId}::uuid, 1, ${intentsFound}, ${intentsCancelled})
                  ON CONFLICT (order_id) DO UPDATE
                     SET passes = 2, examined_at = now(),
                         intents_found = EXCLUDED.intents_found,
                         intents_cancelled = commerce.intent_sweep.intents_cancelled + EXCLUDED.intents_cancelled
                   WHERE commerce.intent_sweep.passes = 1
                     /* the same age condition as the candidate query: a first look made late is not promoted early */
                     AND commerce.intent_sweep.examined_at <= ${now}::timestamptz - ${confirmAfterMs - minAgeMs} * interval '1 millisecond'`.execute(
      this.db,
    );
    await sql`DELETE FROM commerce.intent_sweep_claim WHERE order_id = ${orderId}::uuid`.execute(this.db);
  }

  async firstPage(orderId: string, intentId: string): Promise<boolean> {
    const r = await sql`INSERT INTO commerce.orphan_intent_alert (order_id, intent_id)
                        VALUES (${orderId}::uuid, ${intentId}) ON CONFLICT DO NOTHING`.execute(this.db);
    return Number(r.numAffectedRows ?? 0n) > 0;
  }
}
