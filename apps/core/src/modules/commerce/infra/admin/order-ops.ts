import { toKysely, type TxScope } from '@prometheus/db';
import { sql } from 'kysely';
import type { ObligationWriter } from '../obligation-store.js';

/**
 * `POST /admin/orders/:orderId/pii-redact` and `POST /admin/settlement-obligations/:obligationId/mail-resend` on the commerce side: two thin calls of the 0020 definers
 * (`compliance.api_redact_order_pii`, `commerce.api_enqueue_mail`), which prove the step-up in the database before they touch anything. The ops-api never holds the
 * underlying `ops_admin` functions (db:verify (j)); the rows are checked here only so that an unknown id is a 404 and not an aborted transaction.
 */
export class KyselyOrderOps {
  constructor(private readonly writer: ObligationWriter) {}

  async redact(
    tx: TxScope,
    input: {
      readonly orderId: string;
      readonly adminId: string;
      readonly challengeSha256: string;
      readonly reason: string;
    },
  ): Promise<{ readonly kind: 'REDACTED'; readonly rows: number } | { readonly kind: 'ORDER_NOT_FOUND' }> {
    const trx = toKysely(tx);
    const order = await trx
      .selectFrom('commerce.order')
      .select('id')
      .where('id', '=', input.orderId)
      .executeTakeFirst();
    if (order === undefined) return { kind: 'ORDER_NOT_FOUND' };
    const r = await sql<{ rows: number }>`
      SELECT compliance.api_redact_order_pii(${input.adminId}::uuid, ${input.challengeSha256}::bpchar, ${input.orderId}::uuid, ${input.reason}) AS rows`.execute(
      trx,
    );
    return { kind: 'REDACTED', rows: r.rows[0]?.rows ?? 0 };
  }

  async enqueue(
    tx: TxScope,
    input: {
      readonly sourceObligationId: string;
      readonly template: 'manual' | 'failed-refund';
      readonly adminId: string;
      readonly challengeSha256: string;
    },
  ): Promise<
    | { readonly kind: 'ENQUEUED'; readonly obligationId: string; readonly inserted: boolean }
    | { readonly kind: 'SOURCE_NOT_FOUND' }
  > {
    const trx = toKysely(tx);
    const source = await trx
      .selectFrom('commerce.settlement_obligation')
      .select('id')
      .where('id', '=', input.sourceObligationId)
      .executeTakeFirst();
    if (source === undefined) return { kind: 'SOURCE_NOT_FOUND' };
    const r = await sql<{ obligation_id: string; inserted: boolean }>`
      SELECT * FROM commerce.api_enqueue_mail(${input.adminId}::uuid, ${input.challengeSha256}::bpchar, ${input.sourceObligationId}::uuid, ${input.template})`.execute(
      trx,
    );
    const row = r.rows[0];
    if (row === undefined) throw new Error('api_enqueue_mail returned no row');
    if (row.inserted) await this.writer.armIn(trx, row.obligation_id, 0);
    return { kind: 'ENQUEUED', obligationId: row.obligation_id, inserted: row.inserted };
  }
}
