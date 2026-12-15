import type { Database } from '@prometheus/db';
import { sql } from 'kysely';
import type { IntentConfirmationRow, IntentConfirmationStore } from '../../settlement/ports.js';

/** `IntentConfirmationStore` over the application pool (`commerce.intent_confirmation`). */
export class KyselyIntentConfirmationStore implements IntentConfirmationStore {
  constructor(private readonly db: Database) {}

  async mark(orderId: string, now: Date, nextTryAt: Date): Promise<void> {
    await sql`INSERT INTO commerce.intent_confirmation (order_id, attempts, first_unknown_at, next_try_at)
              VALUES (${orderId}::uuid, 0, ${now}, ${nextTryAt})
              ON CONFLICT (order_id) DO NOTHING`.execute(this.db);
  }

  async claimDue(now: Date, leaseUntil: Date, batch: number): Promise<readonly IntentConfirmationRow[]> {
    const r = await sql<{ order_id: string; attempts: number; first_unknown_at: Date }>`
      UPDATE commerce.intent_confirmation c
         SET next_try_at = ${leaseUntil}
       WHERE c.order_id IN (SELECT order_id FROM commerce.intent_confirmation
                             WHERE next_try_at <= ${now}
                             ORDER BY next_try_at
                             LIMIT ${batch}
                               FOR UPDATE SKIP LOCKED)
      RETURNING c.order_id, c.attempts, c.first_unknown_at`.execute(this.db);
    return r.rows.map((x) => ({
      orderId: x.order_id,
      attempts: x.attempts,
      firstUnknownAt: x.first_unknown_at,
    }));
  }

  async backoff(orderId: string, attempts: number, nextTryAt: Date): Promise<void> {
    await sql`UPDATE commerce.intent_confirmation
                 SET attempts = ${attempts}, next_try_at = ${nextTryAt}
               WHERE order_id = ${orderId}::uuid`.execute(this.db);
  }

  async clear(orderId: string): Promise<void> {
    await sql`DELETE FROM commerce.intent_confirmation WHERE order_id = ${orderId}::uuid`.execute(this.db);
  }
}
